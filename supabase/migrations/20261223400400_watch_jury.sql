-- IndustryBridge · the AI jury, watched live (docs/plan/twilio-nebius.md, N2; _shared/agents/jury.ts).
-- Needs 20261212000600_jury_panel.sql and 20261223400200_watch_runs.sql. Only adds. Safe to run again.
--
--   watch_jury(submission)   asks the AI jury like request_jury() and gives back a run to watch: { job, run, token }.
--                            Asked again while the jury still works: the same run with a new token, and the page that
--                            had the old one stops showing it. run is null when the job was queued without a run.
create or replace function public.watch_jury(p_submission uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_token text := replace(gen_random_uuid()::text, '-', ''); v_id uuid; v_job public.jobs; w jsonb;
begin
  v_id := public.request_jury(p_submission);   -- only the host of the program gets past this
  select * into v_job from public.jobs where id = v_id for update;
  if v_job.payload ? 'watch' then
    update public.watch_runs set token_hash = public.watch_hash(v_token) where run = v_job.payload ->> 'watch' and ended_at is null;
    if not found then return jsonb_build_object('job', v_job.id, 'run', null); end if;
    return jsonb_build_object('job', v_job.id, 'run', v_job.payload ->> 'watch', 'token', v_token);
  end if;
  if v_job.status <> 'queued' then return jsonb_build_object('job', v_job.id, 'run', null); end if;
  w := public.watch_start('jury');
  update public.jobs set payload = payload || jsonb_build_object('watch', w ->> 'run') where id = v_job.id;
  return jsonb_build_object('job', v_job.id, 'run', w ->> 'run', 'token', w ->> 'token');
end $$;
revoke all on function public.watch_jury(uuid) from public, anon;
grant execute on function public.watch_jury(uuid) to authenticated;
