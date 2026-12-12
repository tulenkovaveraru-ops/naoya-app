-- Keep the existing HTTP command and credentials. Only the DB scheduler can read them.
create schema if not exists naoya_jobs;
revoke all on schema naoya_jobs from public, anon, authenticated;

create table if not exists naoya_jobs.initiative_clock (
  job_id bigint primary key,
  dispatch_sql text not null,
  next_attempt_at timestamptz not null
);
revoke all on table naoya_jobs.initiative_clock from public, anon, authenticated;

create or replace function naoya_jobs.run_initiative(p_job_id bigint)
returns void
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  current_time_at timestamptz := clock_timestamp();
  snapshot jsonb;
  last_message timestamptz;
  activity_at timestamptz;
  next_delay interval;
  saved_command text;
begin
  select dispatch_sql into saved_command
  from naoya_jobs.initiative_clock
  where job_id = p_job_id and next_attempt_at <= current_time_at
  for update skip locked;
  if not found then return; end if;

  select data into snapshot from public.naoya_digest where id = 'main';
  if snapshot is null or snapshot->>'proactive' = 'false' then
    update naoya_jobs.initiative_clock set next_attempt_at = current_time_at + interval '30 minutes'
      where job_id = p_job_id;
    return;
  end if;

  if coalesce(snapshot->>'lastUserTs', '') ~ '^[0-9]{1,14}$' then
    activity_at := to_timestamp((snapshot->>'lastUserTs')::double precision / 1000);
  end if;
  if activity_at > current_time_at - interval '45 minutes' then
    update naoya_jobs.initiative_clock
       set next_attempt_at = activity_at + interval '45 minutes' + make_interval(mins => 12 + floor(random() * 58)::int)
     where job_id = p_job_id;
    return;
  end if;

  select max(created_at) into last_message from public.naoya_inbox where kind = 'ping';
  if last_message > current_time_at - interval '3 hours' then
    update naoya_jobs.initiative_clock
       set next_attempt_at = last_message + interval '3 hours' + make_interval(mins => 8 + floor(random() * 115)::int)
     where job_id = p_job_id;
    return;
  end if;

  -- Give her room after an unanswered initiative. An app open is not a chat reply.
  if last_message > current_time_at - interval '12 hours'
     and coalesce(snapshot->>'lastUserMessageTs', '') ~ '^[0-9]{1,14}$'
     and to_timestamp((snapshot->>'lastUserMessageTs')::double precision / 1000) < last_message then
    update naoya_jobs.initiative_clock
       set next_attempt_at = last_message + interval '12 hours' + make_interval(mins => floor(random() * 120)::int)
     where job_id = p_job_id;
    return;
  end if;

  next_delay := make_interval(mins => 185 + floor(random() * 265)::int);
  update naoya_jobs.initiative_clock set next_attempt_at = current_time_at + next_delay
    where job_id = p_job_id;
  execute saved_command;
end
$$;
revoke all on function naoya_jobs.run_initiative(bigint) from public, anon, authenticated;

do $$
declare
  old_job record;
begin
  select jobid, command into old_job from cron.job
    where jobname in ('naoya-rapid-responder', 'naoya-pinger')
      and active and command ~* '^[[:space:]]*select[[:space:]]+net[.]http_post[[:space:]]*[(]';
  if not found then return; end if;
  insert into naoya_jobs.initiative_clock(job_id, dispatch_sql, next_attempt_at)
    values (old_job.jobid, old_job.command, clock_timestamp() + make_interval(mins => 30 + floor(random() * 91)::int))
    on conflict (job_id) do nothing;
  perform cron.alter_job(old_job.jobid, schedule := '* * * * *',
    command := format('select naoya_jobs.run_initiative(%s)', old_job.jobid));
end
$$;
