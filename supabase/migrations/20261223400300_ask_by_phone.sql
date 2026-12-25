-- IndustryBridge · a company asks a shortlisted solver by phone (Twilio Voice AI Hackathon, docs/plan/twilio-nebius.md T1).
-- Needs 20261215100100_offers.sql and 20261223400200_watch_runs.sql. Only adds. Safe to run again.
--   * An AI only calls people who said yes: they gave the number themselves and proved it is theirs by calling us and
--     typing a code. phone_lines holds the numbers and nobody can read it, not even their owner (who sees the last three digits).
--   * ask_by_phone(candidate) is pressed by the company. It checks the yes, the hours the person chose and the daily limits.
--   * What the person says goes the usual way: a price through make_offer with the lowest price they saved, a no through
--     bridge_respond. Nothing on the phone is binding, and only a person can accept an offer.
--   * phone_asks keeps the outcome, not the conversation.

create table if not exists public.phone_lines (
  owner_id      uuid primary key references public.profiles (id) on delete cascade,
  phone         text not null check (phone ~ '^\+[1-9][0-9]{7,14}$'),
  agreed_at     timestamptz not null default now(),
  code          text,
  code_until    timestamptz,
  confirmed_at  timestamptz,
  paused        boolean not null default false,
  from_hour     int not null default 9 check (from_hour between 0 and 23),
  to_hour       int not null default 18 check (to_hour between 1 and 24),
  updated_at    timestamptz not null default now(),
  constraint phone_lines_hours check (to_hour > from_hour)
);
alter table public.phone_lines enable row level security;
revoke all on public.phone_lines from anon, authenticated;

create table if not exists public.phone_asks (
  id            uuid primary key default gen_random_uuid(),
  challenge_id  uuid not null references public.challenges (id) on delete cascade,
  candidate_id  uuid not null references public.candidates (id) on delete cascade,
  asked_by      uuid references public.profiles (id) on delete set null,
  solver_owner  uuid references public.profiles (id) on delete cascade,
  run           text,
  status        text not null default 'queued' check (status in ('queued', 'dialing', 'talking', 'done', 'no_answer', 'failed', 'stopped')),
  call_sid      text unique,
  brief         text,                                   -- what the AI may say about the problem
  result        jsonb not null default '{}',            -- {outcome, price_rm, weeks, available, questions, note}, for the company
  created_at    timestamptz not null default now(),
  answered_at   timestamptz,
  ended_at      timestamptz,
  is_demo       boolean not null default false
);
create index if not exists phone_asks_challenge on public.phone_asks (challenge_id, created_at desc);
create index if not exists phone_asks_owner on public.phone_asks (solver_owner, created_at desc);
alter table public.phone_asks enable row level security;
drop policy if exists phone_asks_read on public.phone_asks;
create policy phone_asks_read on public.phone_asks for select to authenticated using (public.owns_challenge(challenge_id) or public.is_candidate(candidate_id));
revoke all on public.phone_asks from anon, authenticated;
grant select (id, challenge_id, candidate_id, status, result, created_at, answered_at, ended_at, is_demo) on public.phone_asks to authenticated;

-- the place a call keeps its own notes between two sentences (whom it reached, a price that waits for a yes)
alter table public.voice_calls add column if not exists data jsonb not null default '{}';

-- ---------- the number people dial, for the website (set by the setup: app_settings.phone_line) ----------
create or replace function public.phone_line() returns text
language sql stable security definer set search_path = public as $$ select nullif(value, '') from public.app_settings where key = 'phone_line' $$;

-- ---------- the solver's side: "You may call me" ----------
create or replace function public.my_phone() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce((select jsonb_build_object('set', true, 'ends', right(phone, 3), 'confirmed', confirmed_at is not null, 'paused', paused,
      'from', from_hour, 'to', to_hour, 'code', case when confirmed_at is null and code_until > now() then code end, 'until', code_until, 'line', public.phone_line())
    from public.phone_lines where owner_id = auth.uid()), jsonb_build_object('set', false, 'line', public.phone_line()))
$$;

create or replace function public.set_my_phone(p_phone text, p_agree boolean default false, p_from int default 9, p_to int default 18, p_paused boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_phone text := regexp_replace(coalesce(p_phone, ''), '[\s().-]', '', 'g'); old public.phone_lines; v_code text := ''; r text;
begin
  if auth.uid() is null then raise exception 'Log in first.' using errcode = 'P0001'; end if;
  if v_phone = '' and p_phone is null then                -- "do not call me any more": the number is gone
    delete from public.phone_lines where owner_id = auth.uid();
    return public.my_phone();
  end if;
  select * into old from public.phone_lines where owner_id = auth.uid();
  if v_phone = '' and old.owner_id is not null then v_phone := old.phone; end if;   -- only the hours or the pause change
  if v_phone ~ '^0[0-9]{8,10}$' then v_phone := '+6' || v_phone; end if;            -- 012-345 6789, the way it is written here
  if v_phone !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'Write the number with its country code, like +60 12-345 6789.' using errcode = 'P0001'; end if;
  if not coalesce(p_agree, false) then raise exception 'Tick the box first: the AI may only call people who agree.' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.experts where claimed_by = auth.uid()) and not exists (select 1 from public.partners where claimed_by = auth.uid()) then
    raise exception 'Only experts and solution companies can be called. Ask for your profile first.' using errcode = 'P0001'; end if;
  if p_from is null or p_to is null or p_from < 0 or p_to > 24 or p_to <= p_from then raise exception 'The last hour must be after the first.' using errcode = 'P0001'; end if;
  if old.phone is distinct from v_phone or old.confirmed_at is null then
    r := replace(gen_random_uuid()::text, '-', '');
    for i in 1..6 loop v_code := v_code || (1 + ('x' || substr(r, i * 2, 2))::bit(8)::int % 9)::text; end loop;   -- no zero: that key ends a call
  end if;
  insert into public.phone_lines (owner_id, phone, code, code_until, paused, from_hour, to_hour)
  values (auth.uid(), v_phone, nullif(v_code, ''), case when v_code <> '' then now() + interval '30 minutes' end, coalesce(p_paused, false), p_from, p_to)
  on conflict (owner_id) do update set phone = excluded.phone, paused = excluded.paused, from_hour = excluded.from_hour, to_hour = excluded.to_hour, updated_at = now(),
    code = excluded.code, code_until = excluded.code_until, agreed_at = case when excluded.code is null then public.phone_lines.agreed_at else now() end,
    confirmed_at = case when excluded.code is null then public.phone_lines.confirmed_at end;
  return public.my_phone();
end $$;

-- the person called our number from that phone and typed the code (server only)
create or replace function public.phone_confirm(p_phone text, p_code text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update public.phone_lines set confirmed_at = now(), code = null, code_until = null, updated_at = now()
    where phone = p_phone and code = p_code and code_until > now() and confirmed_at is null;
  return found;
end $$;

-- "do not call me again", said on the phone (server only)
create or replace function public.phone_stop(p_ask uuid) returns boolean
language sql security definer set search_path = public as $$
  update public.phone_lines set paused = true, updated_at = now() where owner_id = (select solver_owner from public.phone_asks where id = p_ask) returning true
$$;

-- ---------- the company's side ----------
create or replace function public.phone_open_now(l public.phone_lines) returns boolean
language sql stable as $$
  select extract(hour from now() at time zone 'Asia/Kuala_Lumpur') >= l.from_hour and extract(hour from now() at time zone 'Asia/Kuala_Lumpur') < l.to_hour
$$;

-- who on this shortlist takes calls. Never the number.
create or replace function public.who_takes_calls(p_ch uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('candidate_id', k.id, 'from', l.from_hour, 'to', l.to_hour, 'now', public.phone_open_now(l))), '[]'::jsonb)
  from public.candidates k join public.phone_lines l on l.owner_id = public.offer_solver_owner(k.id)
  where k.challenge_id = p_ch and public.owns_challenge(p_ch) and l.confirmed_at is not null and not l.paused and public.phone_line() is not null
$$;

create or replace function public.ask_by_phone(p_candidate uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k public.candidates; c public.challenges; l public.phone_lines; w jsonb; v_ask uuid; v_day timestamptz := now() - interval '24 hours';
begin
  if auth.uid() is null then raise exception 'Log in first.' using errcode = 'P0001'; end if;
  select * into k from public.candidates where id = p_candidate;
  if k.id is null or not public.owns_challenge(k.challenge_id) then raise exception 'This solver is not on your shortlist.' using errcode = 'P0001'; end if;
  select * into c from public.challenges where id = k.challenge_id;
  if c.status not in ('invited', 'receiving', 'comparing', 'selecting', 'negotiating') then
    raise exception 'This challenge is not open for offers (%).', c.status using errcode = 'P0001'; end if;
  select * into l from public.phone_lines where owner_id = public.offer_solver_owner(k.id) for update;   -- two presses at once: the second waits here
  if l.owner_id is null or l.confirmed_at is null or l.paused then raise exception 'This solver does not take calls.' using errcode = 'P0001'; end if;
  if not public.phone_open_now(l) then raise exception 'This solver takes calls from %:00 to %:00, Malaysian time.', l.from_hour, l.to_hour using errcode = 'P0001'; end if;
  if exists (select 1 from public.invitations where candidate_id = k.id and response = 'declined') then raise exception 'This solver said no to this problem.' using errcode = 'P0001'; end if;
  if exists (select 1 from public.offers where candidate_id = k.id and status = 'accepted') then raise exception 'You already have a deal with this solver.' using errcode = 'P0001'; end if;
  if exists (select 1 from public.phone_asks where solver_owner = l.owner_id and ended_at is null and created_at > now() - interval '20 minutes') then
    raise exception 'This solver is on a call right now.' using errcode = 'P0001'; end if;
  if (select count(*) from public.phone_asks where candidate_id = k.id and created_at > v_day and answered_at is not null) >= 1 then
    raise exception 'This solver already talked to the AI about this problem today.' using errcode = 'P0001'; end if;
  if (select count(*) from public.phone_asks where solver_owner = l.owner_id and created_at > v_day) >= 3 then
    raise exception 'This solver was called three times today. Try again tomorrow.' using errcode = 'P0001'; end if;
  if (select count(*) from public.phone_asks where asked_by = auth.uid() and created_at > v_day) >= 10 or (select count(*) from public.phone_asks where created_at > v_day) >= 40 then
    raise exception 'No more calls today. Try again tomorrow.' using errcode = 'P0001'; end if;
  w := public.watch_start('phone_out');
  insert into public.phone_asks (challenge_id, candidate_id, asked_by, solver_owner, run, is_demo) values (c.id, k.id, auth.uid(), l.owner_id, w ->> 'run', c.is_demo) returning id into v_ask;
  perform public.bridge_log(c.id, 'Phone line', 'The company asked for a call to a shortlisted solver.');
  return jsonb_build_object('ask', v_ask, 'run', w ->> 'run', 'token', w ->> 'token');
end $$;

-- ---------- what the call needs to know (server only). The company's private limits are not in it. ----------
create or replace function public.phone_ask_facts(p_ask uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('ask', a.id, 'run', a.run, 'status', a.status, 'candidate_id', a.candidate_id, 'challenge_id', a.challenge_id, 'call_sid', a.call_sid, 'brief', a.brief, 'result', a.result,
    'phone', l.phone, 'may_call', l.confirmed_at is not null and not l.paused, 'solver', coalesce(e.name, p.company),
    'title', c.title, 'summary', b.brief_summary, 'deliverables', b.deliverables, 'goal', b.success_kpi, 'data', b.data_needed, 'state', c.location_state,
    'market_low', c.market_low, 'market_high', c.market_high, 'bid_deadline', c.bid_deadline, 'company', o.name, 'owner_email', pr.email, 'owner_name', pr.full_name, 'code', c.code)
  from public.phone_asks a
  join public.challenges c on c.id = a.challenge_id
  join public.candidates k on k.id = a.candidate_id
  left join public.phone_lines l on l.owner_id = a.solver_owner
  left join public.experts e on e.id = k.expert_id
  left join public.partners p on p.id = k.partner_id
  left join public.challenge_briefs b on b.challenge_id = c.id
  left join public.organisations o on o.id = c.org_id
  left join public.profiles pr on pr.id = c.owner_id
  where a.id = p_ask
$$;

-- One step of the call. A call that ended stays ended: returns false, so the last step is only done once.
create or replace function public.phone_ask_set(p_ask uuid, p_status text, p_patch jsonb default '{}') returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update public.phone_asks set status = p_status, call_sid = coalesce(p_patch ->> 'call_sid', call_sid), brief = coalesce(p_patch ->> 'brief', brief),
    result = result || coalesce(p_patch -> 'result', '{}'), answered_at = case when p_status = 'talking' then coalesce(answered_at, now()) else answered_at end,
    ended_at = case when p_status in ('done', 'no_answer', 'failed', 'stopped') then now() end
  where id = p_ask and ended_at is null;
  return found;
end $$;

revoke all on function public.phone_confirm(text, text), public.phone_stop(uuid), public.phone_ask_facts(uuid), public.phone_ask_set(uuid, text, jsonb), public.phone_open_now(public.phone_lines) from public, anon, authenticated;
grant execute on function public.phone_confirm(text, text), public.phone_stop(uuid), public.phone_ask_facts(uuid), public.phone_ask_set(uuid, text, jsonb), public.phone_open_now(public.phone_lines) to service_role;
revoke all on function public.my_phone(), public.set_my_phone(text, boolean, int, int, boolean), public.who_takes_calls(uuid), public.ask_by_phone(uuid) from public, anon;
grant execute on function public.my_phone(), public.set_my_phone(text, boolean, int, int, boolean), public.who_takes_calls(uuid), public.ask_by_phone(uuid) to authenticated;
revoke all on function public.phone_line() from public;
grant execute on function public.phone_line() to anon, authenticated, service_role;
