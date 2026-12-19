// Файлы, присланные боту: GeoJSON (например, «Сохранённые места» из Google Takeout), JSON, CSV, текст.
import { CATEGORIES, env, normCategory, tg, type PlaceDraft } from "./common.ts";
import { gemini } from "./enrich.ts";

const MAX_FILE_BYTES = 2_000_000;
const MAX_PLACES = 40;

export interface DocRef {
  file_id: string;
  name: string;
}

export function docOf(msg: any): DocRef | null {
  const d = msg.document;
  if (!d) return null;
  const name = String(d.file_name ?? "file");
  const textual = /^(application\/(json|geo\+json|vnd\.geo\+json|x-ndjson)|text\/)/i.test(d.mime_type ?? "") ||
    /\.(json|geojson|csv|tsv|txt|md)$/i.test(name);
  if (!textual || (d.file_size ?? 0) > MAX_FILE_BYTES) return null;
  return { file_id: d.file_id, name };
}

export async function downloadDoc(ref: DocRef): Promise<string | null> {
  const file = await tg("getFile", { file_id: ref.file_id });
  if (!file?.file_path || (file.file_size ?? 0) > MAX_FILE_BYTES) return null;
  const res = await fetch(`https://api.telegram.org/file/bot${env("TELEGRAM_BOT_TOKEN")}/${file.file_path}`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return null;
  const buf = new Uint8Array(await res.arrayBuffer());
  return buf.length > MAX_FILE_BYTES ? null : new TextDecoder().decode(buf).replace(/^\uFEFF/, "");
}

const str = (v: unknown, max = 300) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/** GeoJSON с точками → места с координатами. null, если это не GeoJSON. */
export function parseGeoJson(text: string): { places: PlaceDraft[]; total: number } | null {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const features: any[] = j?.type === "FeatureCollection" && Array.isArray(j.features) ? j.features
    : j?.type === "Feature" ? [j] : [];
  if (!features.length) return null;
  const places: PlaceDraft[] = [];
  for (const f of features) {
    const c = f?.geometry?.type === "Point" ? f.geometry.coordinates : null;
    const lon = Number(c?.[0]), lat = Number(c?.[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const p = f.properties ?? {};
    const loc = p.location ?? {};
    const name = str(loc.name) ?? str(p.name) ?? str(p.Title) ?? str(p.title);
    if (!name) continue;
    const url = str(p.google_maps_url, 500) ?? str(p.url, 500) ?? str(p.URL, 500);
    places.push({
      name,
      address: str(loc.address) ?? str(p.address),
      country: str(loc.country_code, 10),
      description: str(p.Comment, 500) ?? str(p.description, 500) ?? str(p.note, 500) ?? str(p.Note, 500),
      lat,
      lon,
      category: "other",
      info_url: url?.startsWith("https://") ? url : null,
    });
  }
  return places.length ? { places: places.slice(0, MAX_PLACES), total: places.length } : null;
}

/** Категория, город и короткое описание по-русски для мест, у которых уже есть название и адрес. */
export async function categorize(places: PlaceDraft[]): Promise<PlaceDraft[]> {
  const system = `For each place give: category (one key), city (in the local form, e.g. Wien, Budapest) and description
(one short sentence in Russian based only on the given note; empty if there is no note). Categories:
${Object.entries(CATEGORIES).map(([k, c]) => `${k}: ${c.hint}`).join("\n")}
Pick the most specific one: a brutalist church is architecture, a ceramics shop is souvenirs, a café is coffee.`;
  const schema = {
    type: "OBJECT",
    properties: {
      places: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            n: { type: "INTEGER" },
            category: { type: "STRING", enum: Object.keys(CATEGORIES) },
            city: { type: "STRING" },
            description: { type: "STRING" },
          },
          required: ["n", "category"],
        },
      },
    },
    required: ["places"],
  };
  const text = places.map((p, i) =>
    `${i + 1}. ${p.name}${p.address ? ` — ${p.address}` : ""}${p.description ? ` — note: ${p.description}` : ""}`
  ).join("\n");
  const out = await gemini(system, text, schema);
  return places.map((p, i) => {
    const r = (out?.places ?? []).find((x: any) => Number(x?.n) === i + 1) ?? {};
    return {
      ...p,
      category: normCategory(r.category),
      city: str(r.city, 100) ?? p.city ?? null,
      description: str(r.description, 500) ?? null,
    };
  });
}
