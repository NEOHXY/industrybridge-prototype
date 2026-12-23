-- IndustryBridge · the rules behind the entrances the site was missing. Safe to run more than once. Only adds; it needs
-- 20261212000100_rls.sql, 20261212000500_email_receipts.sql and 20261212100100_bridge_api.sql.
--
--   request_role(role …)                    a signed-in person asks for the client, expert or partner role
--   decide_role_request(request, approve …) an admin answers; for an expert or a partner it also links the directory profile
--   my_invitations()                        the invitations of the expert or company profile the caller has claimed
--   is_invited_solver(candidate)            used by the `bridge` Edge Function: a signed-in solver opens the Bid Room without a link key
--   team_mentor_slots / book_mentor_slot / cancel_mentor_booking   a team sees and books the open slots of its program's mentors
--   hall_pool(program)                      how many people wait for the agents to put them in a team
--   take_program_alerts / release_program_alerts   the daily "new competitions" email, sent by the `notify` Edge Function
--
-- Applying to be a mentor keeps its own form and table (mentor_applications); claiming a competition keeps claim_requests.

-- ======================================================================
-- 1. asking an admin for a role
-- ======================================================================
create table if not exists public.role_requests (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.profiles (id) on delete cascade,
  role          text not null check (role in ('client', 'expert', 'partner')),
  organisation  text,
  message       text,
  expert_id     uuid references public.experts (id) on delete set null,    -- "this is me" in the directory
  partner_id    uuid references public.partners (id) on delete set null,
  status        text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  review_note   text,
  reviewed_by   uuid references public.profiles (id) on delete set null,
  reviewed_at   timestamptz,
  created_at    timestamptz not null default now()
);
create unique index if not exists role_requests_one_waiting on public.role_requests (user_id, role) where status = 'pending';
create index if not exists role_requests_status_idx on public.role_requests (status, created_at);

alter table public.role_requests enable row level security;
revoke insert, update, delete, truncate on public.role_requests from anon, authenticated;   -- only through the two functions below
grant select on public.role_requests to authenticated;
drop policy if exists role_requests_read on public.role_requests;
create policy role_requests_read on public.role_requests for select to authenticated
  using (user_id = auth.uid() or public.is_admin());

create or replace function public.request_role(p_role text, p_organisation text default null, p_message text default null,
  p_expert uuid default null, p_partner uuid default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_owner uuid;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = 'P0001'; end if;
  if p_role is null or p_role not in ('client', 'expert', 'partner') then raise exception 'Choose the role you need.' using errcode = 'P0001'; end if;
  if p_role <> 'expert' then p_expert := null; end if;
  if p_role <> 'partner' then p_partner := null; end if;
  if public.has_role(p_role) and (p_role = 'client'
      or exists (select 1 from public.experts where claimed_by = auth.uid() and p_role = 'expert')
      or exists (select 1 from public.partners where claimed_by = auth.uid() and p_role = 'partner')) then
    raise exception 'You already have this role.' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.role_requests where user_id = auth.uid() and role = p_role and status = 'pending') then
    raise exception 'You already asked for this role. An admin will answer.' using errcode = 'P0001';
  end if;
  if length(trim(coalesce(p_organisation, ''))) < 2 then raise exception 'Add your organisation.' using errcode = 'P0001'; end if;
  if p_expert is not null then
    select claimed_by into v_owner from public.experts where id = p_expert and not hidden;
    if not found then raise exception 'This profile is not in the directory.' using errcode = 'P0001'; end if;
  elsif p_partner is not null then
    select claimed_by into v_owner from public.partners where id = p_partner and not hidden;
    if not found then raise exception 'This profile is not in the directory.' using errcode = 'P0001'; end if;
  end if;
  if v_owner is not null and v_owner <> auth.uid() then
    raise exception 'Somebody has already claimed this profile. Write to an admin if it is yours.' using errcode = 'P0001';
  end if;
  insert into public.role_requests (user_id, role, organisation, message, expert_id, partner_id)
  values (auth.uid(), p_role, left(trim(p_organisation), 160), nullif(left(trim(coalesce(p_message, '')), 600), ''), p_expert, p_partner)
  returning id into v_id;
  return v_id;
end $$;

-- p_expert / p_partner let the admin choose the right directory profile when the person named none.
create or replace function public.decide_role_request(p_request uuid, p_approve boolean, p_note text default null,
  p_expert uuid default null, p_partner uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.role_requests; v_expert uuid; v_partner uuid;
begin
  if not public.is_admin() then raise exception 'Only an admin can answer a request.' using errcode = 'P0001'; end if;
  select * into r from public.role_requests where id = p_request for update;
  if r.id is null then raise exception 'This request does not exist.' using errcode = 'P0002'; end if;
  if r.status <> 'pending' then raise exception 'This request was already answered.' using errcode = 'P0001'; end if;
  if p_approve then
    if r.role = 'expert' then
      v_expert := coalesce(p_expert, r.expert_id);
      if v_expert is not null then
        update public.experts set claimed_by = r.user_id where id = v_expert and (claimed_by is null or claimed_by = r.user_id);
        if not found then raise exception 'Another account has claimed this profile.' using errcode = 'P0001'; end if;
      end if;
    elsif r.role = 'partner' then
      v_partner := coalesce(p_partner, r.partner_id);
      if v_partner is not null then
        update public.partners set claimed_by = r.user_id where id = v_partner and (claimed_by is null or claimed_by = r.user_id);
        if not found then raise exception 'Another account has claimed this profile.' using errcode = 'P0001'; end if;
      end if;
    end if;
    insert into public.user_roles (user_id, role) values (r.user_id, r.role) on conflict do nothing;
  end if;
  update public.role_requests set status = case when p_approve then 'approved' else 'rejected' end,
    review_note = nullif(left(trim(coalesce(p_note, '')), 300), ''), reviewed_by = auth.uid(), reviewed_at = now(),
    expert_id = coalesce(v_expert, expert_id), partner_id = coalesce(v_partner, partner_id)
   where id = r.id returning * into r;
  return jsonb_build_object('ok', true, 'status', r.status, 'linked', coalesce(v_expert, v_partner) is not null);
end $$;

-- ======================================================================
-- 2. invitations of a signed-in expert or solution company
-- ======================================================================
-- Being on a shortlist is not an invitation: only a sent invitation (or an answer, or a bid) opens the brief.
create or replace function public.is_invited_solver(k uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_candidate(k) and (
    exists (select 1 from public.invitations i where i.candidate_id = k and (i.sent_at is not null or i.response is not null))
    or exists (select 1 from public.proposals p where p.candidate_id = k))
$$;

create or replace function public.my_invitations() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'cand_id', k.id, 'solver_type', k.solver_type, 'solver_name', k.solver_name, 'score', k.score, 'evidence', k.evidence,
      'sent_at', k.sent_at, 'response', k.response,
      'subject', i.subject, 'body', i.body,
      'challenge', public.bridge_public_challenge(c), 'deadlinePassed', public.bridge_deadline_passed(c),
      'proposal', public.bridge_bid_json(p), 'counterOpen', public.bridge_counter_open(p), 'decision', public.bridge_decision(c, p),
      'answers', (select count(*) from public.qna q where q.candidate_id = k.id and q.answer is not null))
    order by coalesce(k.sent_at, k.responded_at, p.submitted_at) desc nulls last), '[]'::jsonb)
  from public.bridge_candidates k
  join public.challenges c on c.id = k.challenge_id
  left join public.invitations i on i.candidate_id = k.id
  left join public.proposals p on p.candidate_id = k.id
  where auth.uid() is not null and public.is_invited_solver(k.id)
$$;

-- ======================================================================
-- 3. a team books a mentor
-- ======================================================================
create or replace function public.book_mentor_slot(p_slot uuid, p_team uuid, p_topic text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s public.mentor_slots; v_program uuid; v_topic text := trim(regexp_replace(coalesce(p_topic, ''), '\s+', ' ', 'g'));
begin
  if auth.uid() is null or not public.in_team(p_team) then raise exception 'Only a member of the team can book for it.' using errcode = 'P0001'; end if;
  select program_id into v_program from public.teams where id = p_team;
  select * into s from public.mentor_slots where id = p_slot for update;
  if s.id is null then raise exception 'This slot does not exist.' using errcode = 'P0002'; end if;
  if s.status <> 'open' then raise exception 'Another team has just taken this slot. Pick another one.' using errcode = 'P0001'; end if;
  if s.starts_at <= now() then raise exception 'This slot has already started.' using errcode = 'P0001'; end if;
  if s.mentor_id = auth.uid() then raise exception 'You cannot book your own slot.' using errcode = 'P0001'; end if;
  -- a slot is for one program, or for every program the mentor has accepted
  if s.program_id is distinct from v_program and not (s.program_id is null and exists (
       select 1 from public.mentor_invites i where i.program_id = v_program and i.mentor_id = s.mentor_id and i.status = 'accepted')) then
    raise exception 'This mentor is not on your program.' using errcode = 'P0001';
  end if;
  if length(v_topic) < 5 then raise exception 'Write in a few words what you need help with.' using errcode = 'P0001'; end if;
  if (select count(*) from public.mentor_slots where team_id = p_team and status = 'booked' and starts_at > now()) >= 2 then
    raise exception 'Your team already has two meetings booked. Go to one, or cancel it, before you book the next.' using errcode = 'P0001';
  end if;
  update public.mentor_slots set status = 'booked', team_id = p_team, booked_by = auth.uid(), topic = left(v_topic, 300) where id = s.id returning * into s;
  return jsonb_build_object('ok', true, 'slot_id', s.id, 'starts_at', s.starts_at, 'meeting_link', s.meeting_link);
end $$;

-- what a team may book: the open slots of the mentors on its program, and its own bookings (the link only on those)
create or replace function public.team_mentor_slots(p_team uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'starts_at', s.starts_at, 'ends_at', s.ends_at, 'kind', s.kind,
      'mine', s.team_id is not distinct from t.id, 'topic', case when s.team_id = t.id then s.topic end,
      'meeting_link', case when s.team_id = t.id then s.meeting_link end, 'mentor_id', s.mentor_id,
      'mentor', coalesce(nullif(p.full_name, ''), 'Mentor'), 'organization', m.organization, 'expertise', m.expertise)
    order by s.starts_at), '[]'::jsonb)
  from public.teams t
  join public.mentor_slots s on s.starts_at > now() and (
       (s.status = 'booked' and s.team_id = t.id)
    or (s.status = 'open' and s.mentor_id <> auth.uid() and (s.program_id = t.program_id or (s.program_id is null and exists (
         select 1 from public.mentor_invites i where i.program_id = t.program_id and i.mentor_id = s.mentor_id and i.status = 'accepted')))))
  join public.profiles p on p.id = s.mentor_id
  left join public.mentors m on m.user_id = s.mentor_id
  where t.id = p_team and public.in_team(p_team)
$$;

-- Until now every signed-in person could read every slot, with the question a team wrote and the link of its meeting. Now only the
-- mentor, the team that booked it and an admin can; free times come from team_mentor_slots, which leaves the link out.
drop policy if exists mentor_slots_read on public.mentor_slots;
create policy mentor_slots_read on public.mentor_slots for select to authenticated
  using (mentor_id = auth.uid() or public.in_team(team_id) or public.is_admin());

-- how many people wait for the agents to put them in a team (a number only), and whether the caller is one of them
create or replace function public.hall_pool(p_program uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('waiting', count(*) filter (where public.solo_team(p_program, c.user_id) is not null),
    'joined', coalesce(bool_or(c.user_id = auth.uid()), false))
  from public.hall_consents c where c.program_id = p_program and auth.uid() is not null
$$;

create or replace function public.cancel_mentor_booking(p_slot uuid) returns void
language plpgsql security definer set search_path = public as $$
declare s public.mentor_slots;
begin
  select * into s from public.mentor_slots where id = p_slot for update;
  if s.id is null or s.status <> 'booked' or s.team_id is null or not public.in_team(s.team_id) then
    raise exception 'Your team has not booked this slot.' using errcode = 'P0001';
  end if;
  if s.starts_at <= now() then raise exception 'This meeting has already started.' using errcode = 'P0001'; end if;
  update public.mentor_slots set status = 'open', team_id = null, booked_by = null, topic = null where id = s.id;
end $$;

-- ======================================================================
-- 4. an email when a competition that fits you opens
-- ======================================================================
-- Nobody gets the whole catalogue: an email only names competitions that opened after the person switched the emails on.
alter table public.user_prefs add column if not exists alerts_since timestamptz;
alter table public.programs   add column if not exists opened_at timestamptz;
update public.programs set opened_at = created_at where opened_at is null and status = 'open' and review_status = 'approved';

create or replace function public.stamp_alerts_since() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.alerts_on and (tg_op = 'INSERT' or not old.alerts_on or new.alerts_since is null) then new.alerts_since := now(); end if;
  return new;
end $$;
drop trigger if exists user_prefs_alerts_since on public.user_prefs;
create trigger user_prefs_alerts_since before insert or update on public.user_prefs
  for each row execute function public.stamp_alerts_since();

create or replace function public.stamp_opened_at() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.opened_at is null and new.status = 'open' and new.review_status = 'approved' and new.hidden_reason is null then new.opened_at := now(); end if;
  return new;
end $$;
drop trigger if exists programs_opened_at on public.programs;
create trigger programs_opened_at before insert or update on public.programs
  for each row execute function public.stamp_opened_at();

create table if not exists public.program_alerts (          -- one row per person and competition, so nobody is told twice
  user_id     uuid not null references public.profiles (id) on delete cascade,
  program_id  uuid not null references public.programs (id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (user_id, program_id)
);
alter table public.program_alerts enable row level security;
revoke all on public.program_alerts from anon, authenticated;

-- Marks what is due as sent and returns it: [{user_id, email, full_name, programs: [...]}]. Two calls at once never return the same row.
create or replace function public.take_program_alerts(p_limit int default 40) returns jsonb
language sql volatile security definer set search_path = public as $$
  with due as (
    select u.user_id, g.id as program_id
    from public.user_prefs u
    join public.programs g on g.status = 'open' and g.review_status = 'approved' and g.hidden_reason is null and g.opened_at > u.alerts_since
    where u.alerts_on
      and (g.deadline_registration is null or g.deadline_registration >= (now() at time zone 'Asia/Kuala_Lumpur')::date)
      and (coalesce(u.alert_format, 'any') = 'any' or g.format = u.alert_format)
      and (coalesce(array_length(u.alert_topics, 1), 0) = 0 or exists (
            select 1 from unnest(u.alert_topics) t where length(trim(t)) > 1
              and position(lower(trim(t)) in lower(concat_ws(' ', g.name, g.theme, g.sponsor_topic, g.sponsor_topic2, g.description,
                    array_to_string(g.tracks, ' '), array_to_string(g.skills, ' ')))) > 0))
      and g.host_id is distinct from u.user_id
      and not exists (select 1 from public.team_members m where m.program_id = g.id and m.user_id = u.user_id)
      and not exists (select 1 from public.program_alerts a where a.program_id = g.id and a.user_id = u.user_id)
      and (coalesce(u.alert_frequency, 'daily') = 'daily' or not exists (
            select 1 from public.program_alerts a where a.user_id = u.user_id and a.created_at > now() - interval '6 days 12 hours'))
  ), people as (
    select user_id from due group by user_id order by user_id limit greatest(1, least(coalesce(p_limit, 40), 100))
  ), taken as (
    insert into public.program_alerts (user_id, program_id)
    select d.user_id, d.program_id from due d join people using (user_id)
    on conflict do nothing returning user_id, program_id
  )
  select coalesce(jsonb_agg(x), '[]'::jsonb) from (
    select r.id as user_id, r.email, r.full_name,
           jsonb_agg(jsonb_build_object('id', g.id, 'code', g.code, 'name', g.name, 'host_org', g.host_org, 'theme', g.theme, 'format', g.format,
             'deadline_registration', g.deadline_registration, 'prize_pool_rm', g.prize_pool_rm)
             order by g.deadline_registration nulls last, g.name) as programs
    from taken t join public.profiles r on r.id = t.user_id join public.programs g on g.id = t.program_id
    group by r.id, r.email, r.full_name) x
$$;

-- the email could not be sent: put it back for the next run
create or replace function public.release_program_alerts(p_user uuid, p_programs uuid[]) returns void
language sql volatile security definer set search_path = public as $$
  delete from public.program_alerts where user_id = p_user and program_id = any (p_programs)
$$;

-- ======================================================================
-- who may call what
-- ======================================================================
revoke all on function public.request_role(text, text, text, uuid, uuid), public.decide_role_request(uuid, boolean, text, uuid, uuid),
  public.is_invited_solver(uuid), public.my_invitations(), public.book_mentor_slot(uuid, uuid, text), public.cancel_mentor_booking(uuid),
  public.team_mentor_slots(uuid), public.hall_pool(uuid), public.take_program_alerts(int), public.release_program_alerts(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.request_role(text, text, text, uuid, uuid), public.decide_role_request(uuid, boolean, text, uuid, uuid),
  public.is_invited_solver(uuid), public.my_invitations(), public.book_mentor_slot(uuid, uuid, text), public.cancel_mentor_booking(uuid),
  public.team_mentor_slots(uuid), public.hall_pool(uuid)
  to authenticated;
grant execute on function public.take_program_alerts(int), public.release_program_alerts(uuid, uuid[]) to service_role;

-- Every day at 9:00 in Malaysia the database asks `notify` to send what is due (on Supabase; skipped where pg_cron is missing).
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') and exists (select 1 from pg_extension where extname = 'pg_net') then
    execute $sql$ select cron.unschedule(jobid) from cron.job where jobname = 'new-programs' $sql$;
    execute $sql$ select cron.schedule('new-programs', '0 1 * * *', $cron$
      select net.http_post(url := (select value from public.app_settings where key = 'functions_url') || '/notify',
        body := '{"type":"new_programs"}'::jsonb, headers := '{"Content-Type": "application/json"}'::jsonb);
    $cron$) $sql$;
  end if;
end $$;

notify pgrst, 'reload schema';
