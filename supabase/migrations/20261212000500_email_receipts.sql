-- IndustryBridge · T1.5: email log fields and the submission receipt hook.
-- Safe to run more than once. The email itself is sent by the `notify` Edge Function (supabase/functions/notify).

-- ---------- email_log: one row per send, so a receipt is never sent twice ----------
alter table public.email_log add column if not exists ref text;              -- e.g. receipt:<submission id>:<recipient>
alter table public.email_log add column if not exists original_to text;      -- the real address when DEMO_MODE redirected it
create unique index if not exists email_log_ref_key on public.email_log (ref) where ref is not null and error is null;

-- ---------- app_settings: non-secret settings the database needs (admin only) ----------
create table if not exists public.app_settings (
  key         text primary key,
  value       text not null,
  updated_at  timestamptz not null default now()
);
alter table public.app_settings enable row level security;
drop policy if exists app_settings_admin on public.app_settings;
create policy app_settings_admin on public.app_settings for all to authenticated
  using (public.is_admin()) with check (public.is_admin());
insert into public.app_settings (key, value)
  values ('functions_url', 'https://iobdfmahakcpimtktvbv.supabase.co/functions/v1')
  on conflict (key) do nothing;

-- ---------- pg_net lets the database call the Edge Function (present on Supabase; skipped elsewhere) ----------
do $$ begin
  if exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_net;
  end if;
end $$;

-- ---------- after a submission is saved, ask `notify` to email the receipt ----------
-- Never blocks the submission: if the call cannot be queued, the error is swallowed and the submission still saves.
-- The function only takes the submission id, re-reads everything itself and skips receipts already in email_log,
-- so calling it twice (or by hand) is harmless.
create or replace function public.queue_submission_receipt() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  base text;
begin
  select value into base from public.app_settings where key = 'functions_url';
  if base is null then
    return new;
  end if;
  begin
    perform net.http_post(
      url     := base || '/notify',
      body    := jsonb_build_object('type', 'submission_receipt', 'submission_id', new.id),
      headers := '{"Content-Type": "application/json"}'::jsonb);
  exception when others then
    raise warning 'submission receipt not queued for %: %', new.id, sqlerrm;
  end;
  return new;
end $$;

drop trigger if exists submissions_receipt on public.submissions;
create trigger submissions_receipt after insert on public.submissions
  for each row execute function public.queue_submission_receipt();
