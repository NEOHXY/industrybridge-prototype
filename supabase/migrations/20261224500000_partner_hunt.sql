-- IndustryBridge · the partner hunt (PLAN.md 8.9): when no company on the list fits a problem, a crew of agents looks for
-- one on the web. Safe to run again. Needs 20261212300100_bridge_agents, 20261212200100_mcp_tools,
-- 20261223100100_jira_bridge and 20261224300000_public_records_no_mail. Only adds: no existing table or function changes.
--
--   hunt_partners(challenge)      the client asks for it → job partner.hunt (one at a time; 3 a day per problem, 12 a day in all;
--                                 a hunt that stopped half way goes on from its board)
--   partner_hunts                 one row per hunt; board = the shared state of the crew, saved after every phase
--   hunt_finds                    every company the crew looked at, with quotes and links, also the rejected ones and why
--   hunt_review(find, action)     the client puts a find aside; an admin adds it to the directory as a public record
--   jira_on_hunt()                a finished hunt becomes a comment on the Jira work item, when the problem came from there
--   hunt_recall(words)            server only: companies that an earlier hunt checked
--
-- No column here holds an email address or a phone number, on purpose: nobody on this list is ever written to.

create table if not exists public.partner_hunts (
  id            uuid primary key default gen_random_uuid(),
  challenge_id  uuid not null references public.challenges (id) on delete cascade,
  asked_by      uuid references public.profiles (id) on delete set null,
  status        text not null default 'queued' check (status in ('queued', 'running', 'waiting', 'done', 'failed')),
  round         int  not null default 1,
  board         jsonb,
  summary       text,
  note          text,
  created_at    timestamptz not null default now(),
  started_at    timestamptz,
  updated_at    timestamptz not null default now(),
  finished_at   timestamptz,
  is_demo       boolean not null default false
);
create index if not exists partner_hunts_challenge_idx on public.partner_hunts (challenge_id, created_at desc);
create unique index if not exists partner_hunts_one_at_a_time on public.partner_hunts (challenge_id) where status in ('queued', 'running', 'waiting');

create table if not exists public.hunt_finds (
  id            uuid primary key default gen_random_uuid(),
  hunt_id       uuid not null references public.partner_hunts (id) on delete cascade,
  challenge_id  uuid not null references public.challenges (id) on delete cascade,
  code          text,
  company       text not null,
  website       text not null,
  site          text not null,
  state         text,
  what          text,
  lane          text,
  facts         jsonb not null default '[]',          -- [{ kind, claim, quote, url }]
  objection     text,
  answer        text,
  ask_first     text,
  score         int,
  fit           jsonb,                                -- { topic, industry, recent, impact, capacity }
  evidence      text,
  risks         text,
  verdict       text not null check (verdict in ('fits', 'maybe', 'rejected')),
  reason        text,                                 -- why it was rejected
  review        text not null default 'found' check (review in ('found', 'aside', 'added')),
  partner_id    uuid references public.partners (id) on delete set null,
  checked_at    timestamptz not null default now(),
  created_at    timestamptz not null default now(),
  unique (hunt_id, site)
);
create index if not exists hunt_finds_challenge_idx on public.hunt_finds (challenge_id, score desc nulls last);
create index if not exists hunt_finds_site_idx on public.hunt_finds (site);

alter table public.partner_hunts enable row level security;
alter table public.hunt_finds    enable row level security;
drop policy if exists partner_hunts_read on public.partner_hunts;
create policy partner_hunts_read on public.partner_hunts for select to authenticated using (public.owns_challenge(challenge_id) or public.is_admin());
drop policy if exists hunt_finds_read on public.hunt_finds;
create policy hunt_finds_read on public.hunt_finds for select to authenticated using (public.owns_challenge(challenge_id) or public.is_admin());
revoke insert, update, delete on public.partner_hunts, public.hunt_finds from anon, authenticated;   -- the crew writes, people use the functions below
revoke select on public.partner_hunts, public.hunt_finds from anon;
grant select on public.partner_hunts, public.hunt_finds to authenticated;

create or replace function public.hunt_partners(p_ch uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare c public.challenges; v_id uuid; v_day timestamptz := now() - interval '24 hours';
begin
  if auth.uid() is null then raise exception 'Log in first.' using errcode = 'P0001'; end if;
  c := public.challenge_step_check(p_ch, array['shortlisted', 'invited', 'receiving']);
  if not exists (select 1 from public.challenge_briefs where challenge_id = p_ch) then raise exception 'Write the brief first.' using errcode = 'P0001'; end if;
  select id into v_id from public.partner_hunts where challenge_id = p_ch and status in ('queued', 'running', 'waiting');
  if v_id is not null then return v_id; end if;                    -- pressed twice
  -- the last hunt stopped half way (busy models, a crash): it goes on from its board, with what is left of its own budget
  update public.partner_hunts h set status = 'queued', note = null, finished_at = null, updated_at = now()
   where h.id = (select x.id from public.partner_hunts x where x.challenge_id = p_ch order by x.created_at desc limit 1)
     and h.status = 'failed' and h.created_at > v_day and coalesce(h.board ->> 'phase', 'done') <> 'done' returning id into v_id;
  if v_id is not null then
    insert into public.jobs (kind, payload) values ('partner.hunt', jsonb_build_object('hunt_id', v_id, 'challenge_id', p_ch, 'is_demo', c.is_demo));
    return v_id;
  end if;
  if (select count(*) from public.partner_hunts where challenge_id = p_ch and created_at > v_day) >= 3 then
    raise exception 'The agents looked three times today for this problem. Rewrite the brief, or try again tomorrow.' using errcode = 'P0001';
  end if;
  if (select count(*) from public.partner_hunts where created_at > v_day) >= 12 then
    raise exception 'The free web searches of today are used up. Try again tomorrow.' using errcode = 'P0001';
  end if;
  insert into public.partner_hunts (challenge_id, asked_by, is_demo) values (p_ch, auth.uid(), c.is_demo) returning id into v_id;
  insert into public.jobs (kind, payload) values ('partner.hunt', jsonb_build_object('hunt_id', v_id, 'challenge_id', p_ch, 'is_demo', c.is_demo));
  return v_id;
end $$;

-- "aside" and "found" (undo): the client or an admin. "added": an admin, after looking at the website. The company becomes a
-- public record that nobody has claimed, so no_address_before_joining() keeps any address and any invitation away from it.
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
  select id into v_partner from public.partners
   where regexp_replace(lower(coalesce(website, '')), '^https?://(www\.)?|/.*$', '', 'g') = f.site or lower(company) = lower(f.company) limit 1;
  if v_partner is null then
    insert into public.partners (company, website, state, services, clients, source, verified, last_crawled)
    values (f.company, f.website, f.state, concat_ws(' ', f.what, (select string_agg(x ->> 'claim', ' ') from jsonb_array_elements(f.facts) x where x ->> 'kind' in ('service', 'project'))),
      (select string_agg(x ->> 'claim', ' ') from jsonb_array_elements(f.facts) x where x ->> 'kind' = 'client'), 'public web', true, f.checked_at) returning id into v_partner;
  end if;
  update public.hunt_finds set review = 'added', partner_id = v_partner where site = f.site and verdict <> 'rejected';
  return v_partner;
end $$;

-- The crew's memory: what was proved on a company's own website in the last 90 days. Public facts only: neither the
-- problem it was found for nor the objections and scores that belong to that problem.
create or replace function public.hunt_recall(p_query text, p_limit int default 2) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(to_jsonb(x) - 'hits' order by x.hits desc), '[]'::jsonb) from (
    select * from (
      select distinct on (site) company, website, site, state, what,
        (select coalesce(jsonb_agg(f), '[]'::jsonb) from jsonb_array_elements(facts) f where f ->> 'kind' <> 'answer') as facts,
        public.mcp_hits(concat_ws(' ', what, lane, (select string_agg(f ->> 'claim', ' ') from jsonb_array_elements(facts) f)), p_query) as hits
      from public.hunt_finds
      where verdict <> 'rejected' and review <> 'added' and checked_at > now() - interval '90 days'
      order by site, checked_at desc) y
    where y.hits >= 3 order by y.hits desc limit least(greatest(p_limit, 0), 5)) x
$$;

-- a problem that came from Jira hears the result there too, as a comment
create or replace function public.jira_on_hunt() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.jira_queue(new.challenge_id, 'hunt', 'hunt:' || new.id, jsonb_build_object('hunt_id', new.id));
  return null;
end $$;
revoke all on function public.jira_on_hunt() from public, anon, authenticated;
drop trigger if exists partner_hunts_jira on public.partner_hunts;
create trigger partner_hunts_jira after update of status on public.partner_hunts for each row
  when (new.status = 'done' and old.status is distinct from 'done') execute function public.jira_on_hunt();

revoke all on function public.hunt_partners(uuid), public.hunt_review(uuid, text), public.hunt_recall(text, int) from public, anon, authenticated;
grant execute on function public.hunt_partners(uuid), public.hunt_review(uuid, text) to authenticated;
grant execute on function public.hunt_recall(text, int) to service_role;
