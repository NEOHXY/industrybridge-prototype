-- An accepted price talk and the Bid Room say the same thing.
--   * The accepted price becomes the solver's bid. Without a bid yet, one is written from the talk, so nobody has to bid again.
--   * A declined invitation ends its price talk.
-- Both are triggers, so respond_offer and bridge_respond stay as they are. Safe to run again.

create or replace function public.offer_deal_to_bid() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  c public.challenges;
  p public.proposals;
  s public.offers;   -- the solver's last own words: scope and weeks
begin
  select * into c from public.challenges where id = new.challenge_id;
  select * into p from public.proposals where candidate_id = new.candidate_id for update;
  if p.id is not null then
    if p.status in ('selected', 'not_selected') then return new; end if;
    update public.proposals set
      cost_rm = new.price_rm, weeks = coalesce(new.weeks, weeks), status = 'submitted', submitted_at = now(), decided_at = null,
      vs_market = public.bridge_vs_market(c.market_low, c.market_high, new.price_rm),
      counter_price = case when counter_status = 'pending' then new.price_rm else counter_price end,
      counter_status = case when counter_status = 'pending' then 'accepted' else counter_status end
    where id = p.id;
  else
    select * into s from public.offers where candidate_id = new.candidate_id and side = 'solver' and status <> 'refused'
      order by (terms is not null) desc, created_at desc limit 1;
    insert into public.proposals (challenge_id, candidate_id, approach, weeks, cost_rm, team, payment_terms, ip_terms, vs_market)
    values (new.challenge_id, new.candidate_id, left(coalesce(s.terms, 'As agreed in the price talks.'), 600), coalesce(new.weeks, s.weeks),
            new.price_rm, 'To be confirmed', 'by_milestone', 'To be agreed', public.bridge_vs_market(c.market_low, c.market_high, new.price_rm));
  end if;
  insert into public.invitations (candidate_id, response, responded_at) values (new.candidate_id, 'interested', now())
    on conflict (candidate_id) do update set response = 'interested', responded_at = now();
  update public.challenges set status = 'receiving' where id = c.id and status = 'invited';
  return new;
end $$;
drop trigger if exists offers_deal_to_bid on public.offers;
create trigger offers_deal_to_bid after update of status on public.offers
  for each row when (new.status = 'accepted' and old.status is distinct from 'accepted') execute function public.offer_deal_to_bid();

create or replace function public.invitation_no_ends_talk() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update public.offers set status = case side when 'solver' then 'withdrawn' else 'declined' end, decided_at = now()
    where candidate_id = new.candidate_id and status = 'open';
  return new;
end $$;
drop trigger if exists invitations_no_ends_talk on public.invitations;
create trigger invitations_no_ends_talk after insert or update of response on public.invitations
  for each row when (new.response = 'declined') execute function public.invitation_no_ends_talk();

revoke all on function public.offer_deal_to_bid() from public, anon, authenticated;
revoke all on function public.invitation_no_ends_talk() from public, anon, authenticated;
