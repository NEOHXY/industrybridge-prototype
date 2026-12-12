-- IndustryBridge · T1.4 (#13, M29): read tools for the MCP servers ib-data and ib-match (PLAN.md 8.7).
-- Safe to run more than once.
--
-- Every tool is one mcp_* function. The Edge Functions ib-data / ib-match call them with the CALLER's key
-- (the publishable key for visitors, the user's JWT when logged in), so Row Level Security decides what comes back:
-- these functions are SECURITY INVOKER, except mcp_search_experts, which reads expert_embeddings (no policy on
-- purpose) and applies the experts_read rule itself. "MCP reads, registered actions write": nothing here writes.
-- Ids: every tool takes a uuid or the readable code (P001, T001, CH001, IB-…).

-- how many words of q (2+ letters) appear in hay; 0 when nothing matches.
-- Short words (AI, IoT, UX) must match a whole word, so "AI" does not match "maintenance".
create or replace function public.mcp_hits(hay text, q text) returns int
language sql immutable set search_path = public as $$
  select count(*)::int from regexp_split_to_table(lower(coalesce(q, '')), '[^[:alnum:]]+') w
  where length(w) >= 2
    and case when length(w) <= 3 then lower(coalesce(hay, '')) ~ ('\m' || w || '\M')
             else position(w in lower(coalesce(hay, ''))) > 0 end
$$;

create or replace function public.mcp_limit(n int, dflt int default 10) returns int
language sql immutable as $$ select least(greatest(coalesce(n, dflt), 1), 50) $$;

create or replace function public.mcp_need_login() returns void
language plpgsql stable as $$
begin
  if auth.uid() is null then raise exception 'Log in to use this tool.' using errcode = 'P0001'; end if;
end $$;

-- a program by uuid or code, as the caller sees it (RLS)
create or replace function public.mcp_program_id(p text) returns uuid
language sql stable set search_path = public as $$
  select id from public.programs where id::text = p or upper(code) = upper(p) limit 1
$$;

-- ======================================================================
-- ib-data
-- ======================================================================
create or replace function public.mcp_search_programs(p_query text default null, p_kind text default null,
  p_status text default null, p_limit int default 10) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(x order by x.hits desc, x.deadline_registration nulls last), '[]'::jsonb) from (
    select id, code, name, host_org, kind, theme, format, venue, status, tracks, skills,
           starts_on, deadline_registration, deadline_submission, ends_on, prize_pool_rm, min_team_size, max_team_size, exclusive,
           public.mcp_hits(concat_ws(' ', name, theme, description, host_org, venue, array_to_string(tracks, ' '), array_to_string(skills, ' ')), p_query) as hits
    from public.programs
    where (p_kind is null or kind = p_kind) and (p_status is null or status = p_status)
      and (coalesce(trim(p_query), '') = '' or public.mcp_hits(concat_ws(' ', name, theme, description, host_org, venue,
             array_to_string(tracks, ' '), array_to_string(skills, ' ')), p_query) > 0)
    order by hits desc, deadline_registration nulls last
    limit public.mcp_limit(p_limit)) x
$$;

create or replace function public.mcp_get_program(p_program text) returns jsonb
language sql stable set search_path = public as $$
  select to_jsonb(p) - 'host_id' - 'claimed_by' - 'hidden_reason'
    || jsonb_build_object(
      'modules', (select coalesce(jsonb_agg(jsonb_build_object('title', m.title, 'category', m.category,
                    'duration_min', m.duration_min, 'locked', m.is_locked) order by m.order_num), '[]'::jsonb)
                  from public.modules m where m.program_id = p.id),
      'teams', (select count(*) from public.teams t where t.program_id = p.id),
      'open_rooms', (select count(*) from public.rooms r where r.program_id = p.id and r.status = 'open'))
  from public.programs p where p.id = public.mcp_program_id(p_program)
$$;

-- no id: your own profile (with email and roles); with an id: the public card (no email)
create or replace function public.mcp_get_profile(p_user uuid default null) returns jsonb
language plpgsql stable set search_path = public as $$
begin
  perform public.mcp_need_login();
  if p_user is null or p_user = auth.uid() then
    return (select to_jsonb(p) || jsonb_build_object('roles',
              (select coalesce(jsonb_agg(role order by role), '[]'::jsonb) from public.user_roles where user_id = p.id))
            from public.profiles p where p.id = auth.uid());
  end if;
  return (select to_jsonb(c) from public.profile_cards c where c.id = p_user);
end $$;

-- people in this program who are still on their own (solo team), best skill match first.
-- p_skills empty: matched against what the caller is looking for.
create or replace function public.mcp_find_teammates(p_program text, p_skills text[] default null, p_limit int default 10)
returns jsonb language plpgsql stable set search_path = public as $$
declare prog uuid := public.mcp_program_id(p_program); want text[];
begin
  perform public.mcp_need_login();
  if prog is null then return '[]'::jsonb; end if;
  want := coalesce(nullif(p_skills, '{}'), (select looking_for from public.profiles where id = auth.uid()), '{}');
  return (select coalesce(jsonb_agg(x order by x.match desc, x.full_name), '[]'::jsonb) from (
    select c.id as user_id, c.full_name, c.university, c.title, c.skills, c.looking_for, t.code as solo_team,
           public.mcp_hits(concat_ws(' ', array_to_string(c.skills, ' '), c.title, c.bio), array_to_string(want, ' ')) as match
    from public.team_members tm
    join public.teams t on t.id = tm.team_id
    join public.profile_cards c on c.id = tm.user_id
    where tm.program_id = prog and tm.user_id <> auth.uid()
      and (select count(*) from public.team_members o where o.team_id = tm.team_id) = 1
    order by match desc, c.full_name
    limit public.mcp_limit(p_limit)) x);
end $$;

create or replace function public.mcp_list_rooms(p_program text) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id, 'code', r.code, 'description', r.description, 'need', r.need, 'status', r.status,
      'megaphone_at', r.megaphone_at, 'has_team', r.team_id is not null,
      'members', (select count(*) from public.room_members m where m.room_id = r.id and m.state = 'accepted'),
      'requests', (select count(*) from public.room_members m where m.room_id = r.id and m.state in ('requested', 'invited')))
    order by r.megaphone_at desc nulls last, r.created_at), '[]'::jsonb)
  from public.rooms r where r.program_id = public.mcp_program_id(p_program)
$$;

-- a team by uuid/code, or (p_program only) the caller's own team in that program
create or replace function public.mcp_get_team(p_team text default null, p_program text default null) returns jsonb
language plpgsql stable set search_path = public as $$
declare tid uuid;
begin
  perform public.mcp_need_login();
  if p_team is not null then
    select id into tid from public.teams where id::text = p_team or upper(code) = upper(p_team) limit 1;
  else
    select team_id into tid from public.team_members where user_id = auth.uid() and program_id = public.mcp_program_id(p_program);
  end if;
  return (select to_jsonb(t) || jsonb_build_object(
      'program', (select jsonb_build_object('code', p.code, 'name', p.name) from public.programs p where p.id = t.program_id),
      'members', (select coalesce(jsonb_agg(jsonb_build_object('user_id', m.user_id, 'name', c.full_name, 'skills', c.skills,
                    'role', m.role, 'position', m.position) order by m.joined_at), '[]'::jsonb)
                  from public.team_members m left join public.profile_cards c on c.id = m.user_id where m.team_id = t.id))
    from public.teams t where t.id = tid);
end $$;

create or replace function public.mcp_get_submission(p_submission text) returns jsonb
language sql stable set search_path = public as $$
  select to_jsonb(s) - 'submitted_by' || jsonb_build_object(
      'team', (select team_name from public.teams t where t.id = s.team_id),
      'program', (select name from public.programs p where p.id = s.program_id))
  from public.submissions s
  where s.id::text = p_submission or upper(s.receipt_code) = upper(p_submission)
  limit 1
$$;

create or replace function public.mcp_search_library(p_query text default null, p_kind text default null, p_limit int default 10)
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(x order by x.hits desc, x.held_on desc nulls last), '[]'::jsonb) from (
    select code, title, kind, held_on, date_label, organiser, city, type, topic, sponsors_text, participants, prize, winner, source_url,
           public.mcp_hits(concat_ws(' ', title, topic, organiser, city, type, sponsors_text, winner), p_query) as hits
    from public.hackathon_library
    where (p_kind is null or kind ilike p_kind)
      and (coalesce(trim(p_query), '') = '' or public.mcp_hits(concat_ws(' ', title, topic, organiser, city, type, sponsors_text, winner), p_query) > 0)
    order by hits desc, held_on desc nulls last
    limit public.mcp_limit(p_limit)) x
$$;

-- ======================================================================
-- ib-match
-- ======================================================================
-- Vector search when the Edge Function could embed the query (Gemini 768 or ILMU bge-m3 1024, never mixed),
-- keyword search otherwise. SECURITY DEFINER only to read expert_embeddings; the experts_read rule is applied
-- by hand and contact emails (expert_contacts) are never touched.
create or replace function public.mcp_search_experts(p_query text default null, p_vec extensions.vector(768) default null,
  p_vec_bge extensions.vector(1024) default null, p_limit int default 10) returns jsonb
language sql stable security definer set search_path = public, extensions as $$
  with visible as (
    select e.* from public.experts e where not e.hidden or e.claimed_by = auth.uid() or public.is_admin()
  ), scored as (
    select v.*, case
        when p_vec is not null then 1 - (x.embedding <=> p_vec)
        when p_vec_bge is not null then 1 - (x.embedding_bge <=> p_vec_bge)
      end as similarity,
      public.mcp_hits(concat_ws(' ', v.name, v.title, v.faculty, v.department, v.university, array_to_string(v.fields, ' '),
        (select string_agg(title, ' ') from public.publications pb where pb.expert_id = v.id)), p_query) as hits
    from visible v left join public.expert_embeddings x on x.expert_id = v.id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'code', s.code, 'name', s.name, 'title', s.title, 'university', s.university, 'faculty', s.faculty,
      'department', s.department, 'fields', s.fields, 'h_index', s.h_index, 'citations', s.citations,
      'open_to_industry', s.open_to_industry, 'profile_url', s.profile_url,
      'similarity', round(s.similarity::numeric, 4), 'keyword_hits', s.hits,
      'method', case when p_vec is not null or p_vec_bge is not null then 'vector' else 'keyword' end,
      'top_publications', (select coalesce(jsonb_agg(t.title), '[]'::jsonb) from (select title from public.publications pb
                           where pb.expert_id = s.id order by citations desc nulls last limit 3) t))
    order by s.similarity desc nulls last, s.hits desc, s.citations desc nulls last), '[]'::jsonb)
  from (select * from scored
        where case when p_vec is not null or p_vec_bge is not null then similarity is not null
                   else coalesce(trim(p_query), '') = '' or hits > 0 end
        order by similarity desc nulls last, hits desc, citations desc nulls last
        limit public.mcp_limit(p_limit)) s
$$;

create or replace function public.mcp_search_partners(p_query text default null, p_state text default null, p_limit int default 10)
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(x order by x.hits desc, x.verified desc, x.company), '[]'::jsonb) from (
    select p.id, p.code, p.company, p.website, p.state, p.size, p.services, p.clients, p.verified,
           (select coalesce(jsonb_agg(jsonb_build_object('title', pp.title, 'client', pp.client, 'industry', pp.industry,
                     'tech', pp.tech, 'year', pp.year) order by pp.year desc nulls last), '[]'::jsonb)
            from public.partner_projects pp where pp.partner_id = p.id) as projects,
           public.mcp_hits(concat_ws(' ', p.company, p.services, p.clients, p.state,
             (select string_agg(concat_ws(' ', pp.title, pp.industry, pp.tech), ' ') from public.partner_projects pp where pp.partner_id = p.id)),
             p_query) as hits
    from public.partners p
    where (p_state is null or p.state ilike p_state)
    order by hits desc, p.verified desc, p.company) x
  where coalesce(trim(p_query), '') = '' or x.hits > 0
  limit public.mcp_limit(p_limit)
$$;

-- a challenge by uuid or code (logged in; RLS: the client side, or a public challenge past briefing).
-- The market range and comparison are the client's working notes: only the client side gets them.
-- SECURITY DEFINER so a solver finds the challenge they bid on (challenges_read is for the client side); it only
-- answers for a party to the challenge or a challenge the caller may see anyway, and returns nothing else.
create or replace function public.mcp_party(c public.challenges) returns boolean
language sql stable security definer set search_path = public as $$
  select public.owns_challenge(c.id)
      or (c.confidentiality = 'public' and c.status not in ('draft', 'briefing') and auth.uid() is not null)
      or exists (select 1 from public.candidates k where k.challenge_id = c.id and public.is_candidate(k.id))
$$;

create or replace function public.mcp_challenge_id(p text) returns uuid
language sql stable security definer set search_path = public as $$
  select id from public.challenges c where (c.id::text = p or upper(c.code) = upper(p)) and public.mcp_party(c) limit 1
$$;

-- code and title of a challenge the caller is a party to (for bids and offers)
create or replace function public.mcp_challenge_label(p uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('code', c.code, 'title', c.title) from public.challenges c where c.id = p and public.mcp_party(c)
$$;

create or replace function public.mcp_get_challenge(p_challenge text) returns jsonb
language sql stable set search_path = public as $$
  select case when public.owns_challenge(c.id) then to_jsonb(c)
              else to_jsonb(c) - 'market_low' - 'market_high' - 'market_note' - 'compare_summary' - 'selected_proposal_id' end
         - 'owner_id'
         || jsonb_build_object('brief', (select to_jsonb(b) - 'challenge_id' from public.challenge_briefs b where b.challenge_id = c.id),
                               'is_client', public.owns_challenge(c.id))
  from public.challenges c where c.id = public.mcp_challenge_id(p_challenge)
$$;

-- bids on a challenge: the client sees every bid, a solver only their own (sealed bids, RLS)
create or replace function public.mcp_list_proposals(p_challenge text) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', p.id, 'solver', coalesce(e.name, pa.company), 'solver_type', k.solver_type,
      'approach', p.approach, 'weeks', p.weeks, 'cost_rm', p.cost_rm, 'team', p.team, 'students', p.students,
      'payment_terms', p.payment_terms, 'ip_terms', p.ip_terms, 'support_months', p.support_months,
      'vs_market', p.vs_market, 'bid_round', p.bid_round, 'status', p.status, 'submitted_at', p.submitted_at,
      'ai_score', p.ai_score, 'ai_strengths', p.ai_strengths, 'ai_gaps', p.ai_gaps,
      'counter_price', p.counter_price, 'counter_status', p.counter_status)
    order by p.submitted_at nulls last), '[]'::jsonb)
  from public.proposals p
  left join public.candidates k on k.id = p.candidate_id
  left join public.experts e on e.id = k.expert_id
  left join public.partners pa on pa.id = k.partner_id
  where p.challenge_id = public.mcp_challenge_id(p_challenge)
$$;

-- counter-offers the caller sent (client) or received (solver), optionally for one challenge.
-- Until the personal-agent offers table (8.7.1, Phase 2) exists, an offer is a proposal's counter.
create or replace function public.mcp_get_offers(p_challenge text default null) returns jsonb
language plpgsql stable set search_path = public as $$
begin
  perform public.mcp_need_login();
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'proposal_id', p.id, 'challenge', l ->> 'code', 'title', l ->> 'title', 'bid_round', p.bid_round,
      'bid_price', p.cost_rm, 'counter_price', p.counter_price, 'counter_terms', p.counter_terms,
      'counter_note', p.counter_note, 'counter_status', p.counter_status, 'proposal_status', p.status)
    order by l ->> 'code', p.bid_round), '[]'::jsonb)
  from public.proposals p cross join lateral public.mcp_challenge_label(p.challenge_id) l
  where (p.counter_price is not null or p.counter_terms is not null)
    and (p_challenge is null or p.challenge_id = public.mcp_challenge_id(p_challenge)));
end $$;

-- ======================================================================
-- who may call: the API roles only (the Edge Functions pass the caller's key)
-- ======================================================================
do $$
declare f text;
begin
  foreach f in array array[
    'mcp_hits(text, text)', 'mcp_limit(int, int)', 'mcp_need_login()', 'mcp_program_id(text)', 'mcp_challenge_id(text)',
    'mcp_party(public.challenges)', 'mcp_challenge_label(uuid)',
    'mcp_search_programs(text, text, text, int)', 'mcp_get_program(text)', 'mcp_get_profile(uuid)',
    'mcp_find_teammates(text, text[], int)', 'mcp_list_rooms(text)', 'mcp_get_team(text, text)', 'mcp_get_submission(text)',
    'mcp_search_library(text, text, int)', 'mcp_search_experts(text, extensions.vector, extensions.vector, int)',
    'mcp_search_partners(text, text, int)', 'mcp_get_challenge(text)', 'mcp_list_proposals(text)', 'mcp_get_offers(text)']
  loop
    execute format('revoke all on function public.%s from public', f);
    execute format('grant execute on function public.%s to anon, authenticated, service_role', f);
  end loop;
end $$;
