-- IndustryBridge · the funding step (PLAN.md 8.10): which government money a project can apply for, and a first draft of the
-- application. Safe to run again. Needs 20261212300100_bridge_agents and 20261223100100_jira_bridge. Only adds: no existing
-- table or function changes.
--
--   save_funding_facts(challenge, facts)               the company's answers to one short form
--   request_funding_draft(challenge, scheme, bid)      → job funding.draft (one at a time; 6 a day per problem, 30 a day in all)
--   funding_drafts                                     one row per draft; when it is ready, a comment goes to a linked Jira work item
--
-- The rules of the schemes are not here: they are code in supabase/functions/_shared/funding.js. Nothing is sent to an agency.

create table if not exists public.funding_facts (
  challenge_id  uuid primary key references public.challenges (id) on delete cascade,
  facts         jsonb not null,             -- { sector, sales (band), stage, staff, years, malaysian, big_group, product, other_grant, kwh }
  saved_by      uuid references public.profiles (id) on delete set null,
  updated_at    timestamptz not null default now()
);

create table if not exists public.funding_drafts (
  id            uuid primary key default gen_random_uuid(),
  challenge_id  uuid not null references public.challenges (id) on delete cascade,
  proposal_id   uuid references public.proposals (id) on delete cascade,
  scheme        text not null check (scheme in ('pprn', 'crest', 'smart_tech_up', 'pemacu')),
  status        text not null default 'writing' check (status in ('writing', 'ready', 'failed')),
  draft         jsonb,                      -- { title, sections, outputs, money, weeks, solver, scheme, questions, removed, checked }
  error         text,
  asked_by      uuid references public.profiles (id) on delete set null,
  is_demo       boolean not null default false,
  created_at    timestamptz not null default now(),
  finished_at   timestamptz
);
create index if not exists funding_drafts_challenge_idx on public.funding_drafts (challenge_id, created_at desc);
create unique index if not exists funding_drafts_one_at_a_time on public.funding_drafts (challenge_id) where status = 'writing';

alter table public.funding_facts  enable row level security;
alter table public.funding_drafts enable row level security;
drop policy if exists funding_facts_read on public.funding_facts;
create policy funding_facts_read on public.funding_facts for select to authenticated using (public.owns_challenge(challenge_id));
drop policy if exists funding_drafts_read on public.funding_drafts;
create policy funding_drafts_read on public.funding_drafts for select to authenticated using (public.owns_challenge(challenge_id));
revoke all on public.funding_facts, public.funding_drafts from anon, authenticated;   -- people write through the functions below
grant select on public.funding_facts, public.funding_drafts to authenticated;

create or replace function public.save_funding_facts(p_ch uuid, p_facts jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v jsonb; n text;
begin
  if auth.uid() is null then raise exception 'Log in first.' using errcode = 'P0001'; end if;
  if not public.owns_challenge(p_ch) then raise exception 'challenge not found' using errcode = 'P0002'; end if;
  if coalesce(p_facts ->> 'sector', '') not in ('manufacturing', 'services') then raise exception 'Pick what your company does.' using errcode = 'P0001'; end if;
  if coalesce(p_facts ->> 'sales', '') !~ '^s[1-8]$' then raise exception 'Pick your yearly sales.' using errcode = 'P0001'; end if;
  if coalesce(p_facts ->> 'stage', '') not in ('idea', 'lab', 'trial', 'plant', 'unknown') then raise exception 'Pick how far the solution is.' using errcode = 'P0001'; end if;
  foreach n in array array['staff', 'years'] loop
    if coalesce(p_facts ->> n, '') !~ '^[0-9]{1,6}$' then raise exception 'Enter the number of people and years as whole numbers.' using errcode = 'P0001'; end if;
  end loop;
  if coalesce(p_facts ->> 'kwh', '0') !~ '^[0-9]{1,9}$' then raise exception 'Enter the electricity as a whole number of kWh.' using errcode = 'P0001'; end if;
  v := jsonb_build_object('sector', p_facts ->> 'sector', 'sales', p_facts ->> 'sales', 'stage', p_facts ->> 'stage',
    'staff', (p_facts ->> 'staff')::int, 'years', (p_facts ->> 'years')::int, 'kwh', (p_facts ->> 'kwh')::int,
    'malaysian', coalesce(p_facts ->> 'malaysian', '') = 'true', 'big_group', coalesce(p_facts ->> 'big_group', '') = 'true',
    'product', coalesce(p_facts ->> 'product', '') = 'true', 'other_grant', coalesce(p_facts ->> 'other_grant', '') = 'true');
  insert into public.funding_facts (challenge_id, facts, saved_by) values (p_ch, v, auth.uid())
    on conflict (challenge_id) do update set facts = excluded.facts, saved_by = excluded.saved_by, updated_at = now();
  return v;
end $$;

create or replace function public.request_funding_draft(p_ch uuid, p_scheme text, p_proposal uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare c public.challenges; v_id uuid; v_day timestamptz := now() - interval '24 hours';
begin
  if auth.uid() is null then raise exception 'Log in first.' using errcode = 'P0001'; end if;
  c := public.challenge_step_check(p_ch, array['receiving', 'comparing', 'selecting', 'negotiating', 'engaged']);
  if coalesce(p_scheme, '') not in ('pprn', 'crest', 'smart_tech_up', 'pemacu') then raise exception 'There is no draft for this scheme.' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.funding_facts where challenge_id = p_ch) then raise exception 'Answer the questions about your company first.' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.challenge_briefs where challenge_id = p_ch) then raise exception 'Write the brief first.' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.proposals where id = p_proposal and challenge_id = p_ch and status in ('submitted', 'selected')) then
    raise exception 'Pick a bid of this challenge.' using errcode = 'P0001';
  end if;
  if c.selected_proposal_id is not null and c.selected_proposal_id <> p_proposal then raise exception 'You already selected another solver.' using errcode = 'P0001'; end if;
  -- a draft whose job was lost must not block the next one
  update public.funding_drafts set status = 'failed', error = 'This draft was not finished. Please try again.', finished_at = now()
   where challenge_id = p_ch and status = 'writing' and created_at < now() - interval '30 minutes';
  select id into v_id from public.funding_drafts where challenge_id = p_ch and status = 'writing';
  if v_id is not null then return v_id; end if;                    -- pressed twice
  if (select count(*) from public.funding_drafts where challenge_id = p_ch and created_at > v_day) >= 6 then
    raise exception 'Six drafts were written today for this problem. Try again tomorrow.' using errcode = 'P0001';
  end if;
  if (select count(*) from public.funding_drafts where created_at > v_day) >= 30 then
    raise exception 'The free AI of today is used up. Try again tomorrow.' using errcode = 'P0001';
  end if;
  insert into public.funding_drafts (challenge_id, proposal_id, scheme, asked_by, is_demo) values (p_ch, p_proposal, p_scheme, auth.uid(), c.is_demo) returning id into v_id;
  insert into public.jobs (kind, payload) values ('funding.draft', jsonb_build_object('draft_id', v_id, 'challenge_id', p_ch, 'is_demo', c.is_demo));
  return v_id;
end $$;

-- a finished draft is told to the Jira work item the problem came from (jira_notify.ts writes the comment)
create or replace function public.jira_on_funding() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'ready' and old.status is distinct from 'ready' then
    perform public.jira_queue(new.challenge_id, 'funding', 'funding:' || new.id, jsonb_build_object('draft_id', new.id));
  end if;
  return null;
end $$;
drop trigger if exists funding_drafts_jira on public.funding_drafts;
create trigger funding_drafts_jira after update of status on public.funding_drafts for each row execute function public.jira_on_funding();

revoke all on function public.save_funding_facts(uuid, jsonb), public.request_funding_draft(uuid, text, uuid), public.jira_on_funding() from public, anon, authenticated;
grant execute on function public.save_funding_facts(uuid, jsonb), public.request_funding_draft(uuid, text, uuid) to authenticated;
