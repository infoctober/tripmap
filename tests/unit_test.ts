// Запуск: deno test --allow-env tests/
import { deepStrictEqual as assertEquals, ok as assert } from "node:assert";

Deno.env.set("SUPABASE_URL", "http://localhost:54321");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test");

const { findUrls, htmlToText, parsePlacesJson } = await import("../supabase/functions/_shared/extract.ts");
const { findDuplicate } = await import("../supabase/functions/_shared/common.ts");
const { verifyInitData, signInitData } = await import("../supabase/functions/_shared/telegram_auth.ts");

Deno.test("findUrls cleans trailing punctuation and dedupes", () => {
  const urls = findUrls("Смотри https://example.com/a, и (https://vm.tiktok.com/ZN84B4U8Q/). Ещё https://example.com/a");
  assertEquals(urls, ["https://example.com/a", "https://vm.tiktok.com/ZN84B4U8Q/"]);
});

Deno.test("htmlToText keeps meta and JSON-LD, drops scripts", () => {
  const html = `<html><head><title>Best cafés &amp; markets</title>
    <meta property="og:description" content="Top 5 in Wien">
    <script>var x = "secret";</script>
    <script type="application/ld+json">{"@type":"Restaurant","name":"Café Sperl"}</script>
    <style>.a{}</style></head><body><h1>Café&nbsp;Sperl</h1><p>Gumpendorfer Str. 11</p></body></html>`;
  const t = htmlToText(html);
  assert(t.includes("TITLE: Best cafés & markets"));
  assert(t.includes("OG:DESCRIPTION: Top 5 in Wien"));
  assert(t.includes(`"name":"Café Sperl"`));
  assert(t.includes("Café Sperl\nGumpendorfer Str. 11"));
  assert(!t.includes("secret"));
});

Deno.test("parsePlacesJson normalizes output", () => {
  const raw = '```json\n{"places":[{"name":" Demel ","city":"Wien","category":"coffee","description":""},' +
    '{"name":"X","city":"Budapest","category":"weird"},{"city":"no name"}]}\n```';
  const ps = parsePlacesJson(raw);
  assertEquals(ps.length, 2);
  assertEquals(ps[0], { name: "Demel", city: "Wien", country: null, address: null, geo_query: null, photo_ids: [], detail_link: null, hours: null, category: "coffee", description: null });
  assertEquals(ps[1].category, "other");
});

Deno.test("findDuplicate by name+city and by proximity", () => {
  const existing = [
    { id: "1", name: "Café Sperl", city: "Wien", lat: 48.1977, lon: 16.3605 },
    { id: "2", name: "Christkindlmarkt am Rathausplatz", city: "Wien", lat: 48.2108, lon: 16.3573 },
  ];
  assertEquals(findDuplicate({ name: "cafe sperl", city: "wien", category: "coffee" }, existing)?.id, "1");
  assertEquals(findDuplicate({ name: "Rathausplatz", city: "Vienna", category: "market", lat: 48.2109, lon: 16.3575 }, existing)?.id, "2");
  assertEquals(findDuplicate({ name: "Café Sperl", city: "Budapest", category: "coffee" }, existing), undefined);
});

Deno.test("verifyInitData accepts valid signature and rejects tampering/old data", async () => {
  const token = "123456:TEST-TOKEN";
  const now = 1_800_000_000;
  const fields = { auth_date: String(now - 60), query_id: "AAA", user: JSON.stringify({ id: 42, first_name: "Женя" }) };
  const signed = await signInitData(fields, token);
  assertEquals((await verifyInitData(signed, token, 3600, now))?.id, 42);
  assertEquals(await verifyInitData(signed.replace("42", "43"), token, 3600, now), null);
  assertEquals(await verifyInitData(signed, "other:token", 3600, now), null);
  assertEquals(await verifyInitData(signed, token, 30, now), null);
});

Deno.test("isPublicHttpUrl blocks internal addresses", async () => {
  const { isPublicHttpUrl } = await import("../supabase/functions/_shared/extract.ts");
  for (const u of ["https://www.falstaff.com/at/wien", "https://vm.tiktok.com/ZN84B4U8Q/", "http://example.com:443/x"]) assert(isPublicHttpUrl(u), u);
  for (const u of [
    "http://localhost:8080", "http://127.0.0.1/", "http://169.254.169.254/latest/meta-data", "http://10.0.0.5",
    "http://192.168.1.1", "http://[::1]/", "http://2130706433/", "file:///etc/passwd", "http://user:pw@example.com",
    "http://db.internal/", "http://example.com:5432/", "http://router/",
  ]) assert(!isPublicHttpUrl(u), u);
});

Deno.test("locationFromName strips market words", async () => {
  const { locationFromName } = await import("../supabase/functions/_shared/extract.ts");
  assertEquals(locationFromName("Weihnachtsmarkt am Spittelberg"), "Spittelberg");
  assertEquals(locationFromName("Kunstadventmarkt vor der Karlskirche"), "Karlskirche");
  assertEquals(locationFromName("K&K Weihnachtsmarkt Schloss Belvedere"), "Schloss Belvedere");
  assertEquals(locationFromName("Christkindlmarkt am Rathausplatz"), "Rathausplatz");
  assertEquals(locationFromName("Café Sperl"), null);
});

Deno.test("findDuplicate: Wien = Vienna, близкие написания, разные города", async () => {
  const { findDuplicate } = await import("../supabase/functions/_shared/common.ts");
  const ex = [{ id: "1", name: "Café Sperl", city: "Wien", lat: null, lon: null }, { id: "2", name: "Café Central", city: "Wien", lat: null, lon: null }];
  assertEquals(findDuplicate({ name: "Cafe Sperl", city: "Vienna", category: "coffee" }, ex)?.id, "1");
  assertEquals(findDuplicate({ name: "Café Sperl Wien", city: "Vienna", category: "coffee" }, ex)?.id, "1");
  assertEquals(findDuplicate({ name: "Café Central", city: "Budapest", category: "coffee" }, ex), undefined);
});

Deno.test("mergePatch fills only empty fields and appends photos", async () => {
  const { mergePatch } = await import("../supabase/functions/_shared/common.ts");
  const e = { id: "1", name: "X", city: "Wien", lat: null, lon: null, description: "моё описание", hours: null, photos: [{ url: "https://a/1.jpg" }] };
  const { patch, updates } = mergePatch(e, {
    name: "X", category: "sight", description: "новое", hours: "10–18", lat: 48.2, lon: 16.3,
    photos: [{ url: "https://a/1.jpg" }, { url: "https://a/2.jpg" }],
  });
  assertEquals(updates.sort(), ["hours", "photos", "point"]);
  assertEquals(patch.description, undefined);
  assertEquals((patch.photos as any[]).map((p) => p.url), ["https://a/1.jpg", "https://a/2.jpg"]);
  assertEquals(mergePatch({ ...e, ...patch } as any, { name: "X", category: "sight", hours: "10–18" }).updates, []);
});
