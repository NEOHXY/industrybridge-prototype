-- IndustryBridge · T2.2 (M8): the Bid Room API, as database functions.
-- The `bridge` Edge Function checks the signed link (or the logged-in client) and then calls these with the
-- service role. Each one runs in a single transaction, so a bid, a counter or a selection never half-happens.
-- Response shapes follow the old Apps Script API (BridgePages.gs) so the pages port easily (T2.3).
-- Safe to run more than once.

-- ======================================================================
-- helpers
-- ======================================================================
create or replace function public.bridge_vs_market(p_low numeric, p_high numeric, p_price numeric) returns text
language sql immutable as $$
  select case when p_price is null or p_low is null or p_high is null then null
              when p_price < p_low then 'below' when p_price > p_high then 'above' else 'within' end
$$;

create or replace function public.bridge_counter_open(p public.proposals) returns boolean
language sql immutable as $$
  select p.id is not null
     and (p.counter_price is not null or coalesce(p.counter_terms, '') <> '' or coalesce(p.counter_note, '') <> '')
     and coalesce(p.counter_status, 'pending') = 'pending'
$$;

create or replace function public.bridge_decision(c public.challenges, p public.proposals) returns text
language sql immutable as $$
  select case when p.id is null then null
              when p.status = 'selected' or c.selected_proposal_id = p.id then 'selected'
              when p.status = 'withdrawn' then 'withdrawn'
              when p.status = 'not_selected' or c.selected_proposal_id is not null then 'not_selected'
              else null end
$$;

create or replace function public.bridge_deadline_passed(c public.challenges) returns boolean
language sql stable as $$
  select c.bid_deadline is not null and c.bid_deadline < (now() at time zone 'Asia/Kuala_Lumpur')::date
$$;

-- the challenge as a solver may see it: the company is hidden unless the challenge is public
create or replace function public.bridge_public_challenge(c public.challenges) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'challenge_id', c.id, 'code', c.code, 'title', c.title, 'budget_band', c.budget_band, 'deadline', c.deadline,
    'location_state', c.location_state, 'confidentiality', c.confidentiality, 'status', c.status,
    'market_low', c.market_low, 'market_high', c.market_high, 'market_note', c.market_note, 'bid_deadline', c.bid_deadline,
    'owner', case when c.confidentiality = 'public' then coalesce(o.name, 'The company')
                  else 'A company in ' || coalesce(nullif(c.location_state, ''), 'Malaysia') end)
    || coalesce((select jsonb_build_object('brief_summary', b.brief_summary, 'domain', b.domain, 'skills', b.skills,
                   'deliverables', b.deliverables, 'readiness', b.readiness, 'success_kpi', b.success_kpi,
                   'data_needed', b.data_needed, 'funding_hint', b.funding_hint)
                 from public.challenge_briefs b where b.challenge_id = c.id), '{}'::jsonb)
  from (select 1) one left join public.organisations o on o.id = c.org_id
$$;

-- one candidate with its solver's name, organisation and contact
create or replace view public.bridge_candidates with (security_barrier) as
  select k.id, k.code, k.challenge_id, k.solver_type, coalesce(k.expert_id, k.partner_id) as solver_id,
         coalesce(e.name, p.company) as solver_name,
         case when k.solver_type = 'expert' then concat_ws(', ', e.faculty, e.university) else p.state end as org,
         k.rank, k.score, k.fit_topic, k.fit_industry, k.fit_recent, k.fit_impact, k.fit_capacity, k.evidence,
         i.selected as invite_selected, i.sent_at, i.response, i.responded_at,
         coalesce(i.email_to, ec.email) as email_to
  from public.candidates k
  left join public.experts e on e.id = k.expert_id
  left join public.partners p on p.id = k.partner_id
  left join public.invitations i on i.candidate_id = k.id
  left join public.expert_contacts ec on ec.expert_id = k.expert_id;
revoke all on public.bridge_candidates from public, anon, authenticated;

create or replace function public.bridge_log(p_ch uuid, p_agent text, p_note text) returns void
language sql security definer set search_path = public as $$
  insert into public.agent_runs (challenge_id, agent, status, note, finished_at) values (p_ch, p_agent, 'done', left(p_note, 300), now())
$$;

-- fields a bid shows (the solver sees only its own; the client sees all)
create or replace function public.bridge_bid_json(p public.proposals) returns jsonb
language sql immutable as $$
  select case when p.id is null then null else jsonb_build_object(
    'proposal_id', p.id, 'approach', p.approach, 'weeks', p.weeks, 'cost_rm', p.cost_rm, 'team', p.team, 'students', p.students,
    'payment_terms', p.payment_terms, 'ip_terms', p.ip_terms, 'support_months', p.support_months, 'vs_market', p.vs_market,
    'bid_round', p.bid_round, 'submitted_at', p.submitted_at, 'status', p.status, 'counter_price', p.counter_price,
    'counter_terms', p.counter_terms, 'counter_note', p.counter_note, 'counter_status', p.counter_status, 'decided_at', p.decided_at) end
$$;

create or replace function public.bridge_milestones(p_ch uuid, p_proposal uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce((select jsonb_build_object('milestones', g.milestones, 'start', g.start_date, 'end', g.end_date, 'status', g.status)
                   from public.engagements g where g.challenge_id = p_ch and g.proposal_id = p_proposal), null)
$$;

-- validate and normalise a bid from the form
create or replace function public.bridge_bid_fields(c public.challenges, p_bid jsonb) returns jsonb
language plpgsql immutable as $$
declare
  approach text := left(btrim(coalesce(p_bid ->> 'approach', '')), 600);
  weeks    int;
  price    numeric;
  team     text := left(btrim(coalesce(p_bid ->> 'team', '')), 300);
  ip       text := left(btrim(coalesce(p_bid ->> 'ip_terms', '')), 200);
  support  int;
  students text;
begin
  begin
    weeks   := round(nullif(regexp_replace(coalesce(p_bid ->> 'weeks', ''), '[^0-9.]', '', 'g'), '')::numeric);
    price   := nullif(regexp_replace(coalesce(p_bid ->> 'cost_rm', ''), '[^0-9.]', '', 'g'), '')::numeric;
    support := greatest(0, round(coalesce(nullif(regexp_replace(coalesce(p_bid ->> 'support_months', ''), '[^0-9.]', '', 'g'), '')::numeric, 0)));
  exception when others then
    raise exception 'Weeks, price and support months must be numbers.' using errcode = 'P0001';
  end;
  if approach = '' or weeks is null or weeks <= 0 or price is null or price <= 0 or team = '' or ip = '' then
    raise exception 'Please fill in approach, weeks, price, team and IP terms.' using errcode = 'P0001';
  end if;
  -- students: a list of {name, role} or a ready string
  if jsonb_typeof(p_bid -> 'students') = 'array' then
    select string_agg(btrim(s ->> 'name') || ' (' || coalesce(nullif(btrim(s ->> 'role'), ''), 'FYP') || ')', '; ')
      into students from jsonb_array_elements(p_bid -> 'students') s where coalesce(btrim(s ->> 'name'), '') <> '';
  else
    students := nullif(btrim(coalesce(p_bid ->> 'students', '')), '');
  end if;
  return jsonb_build_object('approach', approach, 'weeks', weeks, 'cost_rm', price, 'team', team, 'students', students,
    'payment_terms', case when coalesce(p_bid ->> 'payment_terms', '') ~* 'milestone' then 'by_milestone' else 'one_payment' end,
    'ip_terms', ip, 'support_months', support, 'vs_market', public.bridge_vs_market(c.market_low, c.market_high, price));
end $$;

-- ======================================================================
-- solver side (the caller has proven the signed link for p_cand)
-- ======================================================================
create or replace function public.bridge_solver_view(p_cand uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  k  public.bridge_candidates;
  c  public.challenges;
  p  public.proposals;
  domain text;
begin
  select * into k from public.bridge_candidates where id = p_cand;
  if k.id is null then raise exception 'This link is not valid. Please use the link in your invitation email.' using errcode = 'P0002'; end if;
  select * into c from public.challenges where id = k.challenge_id;
  select * into p from public.proposals where candidate_id = k.id;
  select b.domain into domain from public.challenge_briefs b where b.challenge_id = c.id;
  return jsonb_build_object(
    'ok', true, 'state', 'invited',
    'challenge', public.bridge_public_challenge(c),
    'deadlinePassed', public.bridge_deadline_passed(c),
    'cand', jsonb_build_object('cand_id', k.id, 'solver_type', k.solver_type, 'solver_id', k.solver_id, 'solver_name', k.solver_name,
      'org', k.org, 'rank', k.rank, 'score', k.score, 'fit_topic', k.fit_topic, 'fit_industry', k.fit_industry,
      'fit_recent', k.fit_recent, 'fit_impact', k.fit_impact, 'fit_capacity', k.fit_capacity, 'evidence', k.evidence,
      'response', k.response, 'responded_at', k.responded_at),
    'proposal', public.bridge_bid_json(p),
    'counterOpen', public.bridge_counter_open(p),
    'decision', public.bridge_decision(c, p),
    'milestones', case when p.id is null then null else public.bridge_milestones(c.id, p.id) end,
    'optedOut', exists (select 1 from public.optouts o where lower(o.email) = lower(coalesce(k.email_to, '-'))
                        and (o.scope = 'all' or o.topic = domain)),
    'qna', coalesce((select jsonb_agg(jsonb_build_object('qna_id', q.id, 'question', q.question, 'answer', q.answer,
                       'asked_at', q.asked_at, 'answered_at', q.answered_at) order by q.asked_at)
                     from public.qna q where q.candidate_id = k.id), '[]'::jsonb));
end $$;

create or replace function public.bridge_respond(p_cand uuid, p_answer text, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k public.bridge_candidates;
  r text := case when lower(coalesce(p_answer, '')) in ('declined', 'decline', 'no') then 'declined' else 'interested' end;
begin
  select * into k from public.bridge_candidates where id = p_cand;
  if k.id is null then raise exception 'This link is not valid.' using errcode = 'P0002'; end if;
  insert into public.invitations (candidate_id, response, decline_reason, responded_at)
  values (k.id, r, case when r = 'declined' then left(p_reason, 300) end, now())
  on conflict (candidate_id) do update set response = excluded.response,
    decline_reason = coalesce(excluded.decline_reason, public.invitations.decline_reason), responded_at = now();
  if r = 'declined' then
    perform public.bridge_log(k.challenge_id, 'Solver declined', k.solver_name || coalesce(' · ' || left(p_reason, 140), ''));
  end if;
  return jsonb_build_object('ok', true, 'response', r);
end $$;

create or replace function public.bridge_submit_bid(p_cand uuid, p_bid jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k   public.bridge_candidates;
  c   public.challenges;
  prev public.proposals;
  f   jsonb;
  dec text;
  pid uuid;
  rnd int;
begin
  select * into k from public.bridge_candidates where id = p_cand;
  if k.id is null then raise exception 'This link is not valid.' using errcode = 'P0002'; end if;
  select * into c from public.challenges where id = k.challenge_id for update;
  if c.selected_proposal_id is not null then raise exception 'The company has already decided.' using errcode = 'P0001'; end if;
  if c.status not in ('invited', 'receiving', 'comparing', 'selecting', 'negotiating') then
    raise exception 'This Bid Room is not taking bids.' using errcode = 'P0001';
  end if;
  if public.bridge_deadline_passed(c) then raise exception 'The bid deadline has passed.' using errcode = 'P0001'; end if;
  select * into prev from public.proposals where candidate_id = k.id for update;
  dec := public.bridge_decision(c, prev);
  if dec in ('selected', 'not_selected') then raise exception 'The company has already decided.' using errcode = 'P0001'; end if;
  f := public.bridge_bid_fields(c, p_bid);

  if prev.id is not null then
    rnd := case when dec = 'withdrawn' then 1 else prev.bid_round + 1 end;
    update public.proposals set
      approach = f ->> 'approach', weeks = (f ->> 'weeks')::int, cost_rm = (f ->> 'cost_rm')::numeric, team = f ->> 'team',
      students = f ->> 'students', payment_terms = f ->> 'payment_terms', ip_terms = f ->> 'ip_terms',
      support_months = (f ->> 'support_months')::int, vs_market = f ->> 'vs_market', bid_round = rnd,
      status = 'submitted', submitted_at = now(), decided_at = null,
      counter_status = case when public.bridge_counter_open(prev) then 'revised' else counter_status end
    where id = prev.id returning id into pid;
    perform public.bridge_log(c.id, 'Bid revised', k.solver_name || ' · round ' || rnd);
  else
    insert into public.proposals (challenge_id, candidate_id, approach, weeks, cost_rm, team, students, payment_terms,
                                  ip_terms, support_months, vs_market, bid_round, status)
    values (c.id, k.id, f ->> 'approach', (f ->> 'weeks')::int, (f ->> 'cost_rm')::numeric, f ->> 'team', f ->> 'students',
            f ->> 'payment_terms', f ->> 'ip_terms', (f ->> 'support_months')::int, f ->> 'vs_market', 1, 'submitted')
    returning id into pid;
    rnd := 1;
    perform public.bridge_log(c.id, 'Proposal received', k.solver_name);
  end if;

  insert into public.invitations (candidate_id, response, responded_at) values (k.id, 'interested', now())
  on conflict (candidate_id) do update set response = 'interested', responded_at = now();
  if c.status = 'invited' then update public.challenges set status = 'receiving' where id = c.id; end if;
  return jsonb_build_object('ok', true, 'proposal_id', pid, 'bid_round', rnd, 'vs_market', f ->> 'vs_market');
end $$;

-- answer = accept | revise (with new bid fields) | withdraw
create or replace function public.bridge_respond_counter(p_cand uuid, p_answer text, p_bid jsonb default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k public.bridge_candidates;
  c public.challenges;
  p public.proposals;
  a text := lower(coalesce(p_answer, ''));
begin
  if a = 'revise' then return public.bridge_submit_bid(p_cand, coalesce(p_bid, '{}'::jsonb)); end if;
  select * into k from public.bridge_candidates where id = p_cand;
  if k.id is null then raise exception 'This link is not valid.' using errcode = 'P0002'; end if;
  select * into c from public.challenges where id = k.challenge_id for update;
  select * into p from public.proposals where candidate_id = k.id for update;
  if not public.bridge_counter_open(p) then raise exception 'There is no open counter-offer.' using errcode = 'P0001'; end if;
  if public.bridge_decision(c, p) is not null then raise exception 'The company has already decided.' using errcode = 'P0001'; end if;
  if a = 'accept' then
    update public.proposals set counter_status = 'accepted', submitted_at = now(),
      cost_rm = coalesce(counter_price, cost_rm),
      vs_market = public.bridge_vs_market(c.market_low, c.market_high, coalesce(counter_price, cost_rm))
    where id = p.id;
    perform public.bridge_log(c.id, 'Counter accepted', k.solver_name);   -- no prices in run notes: the Live view shows them
  elsif a = 'withdraw' then
    update public.proposals set counter_status = 'withdrawn', status = 'withdrawn', decided_at = now() where id = p.id;
    perform public.bridge_log(c.id, 'Bid withdrawn', k.solver_name);
  else
    raise exception 'Unknown answer: use accept, revise or withdraw.' using errcode = 'P0001';
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.bridge_ask(p_cand uuid, p_question text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k public.bridge_candidates;
  q text := left(btrim(coalesce(p_question, '')), 500);
  v_id uuid;
begin
  select * into k from public.bridge_candidates where id = p_cand;
  if k.id is null then raise exception 'This link is not valid.' using errcode = 'P0002'; end if;
  if q = '' then raise exception 'Please type a question.' using errcode = 'P0001'; end if;
  insert into public.qna (challenge_id, candidate_id, proposal_id, question)
  values (k.challenge_id, k.id, (select p.id from public.proposals p where p.candidate_id = k.id), q)
  returning qna.id into v_id;
  return jsonb_build_object('ok', true, 'qna_id', v_id);
end $$;

create or replace function public.bridge_optout(p_cand uuid, p_scope text, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k public.bridge_candidates;
  scope text := case when lower(coalesce(p_scope, '')) = 'topic' then 'topic' else 'all' end;
  topic text;
  v_id uuid;
begin
  select * into k from public.bridge_candidates where id = p_cand;
  if k.id is null then raise exception 'This link is not valid.' using errcode = 'P0002'; end if;
  if k.email_to is null then raise exception 'There is no email on this invitation to opt out.' using errcode = 'P0001'; end if;
  select b.domain into topic from public.challenge_briefs b where b.challenge_id = k.challenge_id;
  if scope = 'topic' and topic is null then scope := 'all'; end if;
  insert into public.optouts (email, scope, topic, reason)
  values (lower(k.email_to), scope, case when scope = 'topic' then topic end, left(p_reason, 300))
  returning optouts.id into v_id;
  perform public.bridge_log(k.challenge_id, 'S3 Guardian', 'Opt-out (' || scope || ') · ' || k.solver_name);
  return jsonb_build_object('ok', true, 'optout_id', v_id, 'scope', scope, 'topic', topic);
end $$;

create or replace function public.bridge_undo_optout(p_cand uuid, p_optout uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k public.bridge_candidates;
  n int;
begin
  select * into k from public.bridge_candidates where id = p_cand;
  if k.id is null then raise exception 'This link is not valid.' using errcode = 'P0002'; end if;
  delete from public.optouts where id = p_optout and lower(email) = lower(coalesce(k.email_to, '-'));
  get diagnostics n = row_count;
  if n = 0 then raise exception 'Nothing to undo.' using errcode = 'P0001'; end if;
  return jsonb_build_object('ok', true);
end $$;

-- ======================================================================
-- client side (the caller has proven the client link, or is the logged-in owner)
-- ======================================================================
create or replace function public.bridge_client_view(p_ch uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c public.challenges;
begin
  select * into c from public.challenges where id = p_ch;
  if c.id is null then raise exception 'This client link is not valid.' using errcode = 'P0002'; end if;
  return jsonb_build_object(
    'ok', true,
    'challenge', public.bridge_public_challenge(c) || jsonb_build_object(
      'owner_org', (select o.name from public.organisations o where o.id = c.org_id),
      'compare_summary', c.compare_summary, 'selected_proposal', c.selected_proposal_id),
    'bids', coalesce((select jsonb_agg(public.bridge_bid_json(p) || jsonb_build_object(
                'cand_id', k.id, 'solver_name', k.solver_name, 'solver_type', k.solver_type, 'org', k.org, 'match', k.score,
                'ai_score', p.ai_score, 'ai_strengths', p.ai_strengths, 'ai_gaps', p.ai_gaps, 'ai_questions', p.ai_questions,
                'counterOpen', public.bridge_counter_open(p), 'decision', public.bridge_decision(c, p))
              order by p.submitted_at)
              from public.proposals p join public.bridge_candidates k on k.id = p.candidate_id
              where p.challenge_id = c.id), '[]'::jsonb),
    'qna', coalesce((select jsonb_agg(jsonb_build_object('qna_id', q.id, 'solver_name', k.solver_name, 'question', q.question,
                'answer', q.answer, 'asked_at', q.asked_at, 'answered_at', q.answered_at) order by q.asked_at)
              from public.qna q left join public.bridge_candidates k on k.id = q.candidate_id
              where q.challenge_id = c.id), '[]'::jsonb),
    'engagement', (select jsonb_build_object('engagement_id', g.id, 'proposal_id', g.proposal_id, 'solver_name', g.solver_name,
                     'start_date', g.start_date, 'end_date', g.end_date, 'milestones', g.milestones, 'status', g.status,
                     'agreement_type', g.agreement_type)
                   from public.engagements g where g.challenge_id = c.id order by g.created_at desc limit 1));
end $$;

-- a bid on this challenge that is still open for a decision
create or replace function public.bridge_open_bid(c public.challenges, p_proposal uuid) returns public.proposals
language plpgsql stable security definer set search_path = public as $$
declare
  p public.proposals;
begin
  select * into p from public.proposals where id = p_proposal and challenge_id = c.id;
  if p.id is null then raise exception 'Bid not found on this challenge.' using errcode = 'P0002'; end if;
  case public.bridge_decision(c, p)
    when 'withdrawn' then raise exception 'This bid was withdrawn.' using errcode = 'P0001';
    when 'selected', 'not_selected' then raise exception 'This Bid Room is already decided.' using errcode = 'P0001';
    else null;
  end case;
  return p;
end $$;

-- returns who to email; the Edge Function sends it
create or replace function public.bridge_client_counter(p_ch uuid, p_proposal uuid, p_price numeric, p_terms text, p_note text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  c public.challenges;
  p public.proposals;
  k public.bridge_candidates;
  terms text := nullif(left(btrim(coalesce(p_terms, '')), 200), '');
  note  text := nullif(left(btrim(coalesce(p_note, '')), 300), '');
begin
  select * into c from public.challenges where id = p_ch for update;
  if c.id is null then raise exception 'This client link is not valid.' using errcode = 'P0002'; end if;
  p := public.bridge_open_bid(c, p_proposal);
  if coalesce(p_price, 0) <= 0 and terms is null and note is null then
    raise exception 'Add a price, terms or a note.' using errcode = 'P0001';
  end if;
  update public.proposals set counter_price = nullif(p_price, 0), counter_terms = terms, counter_note = note,
    counter_status = 'pending' where id = p.id;
  update public.challenges set status = 'negotiating' where id = c.id and status in ('receiving', 'comparing', 'selecting');
  select * into k from public.bridge_candidates where id = p.candidate_id;
  perform public.bridge_log(c.id, 'Counter-offer', k.solver_name);
  return jsonb_build_object('ok', true, 'notify', jsonb_build_object('cand_id', k.id, 'solver_name', k.solver_name,
    'email_to', k.email_to, 'title', c.title, 'counter_price', nullif(p_price, 0), 'counter_terms', terms, 'counter_note', note,
    'bid_round', p.bid_round));
end $$;

-- select the winner: winner → selected, other live bids → not_selected, an engagement, challenge → engaged,
-- and a project.start job for the Project Planner agent (celine, T1.6) to write the milestones.
create or replace function public.bridge_client_accept(p_ch uuid, p_proposal uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c  public.challenges;
  p  public.proposals;
  k  public.bridge_candidates;
  eng uuid;
begin
  select * into c from public.challenges where id = p_ch for update;
  if c.id is null then raise exception 'This client link is not valid.' using errcode = 'P0002'; end if;
  p := public.bridge_open_bid(c, p_proposal);
  select * into k from public.bridge_candidates where id = p.candidate_id;

  update public.proposals set status = 'selected', decided_at = now() where id = p.id;
  update public.proposals set status = 'not_selected', decided_at = now()
   where challenge_id = c.id and id <> p.id and status = 'submitted';
  update public.challenges set selected_proposal_id = p.id, status = 'engaged' where id = c.id;
  insert into public.engagements (challenge_id, proposal_id, solver_type, solver_name, lead_email, agreement_type, agreement_status, status)
  values (c.id, p.id, k.solver_type, k.solver_name, k.email_to,
          case when k.solver_type = 'partner' then 'Service agreement' else 'Contract research' end, 'draft', 'active')
  on conflict (proposal_id) do update set status = 'active'
  returning id into eng;
  insert into public.jobs (kind, payload)
  values ('project.start', jsonb_build_object('challenge_id', c.id, 'proposal_id', p.id, 'engagement_id', eng));
  perform public.bridge_log(c.id, 'Selected', k.solver_name);

  return jsonb_build_object('ok', true, 'engagement_id', eng, 'notify', jsonb_build_object(
    'title', c.title,
    'winner', jsonb_build_object('cand_id', k.id, 'solver_name', k.solver_name, 'email_to', k.email_to, 'proposal_id', p.id),
    'others', coalesce((select jsonb_agg(jsonb_build_object('cand_id', o.id, 'solver_name', o.solver_name, 'email_to', o.email_to,
                         'proposal_id', x.id))
                        from public.proposals x join public.bridge_candidates o on o.id = x.candidate_id
                        where x.challenge_id = c.id and x.status = 'not_selected'), '[]'::jsonb)));
end $$;

create or replace function public.bridge_client_answer(p_ch uuid, p_qna uuid, p_answer text, p_by uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  a text := left(btrim(coalesce(p_answer, '')), 1000);
  n int;
begin
  if a = '' then raise exception 'Please type an answer.' using errcode = 'P0001'; end if;
  update public.qna set answer = a, answered_by = p_by, answered_at = now() where id = p_qna and challenge_id = p_ch;
  get diagnostics n = row_count;
  if n = 0 then raise exception 'Question not found on this challenge.' using errcode = 'P0002'; end if;
  return jsonb_build_object('ok', true);
end $$;

-- Live Agent View: progress without prices
create or replace function public.bridge_live(p_ch uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c public.challenges;
  sel public.bridge_candidates;
begin
  select * into c from public.challenges where id = p_ch;
  if c.id is null then raise exception 'Challenge not found.' using errcode = 'P0002'; end if;
  select k.* into sel from public.proposals p join public.bridge_candidates k on k.id = p.candidate_id
   where p.id = c.selected_proposal_id;
  return jsonb_build_object(
    'ok', true,
    'challenge', jsonb_build_object('challenge_id', c.id, 'code', c.code, 'title', c.title, 'status', c.status,
      'market_low', c.market_low, 'market_high', c.market_high, 'market_note', c.market_note, 'bid_deadline', c.bid_deadline,
      'updated_at', c.updated_at, 'owner', public.bridge_public_challenge(c) ->> 'owner')
      || coalesce((select jsonb_build_object('domain', b.domain, 'keywords', b.keywords, 'brief_summary', b.brief_summary,
            'success_kpi', b.success_kpi, 'track_research', b.track_research, 'track_partner', b.track_partner,
            'track_open', b.track_open, 'recommended_track', b.recommended_track)
           from public.challenge_briefs b where b.challenge_id = c.id), '{}'::jsonb),
    'runs', coalesce((select jsonb_agg(r order by r.started_at) from (
              select id as run_id, agent, status, started_at, left(coalesce(note, ''), 160) as note
              from public.agent_runs where challenge_id = c.id order by started_at desc limit 40) r), '[]'::jsonb),
    'cands', coalesce((select jsonb_agg(jsonb_build_object('cand_id', k.id, 'solver_type', k.solver_type, 'solver_name', k.solver_name,
              'org', k.org, 'rank', k.rank, 'score', k.score, 'evidence', k.evidence, 'response', k.response,
              'invited', k.sent_at is not null,
              'bid', exists (select 1 from public.proposals x where x.candidate_id = k.id and x.status <> 'withdrawn'))
              order by k.solver_type, k.rank) from public.bridge_candidates k where k.challenge_id = c.id), '[]'::jsonb),
    'bids', jsonb_build_object(
      'count', (select count(*) from public.proposals x where x.challenge_id = c.id and x.status <> 'withdrawn'),
      'countered', (select count(*) from public.proposals x where x.challenge_id = c.id and public.bridge_counter_open(x))),
    'selected', case when sel.id is null then null else jsonb_build_object('cand_id', sel.id, 'solver_name', sel.solver_name,
      'milestones', public.bridge_milestones(c.id, c.selected_proposal_id)) end);
end $$;

-- the solvers of a challenge, for generating their signed links (admin / Messenger only)
create or replace function public.bridge_link_targets(p_ch uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('cand_id', k.id, 'code', k.code, 'solver_name', k.solver_name,
           'solver_type', k.solver_type, 'response', k.response) order by k.solver_type, k.rank), '[]'::jsonb)
  from public.bridge_candidates k where k.challenge_id = p_ch
$$;

-- ======================================================================
-- only the Edge Function (service role) may call the bridge functions
-- ======================================================================
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'bridge\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', f.sig);
    end if;
  end loop;
end $$;

insert into public.app_settings (key, value)
  values ('site_url', 'https://neohxy.github.io/industrybridge-prototype/')
  on conflict (key) do nothing;
