-- Части альбома (несколько скриншотов одним сообщением), пока бот ждёт все фото.
create table if not exists album_parts (
  id              bigint generated always as identity primary key,
  media_group_id  text not null,
  chat_id         bigint not null,
  message_id      bigint not null,
  file_id         text not null,
  mime            text not null default 'image/jpeg',
  caption         text,
  created_at      timestamptz not null default now()
);

create index if not exists album_parts_group_idx on album_parts (media_group_id, chat_id);

alter table album_parts enable row level security;
