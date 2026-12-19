// Подробности о местах без Google: своя страница места (подстраница подборки) и Википедия.
import { CATEGORIES, distanceM, env, normCategory, optEnv, type Photo, type PlaceDraft } from "./common.ts";
import { fetchSource, mapLimit, tagMarkers, type Source } from "./extract.ts";

const MAX_DETAIL_PAGES = 10;
const DETAIL_CHARS = 10_000;

const DETAIL_PROMPT = `For each place you get its own web page (text with pictures marked [IMG d:n: alt] and links [LINK d:n]).
Return, from that page only:
- address: street address if the page states it, else empty string.
- hours: opening hours or, for markets and events, the dates and times of this season, as the page states them; empty if not stated.
- info: one or two short sentences in Russian with the most useful facts for a visitor (what it is, what to see or try, who built it and when, entry price, booking). Empty if nothing useful.
- photo_ids: up to 3 picture ids that clearly show this place. Empty if unsure.
- lat, lon: only if the page states exact coordinates (JSON-LD geo, a map link with coordinates); otherwise 0.
Never invent anything that is not on the page.`;

const DETAIL_SCHEMA = {
  type: "OBJECT",
  properties: {
    details: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          index: { type: "INTEGER" },
          address: { type: "STRING" },
          hours: { type: "STRING" },
          info: { type: "STRING" },
          photo_ids: { type: "ARRAY", items: { type: "STRING" } },
          lat: { type: "NUMBER" },
          lon: { type: "NUMBER" },
        },
        required: ["index"],
      },
    },
  },
  required: ["details"],
};

const clean = (v: unknown, max = 600) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

export async function gemini(system: string, text: string, schema: unknown): Promise<any> {
  const model = optEnv("GEMINI_MODEL") ?? "gemini-3.5-flash";
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": env("GEMINI_API_KEY") },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text }] }],
      generationConfig: { temperature: 0.1, responseMimeType: "application/json", responseSchema: schema },
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  const out = (json.candidates?.[0]?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? "").join("");
  return JSON.parse(out.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, ""));
}

function pickImages(ids: unknown, page: Source): Photo[] {
  if (!Array.isArray(ids)) return [];
  const out: Photo[] = [];
  for (const id of ids) {
    const n = Number(String(id).split(":").pop());
    const img = page.images?.[n - 1];
    if (img && img.url.startsWith("https://") && !out.some((x) => x.url === img.url)) {
      out.push({ url: img.url, caption: img.alt || null, credit_url: page.url });
    }
    if (out.length >= 3) break;
  }
  return out;
}

/** Открывает подстраницы мест и одним запросом к модели достаёт адрес, часы, подробности и фото. */
async function fromDetailPages(places: PlaceDraft[]): Promise<void> {
  const targets = places
    .map((p, i) => ({ p, i }))
    // Википедию и карты (Google Maps и т. п.) как страницу места не открываем: там нечего читать.
    .filter(({ p }) => p.info_url && !/wikipedia\.org|google\.[a-z.]+\/maps|maps\.google|goo\.gl|maps\.app\.goo\.gl|openstreetmap\.org/.test(p.info_url))
    .slice(0, MAX_DETAIL_PAGES);
  if (!targets.length) return;

  const pages = await mapLimit(targets, 4, ({ p }) => fetchSource(p.info_url!));
  const blocks: string[] = [];
  targets.forEach(({ p }, k) => {
    const page = pages[k];
    if (!page.text) return; // короткая страница места — это нормально, в отличие от подборки
    blocks.push(`PLACE ${k + 1}: ${p.name}${p.city ? `, ${p.city}` : ""}\nPAGE ${page.url}:\n` +
      tagMarkers(page.text, `d${k + 1}`).slice(0, DETAIL_CHARS));
  });
  if (!blocks.length) return;

  let details: any[] = [];
  try {
    details = (await gemini(DETAIL_PROMPT, blocks.join("\n\n---\n\n"), DETAIL_SCHEMA))?.details ?? [];
  } catch (e) {
    console.error("detail pages", e);
  }

  targets.forEach(({ p }, k) => {
    const page = pages[k];
    if (!page.text) return;
    const d = details.find((x) => Number(x?.index) === k + 1) ?? {};
    p.address = p.address ?? clean(d.address, 300);
    p.hours = clean(d.hours, 500) ?? p.hours ?? null;
    p.info = clean(d.info) ?? p.info ?? null;
    if (!p.photos?.length) {
      const photos = pickImages(d.photo_ids, page);
      if (!photos.length && page.ogImage?.startsWith("https://")) {
        photos.push({ url: page.ogImage, caption: null, credit_url: page.url });
      }
      p.photos = photos;
    }
    const lat = Number(d.lat), lon = Number(d.lon);
    if (p.lat == null && lat && lon && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      p.lat = lat;
      p.lon = lon;
    }
  });
}

const GENERIC = new Set([
  "the", "and", "der", "die", "das", "am", "im", "an", "in", "of", "de", "la", "le", "vienna", "wien", "budapest",
  "bratislava", "church", "kirche", "market", "markt", "cafe", "café", "restaurant", "bar", "museum", "christmas",
  "weihnachtsmarkt", "christkindlmarkt", "advent", "square", "platz", "street", "strasse", "straße",
]);
const tokens = (s: string) =>
  new Set(
    s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").split(/[^\p{L}\p{N}]+/u)
      .filter((t) => t.length >= 4 && !GENERIC.has(t)),
  );

const LOCAL_WIKI: Record<string, string> = { austria: "de", österreich: "de", slovakia: "sk", hungary: "hu", poland: "pl", czechia: "cs", "czech republic": "cs", germany: "de" };

/** Статья в Википедии: фото и координаты для достопримечательностей, площадей и ярмарок. */
export async function wikipedia(p: PlaceDraft): Promise<{ photo?: Photo; url: string; lat?: number; lon?: number } | null> {
  const langs = ["en", LOCAL_WIKI[(p.country ?? "").toLowerCase()]].filter((x, i, a): x is string => Boolean(x) && a.indexOf(x) === i);
  const want = tokens(p.name);
  if (!want.size) return null;
  const contact = optEnv("CONTACT_EMAIL");
  for (const lang of langs) {
    const q = [p.name, p.city].filter(Boolean).join(" ");
    const url = `https://${lang}.wikipedia.org/w/api.php?action=query&format=json&redirects=1&generator=search` +
      `&gsrlimit=1&gsrsearch=${encodeURIComponent(q)}&prop=pageimages|coordinates|info&inprop=url&piprop=thumbnail&pithumbsize=900`;
    try {
      const res = await fetch(url, {
        headers: { "user-agent": `trip-map-telegram-bot/1.2${contact ? ` (${contact})` : ""}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        console.error("wikipedia", lang, res.status);
        await res.body?.cancel();
        continue;
      }
      const page: any = Object.values((await res.json()).query?.pages ?? {})[0];
      if (!page?.title) continue;
      const got = tokens(page.title);
      if (![...want].some((t) => got.has(t))) continue; // статья не про это место
      const c = page.coordinates?.[0];
      const lat = typeof c?.lat === "number" ? c.lat : undefined;
      const lon = typeof c?.lon === "number" ? c.lon : undefined;
      if (lat != null && p.lat != null && p.lon != null && distanceM(lat, lon!, p.lat, p.lon) > 5_000) continue;
      const thumb: string | undefined = page.thumbnail?.source;
      return {
        url: page.fullurl,
        photo: thumb?.startsWith("https://") ? { url: thumb, caption: page.title, credit_url: page.fullurl } : undefined,
        lat,
        lon,
      };
    } catch (e) {
      console.error("wikipedia", lang, (e as Error).name);
    }
  }
  return null;
}

/**
 * Добавляет к местам фото, адрес, часы и подробности: со своей страницы места, затем из Википедии.
 * Если источник был про одно место, его главная картинка тоже годится как фото.
 */
export async function enrichPlaces(places: PlaceDraft[], sources: Source[]): Promise<PlaceDraft[]> {
  const out = places.map((p) => ({ ...p, photos: [...(p.photos ?? [])] }));
  await fromDetailPages(out).catch((e) => console.error("enrich detail", e));

  const og = sources.find((s) => s.ogImage?.startsWith("https://"))?.ogImage;
  if (out.length === 1 && !out[0].photos.length && og) {
    out[0].photos.push({ url: og, caption: null, credit_url: sources[0]?.url ?? null });
  }

  const needWiki = out.filter((p) => (!p.photos.length || p.lat == null) && ["sight", "market", "other", "shop"].includes(p.category));
  await mapLimit(needWiki.slice(0, 12), 4, async (p) => {
    const w = await wikipedia(p);
    if (!w) return;
    if (!p.photos.length && w.photo) p.photos.push(w.photo);
    if (p.lat == null && w.lat != null && w.lon != null) {
      p.lat = w.lat;
      p.lon = w.lon;
    }
    p.info_url = p.info_url ?? w.url;
  });
  return out;
}

export interface RecatChange {
  id: string;
  name: string;
  from: string;
  to: string;
}

/** Заново определяет категории у сохранённых мест. Возвращает только те, где категория меняется. */
export async function reclassify(
  places: { id: string; name: string; city: string | null; category: string; description: string | null; info: string | null }[],
): Promise<RecatChange[]> {
  const system = `Assign each place exactly one category key. Categories:
${Object.entries(CATEGORIES).map(([k, c]) => `${k}: ${c.hint}`).join("\n")}
Pick the most specific one: a brutalist church is architecture, a ceramics shop is souvenirs, a café is coffee.
Use the name, city and notes. Keep the current category when it already fits.`;
  const schema = {
    type: "OBJECT",
    properties: {
      places: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: { n: { type: "INTEGER" }, category: { type: "STRING", enum: Object.keys(CATEGORIES) } },
          required: ["n", "category"],
        },
      },
    },
    required: ["places"],
  };
  const changes: RecatChange[] = [];
  for (let start = 0; start < places.length; start += 80) {
    const chunk = places.slice(start, start + 80);
    const text = chunk.map((p, i) =>
      `${i + 1}. ${p.name}${p.city ? `, ${p.city}` : ""} [current: ${p.category}]` +
      [p.description, p.info].filter(Boolean).map((x) => ` — ${String(x).slice(0, 200)}`).join("")
    ).join("\n");
    const out = await gemini(system, text, schema);
    for (const r of out?.places ?? []) {
      const p = chunk[Number(r?.n) - 1];
      const to = normCategory(r?.category);
      if (p && to !== p.category) changes.push({ id: p.id, name: p.name, from: p.category, to });
    }
  }
  return changes;
}
