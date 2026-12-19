// API для карты (Telegram Mini App). Каждый запрос несёт initData от Telegram, подпись проверяется здесь.
import { allowedUserIds, CATEGORIES, db, env, normCategory } from "../_shared/common.ts";
import { verifyInitData } from "../_shared/telegram_auth.ts";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type",
  "access-control-allow-methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });

const text = (v: unknown, max: number) =>
  typeof v === "string" ? (v.trim() ? v.trim().slice(0, max) : null) : undefined;

function fail(error: unknown) {
  console.error(error); // подробности только в логах, наружу общий текст
  return json({ error: "Ошибка сервера, попробуй ещё раз" }, 500);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const body = await req.json().catch(() => null);
  if (!body) return json({ error: "bad request" }, 400);

  const user = await verifyInitData(body.initData ?? "", env("TELEGRAM_BOT_TOKEN"));
  if (!user) return json({ error: "Открой карту из Telegram-бота" }, 401);
  if (!allowedUserIds().has(user.id)) return json({ error: "Нет доступа" }, 403);

  const id = typeof body.id === "string" && /^[0-9a-f-]{36}$/i.test(body.id) ? body.id : "";
  if (body.action !== "list" && !id) return json({ error: "bad id" }, 400);

  switch (body.action) {
    case "list": {
      const { data, error } = await db.from("places").select("*").order("created_at", { ascending: true });
      if (error) return fail(error);
      return json({ places: data, categories: CATEGORIES, me: user.id });
    }

    case "update": {
      const p = body.patch ?? {};
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      const name = text(p.name, 200);
      if (name) patch.name = name;
      for (const [k, max] of [["city", 100], ["description", 1000], ["address", 300]] as const) {
        const v = text(p[k], max);
        if (v !== undefined) patch[k] = v;
      }
      if (p.category !== undefined) patch.category = normCategory(p.category);
      if (p.status === "want" || p.status === "visited") patch.status = p.status;
      const { data, error } = await db.from("places").update(patch).eq("id", id).select("*").single();
      if (error) return fail(error);
      return json({ place: data });
    }

    case "move": {
      const lat = Number(body.lat), lon = Number(body.lon);
      if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return json({ error: "bad coords" }, 400);
      const { data, error } = await db.from("places")
        .update({ lat, lon, updated_at: new Date().toISOString() }).eq("id", id).select("*").single();
      if (error) return fail(error);
      return json({ place: data });
    }

    case "delete": {
      const { error } = await db.from("places").delete().eq("id", id);
      if (error) return fail(error);
      return json({ ok: true });
    }

    default:
      return json({ error: "unknown action" }, 400);
  }
});
