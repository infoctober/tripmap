-- Подсказка для поиска точки («Rathausplatz, Wien, Austria»): карта использует её, когда ищет координаты с телефона.
alter table places add column if not exists geo_query text;
