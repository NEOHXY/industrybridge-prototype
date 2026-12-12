-- IndustryBridge · T1.6 (#15): Bridge Match agents (PLAN.md 8.1; M11, M12, M14, M16). Safe to run more than once.
--
--   draft ─challenge_brief→ briefing ─scoper→ briefed ─challenge_scout→ scouting ─matchmaker→ shortlisted
--   ─challenge_invite(track, picks)→ inviting ─guardian+messenger→ invited → receiving (bids, bridge API)
--   ─challenge_compare→ comparing ─proposal analyst→ selecting → (negotiating) → engaged ─project planner (project.start)
--
-- A change of challenges.status into a working state queues that state's job (one trigger, so a status set by the
-- client page, an RPC below or an admin all behave the same). The agents check the status before they act, write their
-- result and move the challenge on. The client's RPCs only check who is calling and that the step is allowed now.

-- ---------- the trigger: status -> job ----------
create or replace function public.challenge_status_job() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_kind text;
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then return new; end if;
  v_kind := case new.status when 'briefing' then 'challenge.brief' when 'scouting' then 'challenge.scout'
                            when 'inviting' then 'challenge.invite' when 'comparing' then 'challenge.compare' end;
  if v_kind is not null then
    insert into public.jobs (kind, payload)
    values (v_kind, jsonb_build_object('challenge_id', new.id, 'is_demo', new.is_demo));
  end if;
  return new;
end $$;
drop trigger if exists challenges_status_job on public.challenges;
create trigger challenges_status_job after insert or update of status on public.challenges
  for each row execute function public.challenge_status_job();

-- ---------- the client's steps ----------
create or replace function public.challenge_step_check(p_ch uuid, p_from text[]) returns public.challenges
language plpgsql security definer set search_path = public as $$
declare c public.challenges;
begin
  select * into c from public.challenges where id = p_ch for update;
  if c.id is null or not public.owns_challenge(p_ch) then raise exception 'challenge not found'; end if;
  if not (c.status = any (p_from)) then
    raise exception 'This step is not possible while the challenge is %.', c.status using errcode = 'P0001';
  end if;
  return c;
end $$;
revoke all on function public.challenge_step_check(uuid, text[]) from public, anon, authenticated;

-- A1 Scoper + A2 Router: write (or rewrite) the brief.
create or replace function public.challenge_brief(p_ch uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.challenge_step_check(p_ch, array['draft', 'briefed']);
  update public.challenges set status = 'briefing' where id = p_ch;
end $$;

-- S1 Matchmaker: find experts and partners (again, if the brief changed).
create or replace function public.challenge_scout(p_ch uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.challenge_step_check(p_ch, array['briefed', 'shortlisted']);
  update public.challenges set status = 'scouting' where id = p_ch;
end $$;

-- Route choice: research (experts) or partner (companies); the client ticks whom to invite.
-- The Open route (a public hackathon) is the organiser flow, not an invite: it is refused here for now.
create or replace function public.challenge_invite(p_ch uuid, p_track text, p_candidates uuid[]) returns int
language plpgsql security definer set search_path = public as $$
declare
  c public.challenges;
  n int;
begin
  c := public.challenge_step_check(p_ch, array['shortlisted', 'invited', 'receiving']);
  if p_track not in ('research', 'partner') then raise exception 'Pick the research or the partner route.'; end if;
  if coalesce(array_length(p_candidates, 1), 0) = 0 then raise exception 'Tick at least one solver to invite.'; end if;
  if exists (select 1 from unnest(p_candidates) x(id) where not exists (
       select 1 from public.candidates k where k.id = x.id and k.challenge_id = p_ch
         and k.solver_type = case p_track when 'research' then 'expert' else 'partner' end)) then
    raise exception 'Every ticked solver must be on this challenge''s % shortlist.', p_track;
  end if;
  insert into public.invitations (candidate_id, selected)
  select id, true from unnest(p_candidates) x(id)
  on conflict (candidate_id) do update set selected = true;
  get diagnostics n = row_count;
  update public.challenges set selected_track = p_track, status = 'inviting' where id = p_ch;
  return n;
end $$;

-- S4 Proposal Analyst: compare the bids (needs at least one).
create or replace function public.challenge_compare(p_ch uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.challenge_step_check(p_ch, array['receiving', 'selecting', 'negotiating']);
  if not exists (select 1 from public.proposals where challenge_id = p_ch and status = 'submitted') then
    raise exception 'No bids to compare yet.';
  end if;
  update public.challenges set status = 'comparing' where id = p_ch;
end $$;

revoke all on function public.challenge_brief(uuid), public.challenge_scout(uuid), public.challenge_invite(uuid, text, uuid[]),
  public.challenge_compare(uuid) from public, anon;
grant execute on function public.challenge_brief(uuid), public.challenge_scout(uuid), public.challenge_invite(uuid, text, uuid[]),
  public.challenge_compare(uuid) to authenticated;

-- ---------- for the worker only (service role) ----------
-- Before a re-scout: drop shortlisted solvers nobody has been invited or bid from yet; returns how many stay.
create or replace function public.challenge_clear_shortlist(p_ch uuid) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  delete from public.candidates k where k.challenge_id = p_ch
    and not exists (select 1 from public.invitations i where i.candidate_id = k.id and (i.sent_at is not null or i.selected))
    and not exists (select 1 from public.proposals p where p.candidate_id = k.id);
  select count(*) into n from public.candidates where challenge_id = p_ch;
  return n;
end $$;
revoke all on function public.challenge_clear_shortlist(uuid) from public, anon, authenticated;
