-- IndustryBridge · the Open route: a problem that no expert or company fits becomes a student hackathon, and its results go
-- back to the challenge and to Jira. Safe to run more than once. Needs 20261212000700_program_designer.sql,
-- 20261212300100_bridge_agents.sql and 20261223100200_jira_send.sql. Only adds: programs without a challenge are untouched.
--
--   open_text(challenge)                 a suggestion for what students may read, without the company's name
--   open_to_students(challenge, text)    the text the client approved → job program.design (plan, milestones, rubric …)
--   open_hackathon(plan, dates …)        the client publishes it: program open, challenge on the Open route
--   → triggers → job jira.notify         "hackathon" (published), "judged" (AI jury), "final" (the client's own decision)
--
-- The problem itself stays private: only the approved text reaches the Program Designer and the students.

alter table public.ai_plans add column if not exists challenge_id uuid references public.challenges (id) on delete set null;
create index if not exists ai_plans_challenge_idx on public.ai_plans (challenge_id) where challenge_id is not null;
create index if not exists programs_challenge_idx on public.programs (challenge_id) where challenge_id is not null;

-- The brief in at most 500 characters. The client reads and edits it before anybody else sees it.
create or replace function public.open_text(p_ch uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare c public.challenges; b public.challenge_briefs; v text; v_org text;
begin
  select * into c from public.challenges where id = p_ch;
  if c.id is null or not public.owns_challenge(p_ch) then raise exception 'challenge not found' using errcode = 'P0002'; end if;
  select * into b from public.challenge_briefs where challenge_id = p_ch;
  v := trim(regexp_replace(rtrim(c.title, '. ') || '. ' || coalesce(b.brief_summary, '') || coalesce(' Goal: ' || rtrim(nullif(trim(b.success_kpi), ''), '. ') || '.', ''), '\s+', ' ', 'g'));
  select name into v_org from public.organisations where id = c.org_id;
  if v_org is not null then
    v := replace(v, v_org, 'the company');
    v_org := trim(regexp_replace(v_org, '\s*(\(.*|sdn\.?\s*bhd.*|berhad.*|bhd.*)$', '', 'i'));
    if length(v_org) > 2 then v := replace(v, v_org, 'the company'); end if;
  end if;
  return case when length(v) <= 500 then v else trim(regexp_replace(left(v, 500), '[^.!?]*$', '')) end;
end $$;

-- The client opens the problem. Possible while nobody has made a bid.
create or replace function public.open_to_students(p_ch uuid, p_text text) returns uuid
language plpgsql security definer set search_path = public as $$
declare c public.challenges; v_text text := trim(regexp_replace(coalesce(p_text, ''), '\s+', ' ', 'g')); v_plan uuid;
begin
  if auth.uid() is null or not (public.has_role('client') or public.is_admin()) then raise exception 'Only a company can open a problem to students.' using errcode = 'P0001'; end if;
  c := public.challenge_step_check(p_ch, array['briefed', 'shortlisted', 'invited', 'receiving']);
  if exists (select 1 from public.proposals where challenge_id = p_ch and status = 'submitted') then
    raise exception 'A bid is in for this problem. Decide on it first.' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.programs where challenge_id = p_ch and status in ('open', 'closed')) then
    raise exception 'This problem is already open to students.' using errcode = 'P0001';
  end if;
  if length(v_text) < 40 or length(v_text) > 500 then
    raise exception 'Tell students about the problem in 40 to 500 characters.' using errcode = 'P0001';
  end if;
  select id into v_plan from public.ai_plans where challenge_id = p_ch and status = 'generating' and created_at > now() - interval '15 minutes' limit 1;
  if v_plan is not null then return v_plan; end if;           -- pressed twice
  insert into public.ai_plans (created_by, brief, status, challenge_id, is_demo) values (auth.uid(), v_text, 'generating', p_ch, c.is_demo) returning id into v_plan;
  insert into public.jobs (kind, payload) values ('program.design', jsonb_build_object('plan_id', v_plan, 'challenge_id', p_ch));
  return v_plan;
end $$;

-- One press: the plan becomes a program with the client's own dates and prize, and students see it on Discover.
-- The company's name is only shown when the client says so.
create or replace function public.open_hackathon(p_plan uuid, p_register date, p_submit date, p_prize numeric default null, p_name text default null,
  p_description text default null, p_show_company boolean default false) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v public.ai_plans; c public.challenges; v_prog uuid; v_org text;
  v_today date := (now() at time zone 'Asia/Kuala_Lumpur')::date;
  v_name text := nullif(trim(p_name), ''); v_desc text := nullif(trim(p_description), '');
begin
  select * into v from public.ai_plans where id = p_plan for update;
  if v.id is null or v.created_by is distinct from auth.uid() or v.challenge_id is null then raise exception 'plan not found' using errcode = 'P0002'; end if;
  c := public.challenge_step_check(v.challenge_id, array['briefed', 'shortlisted', 'invited', 'receiving']);
  if exists (select 1 from public.programs where challenge_id = c.id and status in ('open', 'closed')) then
    raise exception 'This problem is already open to students.' using errcode = 'P0001';
  end if;
  if p_register is null or p_submit is null then raise exception 'Add the day sign-ups close and the day entries close.' using errcode = 'P0001'; end if;
  if p_register < v_today then raise exception 'The day sign-ups close is in the past.' using errcode = 'P0001'; end if;
  if p_submit < p_register then raise exception 'Entries must close after sign-ups close.' using errcode = 'P0001'; end if;
  if v_desc ~ '\[[^\]]+\]' or v_name ~ '\[[^\]]+\]' then raise exception 'Replace the words in square brackets first.' using errcode = 'P0001'; end if;
  v_prog := public.create_program_from_plan(p_plan);
  select name into v_org from public.organisations where id = c.org_id;
  update public.programs set
    name = left(coalesce(v_name, name), 120), description = coalesce(left(v_desc, 4000), description),
    deadline_registration = p_register, deadline_submission = p_submit, prize_pool_rm = p_prize,
    host_org = case when p_show_company and v_org is not null then v_org else 'A company in ' || coalesce(nullif(c.location_state, ''), 'Malaysia') end,
    challenge_id = c.id, status = 'open'
   where id = v_prog;
  return v_prog;
end $$;

-- same as before, and the program remembers the problem it came from
create or replace function public.create_program_from_plan(p_plan uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v ai_plans%rowtype;
  p jsonb;
  v_prog uuid;
  m jsonb;
  i int := 0;
begin
  select * into v from public.ai_plans where id = p_plan;
  if v.id is null or (v.created_by <> auth.uid() and not public.is_admin()) then raise exception 'plan not found'; end if;
  if v.status <> 'ready' then raise exception 'plan is not ready'; end if;
  if v.program_id is not null then return v.program_id; end if;
  p := v.draft -> 'plan';
  insert into public.programs (name, host_id, theme, description, tracks, skills, format, status, min_team_size, max_team_size, is_demo, challenge_id)
  values (
    coalesce(p ->> 'program_name', v.program_name, 'New program'), auth.uid(), p ->> 'theme',
    p ->> 'description',
    coalesce(array(select jsonb_array_elements_text(p -> 'tracks')), '{}'),
    coalesce(array(select jsonb_array_elements_text(p -> 'skills')), '{}'),
    case when p ->> 'format' in ('online', 'physical', 'hybrid') then p ->> 'format' end,
    'draft',
    greatest(1, coalesce((p ->> 'min_team_size')::int, 1)),
    greatest(greatest(1, coalesce((p ->> 'min_team_size')::int, 1)), coalesce((p ->> 'max_team_size')::int, 5)),
    v.is_demo, v.challenge_id)
  returning id into v_prog;
  for m in select * from jsonb_array_elements(coalesce(v.draft -> 'milestones', '[]')) loop
    insert into public.modules (program_id, title, description, order_num, category, is_demo)
    values (v_prog, coalesce(m ->> 'title', 'Milestone'), m ->> 'description', i, 'milestone', v.is_demo);
    i := i + 1;
  end loop;
  update public.ai_plans set program_id = v_prog where id = p_plan;
  return v_prog;
end $$;

revoke all on function public.open_text(uuid), public.open_to_students(uuid, text), public.create_program_from_plan(uuid),
  public.open_hackathon(uuid, date, date, numeric, text, text, boolean) from public, anon;
grant execute on function public.open_text(uuid), public.open_to_students(uuid, text), public.create_program_from_plan(uuid),
  public.open_hackathon(uuid, date, date, numeric, text, text, boolean) to authenticated;

-- ---------- back to the challenge and to Jira ----------
-- The challenge a program belongs to, only if its host runs that challenge too. A host can write any challenge id into its own
-- program, so without this check a stranger's program could write into a company's Jira.
create or replace function public.challenge_of_program(p uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select c.id from public.programs g join public.challenges c on c.id = g.challenge_id
  where g.id = p and g.host_id is not null
    and (c.owner_id = g.host_id or exists (select 1 from public.org_members m where m.org_id = c.org_id and m.user_id = g.host_id))
$$;
revoke all on function public.challenge_of_program(uuid) from public, anon, authenticated;

create or replace function public.open_on_program() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_ch uuid;
begin
  if new.status = 'open' and new.challenge_id is not null and (tg_op = 'INSERT' or old.status is distinct from 'open') then
    v_ch := public.challenge_of_program(new.id);
    if v_ch is not null then
      update public.challenges set program_id = new.id, selected_track = 'open' where id = v_ch;
      perform public.jira_queue(v_ch, 'hackathon', 'hackathon:' || new.id, jsonb_build_object('program_id', new.id));
    end if;
  end if;
  return null;
end $$;
drop trigger if exists programs_open_route on public.programs;
create trigger programs_open_route after insert or update of status on public.programs for each row execute function public.open_on_program();

create or replace function public.open_on_verdict() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_ch uuid;
begin
  select public.challenge_of_program(s.program_id) into v_ch from public.submissions s where s.id = new.submission_id;
  if v_ch is not null then perform public.jira_queue(v_ch, 'judged', 'judged:' || new.id, jsonb_build_object('review_id', new.id)); end if;
  return null;
end $$;
drop trigger if exists ai_jury_reviews_open_route on public.ai_jury_reviews;
create trigger ai_jury_reviews_open_route after insert on public.ai_jury_reviews for each row execute function public.open_on_verdict();

create or replace function public.open_on_score() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_ch uuid;
begin
  if new.source <> 'human' then return null; end if;
  select public.challenge_of_program(s.program_id) into v_ch from public.submissions s where s.id = new.submission_id;
  if v_ch is not null then perform public.jira_queue(v_ch, 'final', 'final:' || new.id, jsonb_build_object('score_id', new.id)); end if;
  return null;
end $$;
drop trigger if exists scores_open_route on public.scores;
create trigger scores_open_route after insert on public.scores for each row execute function public.open_on_score();

-- the page behind the link in the Jira comment: the same as before, plus the hackathon with its entries
create or replace function public.jira_shortlist(p_ch uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.challenges; l public.jira_links; g public.programs;
begin
  select * into l from public.jira_links where challenge_id = p_ch;
  select * into c from public.challenges where id = p_ch;
  if l.challenge_id is null or c.id is null then raise exception 'This challenge did not come from Jira.' using errcode = 'P0002'; end if;
  select * into g from public.programs where id = c.program_id and status <> 'draft' and public.challenge_of_program(id) = c.id;
  return jsonb_build_object('ok', true, 'status', c.status, 'title', c.title, 'selected_track', c.selected_track,
    'issue', jsonb_build_object('key', l.issue_key, 'url', l.issue_url),
    'brief', (select to_jsonb(b) - 'challenge_id' - 'updated_at' from public.challenge_briefs b where b.challenge_id = c.id),
    'hackathon', case when g.id is null then null else jsonb_build_object('id', g.id, 'name', g.name, 'status', g.status, 'shown_as', g.host_org,
      'deadline_registration', g.deadline_registration, 'deadline_submission', g.deadline_submission, 'prize_pool_rm', g.prize_pool_rm,
      'teams', (select count(*) from public.teams t where t.program_id = g.id and t.status <> 'withdrawn'),
      'entries', coalesce((select jsonb_agg(jsonb_build_object('title', s.title, 'team', t.team_name, 'status', s.status, 'submitted_at', s.submitted_at,
                   'ai', (select x.total from public.scores x where x.submission_id = s.id and x.source = 'ai' order by x.judged_at desc limit 1),
                   'final', (select x.total from public.scores x where x.submission_id = s.id and x.source = 'human' order by x.judged_at desc limit 1)) order by s.submitted_at)
                 from public.submissions s left join public.teams t on t.id = s.team_id where s.program_id = g.id), '[]'::jsonb)) end,
    'candidates', coalesce((select jsonb_agg(jsonb_build_object('id', k.id, 'type', k.solver_type, 'name', k.solver_name, 'org', k.org,
                     'score', k.score, 'evidence', k.evidence, 'invited', k.sent_at is not null, 'response', k.response) order by k.solver_type, k.rank)
                   from public.bridge_candidates k where k.challenge_id = c.id), '[]'::jsonb));
end $$;
revoke all on function public.jira_shortlist(uuid) from public, anon, authenticated;
grant execute on function public.jira_shortlist(uuid) to service_role;
