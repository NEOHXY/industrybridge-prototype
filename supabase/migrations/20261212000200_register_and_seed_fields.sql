-- IndustryBridge · T1.2: columns the T0.8 demo content needs, and the register_solo RPC.
-- Safe to run more than once.

-- ---------- columns for information the seed carries that the first schema had no place for ----------
alter table public.programs          add column if not exists venue text;            -- "Melaka" from "Hybrid (Melaka + online)"
alter table public.team_members      add column if not exists position text;         -- role inside the team: "Lead / data", "UX"…
alter table public.user_prefs        add column if not exists alert_frequency text
  check (alert_frequency in ('daily', 'weekly'));
alter table public.hackathon_library add column if not exists kind text;             -- Hackathon, Competition, Innovation challenge
alter table public.sponsors          add column if not exists code text unique;      -- SP01
alter table public.organisations     add column if not exists code text unique;      -- ORG001

-- ---------- register_solo: sign up for a program alone ----------
-- One step for the caller: a one-person team (they lead it) in that program. Runs as the caller, so RLS applies,
-- and the team_members trigger enforces one team per program and the exclusive rule. All or nothing.
create or replace function public.register_solo(p_program uuid) returns uuid
language plpgsql security invoker set search_path = public as $$
declare
  me     uuid := auth.uid();
  prog   public.programs;
  who    text;
  t_id   uuid;
begin
  if me is null then
    raise exception 'Please sign in first.' using errcode = '28000';
  end if;

  select * into prog from public.programs where id = p_program;
  if prog.id is null then
    raise exception 'This program does not exist.' using errcode = 'P0002';
  end if;
  if prog.status <> 'open' or prog.review_status <> 'approved' then
    raise exception '"%" is not taking sign-ups.', prog.name using errcode = 'P0001';
  end if;
  if prog.deadline_registration is not null and prog.deadline_registration < current_date then
    raise exception 'Sign-ups for "%" closed on %.', prog.name, prog.deadline_registration using errcode = 'P0001';
  end if;
  if exists (select 1 from public.team_members where program_id = p_program and user_id = me) then
    raise exception 'You are already in a team for "%".', prog.name using errcode = 'P0001';
  end if;

  select coalesce(nullif(full_name, ''), 'Solo') into who from public.profiles where id = me;

  insert into public.teams (program_id, team_name, status, leader_id, registered_at)
  values (p_program, coalesce(who, 'Solo') || ' (solo)', 'registered', me, now())
  returning id into t_id;

  insert into public.team_members (team_id, program_id, user_id, role)
  values (t_id, p_program, me, 'leader');

  return t_id;
end $$;

revoke all on function public.register_solo(uuid) from public, anon;
grant execute on function public.register_solo(uuid) to authenticated;
