-- Подробности о месте: фото (ссылки на картинки со страниц-источников и Википедии), часы, сводка и своя страница.
alter table places add column if not exists photos jsonb not null default '[]'::jsonb;
alter table places add column if not exists hours text;
alter table places add column if not exists info text;
alter table places add column if not exists info_url text;
