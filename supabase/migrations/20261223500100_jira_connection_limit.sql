-- IndustryBridge · Jira bridge: a removed connection no longer uses up one of the five places.
-- Safe to run more than once. Needs 20261223100100_jira_bridge.sql; replaces jira_connect() and nothing else.
--
-- A removed connection stays in the table (inactive), because its work items keep their history. The daily limit is new: without
-- it, removing and connecting again would start a fresh allowance of problems per day each time.

create or replace function public.jira_connect(p_name text default 'Our Jira', p_org uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  tok text := 'ibj_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  cid uuid;
begin
  if me is null or not public.has_role('client') then raise exception 'Sign in as a company to connect Jira.' using errcode = 'P0001'; end if;
  if p_org is not null and not public.in_org(p_org) then raise exception 'You are not in that company.' using errcode = 'P0001'; end if;
  if (select count(*) from public.jira_connections where owner_id = me and active) >= 5 then
    raise exception 'You already have 5 connections. Remove one first.' using errcode = 'P0001';
  end if;
  if (select count(*) from public.jira_connections where owner_id = me and created_at > now() - interval '1 day') >= 10 then
    raise exception 'You made 10 connections today. Please try again tomorrow.' using errcode = 'P0001';
  end if;
  insert into public.jira_connections (owner_id, org_id, name, token_hash)
  values (me, p_org, left(coalesce(nullif(trim(p_name), ''), 'Our Jira'), 60), encode(sha256(convert_to(tok, 'utf8')), 'hex'))
  returning id into cid;
  return jsonb_build_object('id', cid, 'token', tok);
end $$;
