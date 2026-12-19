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

export const CATEGORIES: Record<string, { emoji: string; label: string }> = {
  market: { emoji: "🎄", label: "Ярмарка" },
  food: { emoji: "🍲", label: "Еда" },
  coffee: { emoji: "☕", label: "Кофе и сладкое" },
  bar: { emoji: "🍷", label: "Бар" },
  sight: { emoji: "🏛️", label: "Посмотреть" },
  shop: { emoji: "🛍️", label: "Магазин" },
  other: { emoji: "📍", label: "Другое" },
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
}

/** Ищет уже сохранённое место: то же название в том же городе или почти та же точка. */
export function findDuplicate(p: PlaceDraft, existing: ExistingPlace[]): ExistingPlace | undefined {
  const n = norm(p.name);
  const c = norm(p.city);
  return existing.find((e) => {
    const sameName = norm(e.name) === n;
    if (sameName && (!c || !e.city || norm(e.city) === c)) return true;
    if (p.lat != null && p.lon != null && e.lat != null && e.lon != null) {
      const d = distanceM(p.lat, p.lon, e.lat, e.lon);
      const en = norm(e.name);
      if (d < 40) return true;
      if (d < 150 && (en.includes(n) || n.includes(en))) return true;
    }
    return false;
  });
}

export async function loadExisting(): Promise<ExistingPlace[]> {
  const { data, error } = await db.from("places").select("id,name,city,lat,lon");
  if (error) throw error;
  return data ?? [];
}
