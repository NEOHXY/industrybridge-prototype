-- Partner hunt, contact (PLAN.md 8.9): the client ticks companies that the crew found on the web and invites them the same way
-- as a listed expert: Guardian, Messenger, signed link to the Bid Room.
-- Needs 20261224300000_public_records_no_mail, 20261224500000_partner_hunt. Safe to run again.
--
-- Their real address is never looked up, kept or used. An invitation to one of them is addressed to a stand-in,
-- <their website>@not-joined.test. Names under .test belong to nobody (RFC 2606), so no mail server can deliver one, and
-- sendEmail() only lets such a mail out while DEMO_MODE sends everything to our own inbox. With DEMO_MODE off it is not sent.
-- The stand-in is the same for a company in every hunt, so the Guardian's rules (opted out, one invitation a week) hold for it.
--
--   hunt_invite(challenge, finds[])   the owner invites companies from the hunt; at most 20 a day for everybody
--   hunt_review(find, 'added')        as before; it also opens the hidden record that an invitation made

alter table public.hunt_finds add column if not exists candidate_id uuid references public.candidates (id) on delete set null;
create index if not exists hunt_finds_candidate_idx on public.hunt_finds (candidate_id) where candidate_id is not null;

create or replace function public.standin_address(p_site text) returns text
language sql immutable set search_path = public as $$ select lower(trim(p_site)) || '@not-joined.test' $$;
revoke all on function public.standin_address(text) from public, anon, authenticated;

-- 1. A company that has not joined still can have no address. The one exception is its own stand-in.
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
    if public.has_not_joined(k.expert_id, k.partner_id)
       and not exists (select 1 from public.hunt_finds f where f.candidate_id = k.id and new.email_to = public.standin_address(f.site)) then
      raise exception 'This solver is listed from public records and has not joined: they cannot be written to.' using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;
revoke all on function public.no_address_before_joining() from public, anon, authenticated;

-- 2. The record behind an invitation stays out of the directory (hidden) until an admin has looked at it. Only the client who
--    invited the company can read it.
create or replace function public.on_my_shortlist(p_partner uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.candidates k where k.partner_id = p_partner and public.owns_challenge(k.challenge_id))
$$;
revoke all on function public.on_my_shortlist(uuid) from public, anon;
grant execute on function public.on_my_shortlist(uuid) to authenticated;
drop policy if exists partners_read_invited on public.partners;
create policy partners_read_invited on public.partners for select to authenticated using (hidden and public.on_my_shortlist(id));

create or replace function public.hunt_partner(f public.hunt_finds, p_open boolean) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  select id into v_id from public.partners
   where regexp_replace(lower(coalesce(website, '')), '^https?://(www\.)?|/.*$', '', 'g') = f.site or lower(company) = lower(f.company) limit 1;
  if v_id is null then
    insert into public.partners (company, website, state, services, clients, source, verified, hidden, last_crawled)
    values (f.company, f.website, f.state, concat_ws(' ', f.what, (select string_agg(x ->> 'claim', ' ') from jsonb_array_elements(f.facts) x where x ->> 'kind' in ('service', 'project'))),
      (select string_agg(x ->> 'claim', ' ') from jsonb_array_elements(f.facts) x where x ->> 'kind' = 'client'), 'public web', p_open, not p_open, f.checked_at) returning id into v_id;
  elsif p_open then   -- made by an invitation, now checked by an admin. A company that joined and hid itself stays hidden.
    update public.partners set verified = true, hidden = false where id = v_id and claimed_by is null and source = 'public web' and not verified;
  end if;
  return v_id;
end $$;
revoke all on function public.hunt_partner(public.hunt_finds, boolean) from public, anon, authenticated;

create or replace function public.hunt_review(p_find uuid, p_action text) returns uuid
language plpgsql security definer set search_path = public as $$
declare f public.hunt_finds; v_partner uuid;
begin
  select * into f from public.hunt_finds where id = p_find for update;
  if f.id is null or not (public.owns_challenge(f.challenge_id) or public.is_admin()) then raise exception 'not found' using errcode = 'P0002'; end if;
  if f.review = 'added' then return f.partner_id; end if;
  if p_action in ('aside', 'found') then
    update public.hunt_finds set review = p_action where id = p_find;
    return null;
  end if;
  if p_action is distinct from 'added' then raise exception 'Unknown action.' using errcode = 'P0001'; end if;
  if not public.is_admin() then raise exception 'Only an admin can add a company to the directory.' using errcode = 'P0001'; end if;
  if f.verdict = 'rejected' then raise exception 'The crew rejected this company.' using errcode = 'P0001'; end if;
  v_partner := public.hunt_partner(f, true);
  update public.hunt_finds set review = 'added', partner_id = v_partner where site = f.site and verdict <> 'rejected';
  return v_partner;
end $$;

-- 3. The client's tick: the company goes on the shortlist with the crew's scores, then the invitation takes the usual road.
create or replace function public.hunt_invite(p_ch uuid, p_finds uuid[]) returns int
language plpgsql security definer set search_path = public as $$
declare c public.challenges; f public.hunt_finds; v_partner uuid; v_cand uuid; v_cands uuid[] := '{}'; n int; v_left int;
begin
  if auth.uid() is null then raise exception 'Log in first.' using errcode = 'P0001'; end if;
  c := public.challenge_step_check(p_ch, array['shortlisted', 'invited', 'receiving']);
  select 20 - count(*) into v_left from public.invitations where email_to like '%@not-joined.test' and sent_at > now() - interval '24 hours';
  for f in select * from public.hunt_finds where id = any (p_finds) and challenge_id = p_ch order by score desc nulls last, id for update loop
    if f.verdict = 'rejected' then raise exception 'The crew rejected %.', f.company using errcode = 'P0001'; end if;
    if f.review = 'aside' then raise exception 'You put % aside. Take it back first.', f.company using errcode = 'P0001'; end if;
    v_partner := coalesce(f.partner_id, public.hunt_partner(f, false));
    if exists (select 1 from public.partners where id = v_partner and hidden and claimed_by is not null) then
      raise exception '% does not take invitations.', f.company using errcode = 'P0001';
    end if;
    select count(*) + 1 into n from public.candidates where challenge_id = p_ch and solver_type = 'partner';
    insert into public.candidates (code, challenge_id, solver_type, partner_id, rank, score, fit_topic, fit_industry, fit_recent, fit_impact, fit_capacity, evidence, risks, is_demo)
    values (coalesce(c.code, left(c.id::text, 8)) || '-W' || n, p_ch, 'partner', v_partner, n, f.score, (f.fit ->> 'topic')::int, (f.fit ->> 'industry')::int, (f.fit ->> 'recent')::int,
      (f.fit ->> 'impact')::int, (f.fit ->> 'capacity')::int, f.evidence, f.risks, c.is_demo)
    on conflict (challenge_id, partner_id) do nothing;
    select id into v_cand from public.candidates where challenge_id = p_ch and partner_id = v_partner;
    update public.hunt_finds set candidate_id = v_cand, partner_id = v_partner where id = f.id;
    if not exists (select 1 from public.invitations where candidate_id = v_cand and sent_at is not null) then v_cands := v_cands || v_cand; end if;
  end loop;
  if cardinality(v_cands) = 0 then raise exception 'Tick at least one company that is not invited yet.' using errcode = 'P0001'; end if;
  if cardinality(v_cands) > v_left then raise exception 'The invitations of today are used up. Try again tomorrow.' using errcode = 'P0001'; end if;
  return public.challenge_invite(p_ch, 'partner', v_cands);
end $$;
revoke all on function public.hunt_invite(uuid, uuid[]) from public, anon;
grant execute on function public.hunt_invite(uuid, uuid[]) to authenticated;
