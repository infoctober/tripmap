import { createClient } from "npm:@supabase/supabase-js@2.120.1";

export function env(name: string, fallback?: string): string {
  const v = Deno.env.get(name) ?? fallback;
  if (v === undefined || v === "") throw new Error(`Не задана переменная окружения ${name}`);
  return v;
}

export function optEnv(name: string): string | undefined {
  const v = Deno.env.get(name);
  return v === undefined || v === "" ? undefined : v;
}

export const db = createClient(
  env("SUPABASE_URL"),
  env("SUPABASE_SERVICE_ROLE_KEY"),
  { auth: { persistSession: false } },
);

/** Telegram ID, которым можно пользоваться ботом и картой. Через запятую. */
export function allowedUserIds(): Set<number> {
  return new Set(
    env("ALLOWED_USER_IDS")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0),
  );
}

/** Категории в порядке показа на карте. hint — подсказка модели, что сюда относится. */
export const CATEGORIES: Record<string, { emoji: string; label: string; hint: string }> = {
  market: { emoji: "🎄", label: "Ярмарка", hint: "Christmas markets, other markets, fairs, flea markets as events" },
  architecture: { emoji: "🏢", label: "Архитектура", hint: "buildings worth seeing for their architecture: brutalism, modernism, notable churches, housing estates, bridges" },
  museum: { emoji: "🖼️", label: "Музей", hint: "museums, galleries, exhibitions" },
  sight: { emoji: "🏛️", label: "Посмотреть", hint: "other sights: squares, parks, viewpoints, monuments, streets, palaces as attractions" },
  coffee: { emoji: "☕", label: "Кафе", hint: "cafés, coffee houses, bakeries, pastry and dessert shops" },
  food: { emoji: "🍲", label: "Еда", hint: "restaurants, street food, food halls" },
  bar: { emoji: "🍷", label: "Бар", hint: "bars, pubs, wine bars, cocktail bars" },
  books: { emoji: "📚", label: "Книжные", hint: "bookshops, second-hand books, comics, libraries worth visiting" },
  vintage: { emoji: "🧥", label: "Винтаж", hint: "vintage and second-hand clothing, antiques, thrift stores" },
  souvenirs: { emoji: "🏺", label: "Сувениры", hint: "souvenirs, ceramics and porcelain, local crafts and designers, handmade goods" },
  shop: { emoji: "🛍️", label: "Магазин", hint: "any other shop" },
  other: { emoji: "📍", label: "Другое", hint: "anything else" },
};

export function normCategory(c: unknown): string {
  return typeof c === "string" && c in CATEGORIES ? c : "other";
}

export interface Photo {
  url: string;
  caption?: string | null;
  credit_url?: string | null; // страница, откуда фото (для подписи)
}

export interface PlaceDraft {
  name: string;
  city?: string | null;
  country?: string | null;
  address?: string | null;
  geo_query?: string | null;
  photo_ids?: string[];
  detail_link?: string | null;
  photos?: Photo[];
  info_url?: string | null; // своя страница места (подстраница подборки, статья в Википедии)
  info?: string | null; // подробности со страницы места
  hours?: string | null;
  category: string;
  description?: string | null;
  lat?: number | null;
  lon?: number | null;
  source_url?: string | null;
  selected?: boolean;
  duplicate_of?: string | null;
  updates?: string[]; // что добавится к уже сохранённому месту (для дубликатов)
  from_user?: boolean; // данные из сообщения самого пользователя: заменяют старые
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}

/** Вызов Telegram Bot API. */
export async function tg(method: string, body: Record<string, unknown>): Promise<any> {
  const token = env("TELEGRAM_BOT_TOKEN");
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!json.ok) console.error(`Telegram ${method} failed`, json);
  return json.result;
}

function norm(s: string | null | undefined): string {
  return (s ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Расстояние в метрах. */
export function distanceM(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLon = toRad(bLon - aLon);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export interface ExistingPlace {
  id: string;
  name: string;
  city: string | null;
  lat: number | null;
  lon: number | null;
  address?: string | null;
  description?: string | null;
  hours?: string | null;
  info?: string | null;
  info_url?: string | null;
  photos?: Photo[] | null;
}

/** Одно и то же место в разных языках: Wien = Vienna. */
const CITY_ALIASES: Record<string, string> = {
  vienna: "wien", vienne: "wien", viden: "wien", вена: "wien", wiedeń: "wien", wieden: "wien",
  pressburg: "bratislava", pozsony: "bratislava", братислава: "bratislava",
  budapesta: "budapest", будапешт: "budapest",
  prague: "praha", prag: "praha", прага: "praha", krakow: "krakow", kraków: "krakow", краков: "krakow",
};
export function normCity(c: string | null | undefined): string {
  const n = norm(c);
  return CITY_ALIASES[n] ?? CITY_ALIASES[(c ?? "").trim().toLowerCase()] ?? n;
}

/** Ищет уже сохранённое место: то же название в том же городе или почти та же точка. */
export function findDuplicate(p: PlaceDraft, existing: ExistingPlace[]): ExistingPlace | undefined {
  const n = norm(p.name);
  const c = normCity(p.city);
  return existing.find((e) => {
    const en = norm(e.name);
    const ec = normCity(e.city);
    const sameCity = !c || !ec || ec === c;
    if (en === n && sameCity) return true;
    // «Café Sperl» и «Café Sperl Wien», «Wotrubakirche» и «Wotruba-Kirche»
    const compact = (x: string) => x.replace(/\s+/g, "");
    if (sameCity && n.length >= 6 && en.length >= 6 && (compact(en).includes(compact(n)) || compact(n).includes(compact(en)))) return true;
    if (p.lat != null && p.lon != null && e.lat != null && e.lon != null) {
      const d = distanceM(p.lat, p.lon, e.lat, e.lon);
      if (d < 40) return true;
      if (d < 150 && (en.includes(n) || n.includes(en))) return true;
    }
    return false;
  });
}

const EXISTING_FIELDS = "id,name,city,lat,lon,address,description,hours,info,info_url,photos";

export async function loadExisting(): Promise<ExistingPlace[]> {
  let { data, error } = await db.from("places").select(EXISTING_FIELDS);
  if (error) ({ data, error } = await db.from("places").select("id,name,city,lat,lon")); // старая схема без новых колонок
  if (error) throw error;
  return (data ?? []) as ExistingPlace[];
}

export const UPDATE_LABELS: Record<string, string> = {
  photos: "фото", hours: "часы", info: "подробности", info_url: "ссылку", address: "адрес", description: "описание", point: "точку",
};

/**
 * Что можно добавить к уже сохранённому месту, ничего не затирая: заполняются только пустые поля,
 * новые фото добавляются к старым (не больше 4). Правки, сделанные вручную на карте, не трогаются.
 */
export function mergePatch(
  e: ExistingPlace,
  p: PlaceDraft,
  opts: { fromUser?: boolean } = {},
): { patch: Record<string, unknown>; updates: string[] } {
  const patch: Record<string, unknown> = {};
  const updates: string[] = [];
  // Что пользователь написал сам (часы, адрес, описание), заменяет старое: это его поправка.
  const overridable = new Set(opts.fromUser ? ["address", "description", "hours"] : []);
  for (const k of ["address", "description", "hours", "info", "info_url"] as const) {
    if (p[k] && (!e[k] || (overridable.has(k) && e[k] !== p[k]))) {
      patch[k] = p[k];
      updates.push(k);
    }
  }
  if ((e.lat == null || e.lon == null) && p.lat != null && p.lon != null) {
    patch.lat = p.lat;
    patch.lon = p.lon;
    updates.push("point");
  }
  const old = Array.isArray(e.photos) ? e.photos : [];
  const fresh = (p.photos ?? []).filter((ph) => !old.some((o) => o.url === ph.url));
  if (fresh.length && (old.length < 4 || opts.fromUser)) {
    // Фото, присланное пользователем, ставим первым.
    patch.photos = (opts.fromUser ? [...fresh, ...old] : [...old, ...fresh]).slice(0, 4);
    updates.push("photos");
  }
  return { patch, updates };
}
