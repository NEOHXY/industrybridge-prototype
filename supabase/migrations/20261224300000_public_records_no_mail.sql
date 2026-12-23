-- People and companies taken from public records are listed and matched, but never written to until they join.
-- The Guardian already holds an invitation with no address (guardian_result 'no_contact'). This makes sure there
-- can be no address to begin with, whatever DEMO_MODE says and whichever code asks.
-- Needs 20261211000300_bridge_match, 20261212000100_rls. Safe to run again.

-- 1. The client ticks who to invite, and that is all: the address on an invitation is filled in by the server.
revoke update on public.invitations from anon, authenticated;
grant update (selected) on public.invitations to authenticated;

-- 2. "Has not joined" = nobody has claimed the profile, and the record came from a public source (fictional demo solvers are source 'demo').
create or replace function public.has_not_joined(p_expert uuid, p_partner uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.experts  where id = p_expert  and claimed_by is null and source in ('OpenAlex', 'public web'))
      or exists (select 1 from public.partners where id = p_partner and claimed_by is null and source in ('OpenAlex', 'public web'))
$$;
revoke all on function public.has_not_joined(uuid, uuid) from public, anon, authenticated;

create or replace function public.no_address_before_joining() returns trigger
language plpgsql security definer set search_path = public as $$
declare k public.candidates;
begin
  if tg_table_name = 'expert_contacts' then
    if public.has_not_joined(new.expert_id, null) then
      raise exception 'This person is listed from public records and has not joined: no email address is kept for them.' using errcode = 'P0001';
    end if;
  elsif new.email_to is not null then
    select * into k from public.candidates where id = new.candidate_id;
    if public.has_not_joined(k.expert_id, k.partner_id) then
      raise exception 'This solver is listed from public records and has not joined: they cannot be written to.' using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;
revoke all on function public.no_address_before_joining() from public, anon, authenticated;

drop trigger if exists no_address_before_joining on public.expert_contacts;
create trigger no_address_before_joining before insert or update on public.expert_contacts
  for each row execute function public.no_address_before_joining();
drop trigger if exists no_address_before_joining on public.invitations;
create trigger no_address_before_joining before insert or update on public.invitations
  for each row execute function public.no_address_before_joining();

-- 3. Addresses saved before this rule: stop here and look, rather than delete them unseen.
do $$
declare n int;
begin
  select count(*) into n from public.expert_contacts where public.has_not_joined(expert_id, null);
  if n > 0 then raise exception '% address(es) are kept for people who have not joined. Check them, delete them, then run this again.', n; end if;
end $$;
