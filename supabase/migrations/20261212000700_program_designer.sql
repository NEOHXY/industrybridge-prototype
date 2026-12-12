-- IndustryBridge · T1.7 (#16) part 2: one sentence -> full hackathon draft (PLAN.md 8.7.4). Safe to run more than once.
-- An organiser types one line; the program.design job fills ai_plans.draft section by section
-- (the page shows each part as it lands). Nothing is published without the organiser's own action.

alter table public.ai_plans add column if not exists draft    jsonb not null default '{}';  -- {brief, plan, rubric, poster_copy, outreach, library_refs, warnings}
alter table public.ai_plans add column if not exists sections jsonb not null default '{}';  -- {plan: 'ready' | 'failed', ...}
alter table public.ai_plans add column if not exists error    text;

-- Organiser (client role) or admin asks for a draft.
create or replace function public.request_program_design(p_brief text) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_plan uuid;
begin
  if auth.uid() is null or not (public.has_role('client') or public.is_admin()) then
    raise exception 'only organisers can generate a program';
  end if;
  if coalesce(length(trim(p_brief)), 0) < 10 or length(p_brief) > 500 then
    raise exception 'describe the program in one line (10-500 characters)';
  end if;
  insert into public.ai_plans (created_by, brief, status) values (auth.uid(), trim(p_brief), 'generating')
  returning id into v_plan;
  insert into public.jobs (kind, payload) values ('program.design', jsonb_build_object('plan_id', v_plan));
  return v_plan;
end $$;
revoke all on function public.request_program_design(text) from public, anon;
grant execute on function public.request_program_design(text) to authenticated;

-- The organiser's own action (publish_program, 8.7.4): turns a ready draft into a draft program they host,
-- with the milestones as modules. Dates and prize stay empty for the organiser to fill: never invented.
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
  insert into public.programs (name, host_id, theme, description, tracks, skills, format, status, min_team_size, max_team_size, is_demo)
  values (
    coalesce(p ->> 'program_name', v.program_name, 'New program'), auth.uid(), p ->> 'theme',
    p ->> 'description',
    coalesce(array(select jsonb_array_elements_text(p -> 'tracks')), '{}'),
    coalesce(array(select jsonb_array_elements_text(p -> 'skills')), '{}'),
    case when p ->> 'format' in ('online', 'physical', 'hybrid') then p ->> 'format' end,
    'draft',
    greatest(1, coalesce((p ->> 'min_team_size')::int, 1)),
    greatest(greatest(1, coalesce((p ->> 'min_team_size')::int, 1)), coalesce((p ->> 'max_team_size')::int, 5)),
    v.is_demo)
  returning id into v_prog;
  for m in select * from jsonb_array_elements(coalesce(v.draft -> 'milestones', '[]')) loop
    insert into public.modules (program_id, title, description, order_num, category, is_demo)
    values (v_prog, coalesce(m ->> 'title', 'Milestone'), m ->> 'description', i, 'milestone', v.is_demo);
    i := i + 1;
  end loop;
  update public.ai_plans set program_id = v_prog where id = p_plan;
  return v_prog;
end $$;
revoke all on function public.create_program_from_plan(uuid) from public, anon;
grant execute on function public.create_program_from_plan(uuid) to authenticated;
