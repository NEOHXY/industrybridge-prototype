-- IndustryBridge · the "Remind me" button by email. The page already writes a row in reminders (remind_on = the day).
-- Safe to run again. Needs 20261224200000_entrances (pg_cron, pg_net, app_settings.functions_url).

-- Takes what is due and marks it as sent in the same step, so that two calls never send twice.
create or replace function public.take_due_reminders(p_limit int default 40)
returns table (id uuid, email text, full_name text, program_id uuid, code text, program text, closes date)
language sql volatile security definer set search_path = public as $$
  with today as (select (now() at time zone 'Asia/Kuala_Lumpur')::date d),
  due as (
    select r.id from public.reminders r join public.programs g on g.id = r.program_id, today t
    where r.sent_at is null and r.remind_on <= t.d and g.status = 'open' and g.review_status = 'approved'
      and coalesce(g.deadline_registration, g.deadline_submission) >= t.d
    order by r.remind_on limit least(greatest(p_limit, 1), 200) for update of r skip locked),
  taken as (update public.reminders r set sent_at = now() from due where r.id = due.id returning r.id, r.user_id, r.program_id)
  select t.id, p.email, p.full_name, g.id, g.code, g.name, coalesce(g.deadline_registration, g.deadline_submission)
  from taken t join public.profiles p on p.id = t.user_id join public.programs g on g.id = t.program_id
$$;
-- A mail that failed goes back in the list.
create or replace function public.release_reminder(p_id uuid) returns void
language sql security definer set search_path = public as $$ update public.reminders set sent_at = null where id = p_id $$;
revoke all on function public.take_due_reminders(int), public.release_reminder(uuid) from public, anon, authenticated;
grant execute on function public.take_due_reminders(int), public.release_reminder(uuid) to service_role;

-- Every day at 8:00 in Malaysia
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') and exists (select 1 from pg_extension where extname = 'pg_net') then
    execute $sql$ select cron.unschedule(jobid) from cron.job where jobname = 'reminders' $sql$;
    execute $sql$ select cron.schedule('reminders', '0 0 * * *', $cron$
      select net.http_post(url := (select value from public.app_settings where key = 'functions_url') || '/notify',
        body := '{"type":"reminders"}'::jsonb, headers := '{"Content-Type": "application/json"}'::jsonb);
    $cron$) $sql$;
  end if;
end $$;

notify pgrst, 'reload schema';
