import { CATEGORIES, normCategory, optEnv, env, type PlaceDraft } from "./common.ts";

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

/** Достаёт из HTML читаемый текст: заголовок, мета-описания, JSON-LD и видимый текст. */
export function htmlToText(html: string): string {
  const parts: string[] = [];
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  if (title) parts.push(`TITLE: ${decodeEntities(title).trim()}`);

  for (const m of html.matchAll(/<meta\s[^>]*>/gi)) {
    const tag = m[0];
    const key = tag.match(/(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase();
    const content = tag.match(/content\s*=\s*["']([^"']*)["']/i)?.[1];
    if (key && content && /^(og:title|og:description|description|twitter:description|og:site_name)$/.test(key)) {
      parts.push(`${key.toUpperCase()}: ${decodeEntities(content)}`);
    }
  }

  // JSON-LD часто содержит название, адрес и координаты заведения.
  for (const m of html.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const json = m[1].trim();
    if (json) parts.push(`JSON-LD: ${json.slice(0, 4000)}`);
  }

  const body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = decodeEntities(body)
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  parts.push(text);
  return parts.join("\n").slice(0, MAX_SOURCE_CHARS);
}

export interface Source {
  url: string;
  text: string;
  ok: boolean;
  note?: string;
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
    if (!/html|text\/plain|xml/.test(type)) {
      await res.body?.cancel();
      return { url, text: "", ok: false, note: `не страница (${type.split(";")[0] || "неизвестный тип"})` };
    }
    const html = await readLimited(res);
    const text = /html|xml/.test(type) ? htmlToText(html) : html.slice(0, MAX_SOURCE_CHARS);
    const thin = text.replace(/\s+/g, " ").length < 200;
    return {
      url,
      text,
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
- category: one of ${Object.keys(CATEGORIES).join(", ")} (market = Christmas or other markets/fairs).
- description: one short sentence in Russian on why it is worth going or what to try, based only on the content. Empty string if nothing useful.
If the content is a single venue's own website, return that venue.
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
          category: { type: "STRING", enum: Object.keys(CATEGORIES) },
          description: { type: "STRING" },
        },
        required: ["name", "city", "category"],
      },
    },
  },
  required: ["places"],
};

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
      category: normCategory(p.category),
      description: clean(p.description),
    }));
}

/** Просит LLM вытащить места из текста сообщения и загруженных страниц. */
export async function extractPlaces(messageText: string, sources: Source[]): Promise<PlaceDraft[]> {
  const hint = optEnv("TRIP_HINT") ?? "";
  let budget = MAX_TOTAL_CHARS;
  const blocks: string[] = [];
  if (hint) blocks.push(`TRIP HINT: ${hint}`);
  blocks.push(`USER MESSAGE:\n${messageText.slice(0, 4000)}`);
  for (const s of sources) {
    if (!s.text) continue;
    const t = s.text.slice(0, Math.max(0, budget));
    budget -= t.length;
    blocks.push(`CONTENT FROM ${s.url}:\n${t}`);
    if (budget <= 0) break;
  }

  const model = optEnv("GEMINI_MODEL") ?? "gemini-3.5-flash";
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env("GEMINI_API_KEY") },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: blocks.join("\n\n---\n\n") }] }],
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
  return parsePlacesJson(text);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let lastNominatim = 0;

async function nominatim(q: string): Promise<{ lat: number; lon: number } | null> {
  const wait = lastNominatim + 1100 - Date.now(); // правило Nominatim: не чаще раза в секунду
  if (wait > 0) await sleep(wait);
  lastNominatim = Date.now();
  const contact = optEnv("CONTACT_EMAIL");
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(q)}` +
    (contact ? `&email=${encodeURIComponent(contact)}` : "");
  const res = await fetch(url, {
    headers: { "user-agent": `trip-map-telegram-bot/1.0${contact ? ` (${contact})` : ""}`, "accept-language": "en" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const arr = await res.json();
  if (!Array.isArray(arr) || !arr.length) return null;
  return { lat: Number(arr[0].lat), lon: Number(arr[0].lon) };
}

async function googlePlaces(q: string, key: string): Promise<{ lat: number; lon: number; address?: string } | null> {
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
  if (!res.ok) return null;
  const p = (await res.json()).places?.[0];
  if (!p?.location) return null;
  return { lat: p.location.latitude, lon: p.location.longitude, address: p.formattedAddress };
}

/** Ищет координаты. Сначала Google Places (если задан ключ), иначе Nominatim. */
export async function geocode(p: PlaceDraft): Promise<PlaceDraft> {
  const where = [p.city, p.country].filter(Boolean).join(", ");
  const googleKey = optEnv("GOOGLE_MAPS_API_KEY");
  try {
    if (googleKey) {
      const g = await googlePlaces([p.name, p.address, where].filter(Boolean).join(", "), googleKey);
      if (g) return { ...p, lat: g.lat, lon: g.lon, address: p.address ?? g.address ?? null };
    }
    const queries = [
      p.address ? [p.address, p.city].filter(Boolean).join(", ") : null,
      [p.name, where].filter(Boolean).join(", "),
      p.city ? `${p.name}, ${p.city}` : null,
    ].filter((q, i, a): q is string => Boolean(q) && a.indexOf(q) === i);
    for (const q of queries) {
      const r = await nominatim(q);
      if (r) return { ...p, ...r };
    }
  } catch (e) {
    console.error("geocode failed", p.name, e);
  }
  return { ...p, lat: null, lon: null };
}
