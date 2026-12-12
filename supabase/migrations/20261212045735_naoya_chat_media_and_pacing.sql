alter table public.naoya_inbox add column if not exists attachment jsonb;

create or replace function naoya_jobs.run_initiative(p_job_id bigint)
returns void
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  checked_at timestamptz := clock_timestamp();
  snapshot jsonb;
  activity_at timestamptz;
  last_ping timestamptz;
  last_reply timestamptz := '-infinity';
  unanswered integer;
  delay_minutes integer;
  saved_command text;
begin
  select dispatch_sql into saved_command from naoya_jobs.initiative_clock
  where job_id = p_job_id and next_attempt_at <= checked_at for update skip locked;
  if not found then return; end if;

  select data into snapshot from public.naoya_digest where id = 'main';
  if snapshot is null or snapshot->>'proactive' = 'false' then
    update naoya_jobs.initiative_clock set next_attempt_at = checked_at + interval '30 minutes'
      where job_id = p_job_id;
    return;
  end if;

  if coalesce(snapshot->>'lastUserTs', '') ~ '^[0-9]{1,14}$' then
    activity_at := to_timestamp((snapshot->>'lastUserTs')::double precision / 1000);
  end if;
  if activity_at > checked_at - interval '20 minutes' then
    update naoya_jobs.initiative_clock
      set next_attempt_at = activity_at + make_interval(mins => 25 + floor(random() * 37)::int)
      where job_id = p_job_id;
    return;
  end if;

  if coalesce(snapshot->>'lastUserMessageTs', '') ~ '^[0-9]{1,14}$' then
    last_reply := to_timestamp((snapshot->>'lastUserMessageTs')::double precision / 1000);
  end if;
  select max(created_at), count(*) filter (where created_at > last_reply)
    into last_ping, unanswered
    from public.naoya_inbox where kind = 'ping' and created_at > checked_at - interval '24 hours';
  if last_ping > checked_at - interval '20 minutes' then
    update naoya_jobs.initiative_clock
      set next_attempt_at = last_ping + make_interval(mins => 25 + floor(random() * 30)::int)
      where job_id = p_job_id;
    return;
  end if;

  -- Space the opportunities as a conversation goes unanswered, without a daily send ceiling.
  delay_minutes := case when unanswered >= 4 then 100 + floor(random() * 141)::int
                        else 30 + floor(random() * 135)::int end;
  update naoya_jobs.initiative_clock set next_attempt_at = checked_at + make_interval(mins => delay_minutes)
    where job_id = p_job_id;
  execute saved_command;
end
$$;

update naoya_jobs.initiative_clock
set next_attempt_at = least(next_attempt_at, clock_timestamp() + make_interval(mins => 30 + floor(random() * 47)::int))
where next_attempt_at > clock_timestamp() + interval '76 minutes';

notify pgrst, 'reload schema';
