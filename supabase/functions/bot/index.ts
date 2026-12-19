// Webhook Telegram-бота: принимает текст или ссылки, находит места, предлагает добавить их на карту.
import {
  allowedUserIds, CATEGORIES, db, env, escapeHtml, findDuplicate, loadExisting, mergePatch, optEnv, tg, UPDATE_LABELS,
  type PlaceDraft,
} from "../_shared/common.ts";
import {
  extractPlaces, fetchSource, findUrls, geocode, geoReport, mapLimit, resetGeoStats, serverGeocodingEnabled,
  type ImageInput, type Source,
} from "../_shared/extract.ts";
import { collectAlbum, downloadImage, imageOf, type ImageRef } from "../_shared/images.ts";
import { enrichPlaces, reclassify, type RecatChange } from "../_shared/enrich.ts";
import { categorize, docOf, downloadDoc, parseGeoJson, type DocRef } from "../_shared/files.ts";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const HELP = `Кидай сюда что угодно про места:
• текст: «Вена, Café Sperl — штрудель; Demel»
• ссылку на сайт заведения
• ссылку на статью или подборку
• скриншот или несколько сразу (сторис, пост, страница гида)
• TikTok: возьму подпись к ролику, само видео не смотрю

Я найду места и спрошу, какие добавить. Карта открывается кнопкой «Карта» внизу.

/recat — пересмотреть категории мест на карте
/map — открыть карту
/fix — найти точки для мест «без точки»
/id — мой Telegram ID`;

function userName(u: any): string {
  return [u?.first_name, u?.last_name].filter(Boolean).join(" ") || (u?.username ? `@${u.username}` : String(u?.id ?? "?"));
}

function mapButton(chatType: string) {
  const url = optEnv("MINIAPP_URL");
  if (!url) return [];
  // Кнопка web_app работает только в личных чатах; в группе даём ссылку на Mini App, если она задана.
  if (chatType === "private") return [[{ text: "🗺 Открыть карту", web_app: { url } }]];
  const link = optEnv("MINIAPP_LINK");
  return link ? [[{ text: "🗺 Открыть карту", url: link }]] : [];
}

function placeLine(p: PlaceDraft, i: number, withDescription: boolean): string {
  const cat = CATEGORIES[p.category] ?? CATEGORIES.other;
  const flags = [
    p.duplicate_of
      ? (p.updates?.length ? `🔁 уже на карте, добавлю: ${p.updates.map((u) => UPDATE_LABELS[u] ?? u).join(", ")}` : "🔁 уже на карте")
      : "",
    p.lat == null && serverGeocodingEnabled() ? "⚠️ без точки" : "",
    p.photos?.length ? "🖼" : "",
  ].filter(Boolean).join(", ");
  let line = `${i + 1}. ${cat.emoji} <b>${escapeHtml(p.name)}</b>${p.city ? ` · ${escapeHtml(p.city)}` : ""}`;
  if (flags) line += ` — ${flags}`;
  if (withDescription && p.description) line += `\n    <i>${escapeHtml(p.description)}</i>`;
  return line;
}

function draftText(items: PlaceDraft[], header: string): string {
  const withDesc = items.length <= 12;
  const lines: string[] = [header];
  let len = header.length;
  for (let i = 0; i < items.length; i++) {
    const l = placeLine(items[i], i, withDesc);
    if (len + l.length > 3600) {
      lines.push(`…и ещё ${items.length - i}`);
      break;
    }
    lines.push(l);
    len += l.length + 1;
  }
  if (items.some((p) => p.lat == null)) {
    lines.push(serverGeocodingEnabled()
      ? "\n⚠️ Места без точки сохранятся в списке, точку можно поставить на карте."
      : "\n📍 Точки найдёт карта, когда ты её откроешь. Что не найдёт, можно поставить вручную.");
  }
  return lines.join("\n");
}

function mainKeyboard(draftId: number, items: PlaceDraft[]) {
  const n = items.filter((p) => p.selected && !p.duplicate_of).length;
  const u = items.filter((p) => p.selected && p.duplicate_of).length;
  const label = n && u ? `✅ Добавить ${n} и обновить ${u}` : n ? `✅ Добавить ${n === items.length ? "все" : "новые"} (${n})` : `🔄 Обновить (${u})`;
  const first = n + u > 0 ? [{ text: label, callback_data: `a:${draftId}` }] : [];
  return {
    inline_keyboard: [
      [...first, { text: "☑️ Выбрать", callback_data: `p:${draftId}` }],
      [{ text: "✖️ Отмена", callback_data: `c:${draftId}` }],
    ],
  };
}

function pickKeyboard(draftId: number, items: PlaceDraft[]) {
  const rows = items.slice(0, 40).map((p, i) => {
    const label = `${p.selected ? "✅" : "⬜"} ${i + 1}. ${p.duplicate_of ? "🔁 " : ""}${p.name}`.slice(0, 40);
    return [{ text: label, callback_data: `t:${draftId}:${i}` }];
  });
  const n = items.filter((p) => p.selected).length;
  rows.push([
    { text: `💾 Сохранить (${n})`, callback_data: `s:${draftId}` },
    { text: "✖️ Отмена", callback_data: `c:${draftId}` },
  ]);
  return { inline_keyboard: rows };
}

/** Ссылки из текста и из «скрытых» ссылок в форматировании. */
function collectUrls(msg: any, text: string): string[] {
  const urls = findUrls(text);
  for (const e of [...(msg.entities ?? []), ...(msg.caption_entities ?? [])]) {
    if (e.type === "text_link" && e.url) urls.push(e.url);
  }
  return [...new Set(urls)].slice(0, 5);
}

async function processMessage(msg: any, text: string, statusMessageId: number, imageRefs: ImageRef[] = [], doc: DocRef | null = null) {
  const chatId = msg.chat.id;
  const urls = collectUrls(msg, text);
  const [sources, images, docText] = await Promise.all([
    Promise.all(urls.map(fetchSource)),
    Promise.all(imageRefs.slice(0, 10).map((r) => downloadImage(r).catch(() => null))),
    doc ? downloadDoc(doc).catch(() => null) : Promise.resolve(null),
  ]);
  const imgs = images.filter((i): i is ImageInput => i !== null);
  const notes = sources.filter((s) => s.note).map((s) => `• ${escapeHtml(s.url)}: ${s.note}`);
  if (imgs.length < imageRefs.length) notes.push(`• не удалось загрузить картинок: ${imageRefs.length - imgs.length}`);
  if (doc && !docText) notes.push(`• не удалось прочитать файл ${escapeHtml(doc.name)}`);

  // GeoJSON (например, экспорт сохранённых мест Google Maps): точки уже есть, модель только раскладывает по категориям.
  const geo = docText ? parseGeoJson(docText) : null;
  if (geo && geo.total > geo.places.length) notes.push(`• в файле ${geo.total} мест, взяла первые ${geo.places.length}`);
  if (docText && !geo) sources.push({ url: `файл ${doc!.name}`, text: docText.slice(0, 60_000), ok: true, images: [], links: [] });

  let places: PlaceDraft[];
  try {
    places = geo ? await categorize(geo.places) : await extractPlaces(text, sources, imgs);
  } catch (e) {
    console.error(e);
    await tg("editMessageText", {
      chat_id: chatId, message_id: statusMessageId,
      text: "😵 Не получилось разобрать: ошибка распознавания. Попробуй ещё раз чуть позже.",
    });
    return;
  }

  if (!places.length) {
    const tips = imgs.length
      ? "\n\nНа картинке не видно названия. Допиши его текстом, например «Будапешт, Párisi Udvar»."
      : sources.some((s) => !s.ok)
      ? "\n\nСкопируй сюда текст страницы или напиши название и город."
      : "";
    await tg("editMessageText", {
      chat_id: chatId, message_id: statusMessageId, parse_mode: "HTML",
      text: `🤷 Не нашёл конкретных мест.${notes.length ? "\n" + notes.join("\n") : ""}${tips}`,
      disable_web_page_preview: true,
    });
    return;
  }

  await tg("editMessageText", {
    chat_id: chatId, message_id: statusMessageId,
    text: `🔎 Нашёл ${places.length}, собираю фото и подробности…`,
  });
  places = await enrichPlaces(places, sources).catch((e) => {
    console.error("enrich", e);
    return places;
  });

  const existing = await loadExisting();
  const sourceUrl = sources.find((s) => s.url.startsWith("http") && !s.text.startsWith("[IMG 1: picture linked"))?.url ?? null;
  // Сообщение написано самим пользователем (без страниц, только текст, скриншот или ссылка на картинку):
  // его данные заменяют старые у уже сохранённого места.
  const fromUser = !doc && imgs.length === 0 && !sources.some((s) => s.ok && s.text && !s.text.startsWith("[IMG 1: picture linked"));
  const geocoded = await mapLimit(places, 4, geocode);
  const items: PlaceDraft[] = geocoded.map((g) => {
    const dup = findDuplicate(g, existing);
    // Дубликат не станет второй точкой: если в новом источнике есть то, чего не хватает, место обновится.
    const updates = dup ? mergePatch(dup, g, { fromUser }).updates : [];
    return { ...g, from_user: fromUser, source_url: sourceUrl, duplicate_of: dup?.id ?? null, updates, selected: !dup || updates.length > 0 };
  });

  // Старые черновики не храним дольше недели.
  await db.from("drafts").delete().lt("created_at", new Date(Date.now() - 7 * 86_400_000).toISOString());

  const { data: draft, error } = await db.from("drafts").insert({
    chat_id: chatId,
    message_id: statusMessageId,
    user_id: msg.from.id,
    user_name: userName(msg.from),
    source_url: sourceUrl,
    items,
  }).select("id").single();
  if (error) throw error;

  const header = `Нашёл ${items.length} ${plural(items.length, "место", "места", "мест")}:`;
  await tg("editMessageText", {
    chat_id: chatId, message_id: statusMessageId, parse_mode: "HTML",
    text: draftText(items, header) + (notes.length ? `\n\n${notes.join("\n")}` : ""),
    reply_markup: mainKeyboard(draft.id, items),
    disable_web_page_preview: true,
  });
}

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

async function saveDraft(draft: any, items: PlaceDraft[], cq: any) {
  const rows = items.filter((p) => p.selected && !p.duplicate_of).map((p) => ({
    name: p.name,
    city: p.city ?? null,
    country: p.country ?? null,
    address: p.address ?? null,
    geo_query: p.geo_query ?? null,
    photos: p.photos ?? [],
    hours: p.hours ?? null,
    info: p.info ?? null,
    info_url: p.info_url ?? null,
    category: p.category,
    description: p.description ?? null,
    lat: p.lat ?? null,
    lon: p.lon ?? null,
    source_url: p.source_url ?? draft.source_url ?? null,
    added_by_id: cq.from.id,
    added_by_name: userName(cq.from),
  }));
  if (rows.length) {
    let { error } = await db.from("places").insert(rows);
    if (error && /geo_query|photos|hours|info/.test(error.message ?? "")) {
      // Миграции с новыми колонками ещё не применены: сохраняем без них.
      ({ error } = await db.from("places").insert(
        rows.map(({ geo_query: _g, photos: _p, hours: _h, info: _i, info_url: _u, ...r }) => r),
      ));
    }
    if (error) throw error;
  }
  // Дубликаты: дописываем недостающее в уже сохранённое место (свежие данные из базы, чтобы не затереть правки).
  let updated = 0;
  const existing = await loadExisting();
  for (const p of items.filter((x) => x.selected && x.duplicate_of)) {
    const e = existing.find((x) => x.id === p.duplicate_of);
    if (!e) continue;
    const { patch } = mergePatch(e, p, { fromUser: Boolean(p.from_user) });
    if (!Object.keys(patch).length) continue;
    const { error } = await db.from("places").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", e.id);
    if (!error) updated++;
    else console.error("merge update", error);
  }
  await db.from("drafts").update({ state: "done", items }).eq("id", draft.id);
  const saved = items.filter((p) => p.selected);
  const head = [rows.length ? `добавлено: ${rows.length}` : "", updated ? `обновлено: ${updated}` : ""].filter(Boolean).join(", ");
  const text = head ? draftText(saved, `✅ На карте ${head}`) : "Ничего не изменилось.";
  await tg("editMessageText", {
    chat_id: draft.chat_id, message_id: cq.message.message_id, parse_mode: "HTML", text,
    reply_markup: { inline_keyboard: mapButton(cq.message.chat.type) },
    disable_web_page_preview: true,
  });
}

function recatText(items: any[], header: string): string {
  const cat = (k: string) => `${CATEGORIES[k]?.emoji ?? "📍"} ${CATEGORIES[k]?.label ?? k}`;
  const lines = [header];
  for (const [i, c] of items.entries()) {
    const l = `${i + 1}. <b>${escapeHtml(c.place_name ?? c.name)}</b>: ${cat(c.from)} → ${cat(c.to)}`;
    if (lines.join("\n").length + l.length > 3800) {
      lines.push(`…и ещё ${items.length - i}`);
      break;
    }
    lines.push(l);
  }
  return lines.join("\n");
}

async function applyRecat(draft: any, items: any[], cq: any) {
  const chosen = items.filter((c) => c.selected);
  let done = 0;
  for (const c of chosen) {
    const { error } = await db.from("places").update({ category: c.to, updated_at: new Date().toISOString() }).eq("id", c.id);
    if (!error) done++;
  }
  await db.from("drafts").update({ state: "done", items }).eq("id", draft.id);
  await tg("editMessageText", {
    chat_id: draft.chat_id, message_id: cq.message.message_id, parse_mode: "HTML",
    text: done ? recatText(chosen, `✅ Категории обновлены: ${done}`) : "Ничего не изменилось.",
    reply_markup: { inline_keyboard: mapButton(cq.message.chat.type) },
  });
}

async function handleCallback(cq: any) {
  const answer = (text?: string) => tg("answerCallbackQuery", { callback_query_id: cq.id, text });
  if (!allowedUserIds().has(cq.from.id)) return answer("Нет доступа");

  const [action, idStr, idxStr] = String(cq.data ?? "").split(":");
  const { data: draft } = await db.from("drafts").select("*").eq("id", Number(idStr)).maybeSingle();
  if (!draft || draft.state === "done" || draft.state === "cancelled") return answer("Уже неактуально");
  const items: PlaceDraft[] = draft.items ?? [];
  const chatId = draft.chat_id;
  const messageId = cq.message.message_id;

  switch (action) {
    case "a": // добавить новые и обновить дубликаты, как предложено
      if (draft.source_url === "recat") await applyRecat(draft, items, cq);
      else await saveDraft(draft, items, cq);
      return answer("Добавлено");
    case "p": // режим выбора
      await db.from("drafts").update({ state: "picking" }).eq("id", draft.id);
      await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: pickKeyboard(draft.id, items) });
      return answer();
    case "t": { // переключить одно место
      const i = Number(idxStr);
      if (items[i]) items[i].selected = !items[i].selected;
      await db.from("drafts").update({ items }).eq("id", draft.id);
      await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: pickKeyboard(draft.id, items) });
      return answer();
    }
    case "s":
      if (draft.source_url === "recat") await applyRecat(draft, items, cq);
      else await saveDraft(draft, items, cq);
      return answer("Сохранено");
    case "c":
      await db.from("drafts").update({ state: "cancelled" }).eq("id", draft.id);
      await tg("editMessageText", { chat_id: chatId, message_id: messageId, text: "Отменено." });
      return answer();
    default:
      return answer();
  }
}

async function handleMessage(msg: any) {
  const chat = msg.chat;
  const text: string = msg.text ?? msg.caption ?? "";
  const isPrivate = chat.type === "private";
  const command = text.startsWith("/") ? text.split(/[\s@]/)[0].toLowerCase() : "";

  if (command === "/id") {
    return tg("sendMessage", { chat_id: chat.id, text: `Твой Telegram ID: ${msg.from.id}` });
  }
  if (!allowedUserIds().has(msg.from?.id)) {
    if (isPrivate) {
      await tg("sendMessage", {
        chat_id: chat.id,
        text: `Это приватный бот. Твой Telegram ID: ${msg.from?.id}\nПопроси владельца добавить его в ALLOWED_USER_IDS.`,
      });
    }
    return;
  }

  if (command === "/start" || command === "/help") {
    const url = optEnv("MINIAPP_URL");
    if (isPrivate && url) {
      await tg("setChatMenuButton", { chat_id: chat.id, menu_button: { type: "web_app", text: "Карта", web_app: { url } } });
    }
    return tg("sendMessage", { chat_id: chat.id, text: HELP, reply_markup: { inline_keyboard: mapButton(chat.type) } });
  }
  if (command === "/fix" && !serverGeocodingEnabled()) {
    return tg("sendMessage", {
      chat_id: chat.id,
      text: "📍 Точки ищет карта: открой её, и она найдёт их для мест «без точки». Что не найдёт, ставится вручную: место → «Поставить точку».",
      reply_markup: { inline_keyboard: mapButton(chat.type) },
    });
  }
  if (command === "/fix") {
    const { data: missing } = await db.from("places").select("id,name,city,country,address,category").is("lat", null);
    if (!missing?.length) return tg("sendMessage", { chat_id: chat.id, text: "Все места уже с точками 👍" });
    const status = await tg("sendMessage", { chat_id: chat.id, text: `🔎 Ищу точки для ${missing.length}…` });
    resetGeoStats();
    const found = await mapLimit(missing, 4, (p: any) => geocode(p));
    let ok = 0;
    for (let i = 0; i < missing.length; i++) {
      const g = found[i];
      if (g.lat == null || g.lon == null) continue;
      await db.from("places").update({ lat: g.lat, lon: g.lon, updated_at: new Date().toISOString() }).eq("id", missing[i].id);
      ok++;
    }
    const left = missing.filter((_: any, i: number) => found[i].lat == null).map((p: any) => `• ${p.name}`);
    return tg("editMessageText", {
      chat_id: chat.id, message_id: status?.message_id,
      text: `📍 Нашёл точки: ${ok} из ${missing.length}.` +
        (left.length ? `\nНе нашёл:\n${left.join("\n")}\nИх можно поставить вручную на карте.` : "") +
        (left.length ? `\n\nОтветы геокодеров: ${geoReport() || "нет запросов"}` : ""),
      reply_markup: { inline_keyboard: mapButton(chat.type) },
    });
  }
  if (command === "/recat") {
    const { data: all, error } = await db.from("places").select("id,name,city,category,description,info");
    if (error || !all?.length) return tg("sendMessage", { chat_id: chat.id, text: all?.length === 0 ? "На карте пока нет мест." : "Не получилось загрузить места." });
    const status = await tg("sendMessage", { chat_id: chat.id, text: `🗂 Пересматриваю категории у ${all.length} мест…` });
    let changes: RecatChange[];
    try {
      changes = await reclassify(all);
    } catch (e) {
      console.error("recat", e);
      return tg("editMessageText", { chat_id: chat.id, message_id: status?.message_id, text: "😵 Не получилось, попробуй ещё раз позже." });
    }
    if (!changes.length) {
      return tg("editMessageText", { chat_id: chat.id, message_id: status?.message_id, text: "👍 Все категории и так подходят." });
    }
    const items = changes.map((c) => ({ ...c, place_name: c.name, name: `${c.name} → ${CATEGORIES[c.to]?.emoji ?? ""}`, selected: true }));
    const { data: draft } = await db.from("drafts").insert({
      chat_id: chat.id, message_id: status?.message_id, user_id: msg.from.id, user_name: userName(msg.from),
      source_url: "recat", items,
    }).select("id").single();
    if (!draft) return tg("editMessageText", { chat_id: chat.id, message_id: status?.message_id, text: "😵 Не получилось сохранить предложение." });
    return tg("editMessageText", {
      chat_id: chat.id, message_id: status?.message_id, parse_mode: "HTML",
      text: recatText(items, `Предлагаю поменять категорию у ${changes.length}:`),
      reply_markup: {
        inline_keyboard: [
          [{ text: `✅ Применить (${changes.length})`, callback_data: `a:${draft.id}` }, { text: "☑️ Выбрать", callback_data: `p:${draft.id}` }],
          [{ text: "✖️ Отмена", callback_data: `c:${draft.id}` }],
        ],
      },
    });
  }
  if (command === "/map") {
    const kb = mapButton(chat.type);
    return tg("sendMessage", {
      chat_id: chat.id,
      text: kb.length ? "Карта:" : "Адрес карты не настроен (MINIAPP_URL).",
      reply_markup: { inline_keyboard: kb },
    });
  }

  if (command && command !== "/add") {
    // Неизвестную команду не отправляем в модель, иначе она может выдумать места.
    if (isPrivate) await tg("sendMessage", { chat_id: chat.id, text: "Не знаю такую команду. /help — что я умею." });
    return;
  }

  const body = command === "/add" ? text.replace(/^\/add(@\S+)?\s*/i, "") : text;
  const image = imageOf(msg);
  const doc = image ? null : docOf(msg);
  // В группе разбираем только ссылки и /add (в том числе подпись /add к фото или файлу), чтобы не трогать обычную переписку.
  if (!isPrivate && command !== "/add" && (image || doc || collectUrls(msg, body).length === 0)) return;
  if (!image && !doc && !body.trim() && collectUrls(msg, body).length === 0) {
    if (isPrivate && msg.document) {
      await tg("sendMessage", { chat_id: chat.id, text: "Из файлов я читаю картинки, JSON/GeoJSON, CSV и текст до 2 МБ." });
    }
    return;
  }

  let imageRefs: ImageRef[] = image ? [image] : [];
  let fullText = body;
  if (image && msg.media_group_id) {
    const album = await collectAlbum(msg, image);
    if (!album) return; // альбом обработает его первое сообщение
    imageRefs = album.refs;
    fullText = album.captions.map((c) => c.replace(/^\/add(@\S+)?\s*/i, "")).join("\n");
  }

  const status = await tg("sendMessage", {
    chat_id: chat.id, text: "🔎 Смотрю…", reply_to_message_id: msg.message_id,
  });
  if (!status) return;
  await processMessage(msg, fullText, status.message_id, imageRefs, doc).catch(async (e) => {
    console.error(e);
    await tg("editMessageText", { chat_id: chat.id, message_id: status.message_id, text: "😵 Что-то сломалось, попробуй ещё раз." });
  });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  if (req.headers.get("x-telegram-bot-api-secret-token") !== env("TELEGRAM_WEBHOOK_SECRET")) {
    return new Response("forbidden", { status: 401 });
  }
  const update = await req.json().catch(() => null);
  if (!update) return new Response("bad request", { status: 400 });

  try {
    if (update.callback_query) {
      await handleCallback(update.callback_query).catch(async (e) => {
        console.error(e);
        await tg("answerCallbackQuery", { callback_query_id: update.callback_query.id, text: "Ошибка, попробуй ещё раз" });
      });
    }
    else if (update.message) {
      // Не ждём распознавания: Telegram получает ответ сразу, работа идёт в фоне.
      const p = handleMessage(update.message);
      if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(p.catch((e) => console.error(e)));
      else await p;
    }
  } catch (e) {
    console.error("update failed", e);
  }
  return new Response("ok");
});
