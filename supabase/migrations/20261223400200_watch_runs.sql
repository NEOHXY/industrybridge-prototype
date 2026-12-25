-- IndustryBridge · agents that work on the server, watched live (docs/plan/twilio-nebius.md: a phone call, later a jury).
--   watch_runs    one row per run. Whoever holds its token may read the lines and turn an agent of it off.
--   watch_events  what happened, line by line. Written by the program that runs the agents, never by an agent itself.
--                 No phone numbers, no email addresses, nothing a caller said.
-- Nobody reads the tables: watch_run(), watch_off() and watch_code() check the token. Safe to run again.

create table if not exists public.watch_runs (
  run         text primary key default 'r' || left(replace(gen_random_uuid()::text, '-', ''), 16),
  kind        text not null check (kind in ('phone_in', 'phone_out', 'jury')),
  token_hash  text not null,
  code        text unique,                              -- six digits a caller types on the website to see the own call; works once
  off         text[] not null default '{}',             -- agents somebody turned off
  created_at  timestamptz not null default now(),
  ended_at    timestamptz
);
create table if not exists public.watch_events (
  run     text not null references public.watch_runs (run) on delete cascade,
  seq     int not null,
  step    text not null,                                -- the same step again changes that line
  agent   text not null,
  name    text,
  parent  text,
  kind    text not null check (kind in ('agent', 'tool', 'model', 'note')),
  tool    text,
  state   text not null check (state in ('planned', 'doing', 'wait', 'done', 'failed', 'off')),
  text    text check (length(text) <= 200),
  model   text,
  ms      int,
  at      timestamptz not null default clock_timestamp(),
  primary key (run, seq)
);
-- wrong codes, counted per minute, so that nobody can try them all
create table if not exists public.watch_code_tries (minute timestamptz primary key, wrong int not null default 0);
alter table public.watch_runs enable row level security;
alter table public.watch_events enable row level security;
alter table public.watch_code_tries enable row level security;
revoke all on public.watch_runs, public.watch_events, public.watch_code_tries from anon, authenticated;

create or replace function public.watch_hash(p text) returns text
language sql immutable as $$ select encode(sha256(convert_to(coalesce(p, ''), 'UTF8')), 'hex') $$;

-- ---------- the server's side ----------
create or replace function public.watch_start(p_kind text, p_with_code boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_token text := replace(gen_random_uuid()::text, '-', ''); v_run text; v_code text;
begin
  delete from public.watch_runs where created_at < now() - interval '7 days';
  if p_with_code then
    loop
      v_code := lpad((('x' || left(replace(gen_random_uuid()::text, '-', ''), 8))::bit(32)::bigint % 1000000)::text, 6, '0');
      exit when not exists (select 1 from public.watch_runs where code = v_code);
    end loop;
  end if;
  insert into public.watch_runs (kind, token_hash, code) values (p_kind, public.watch_hash(v_token), v_code) returning run into v_run;
  return jsonb_build_object('run', v_run, 'token', v_token, 'code', v_code);
end $$;

-- adds lines and says which agents are turned off; with no lines it only asks
create or replace function public.watch_add(p_run text, p_events jsonb default '[]') returns text[]
language plpgsql security definer set search_path = public as $$
declare v_off text[]; v_seq int;
begin
  select off into v_off from public.watch_runs where run = p_run for update;   -- one writer at a time keeps seq in order
  if not found then return '{}'; end if;
  select coalesce(max(seq), 0) into v_seq from public.watch_events where run = p_run;
  insert into public.watch_events (run, seq, step, agent, name, parent, kind, tool, state, text, model, ms)
  select p_run, v_seq + n, left(coalesce(e ->> 'step', n::text), 60), left(e ->> 'agent', 40), left(e ->> 'name', 60), left(e ->> 'parent', 40),
         coalesce(e ->> 'kind', 'note'), left(e ->> 'tool', 60), coalesce(e ->> 'state', 'done'), left(e ->> 'text', 200), left(e ->> 'model', 80), (e ->> 'ms')::numeric::int
  from jsonb_array_elements(coalesce(p_events, '[]')) with ordinality as x (e, n)
  where v_seq + n <= 600;
  return v_off;
end $$;

create or replace function public.watch_end(p_run text) returns boolean
language sql security definer set search_path = public as $$
  update public.watch_runs set ended_at = coalesce(ended_at, now()), code = null where run = p_run returning true
$$;

-- ---------- the viewer's side: the token is the key ----------
create or replace function public.watch_run(p_run text, p_token text, p_after int default 0) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('run', r.run, 'kind', r.kind, 'off', to_jsonb(r.off), 'ended', r.ended_at is not null, 'at', now(),
    'events', coalesce((select jsonb_agg(to_jsonb(e) - 'run' order by e.seq) from (
      select * from public.watch_events where run = r.run and seq > coalesce(p_after, 0) order by seq limit 200) e), '[]'::jsonb))
  from public.watch_runs r where r.run = p_run and r.token_hash = public.watch_hash(p_token)
$$;

create or replace function public.watch_off(p_run text, p_token text, p_agent text, p_off boolean default true) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.watch_runs;
begin
  select * into r from public.watch_runs where run = p_run and token_hash = public.watch_hash(p_token) for update;
  if r.run is null then raise exception 'This link is not valid.' using errcode = 'P0001'; end if;
  if r.ended_at is not null then return jsonb_build_object('off', to_jsonb(r.off), 'ended', true, 'kind', r.kind); end if;
  if coalesce(length(p_agent), 0) not between 1 and 40 or cardinality(r.off) > 30 then raise exception 'No such agent.' using errcode = 'P0001'; end if;
  -- a jury is at least three judges and a chair; turning the chair off stops the jury without a verdict
  if r.kind = 'jury' and p_off and p_agent <> 'chair' and (select count(*) from unnest(r.off) a where a not in ('chair', p_agent)) >= 2 then
    raise exception 'A jury needs at least three judges. To stop it, turn the chair off.' using errcode = 'P0001'; end if;
  update public.watch_runs set off = case when p_off then array_append(array_remove(off, p_agent), p_agent) else array_remove(off, p_agent) end
    where run = r.run returning * into r;
  return jsonb_build_object('off', to_jsonb(r.off), 'ended', false, 'kind', r.kind);
end $$;

-- A caller who asked to watch types the six digits. They work once and only while the call is on.
create or replace function public.watch_code(p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_token text := replace(gen_random_uuid()::text, '-', ''); v_run text; v_kind text; v_min timestamptz := date_trunc('minute', now());
begin
  if coalesce((select wrong from public.watch_code_tries where minute = v_min), 0) >= 30 then
    return jsonb_build_object('ok', false, 'reason', 'Too many wrong codes. Please wait a minute.'); end if;
  update public.watch_runs set token_hash = public.watch_hash(v_token), code = null
    where code = regexp_replace(coalesce(p_code, ''), '\D', '', 'g') and ended_at is null and created_at > now() - interval '1 hour'
    returning run, kind into v_run, v_kind;
  if v_run is null then
    delete from public.watch_code_tries where minute < now() - interval '1 hour';
    insert into public.watch_code_tries (minute, wrong) values (v_min, 1) on conflict (minute) do update set wrong = public.watch_code_tries.wrong + 1;
    return jsonb_build_object('ok', false, 'reason', 'No call has this code. Ask for a new one on the phone.');
  end if;
  return jsonb_build_object('ok', true, 'run', v_run, 'token', v_token, 'kind', v_kind);
end $$;

revoke all on function public.watch_start(text, boolean), public.watch_add(text, jsonb), public.watch_end(text), public.watch_hash(text) from public, anon, authenticated;
grant execute on function public.watch_start(text, boolean), public.watch_add(text, jsonb), public.watch_end(text), public.watch_hash(text) to service_role;
revoke all on function public.watch_run(text, text, int), public.watch_off(text, text, text, boolean), public.watch_code(text) from public;
grant execute on function public.watch_run(text, text, int), public.watch_off(text, text, text, boolean), public.watch_code(text) to anon, authenticated, service_role;
