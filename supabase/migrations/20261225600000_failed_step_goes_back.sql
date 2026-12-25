-- IndustryBridge · a step that failed three times goes back to the step before, so that the owner can try again.
-- Before this, the problem stayed on "finding solvers" (or briefing, inviting, comparing) and the page waited for ever.
-- Same rule as BACK in trial/world.js. Safe to run again. Needs 20261212300100_bridge_agents and 20261223100100_jira_bridge.

create or replace function public.challenge_step_back(p_ch uuid, p_kind text) returns void
language plpgsql security definer set search_path = public as $$
declare v_from text; v_to text;
begin
  v_from := case p_kind when 'challenge.brief' then 'briefing' when 'challenge.scout' then 'scouting'
                        when 'challenge.invite' then 'inviting' when 'challenge.compare' then 'comparing' end;
  if v_from is null or p_ch is null then return; end if;
  -- the owner already started this step again: that run decides
  if exists (select 1 from public.jobs where kind = p_kind and payload ->> 'challenge_id' = p_ch::text and status in ('queued', 'running')) then return; end if;
  v_to := case p_kind when 'challenge.brief' then 'draft' when 'challenge.scout' then 'briefed' when 'challenge.compare' then 'receiving'
    else case when exists (select 1 from public.proposals where challenge_id = p_ch and status = 'submitted') then 'receiving'
              when exists (select 1 from public.candidates k join public.invitations i on i.candidate_id = k.id where k.challenge_id = p_ch and i.sent_at is not null) then 'invited'
              else 'shortlisted' end end;
  -- Jira hears nothing about a step back: "briefed" would start the search again by itself, without end
  perform set_config('ib.step_back', 'on', true);
  update public.challenges set status = v_to where id = p_ch and status = v_from;
  perform set_config('ib.step_back', '', true);
end $$;
revoke all on function public.challenge_step_back(uuid, text) from public, anon, authenticated;

create or replace function public.job_failed_step_back() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.challenge_step_back((select c.id from public.challenges c where c.id::text = new.payload ->> 'challenge_id'), new.kind);
  return null;
end $$;
revoke all on function public.job_failed_step_back() from public, anon, authenticated;
drop trigger if exists jobs_failed_step_back on public.jobs;
create trigger jobs_failed_step_back after update of status on public.jobs for each row
  when (new.status = 'failed' and old.status is distinct from 'failed' and new.kind in ('challenge.brief', 'challenge.scout', 'challenge.invite', 'challenge.compare'))
  execute function public.job_failed_step_back();

-- as in 20261223100100_jira_bridge, plus the first condition
create or replace function public.jira_on_challenge() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(current_setting('ib.step_back', true), '') = 'on' then return null; end if;
  if new.status is distinct from old.status and new.status in ('briefed', 'shortlisted', 'invited', 'selecting', 'engaged') then
    perform public.jira_queue(new.id, new.status, new.status || ':' || new.id || ':' || extract(epoch from clock_timestamp())::bigint);
  end if;
  return null;
end $$;

-- problems that are stuck today
do $$
declare r record;
begin
  for r in select c.id, j.kind from public.challenges c
      join lateral (select kind, status from public.jobs where payload ->> 'challenge_id' = c.id::text
        and kind = case c.status when 'briefing' then 'challenge.brief' when 'scouting' then 'challenge.scout' when 'inviting' then 'challenge.invite' when 'comparing' then 'challenge.compare' end
        order by created_at desc limit 1) j on j.status = 'failed'
  loop perform public.challenge_step_back(r.id, r.kind); end loop;
end $$;

notify pgrst, 'reload schema';
