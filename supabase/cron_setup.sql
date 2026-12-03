-- ============================================================
-- Наоя: расписание. Запускать ПОСЛЕ того, как создана и задеплоена функция naoya-pinger.
-- Замени ТРИ вещи:
--   ВАШ_PROJECT_REF  -> код проекта (Project Settings -> General -> Reference ID)
--   ИМЯ_ФУНКЦИИ      -> настоящее имя твоей функции (Edge Functions -> Details -> Endpoint URL, последняя часть ссылки)
--   ВАШ_СЕКРЕТ       -> тот же текст, что ты записала в секрет PING_SECRET
-- Затем вставь в Supabase -> SQL Editor -> Run.
-- ============================================================
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('naoya-pinger') where exists (select 1 from cron.job where jobname = 'naoya-pinger');

select cron.schedule('naoya-pinger', '*/20 * * * *', $$
  select net.http_post(
    url := 'https://ВАШ_PROJECT_REF.supabase.co/functions/v1/ИМЯ_ФУНКЦИИ',
    headers := '{"Content-Type": "application/json", "x-ping-secret": "ВАШ_СЕКРЕТ"}'::jsonb,
    body := '{}'::jsonb
  );
$$);
