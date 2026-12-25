-- IndustryBridge · what must stop when a company closes a problem (challenges.status = 'closed').
-- Safe to run again. Needs 20261212100100_bridge_api and 20261215100100_offers.

-- 1. No bid can be picked on a closed problem (bridge_client_accept has no status check of its own).
create or replace function public.no_pick_when_closed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.challenges c where c.id = new.challenge_id and c.status = 'closed') then
    raise exception 'The company closed this problem.' using errcode = 'P0001';
  end if;
  return new;
end $$;
revoke all on function public.no_pick_when_closed() from public, anon, authenticated;
drop trigger if exists proposals_closed_guard on public.proposals;
create trigger proposals_closed_guard before update of status on public.proposals for each row
  when (new.status = 'selected' and old.status is distinct from 'selected') execute function public.no_pick_when_closed();

-- 2. Open price talks end with the problem.
create or replace function public.end_talks_when_closed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update public.offers set status = 'withdrawn', decided_at = now() where challenge_id = new.id and status = 'open';
  return null;
end $$;
revoke all on function public.end_talks_when_closed() from public, anon, authenticated;
drop trigger if exists challenges_closed_talks on public.challenges;
create trigger challenges_closed_talks after update of status on public.challenges for each row
  when (new.status = 'closed' and old.status is distinct from 'closed') execute function public.end_talks_when_closed();

notify pgrst, 'reload schema';
