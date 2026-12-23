-- IndustryBridge · Jira bridge: a Jira work item becomes a challenge here, and what happens here is told back to Jira.
-- Safe to run more than once. Only adds tables, functions and triggers; challenges that did not come from Jira are untouched.
--
--   Jira Automation rule 1 ("Send to IndustryBridge") → Edge Function jira-bridge → jira_intake()
--        the work item's title and text become an invite-only challenge; the Scoper starts at once
--   a step here (brief, shortlist, invitations, a bid, a question, the choice, the project plan)
--        → trigger → job jira.notify → Jira Automation rule 2 (incoming webhook) → comment + stage label on the work item
--
-- A connection belongs to one signed-in client. Its token is shown once and stored as a SHA-256 hash; the address and
-- secret of the Jira webhook are readable by the server only.

create table if not exists public.jira_connections (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null references public.profiles (id) on delete cascade,
  org_id        uuid references public.organisations (id) on delete set null,
  name          text not null check (length(name) between 1 and 60),
  token_hash    text not null unique,
  hook_url      text check (hook_url is null or hook_url ~ '^https://([a-z0-9-]+\.)*atlassian\.(com|net)/[^[:space:]]+$'),
  hook_token    text,
  active        boolean not null default true,
  last_used_at  timestamptz,
  created_at    timestamptz not null default now(),
  is_demo       boolean not null default false
);
create index if not exists jira_connections_owner_idx on public.jira_connections (owner_id);

create table if not exists public.jira_links (
  challenge_id   uuid primary key references public.challenges (id) on delete cascade,
  connection_id  uuid not null references public.jira_connections (id) on delete cascade,
  issue_key      text not null check (issue_key ~ '^[A-Z][A-Z0-9_]{0,19}-[0-9]{1,9}$'),
  issue_url      text,
  created_at     timestamptz not null default now(),
  unique (connection_id, issue_key)
);

-- what was told to Jira, once per event (ref), so a retried job never posts the same comment twice
create table if not exists public.jira_events (
  ref           text primary key,                            -- e.g. bid:<proposal id>:1
  challenge_id  uuid references public.challenges (id) on delete cascade,
  event         text not null,
  text          text,
  sent_at       timestamptz,
  error         text,
  created_at    timestamptz not null default now()
);
create index if not exists jira_events_challenge_idx on public.jira_events (challenge_id, created_at desc);

alter table public.jira_connections enable row level security;   -- no policy: only the functions below read it
alter table public.jira_links enable row level security;
alter table public.jira_events enable row level security;
revoke all on public.jira_connections, public.jira_links, public.jira_events from anon, authenticated;
grant select on public.jira_links, public.jira_events to authenticated;
grant all on public.jira_connections, public.jira_links, public.jira_events to service_role;
drop policy if exists jira_links_read on public.jira_links;
create policy jira_links_read on public.jira_links for select to authenticated using (public.owns_challenge(challenge_id));
drop policy if exists jira_events_read on public.jira_events;
create policy jira_events_read on public.jira_events for select to authenticated using (public.owns_challenge(challenge_id));

-- ---------- the client's own settings ----------
-- A new connection. The token is in the answer and nowhere else.
create or replace function public.jira_connect(p_name text default 'Our Jira', p_org uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  tok text := 'ibj_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  cid uuid;
begin
  if me is null or not public.has_role('client') then raise exception 'Sign in as a company to connect Jira.' using errcode = 'P0001'; end if;
  if p_org is not null and not public.in_org(p_org) then raise exception 'You are not in that company.' using errcode = 'P0001'; end if;
  if (select count(*) from public.jira_connections where owner_id = me) >= 5 then
    raise exception 'You already have 5 connections. Remove one first.' using errcode = 'P0001';
  end if;
  insert into public.jira_connections (owner_id, org_id, name, token_hash)
  values (me, p_org, left(coalesce(nullif(trim(p_name), ''), 'Our Jira'), 60), encode(sha256(convert_to(tok, 'utf8')), 'hex'))
  returning id into cid;
  return jsonb_build_object('id', cid, 'token', tok);
end $$;

-- Where updates go: the web address and secret that Jira shows for an "Incoming webhook" trigger. Empty text stops updates.
create or replace function public.jira_set_hook(p_id uuid, p_url text, p_token text) returns void
language plpgsql security definer set search_path = public as $$
declare v_url text := nullif(trim(p_url), '');
begin
  if v_url is not null and v_url !~ '^https://([a-z0-9-]+\.)*atlassian\.(com|net)/[^[:space:]]+$' then
    raise exception 'Paste the web address Jira shows for the incoming webhook. It starts with https:// and is on atlassian.com.' using errcode = 'P0001';
  end if;
  update public.jira_connections set hook_url = v_url, hook_token = case when v_url is null then null else nullif(trim(p_token), '') end
   where id = p_id and owner_id = auth.uid();
  if not found then raise exception 'Connection not found.' using errcode = 'P0002'; end if;
end $$;

create or replace function public.jira_disconnect(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update public.jira_connections set active = false, hook_url = null, hook_token = null where id = p_id and owner_id = auth.uid();
  if not found then raise exception 'Connection not found.' using errcode = 'P0002'; end if;
end $$;

-- A test comment on one work item, to see that the second rule works.
create or replace function public.jira_test(p_id uuid, p_issue text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if upper(trim(p_issue)) !~ '^[A-Z][A-Z0-9_]{0,19}-[0-9]{1,9}$' then raise exception 'Use a work item key such as KAN-1.' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.jira_connections where id = p_id and owner_id = auth.uid() and active and hook_url is not null) then
    raise exception 'Save the web address of the Jira webhook first.' using errcode = 'P0001';
  end if;
  if (select count(*) from public.jobs where kind = 'jira.notify' and payload ->> 'connection_id' = p_id::text and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'That was many tests in one hour. Please wait a little.' using errcode = 'P0001';
  end if;
  insert into public.jobs (kind, payload)
  values ('jira.notify', jsonb_build_object('event', 'test', 'connection_id', p_id, 'issue_key', upper(trim(p_issue))));
end $$;

-- The caller's connections, without any secret.
create or replace function public.my_jira() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'org', o.name, 'sends_updates', c.hook_url is not null,
           'last_used_at', c.last_used_at, 'created_at', c.created_at,
           'items', coalesce((select jsonb_agg(jsonb_build_object('challenge_id', l.challenge_id, 'issue_key', l.issue_key, 'issue_url', l.issue_url,
                       'title', ch.title, 'status', ch.status, 'created_at', l.created_at) order by l.created_at desc)
                     from public.jira_links l join public.challenges ch on ch.id = l.challenge_id where l.connection_id = c.id), '[]'::jsonb))
         order by c.created_at), '[]'::jsonb)
  from public.jira_connections c left join public.organisations o on o.id = c.org_id
  where c.owner_id = auth.uid() and c.active
$$;

revoke all on function public.jira_connect(text, uuid), public.jira_set_hook(uuid, text, text), public.jira_disconnect(uuid),
  public.jira_test(uuid, text), public.my_jira() from public, anon;
grant execute on function public.jira_connect(text, uuid), public.jira_set_hook(uuid, text, text), public.jira_disconnect(uuid),
  public.jira_test(uuid, text), public.my_jira() to authenticated;

-- ---------- in: a work item from Jira (Edge Function jira-bridge only) ----------
-- Sending the same work item again updates its challenge while nobody has been invited yet; after that it only reports the status.
create or replace function public.jira_intake(p_token_hash text, p_item jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k public.jira_connections;
  c public.challenges;
  v_key   text := upper(trim(coalesce(p_item ->> 'issue', '')));
  v_title text := left(trim(regexp_replace(coalesce(p_item ->> 'title', ''), '\s+', ' ', 'g')), 200);
  v_text  text := left(trim(coalesce(p_item ->> 'description', '')), 6000);
  v_url   text := p_item ->> 'url';
  v_due   date;
  v_new   boolean := false;
begin
  select * into k from public.jira_connections where token_hash = p_token_hash and active for update;
  if k.id is null then raise exception 'This Jira connection is not valid.' using errcode = 'P0002'; end if;
  update public.jira_connections set last_used_at = now() where id = k.id;
  if v_key !~ '^[A-Z][A-Z0-9_]{0,19}-[0-9]{1,9}$' then raise exception 'The work item key is missing. Check the body of the web request.' using errcode = 'P0001'; end if;
  if length(v_title) < 3 then raise exception 'The work item has no title yet.' using errcode = 'P0001'; end if;
  if length(v_text) < 40 then raise exception 'Describe the problem in the work item first (a few sentences), then send it again.' using errcode = 'P0001'; end if;
  if (p_item ->> 'deadline') ~ '^\d{4}-\d{2}-\d{2}' then
    begin v_due := left(p_item ->> 'deadline', 10)::date; exception when others then v_due := null; end;
  end if;

  select ch.* into c from public.jira_links l join public.challenges ch on ch.id = l.challenge_id
   where l.connection_id = k.id and l.issue_key = v_key for update of ch;
  if c.id is null then
    if (select count(*) from public.jira_links where connection_id = k.id and created_at > now() - interval '1 day') >= 20 then
      raise exception 'This Jira site sent 20 problems today. Please try again tomorrow.' using errcode = 'P0001';
    end if;
    v_new := true;
    insert into public.challenges (owner_id, org_id, title, problem_text, budget_band, deadline, location_state, confidentiality, status, is_demo)
    values (k.owner_id, k.org_id, v_title, v_text, nullif(left(trim(coalesce(p_item ->> 'budget', '')), 60), ''), v_due,
            nullif(left(trim(coalesce(p_item ->> 'location', '')), 60), ''), 'invited', 'draft', k.is_demo)
    returning * into c;
    insert into public.jira_links (challenge_id, connection_id, issue_key, issue_url)
    values (c.id, k.id, v_key, case when v_url ~ '^https://[a-z0-9.-]+\.atlassian\.net/' then left(v_url, 300) end);
    update public.challenges set status = 'briefing' where id = c.id returning * into c;
  elsif c.status in ('draft', 'briefed', 'shortlisted') and (c.title, c.problem_text) is distinct from (v_title, v_text) then
    update public.challenges set title = v_title, problem_text = v_text, deadline = coalesce(v_due, deadline), status = 'briefing'
     where id = c.id returning * into c;
    return jsonb_build_object('challenge_id', c.id, 'status', c.status, 'title', c.title, 'created', false, 'updated', true);
  end if;
  return jsonb_build_object('challenge_id', c.id, 'status', c.status, 'title', c.title, 'created', v_new, 'updated', false);
end $$;

-- ---------- the shortlist and the invitations through the signed client link (jira-bridge only) ----------
-- The person in Jira has no login here, so the choice of whom to invite happens on the signed page.
create or replace function public.jira_shortlist(p_ch uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.challenges; l public.jira_links;
begin
  select * into l from public.jira_links where challenge_id = p_ch;
  select * into c from public.challenges where id = p_ch;
  if l.challenge_id is null or c.id is null then raise exception 'This challenge did not come from Jira.' using errcode = 'P0002'; end if;
  return jsonb_build_object('ok', true, 'status', c.status, 'title', c.title, 'selected_track', c.selected_track,
    'issue', jsonb_build_object('key', l.issue_key, 'url', l.issue_url),
    'brief', (select to_jsonb(b) - 'challenge_id' - 'updated_at' from public.challenge_briefs b where b.challenge_id = c.id),
    'candidates', coalesce((select jsonb_agg(jsonb_build_object('id', k.id, 'type', k.solver_type, 'name', k.solver_name, 'org', k.org,
                     'score', k.score, 'evidence', k.evidence, 'invited', k.sent_at is not null, 'response', k.response) order by k.solver_type, k.rank)
                   from public.bridge_candidates k where k.challenge_id = c.id), '[]'::jsonb));
end $$;

-- Same rules as challenge_invite(), for the holder of the signed link instead of a signed-in owner.
create or replace function public.jira_invite(p_ch uuid, p_track text, p_candidates uuid[]) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.challenges; n int;
begin
  select ch.* into c from public.challenges ch join public.jira_links l on l.challenge_id = ch.id where ch.id = p_ch for update of ch;
  if c.id is null then raise exception 'This challenge did not come from Jira.' using errcode = 'P0002'; end if;
  if c.status not in ('shortlisted', 'invited', 'receiving') then
    raise exception 'Inviting is not possible while the challenge is %.', c.status using errcode = 'P0001';
  end if;
  if p_track is null or p_track not in ('research', 'partner') then raise exception 'Pick experts or companies.' using errcode = 'P0001'; end if;
  if coalesce(array_length(p_candidates, 1), 0) not between 1 and 10 then raise exception 'Tick 1 to 10 names to invite.' using errcode = 'P0001'; end if;
  if exists (select 1 from unnest(p_candidates) x(id) where not exists (
       select 1 from public.candidates k where k.id = x.id and k.challenge_id = p_ch
         and k.solver_type = case p_track when 'research' then 'expert' else 'partner' end)) then
    raise exception 'Every ticked name must be on this shortlist.' using errcode = 'P0001';
  end if;
  insert into public.invitations (candidate_id, selected) select distinct id, true from unnest(p_candidates) x(id)
  on conflict (candidate_id) do update set selected = true;
  get diagnostics n = row_count;
  update public.challenges set selected_track = p_track, status = 'inviting' where id = p_ch;
  return jsonb_build_object('ok', true, 'invited', n);
end $$;

-- the webhook of one connection or one challenge (the worker only)
create or replace function public.jira_target(p_ch uuid default null, p_connection uuid default null) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('connection_id', c.id, 'hook_url', c.hook_url, 'hook_token', c.hook_token, 'issue_key', l.issue_key)
  from public.jira_connections c left join public.jira_links l on l.connection_id = c.id and l.challenge_id = p_ch
  where c.active and (c.id = p_connection or (p_connection is null and l.challenge_id = p_ch))
  limit 1
$$;

revoke all on function public.jira_intake(text, jsonb), public.jira_shortlist(uuid), public.jira_invite(uuid, text, uuid[]),
  public.jira_target(uuid, uuid) from public, anon, authenticated;
grant execute on function public.jira_intake(text, jsonb), public.jira_shortlist(uuid), public.jira_invite(uuid, text, uuid[]),
  public.jira_target(uuid, uuid) to service_role;

-- ---------- out: steps here → jobs that tell Jira ----------
create or replace function public.jira_queue(p_ch uuid, p_event text, p_ref text, p_extra jsonb default '{}') returns void
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.jira_links where challenge_id = p_ch) then
    insert into public.jobs (kind, payload)
    values ('jira.notify', jsonb_build_object('challenge_id', p_ch, 'event', p_event, 'ref', p_ref) || p_extra);
  end if;
end $$;
revoke all on function public.jira_queue(uuid, text, text, jsonb) from public, anon, authenticated;

create or replace function public.jira_on_challenge() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status is distinct from old.status and new.status in ('briefed', 'shortlisted', 'invited', 'selecting', 'engaged') then
    perform public.jira_queue(new.id, new.status, new.status || ':' || new.id || ':' || extract(epoch from clock_timestamp())::bigint);
  end if;
  return null;
end $$;
drop trigger if exists challenges_jira on public.challenges;
create trigger challenges_jira after update of status on public.challenges for each row execute function public.jira_on_challenge();

create or replace function public.jira_on_proposal() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'submitted' and (tg_op = 'INSERT' or old.status = 'withdrawn' or (new.approach, new.cost_rm, new.weeks, new.support_months, new.ip_terms, new.payment_terms, new.team)
       is distinct from (old.approach, old.cost_rm, old.weeks, old.support_months, old.ip_terms, old.payment_terms, old.team)) then
    perform public.jira_queue(new.challenge_id, 'bid', 'bid:' || new.id || ':' || extract(epoch from clock_timestamp())::bigint, jsonb_build_object('proposal_id', new.id));
  elsif tg_op = 'UPDATE' and new.status = 'withdrawn' and old.status <> 'withdrawn' then
    perform public.jira_queue(new.challenge_id, 'withdrawn', 'withdrawn:' || new.id || ':' || new.bid_round, jsonb_build_object('proposal_id', new.id));
  end if;
  return null;
end $$;
drop trigger if exists proposals_jira on public.proposals;
create trigger proposals_jira after insert or update on public.proposals for each row execute function public.jira_on_proposal();

create or replace function public.jira_on_question() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.jira_queue(new.challenge_id, 'question', 'question:' || new.id, jsonb_build_object('qna_id', new.id));
  return null;
end $$;
drop trigger if exists qna_jira on public.qna;
create trigger qna_jira after insert on public.qna for each row execute function public.jira_on_question();

create or replace function public.jira_on_plan() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if jsonb_array_length(new.milestones) > 0 and jsonb_array_length(old.milestones) = 0 then
    perform public.jira_queue(new.challenge_id, 'planned', 'planned:' || new.id, jsonb_build_object('engagement_id', new.id));
  end if;
  return null;
end $$;
drop trigger if exists engagements_jira on public.engagements;
create trigger engagements_jira after update of milestones on public.engagements for each row execute function public.jira_on_plan();

-- the address of the site that Jira links open
insert into public.app_settings (key, value) values ('jira_site_url', 'https://moyu0717.github.io/industrybridge-platform/')
on conflict (key) do nothing;
