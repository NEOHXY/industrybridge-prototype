-- IndustryBridge · Jira bridge, the other direction: a challenge posted on the website becomes a work item in the client's Jira.
-- Safe to run more than once. Needs 20261223100100_jira_bridge.sql.
--
--   the owner presses "Send to Jira" → jira_send() → job jira.create → Jira Automation rule 3 (incoming webhook, creates the work
--   item) → the same rule calls jira-bridge with the new key → jira_link() → from then on updates flow as for any other link

alter table public.jira_connections add column if not exists create_url text
  check (create_url is null or create_url ~ '^https://([a-z0-9-]+\.)*atlassian\.(com|net)/[^[:space:]]+$');
alter table public.jira_connections add column if not exists create_token text;

create or replace function public.jira_set_create(p_id uuid, p_url text, p_token text) returns void
language plpgsql security definer set search_path = public as $$
declare v_url text := nullif(trim(p_url), '');
begin
  if v_url is not null and v_url !~ '^https://([a-z0-9-]+\.)*atlassian\.(com|net)/[^[:space:]]+$' then
    raise exception 'Paste the web address Jira shows for the incoming webhook. It starts with https:// and is on atlassian.com.' using errcode = 'P0001';
  end if;
  update public.jira_connections set create_url = v_url, create_token = case when v_url is null then null else nullif(trim(p_token), '') end
   where id = p_id and owner_id = auth.uid() and active;
  if not found then raise exception 'Connection not found.' using errcode = 'P0002'; end if;
end $$;

create or replace function public.jira_send(p_id uuid, p_ch uuid) returns void
language plpgsql security definer set search_path = public as $$
declare k public.jira_connections; c public.challenges;
begin
  select * into k from public.jira_connections where id = p_id and owner_id = auth.uid() and active for update;
  if k.id is null then raise exception 'Connection not found.' using errcode = 'P0002'; end if;
  if k.create_url is null then raise exception 'Set up the rule that creates work items first.' using errcode = 'P0001'; end if;
  select * into c from public.challenges where id = p_ch and owner_id = auth.uid();
  if c.id is null then raise exception 'Challenge not found.' using errcode = 'P0002'; end if;
  if exists (select 1 from public.jira_links where challenge_id = p_ch) then raise exception 'This challenge is already in Jira.' using errcode = 'P0001'; end if;
  if exists (select 1 from public.jira_events where challenge_id = p_ch and event = 'create' and error is null and created_at > now() - interval '5 minutes') then
    raise exception 'It is on its way to Jira. Give it a minute.' using errcode = 'P0001';
  end if;
  if (select count(*) from public.jobs where kind = 'jira.create' and payload ->> 'connection_id' = p_id::text and created_at > now() - interval '1 day') >= 20 then
    raise exception 'You sent 20 challenges to Jira today. Please try again tomorrow.' using errcode = 'P0001';
  end if;
  insert into public.jira_events (ref, challenge_id, event) values ('create:' || p_ch || ':' || extract(epoch from clock_timestamp())::bigint, p_ch, 'create')
  on conflict (ref) do nothing;
  insert into public.jobs (kind, payload) values ('jira.create', jsonb_build_object('challenge_id', p_ch, 'connection_id', p_id));
end $$;
revoke all on function public.jira_set_create(uuid, text, text), public.jira_send(uuid, uuid) from public, anon;
grant execute on function public.jira_set_create(uuid, text, text), public.jira_send(uuid, uuid) to authenticated;

-- Jira says which work item it made. The token and the challenge must belong to the same person.
create or replace function public.jira_link(p_token_hash text, p_ch uuid, p_item jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k public.jira_connections; c public.challenges; v_key text := upper(trim(coalesce(p_item ->> 'issue', ''))); v_url text := p_item ->> 'url'; n int;
begin
  select * into k from public.jira_connections where token_hash = p_token_hash and active for update;
  if k.id is null then raise exception 'This Jira connection is not valid.' using errcode = 'P0002'; end if;
  update public.jira_connections set last_used_at = now() where id = k.id;
  if v_key !~ '^[A-Z][A-Z0-9_]{0,19}-[0-9]{1,9}$' then raise exception 'The work item key is missing. Check the body of the web request.' using errcode = 'P0001'; end if;
  select * into c from public.challenges where id = p_ch and owner_id = k.owner_id;
  if c.id is null then raise exception 'This challenge belongs to someone else.' using errcode = 'P0001'; end if;
  insert into public.jira_links (challenge_id, connection_id, issue_key, issue_url)
  values (c.id, k.id, v_key, case when v_url ~ '^https://[a-z0-9.-]+\.atlassian\.net/' then left(v_url, 300) end) on conflict do nothing;
  get diagnostics n = row_count;
  if n = 0 and not exists (select 1 from public.jira_links where challenge_id = c.id and issue_key = v_key) then
    raise exception 'This challenge or work item is already linked.' using errcode = 'P0001';
  end if;
  -- bring the new work item up to date with what already happened
  if n = 1 and c.status in ('scouting', 'shortlisted', 'invited', 'receiving', 'selecting', 'engaged') then
    perform public.jira_queue(c.id, case c.status when 'scouting' then 'briefed' when 'receiving' then 'invited' else c.status end, 'link:' || c.id);
  elsif n = 1 and c.status = 'briefed' then
    perform public.jira_queue(c.id, 'briefed', 'link:' || c.id, '{"keep_status":true}');
  end if;
  return jsonb_build_object('challenge_id', c.id, 'status', c.status, 'title', c.title, 'created', false, 'updated', false, 'linked', true);
end $$;

create or replace function public.jira_target(p_ch uuid default null, p_connection uuid default null) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('connection_id', c.id, 'hook_url', c.hook_url, 'hook_token', c.hook_token, 'issue_key', l.issue_key,
           'create_url', c.create_url, 'create_token', c.create_token)
  from public.jira_connections c left join public.jira_links l on l.connection_id = c.id and l.challenge_id = p_ch
  where c.active and (c.id = p_connection or (p_connection is null and l.challenge_id = p_ch))
  limit 1
$$;
revoke all on function public.jira_link(text, uuid, jsonb), public.jira_target(uuid, uuid) from public, anon, authenticated;
grant execute on function public.jira_link(text, uuid, jsonb), public.jira_target(uuid, uuid) to service_role;

create or replace function public.my_jira() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'org', o.name, 'sends_updates', c.hook_url is not null,
           'can_create', c.create_url is not null, 'last_used_at', c.last_used_at, 'created_at', c.created_at,
           'items', coalesce((select jsonb_agg(jsonb_build_object('challenge_id', l.challenge_id, 'issue_key', l.issue_key, 'issue_url', l.issue_url,
                       'title', ch.title, 'status', ch.status, 'created_at', l.created_at,
                       'from', case when exists (select 1 from public.jira_events e where e.challenge_id = l.challenge_id and e.event = 'create') then 'website' else 'jira' end)
                       order by l.created_at desc)
                     from public.jira_links l join public.challenges ch on ch.id = l.challenge_id where l.connection_id = c.id), '[]'::jsonb))
         order by c.created_at), '[]'::jsonb)
  from public.jira_connections c left join public.organisations o on o.id = c.org_id
  where c.owner_id = auth.uid() and c.active
$$;

create or replace function public.jira_disconnect(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update public.jira_connections set active = false, hook_url = null, hook_token = null, create_url = null, create_token = null where id = p_id and owner_id = auth.uid();
  if not found then raise exception 'Connection not found.' using errcode = 'P0002'; end if;
end $$;
