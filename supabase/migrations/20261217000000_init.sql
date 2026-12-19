-- Общая карта мест для поездки.
-- Доступ к таблицам только у серверных функций (service role):
-- RLS включён и политик нет, поэтому анонимный ключ ничего не прочитает.

create extension if not exists pgcrypto;

create table if not exists places (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  city          text,
  country       text,
  address       text,
  category      text not null default 'other',
  description   text,
  lat           double precision,
  lon           double precision,
  source_url    text,
  status        text not null default 'want' check (status in ('want', 'visited')),
  added_by_id   bigint,
  added_by_name text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index if not exists places_city_idx on places (lower(city));
create index if not exists places_name_idx on places (lower(name));

-- Черновики: то, что бот нашёл в сообщении, до подтверждения.
create table if not exists drafts (
  id          bigint generated always as identity primary key,
  chat_id     bigint not null,
  message_id  bigint,
  user_id     bigint,
  user_name   text,
  source_url  text,
  items       jsonb not null default '[]'::jsonb,
  state       text not null default 'open' check (state in ('open', 'picking', 'done', 'cancelled')),
  created_at  timestamptz not null default now()
);

alter table places enable row level security;
alter table drafts enable row level security;
