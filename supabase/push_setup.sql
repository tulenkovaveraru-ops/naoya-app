-- ============================================================
-- Наоя: таблицы для пушей с сервера. Вставь целиком в Supabase -> SQL Editor -> Run.
-- Скрипт безопасно запускать повторно.
-- ============================================================

-- адреса телефонов (для пушей), сводка для сервера, «входящие» сообщения Наои
create table if not exists public.naoya_devices (
  token text primary key,
  device_id text,
  updated_at timestamptz not null default now()
);
create table if not exists public.naoya_digest (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
create table if not exists public.naoya_inbox (
  id uuid primary key default gen_random_uuid(),
  text text not null,
  sticker text,
  kind text not null default 'ping',
  delivered boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists naoya_inbox_undelivered on public.naoya_inbox (delivered, created_at);

-- защита: приложение (anon-ключ) видит только то, что ему нужно
alter table public.naoya_devices enable row level security;
alter table public.naoya_digest  enable row level security;
alter table public.naoya_inbox   enable row level security;

drop policy if exists naoya_digest_anon on public.naoya_digest;
create policy naoya_digest_anon on public.naoya_digest for all to anon using (true) with check (true);

drop policy if exists naoya_inbox_read on public.naoya_inbox;
create policy naoya_inbox_read on public.naoya_inbox for select to anon using (true);

-- приложение регистрирует телефон и помечает сообщения доставленными только через эти две функции
create or replace function public.register_device(p_token text, p_device text)
returns void language sql security definer set search_path = public as $$
  insert into public.naoya_devices (token, device_id, updated_at)
  values (p_token, p_device, now())
  on conflict (token) do update set device_id = excluded.device_id, updated_at = now();
$$;

create or replace function public.mark_inbox_delivered(p_ids uuid[])
returns void language sql security definer set search_path = public as $$
  update public.naoya_inbox set delivered = true where id = any(p_ids);
$$;

revoke all on function public.register_device(text, text) from public;
revoke all on function public.mark_inbox_delivered(uuid[]) from public;
grant execute on function public.register_device(text, text) to anon;
grant execute on function public.mark_inbox_delivered(uuid[]) to anon;

-- права доступа (с 30.10.2026 Supabase не выдаёт их новым таблицам сам, без этого будет ошибка 403 / 42501)
grant select, insert, update, delete on table public.naoya_devices to service_role;
grant select, insert, update, delete on table public.naoya_digest  to service_role, anon;
grant select, insert, update, delete on table public.naoya_inbox   to service_role;
grant select on table public.naoya_inbox to anon;
