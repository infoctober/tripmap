import { CATEGORIES, distanceM, env, normCategory, optEnv, type Photo, type PlaceDraft } from "./common.ts";

const UA_BROWSER =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
const MAX_SOURCE_CHARS = 30_000;
const MAX_TOTAL_CHARS = 80_000;

export function findUrls(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s<>"'«»]+/g) ?? [];
  return [...new Set(found.map((u) => u.replace(/[.,;:!?)\]]+$/, "")))].slice(0, 5);
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", laquo: "«", raquo: "»",
  ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "„",
  auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß", eacute: "é",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

export interface PageImage {
  url: string;
  alt: string;
}
export interface PageLink {
  url: string;
  text: string;
}
export interface ParsedPage {
  text: string;
  images: PageImage[];
  links: PageLink[];
  ogImage: string | null;
}

const MAX_IMAGES = 60;
const MAX_LINKS = 150;

function attr(tag: string, name: string): string | null {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"));
  return m ? decodeEntities(m[2] ?? m[3] ?? "") : null;
}

function absolute(url: string | null, base?: string): string | null {
  if (!url) return null;
  try {
    const u = new URL(url.trim(), base);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

const JUNK_IMAGE = /(logo|icon|avatar|gravatar|sprite|emoji|badge|pixel|spacer|placeholder|blank)\b|\.svg(\?|$)/i;

/**
 * Разбирает HTML: читаемый текст, где на месте картинок и ссылок стоят метки [IMG n: подпись] и [LINK n],
 * плюс списки самих картинок и ссылок. По меткам модель понимает, какое фото и какая подстраница относятся к месту.
 */
export function parsePage(html: string, baseUrl?: string): ParsedPage {
  const parts: string[] = [];
  const images: PageImage[] = [];
  const links: PageLink[] = [];
  let ogImage: string | null = null;

  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  if (title) parts.push(`TITLE: ${decodeEntities(title).trim()}`);

  for (const m of html.matchAll(/<meta\s[^>]*>/gi)) {
    const tag = m[0];
    const key = tag.match(/(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase();
    const content = tag.match(/content\s*=\s*["']([^"']*)["']/i)?.[1];
    if (key && content && /^(og:title|og:description|description|twitter:description|og:site_name)$/.test(key)) {
      parts.push(`${key.toUpperCase()}: ${decodeEntities(content)}`);
    }
    if (key && content && /^(og:image|og:image:secure_url|twitter:image)$/.test(key) && !ogImage) {
      ogImage = absolute(decodeEntities(content), baseUrl);
    }
  }

  // JSON-LD часто содержит название, адрес и координаты заведения.
  for (const m of html.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const json = m[1].trim();
    if (json) parts.push(`JSON-LD: ${json.slice(0, 4000)}`);
  }

  let body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(head|script|style|noscript|svg|template|iframe|header|footer|nav)[\s\S]*?<\/\1>/gi, " ");

  // Картинки → метки с подписью (alt). Подписи под фото (figcaption) остаются текстом рядом.
  body = body.replace(/<img\s[^>]*>/gi, (tag) => {
    if (images.length >= MAX_IMAGES) return " ";
    const srcset = attr(tag, "srcset") ?? attr(tag, "data-srcset");
    const fromSet = srcset?.split(",").map((x) => x.trim().split(/\s+/)[0]).filter(Boolean).pop() ?? null;
    const url = absolute(attr(tag, "data-src") ?? attr(tag, "data-lazy-src") ?? attr(tag, "src") ?? fromSet, baseUrl);
    const width = Number(attr(tag, "width") ?? 0);
    if (!url || url.startsWith("data:") || JUNK_IMAGE.test(url) || (width > 0 && width < 150)) return " ";
    const alt = (attr(tag, "alt") ?? attr(tag, "title") ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    images.push({ url, alt });
    return ` [IMG ${images.length}${alt ? `: ${alt}` : ""}] `;
  });

  // Ссылки → «текст [LINK n]», чтобы модель могла указать подстраницу места.
  body = body.replace(/<a\s([^>]*)>([\s\S]*?)<\/a>/gi, (_m, attrs: string, inner: string) => {
    const url = absolute(attr(" " + attrs, "href"), baseUrl);
    if (!url || links.length >= MAX_LINKS || (baseUrl && url.split("#")[0] === baseUrl.split("#")[0])) return inner;
    const label = inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (label.length < 2 && !/\[IMG \d+/.test(inner)) return inner;
    links.push({ url, text: decodeEntities(label).slice(0, 120) });
    // Ссылки на карты часто содержат координаты: их адрес показываем модели целиком.
    const mapUrl = /(google\.[a-z.]+\/maps|maps\.google|goo\.gl\/maps|maps\.app\.goo\.gl|openstreetmap\.org|mapy\.cz)/i.test(url) ? ` (map: ${url.slice(0, 200)})` : "";
    return `${inner} [LINK ${links.length}]${mapUrl}`;
  });

  body = body
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/figure|\/figcaption)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = decodeEntities(body)
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  parts.push(text);
  return { text: parts.join("\n").slice(0, MAX_SOURCE_CHARS), images, links, ogImage };
}

/** Только текст страницы (для совместимости). */
export function htmlToText(html: string): string {
  return parsePage(html).text;
}

export interface Source {
  url: string;
  text: string;
  ok: boolean;
  note?: string;
  images?: PageImage[];
  links?: PageLink[];
  ogImage?: string | null;
}

const MAX_BODY_BYTES = 2_000_000;

/** Пускает только публичные http(s)-адреса: без localhost, внутренних сетей и логина в URL. */
export function isPublicHttpUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  if (u.port && !["80", "443"].includes(u.port)) return false;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h.includes(".") && !h.includes(":")) return false;
  if (/(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(h)) return false;
  const v4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return false;
  }
  if (h.includes(":")) return false; // IPv6-адреса в ссылках на места не нужны
  if (/^\d+$/.test(h) || /^0x/i.test(h)) return false; // 2130706433, 0x7f000001
  return true;
}

/** fetch с проверкой каждого редиректа, таймаутом и без чтения больших ответов. */
async function fetchText(url: string, accept = "text/html,application/xhtml+xml"): Promise<Response & { finalUrl: string }> {
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    if (!isPublicHttpUrl(current)) throw new Error("blocked-url");
    const res = await fetch(current, {
      redirect: "manual",
      headers: { "user-agent": UA_BROWSER, accept, "accept-language": "en,de;q=0.8,ru;q=0.6" },
      signal: AbortSignal.timeout(15_000),
    });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel();
      current = new URL(loc, current).toString();
      continue;
    }
    return Object.assign(res, { finalUrl: current });
  }
  throw new Error("too-many-redirects");
}

async function readLimited(res: Response, max = MAX_BODY_BYTES): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < max) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  await reader.cancel().catch(() => {});
  const all = new Uint8Array(Math.min(size, max));
  let off = 0;
  for (const c of chunks) {
    const part = c.subarray(0, Math.min(c.length, all.length - off));
    all.set(part, off);
    off += part.length;
    if (off >= all.length) break;
  }
  return new TextDecoder().decode(all);
}

/** Загружает ссылку и возвращает текст для LLM. */
export async function fetchSource(url: string): Promise<Source> {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");

    // TikTok: страница почти пустая, но oEmbed отдаёт подпись к ролику.
    if (/(^|\.)tiktok\.com$/.test(host)) {
      const page = await fetchText(url);
      const finalUrl = page.finalUrl;
      await page.body?.cancel();
      const o = await fetchText(`https://www.tiktok.com/oembed?url=${encodeURIComponent(finalUrl)}`, "application/json");
      if (o.ok) {
        const j = JSON.parse(await readLimited(o, 200_000));
        const text = [`TikTok от @${j.author_name ?? "?"}`, `Подпись: ${j.title ?? ""}`].join("\n");
        return { url, text, ok: Boolean(j.title), note: "из ролика взята только подпись" };
      }
      return { url, text: "", ok: false, note: "TikTok не отдал подпись" };
    }

    if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) {
      const o = await fetchText(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, "application/json");
      if (o.ok) {
        const j = JSON.parse(await readLimited(o, 200_000));
        return { url, text: `YouTube: ${j.title ?? ""} (${j.author_name ?? ""})`, ok: true, note: "из видео взято только название" };
      }
    }

    const res = await fetchText(url);
    const type = res.headers.get("content-type") ?? "";
    if (!res.ok) {
      await res.body?.cancel();
      return { url, text: "", ok: false, note: `сайт ответил ${res.status}` };
    }
    if (/^image\/(jpeg|png|webp|gif|avif)/i.test(type) && res.finalUrl.startsWith("https://")) {
      // Ссылка прямо на картинку: это фото, которое прислали к месту.
      await res.body?.cancel();
      return { url, text: "[IMG 1: picture linked in the user message]", ok: true, images: [{ url: res.finalUrl, alt: "" }], links: [], ogImage: null };
    }
    if (!/html|text\/plain|xml/.test(type)) {
      await res.body?.cancel();
      return { url, text: "", ok: false, note: `не страница (${type.split(";")[0] || "неизвестный тип"})` };
    }
    const html = await readLimited(res);
    const page = /html|xml/.test(type)
      ? parsePage(html, res.finalUrl)
      : { text: html.slice(0, MAX_SOURCE_CHARS), images: [], links: [], ogImage: null };
    const text = page.text;
    const thin = text.replace(/\s+/g, " ").length < 200;
    return {
      url,
      text,
      images: page.images,
      links: page.links,
      ogImage: page.ogImage,
      ok: !thin,
      note: thin ? "страница почти пустая (возможно, закрыта для роботов)" : undefined,
    };
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === "blocked-url") return { url, text: "", ok: false, note: "такие адреса не открываю" };
    return { url, text: "", ok: false, note: `не открылась (${(e as Error).name})` };
  }
}

const SYSTEM_PROMPT = `You extract concrete places to visit from travel content for a shared trip map.
Return only specific, findable places: venues, Christmas markets, cafés, restaurants, bars, shops, museums, sights, viewpoints, streets or squares worth visiting.
Do NOT return whole cities, regions or countries as places. Do not invent places that the content does not mention.
For each place:
- name: as it appears on maps, in the local/original form (e.g. "Café Sperl", "Christkindlmarkt am Rathausplatz").
- city and country: where it is. Use the trip hint to resolve ambiguity when the content does not say.
- address: only if the content gives it, else empty string.
- geo_query: a short query a map geocoder (OpenStreetMap) will find, pointing at the exact spot: the street address if known,
  otherwise the square, park, street or building where the place is, plus city and country.
  Examples: "Christkindlmarkt am Rathausplatz" → "Rathausplatz, Wien, Austria"; "Kunstadventmarkt vor der Karlskirche" →
  "Karlskirche, Wien, Austria"; "Café Sperl" → "Gumpendorfer Straße 11, Wien, Austria" if you are sure of the address,
  else "Café Sperl, Wien, Austria".
- category: exactly one of:
${Object.entries(CATEGORIES).map(([k, c]) => `  ${k}: ${c.hint}`).join("\n")}
  Pick the most specific one: a brutalist church is architecture, a ceramics shop is souvenirs, a café is coffee.
- description: one short sentence in Russian on why it is worth going or what to try, based only on the content. Empty string if nothing useful.
- lat, lon: only if the content gives exact coordinates for this place (a file with coordinates, JSON-LD geo); otherwise 0.
- hours: opening hours, or for markets and events the dates of this season, if the user message or content states them (e.g. "до 21:00", "15.11–23.12, 10:00–21:00"). Empty if not stated.
Include only places the content recommends or presents as worth visiting. Skip places it advises against
(e.g. "skip the New York Cafe, go to Párisi Udvar instead" → only Párisi Udvar) and places mentioned only as background.
Content may include screenshots (social media posts, stories, guides). Read all visible text in them: captions, overlays,
location pins (📍), addresses, signs. Use the image itself only to read names that are visible or to identify a clearly
recognizable landmark; never guess a venue from the look of an interior. If a screenshot shows no identifiable place, skip it.
Ignore app interface text (buttons, "Add comment", like counts, usernames of posters).
Pages are shown as text where pictures are marked [IMG s:n: alt text] (a caption may follow) and links as "text [LINK s:n]".
- photo_ids: up to 3 picture ids ("s:n") that clearly show this place, judged by alt text, caption or the heading they sit under. Empty if unsure.
- detail_link: the id ("s:n") of a link to this place's own page on the same site (a review, an object page, "read more"). Not booking, maps or social media links. Empty if none.
If the content is a single venue's own website, return that venue.
The TRIP HINT only helps to tell which city a place is in. Never take places from the TRIP HINT or from your own knowledge:
every place must be named in the user message, a screenshot or the content. If they name none, return an empty list.
If nothing qualifies, return an empty list.`;

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    places: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          city: { type: "STRING" },
          country: { type: "STRING" },
          address: { type: "STRING" },
          geo_query: { type: "STRING" },
          photo_ids: { type: "ARRAY", items: { type: "STRING" } },
          detail_link: { type: "STRING" },
          hours: { type: "STRING" },
          lat: { type: "NUMBER" },
          lon: { type: "NUMBER" },
          category: { type: "STRING", enum: Object.keys(CATEGORIES) },
          description: { type: "STRING" },
        },
        required: ["name", "city", "category"],
      },
    },
  },
  required: ["places"],
};

function coords(lat: unknown, lon: unknown): { lat?: number; lon?: number } {
  const a = Number(lat), b = Number(lon);
  return Number.isFinite(a) && Number.isFinite(b) && (a !== 0 || b !== 0) && Math.abs(a) <= 90 && Math.abs(b) <= 180 ? { lat: a, lon: b } : {};
}

export function parsePlacesJson(raw: string): PlaceDraft[] {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  let parsed: any;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (!m) return [];
    parsed = JSON.parse(m[0]);
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.places;
  if (!Array.isArray(list)) return [];
  const clean = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 500) : null);
  return list
    .filter((p) => p && typeof p.name === "string" && p.name.trim())
    .slice(0, 40)
    .map((p) => ({
      name: p.name.trim().slice(0, 200),
      city: clean(p.city),
      country: clean(p.country),
      address: clean(p.address),
      geo_query: clean(p.geo_query),
      photo_ids: Array.isArray(p.photo_ids) ? p.photo_ids.filter((x: unknown) => typeof x === "string").slice(0, 3) : [],
      detail_link: clean(p.detail_link),
      hours: clean(p.hours),
      ...coords(p.lat, p.lon),
      category: normCategory(p.category),
      description: clean(p.description),
    }));
}

export interface ImageInput {
  mimeType: string;
  data: string; // base64
}

/** Просит LLM вытащить места из текста сообщения, загруженных страниц и скриншотов. */
export async function extractPlaces(messageText: string, sources: Source[], images: ImageInput[] = []): Promise<PlaceDraft[]> {
  const hint = optEnv("TRIP_HINT") ?? "";
  let budget = MAX_TOTAL_CHARS;
  const blocks: string[] = [];
  if (hint) blocks.push(`TRIP HINT: ${hint}`);
  blocks.push(`USER MESSAGE:\n${messageText.slice(0, 4000) || "(no text)"}`);
  if (images.length) blocks.push(`ATTACHED SCREENSHOTS: ${images.length}`);
  sources.forEach((s, si) => {
    if (!s.text || budget <= 0) return;
    const tagged = tagMarkers(s.text, si + 1);
    const t = tagged.slice(0, Math.max(0, budget));
    budget -= t.length;
    blocks.push(`CONTENT FROM ${s.url}:\n${t}`);
  });

  const model = optEnv("GEMINI_MODEL") ?? "gemini-3.5-flash";
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env("GEMINI_API_KEY") },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{
          role: "user",
          parts: [
            ...images.slice(0, 10).map((im) => ({ inlineData: { mimeType: im.mimeType, data: im.data } })),
            { text: blocks.join("\n\n---\n\n") },
          ],
        }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
        },
      }),
      signal: AbortSignal.timeout(90_000),
    },
  );
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Gemini ${res.status}: ${err.slice(0, 300)}`);
  }
  const json = await res.json();
  const text = (json.candidates?.[0]?.content?.parts ?? [])
    .map((p: { text?: string }) => p.text ?? "")
    .join("");
  return parsePlacesJson(text).map((p) => resolveAssets(p, sources));
}

/** Метки [IMG n] и [LINK n] получают номер источника: [IMG 2:5]. */
export function tagMarkers(text: string, sourceNo: number | string): string {
  return text.replace(/\[(IMG|LINK) (\d+)/g, (_m, kind, n) => `[${kind} ${sourceNo}:${n}`);
}

/** Превращает id картинок и подстраницы из ответа модели в настоящие адреса. */
export function resolveAssets(p: PlaceDraft, sources: Source[]): PlaceDraft {
  const pick = <T>(id: string | null | undefined, list: (s: Source) => T[] | undefined): T | null => {
    const m = String(id ?? "").match(/^(\d+):(\d+)$/);
    if (!m) return null;
    return list(sources[Number(m[1]) - 1] ?? ({} as Source))?.[Number(m[2]) - 1] ?? null;
  };
  const photos: Photo[] = [];
  for (const id of p.photo_ids ?? []) {
    const img = pick(id, (s) => s.images);
    if (img && img.url.startsWith("https://") && !photos.some((x) => x.url === img.url)) {
      photos.push({ url: img.url, caption: img.alt || null, credit_url: null });
    }
  }
  const link = pick(p.detail_link, (s) => s.links);
  const { photo_ids: _i, detail_link: _l, ...rest } = p;
  return { ...rest, photos, info_url: link?.url ?? null };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Point = { lat: number; lon: number };

/** Что отвечали геокодеры: для диагностики в /fix. */
const geoStats: Record<string, Record<string, number>> = {};
function note(service: string, outcome: string) {
  const s = (geoStats[service] ??= {});
  s[outcome] = (s[outcome] ?? 0) + 1;
}
export function geoReport(): string {
  return Object.entries(geoStats)
    .map(([svc, o]) => `${svc}: ${Object.entries(o).map(([k, n]) => `${k}×${n}`).join(", ")}`)
    .join("; ");
}
export function resetGeoStats() {
  for (const k of Object.keys(geoStats)) delete geoStats[k];
}

function contactUA(): string {
  const contact = optEnv("CONTACT_EMAIL");
  return `trip-map-telegram-bot/1.1${contact ? ` (${contact})` : ""}`;
}

/** Photon (komoot): бесплатный геокодер по данным OpenStreetMap, хорошо ищет по неточным названиям. */
async function photon(q: string, near?: Point): Promise<Point | null> {
  const bias = near ? `&lat=${near.lat}&lon=${near.lon}` : "";
  const res = await fetch(`https://photon.komoot.io/api/?limit=1&q=${encodeURIComponent(q)}${bias}`, {
    headers: { "user-agent": contactUA() },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    console.error("photon", res.status, q);
    note("photon", `HTTP ${res.status}`);
    await res.body?.cancel();
    return null;
  }
  const c = (await res.json()).features?.[0]?.geometry?.coordinates;
  note("photon", Array.isArray(c) ? "найдено" : "пусто");
  return Array.isArray(c) ? { lon: Number(c[0]), lat: Number(c[1]) } : null;
}

let lastNominatim = 0;
let nominatimDown = false; // если Nominatim нас отверг, не тратим на него время до конца запроса

let nominatimQueue: Promise<unknown> = Promise.resolve();

/** Запросы к Nominatim идут строго по одному и не чаще раза в секунду (его правило). */
function nominatim(q: string): Promise<Point | null> {
  const run = nominatimQueue.then(() => nominatimNow(q));
  nominatimQueue = run.catch(() => null);
  return run;
}

async function nominatimNow(q: string): Promise<Point | null> {
  if (nominatimDown) return null;
  const wait = lastNominatim + 1100 - Date.now();
  if (wait > 0) await sleep(wait);
  lastNominatim = Date.now();
  const contact = optEnv("CONTACT_EMAIL");
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(q)}` +
    (contact ? `&email=${encodeURIComponent(contact)}` : "");
  const res = await fetch(url, {
    headers: { "user-agent": contactUA(), "accept-language": "en" },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    console.error("nominatim", res.status, q);
    note("nominatim", `HTTP ${res.status}`);
    if (res.status === 403 || res.status === 429) nominatimDown = true;
    await res.body?.cancel();
    return null;
  }
  const arr = await res.json();
  note("nominatim", Array.isArray(arr) && arr.length ? "найдено" : "пусто");
  if (!Array.isArray(arr) || !arr.length) return null;
  return { lat: Number(arr[0].lat), lon: Number(arr[0].lon) };
}

async function googlePlaces(q: string, key: string): Promise<(Point & { address?: string }) | null> {
  const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": key,
      "x-goog-fieldmask": "places.location,places.formattedAddress",
    },
    body: JSON.stringify({ textQuery: q, pageSize: 1 }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    console.error("google places", res.status, q);
    note("google", `HTTP ${res.status}`);
    await res.body?.cancel();
    return null;
  }
  const p = (await res.json()).places?.[0];
  if (!p?.location) return null;
  return { lat: p.location.latitude, lon: p.location.longitude, address: p.formattedAddress };
}

async function safe<T>(f: () => Promise<T | null>, service = "geocoder"): Promise<T | null> {
  try {
    return await f();
  } catch (e) {
    console.error(service, "error", (e as Error).name, (e as Error).message);
    note(service, `ошибка ${(e as Error).name}`);
    return null;
  }
}

const cityCache = new Map<string, Point | null>();

/** Центр города: для подсказки геокодеру и чтобы отбросить точки в другой стране. */
async function cityCenter(city: string | null | undefined, country: string | null | undefined): Promise<Point | null> {
  if (!city) return null;
  const key = `${city}|${country ?? ""}`.toLowerCase();
  if (!cityCache.has(key)) {
    const q = [city, country].filter(Boolean).join(", ");
    cityCache.set(key, (await safe(() => photon(q), "photon")) ?? (await safe(() => nominatim(q), "nominatim")));
  }
  return cityCache.get(key) ?? null;
}

const MARKET_WORDS =
  /^(k\s*&\s*k\s+)?(christkindl?markt|weihnachtsmarkt|weihnachtsdorf|weihnachtszauber|adventmarkt|kunstadventmarkt|adventdorf|wintermarkt|vánoční trhy|vianočné trhy|karácsonyi vásár|adventi vásár|jarmark bożonarodzeniowy)\s+/i;
const PREPOSITIONS = /^(am|an der|auf dem|auf der|im|in der|vor der|vor dem|beim|bei der|na|pri|v|vo|a|az)\s+/i;

/** «Weihnachtsmarkt am Spittelberg» → «Spittelberg»: где стоит ярмарка. */
export function locationFromName(name: string): string | null {
  const rest = name.replace(MARKET_WORDS, "");
  if (rest === name) return null;
  const loc = rest.replace(PREPOSITIONS, "").trim();
  return loc.length >= 3 ? loc : null;
}

/** Можно ли искать точки на сервере. Бесплатные геокодеры не пускают запросы из облака, поэтому по умолчанию только Google. */
export function serverGeocodingEnabled(): boolean {
  return Boolean(optEnv("GOOGLE_MAPS_API_KEY")) || optEnv("SERVER_FREE_GEOCODERS") === "1";
}

/** Ищет координаты: Google Places (если есть ключ); Photon и Nominatim только при SERVER_FREE_GEOCODERS=1.
 * Без этого точки ищет карта на телефоне. Отбрасывает точки дальше 60 км от города. */
export async function geocode(p: PlaceDraft): Promise<PlaceDraft> {
  if (p.lat != null && p.lon != null) return p; // координаты уже есть (со страницы места или из Википедии)
  if (!serverGeocodingEnabled()) return { ...p, lat: null, lon: null };
  const where = [p.city, p.country].filter(Boolean).join(", ");
  const freeAllowed = optEnv("SERVER_FREE_GEOCODERS") === "1";
  const center = freeAllowed ? await cityCenter(p.city, p.country) : null;
  const plausible = (pt: Point | null) =>
    pt && Number.isFinite(pt.lat) && Number.isFinite(pt.lon) && (!center || distanceM(pt.lat, pt.lon, center.lat, center.lon) < 60_000)
      ? pt
      : null;

  const googleKey = optEnv("GOOGLE_MAPS_API_KEY");
  if (googleKey) {
    const g = await safe(() => googlePlaces([p.name, p.address, where].filter(Boolean).join(", "), googleKey));
    if (plausible(g)) return { ...p, lat: g!.lat, lon: g!.lon, address: p.address ?? g!.address ?? null };
  }

  if (!freeAllowed) return { ...p, lat: null, lon: null };

  const loc = locationFromName(p.name);
  const queries = [
    p.geo_query,
    p.address ? [p.address, p.city].filter(Boolean).join(", ") : null,
    [p.name, where].filter(Boolean).join(", "),
    loc ? [loc, where].filter(Boolean).join(", ") : null,
  ].filter((q, i, a): q is string => Boolean(q) && a.indexOf(q) === i);

  for (const q of queries) {
    const raw = await safe(() => photon(q, center ?? undefined), "photon");
    const pt = plausible(raw);
    if (raw && !pt) note("photon", "далеко от города");
    if (pt) return { ...p, ...pt };
  }
  for (const q of queries.slice(0, 2)) {
    const raw = await safe(() => nominatim(q), "nominatim");
    const pt = plausible(raw);
    if (raw && !pt) note("nominatim", "далеко от города");
    if (pt) return { ...p, ...pt };
  }
  return { ...p, lat: null, lon: null };
}

/** Выполняет f для всех элементов, не больше limit одновременно, сохраняя порядок. */
export async function mapLimit<T, R>(items: T[], limit: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await f(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
