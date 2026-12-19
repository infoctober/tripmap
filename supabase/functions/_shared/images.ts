// Скриншоты и фото из Telegram: найти файл в сообщении, скачать, собрать альбом в один запрос.
import { db, env, tg } from "./common.ts";
import type { ImageInput } from "./extract.ts";

export interface ImageRef {
  file_id: string;
  mime: string;
}

const MAX_IMAGE_BYTES = 10_000_000;
const ALBUM_WAIT_MS = 2500;

/** Фото (сжатое) или картинка, отправленная файлом. */
export function imageOf(msg: any): ImageRef | null {
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const biggest = msg.photo[msg.photo.length - 1]; // Telegram кладёт размеры по возрастанию
    return { file_id: biggest.file_id, mime: "image/jpeg" };
  }
  const d = msg.document;
  if (d && /^image\/(jpeg|png|webp|heic|heif)$/i.test(d.mime_type ?? "") && (d.file_size ?? 0) <= MAX_IMAGE_BYTES) {
    return { file_id: d.file_id, mime: d.mime_type.toLowerCase() };
  }
  return null;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export async function downloadImage(ref: ImageRef): Promise<ImageInput | null> {
  const file = await tg("getFile", { file_id: ref.file_id });
  if (!file?.file_path || (file.file_size ?? 0) > MAX_IMAGE_BYTES) return null;
  const res = await fetch(`https://api.telegram.org/file/bot${env("TELEGRAM_BOT_TOKEN")}/${file.file_path}`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return null;
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > MAX_IMAGE_BYTES) return null;
  return { mimeType: ref.mime, data: toBase64(buf) };
}

/**
 * Альбом приходит отдельными сообщениями с общим media_group_id.
 * Каждое кладём в таблицу, ждём остальные; обрабатывает альбом только первое сообщение.
 * Возвращает все части для первого сообщения и null для остальных.
 */
export async function collectAlbum(msg: any, ref: ImageRef): Promise<{ refs: ImageRef[]; captions: string[] } | null> {
  const group = String(msg.media_group_id);
  await db.from("album_parts").insert({
    media_group_id: group,
    chat_id: msg.chat.id,
    message_id: msg.message_id,
    file_id: ref.file_id,
    mime: ref.mime,
    caption: msg.caption ?? null,
  });
  await new Promise((r) => setTimeout(r, ALBUM_WAIT_MS));

  const { data } = await db.from("album_parts").select("*")
    .eq("media_group_id", group).eq("chat_id", msg.chat.id).order("message_id", { ascending: true });
  if (!data?.length || data[0].message_id !== msg.message_id) return null;

  await db.from("album_parts").delete().eq("media_group_id", group).eq("chat_id", msg.chat.id);
  await db.from("album_parts").delete().lt("created_at", new Date(Date.now() - 3_600_000).toISOString());
  return {
    refs: data.map((p: any) => ({ file_id: p.file_id, mime: p.mime })),
    captions: data.map((p: any) => p.caption).filter(Boolean),
  };
}
