-- IndustryBridge · Event Scout: looks on the web for competitions that students can join and puts them in the admin's review
-- queue. Safe to run again. Needs 20261211000400_hall_library_logs and 20261212000100_rls. Only adds: no existing table,
-- policy or function changes.
--
--   scout_events()         an admin asks for it → job events.scout; one at a time, three a day in all (the daily run counts too)
--   queue_event_scout()    server only: the same, for the daily run
--   scrape_runs            one row per run: when, how many pages, how many new competitions, what went wrong
--
-- A find is a row in programs with review_status 'pending'. program_visible() shows such a row to admins only, until one of
-- them presses Publish.

create or replace function public.queue_event_scout() returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('event_scout'));   -- two admins at the same moment
  -- a run that a crash left open does not block the next one for ever
  update public.scrape_runs set finished_at = now(), error = coalesce(error, 'It stopped half way.') where finished_at is null and started_at < now() - interval '1 hour';
  select id into v_id from public.scrape_runs where finished_at is null order by started_at desc limit 1;
  if v_id is not null then return v_id; end if;
  if (select count(*) from public.scrape_runs where started_at > now() - interval '24 hours') >= 3 then
    raise exception 'Event Scout looked three times today. Try again tomorrow.' using errcode = 'P0001';
  end if;
  insert into public.scrape_runs default values returning id into v_id;
  insert into public.jobs (kind, payload) values ('events.scout', jsonb_build_object('run_id', v_id));
  return v_id;
end $$;

create or replace function public.scout_events() returns uuid
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Only an admin can start Event Scout.' using errcode = 'P0001'; end if;
  return public.queue_event_scout();
end $$;

revoke all on function public.queue_event_scout(), public.scout_events() from public, anon, authenticated;
grant execute on function public.scout_events() to authenticated;
grant execute on function public.queue_event_scout() to service_role;

-- Every day at 7:00 in Malaysia (skipped where pg_cron is missing). The jobs worker picks the job up like any other.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $sql$ select cron.unschedule(jobid) from cron.job where jobname = 'event-scout' $sql$;
    execute $sql$ select cron.schedule('event-scout', '0 23 * * *', 'select public.queue_event_scout()') $sql$;
  end if;
end $$;

notify pgrst, 'reload schema';
