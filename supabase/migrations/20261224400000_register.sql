-- IndustryBridge · one sign-in, then a registration form where the person chooses a role. Safe to run more than once.
-- Only adds; it needs 20261224200000_entrances.sql.
--
--   register_account(role, name …)   the first thing a new account does. Student, company, expert, solution company or mentor;
--                                    the admin role cannot be chosen, and an account registers once.
--   guard_mentor_invite              only the organiser can accept a mentor who asks to help, and an invite cannot be moved
--                                    to another program. The row rules let a mentor change their own invite, status included.

-- ======================================================================
-- 1. who still has to register
-- ======================================================================
do $$ begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'profiles' and column_name = 'registered_at') then
    alter table public.profiles add column registered_at timestamptz;      -- people read it, only register_account() writes it
    update public.profiles set registered_at = created_at;                 -- accounts from before the form keep what they have
  end if;
end $$;

-- ======================================================================
-- 2. the form
-- ======================================================================
-- An expert or a company may point at their profile in the directory. That stays a request to an admin: the profile receives
-- the invitations, so nobody may take one by saying a name.
create or replace function public.register_account(p_role text, p_name text, p_organisation text, p_title text default null,
  p_expert uuid default null, p_partner uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me public.profiles; v_owner uuid; v_asked boolean := false;
  v_name text := left(trim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), 120);
  v_org text := left(trim(regexp_replace(coalesce(p_organisation, ''), '\s+', ' ', 'g')), 160);
  v_title text := nullif(left(trim(regexp_replace(coalesce(p_title, ''), '\s+', ' ', 'g')), 120), '');
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = 'P0001'; end if;
  if p_role is null or p_role not in ('student', 'client', 'expert', 'partner', 'mentor') then
    raise exception 'Choose your role.' using errcode = 'P0001';
  end if;
  select * into me from public.profiles where id = auth.uid() for update;
  if me.id is null then raise exception 'Your account is not ready yet. Sign in again.' using errcode = 'P0001'; end if;
  if me.registered_at is not null or exists (select 1 from public.user_roles where user_id = me.id and role <> 'student') then
    raise exception 'This account is registered already. Ask for another role in the account menu.' using errcode = 'P0001';
  end if;
  if length(v_name) < 2 then raise exception 'Add your name.' using errcode = 'P0001'; end if;
  if length(v_org) < 2 then raise exception 'Add your university or company.' using errcode = 'P0001'; end if;
  if p_role <> 'expert' then p_expert := null; end if;
  if p_role <> 'partner' then p_partner := null; end if;
  if p_expert is not null then
    select claimed_by into v_owner from public.experts where id = p_expert and not hidden;
    if not found then raise exception 'This profile is not in the directory.' using errcode = 'P0001'; end if;
  elsif p_partner is not null then
    select claimed_by into v_owner from public.partners where id = p_partner and not hidden;
    if not found then raise exception 'This profile is not in the directory.' using errcode = 'P0001'; end if;
  end if;
  if v_owner is not null and v_owner <> me.id then
    raise exception 'Somebody has already claimed this profile. Register without it, then write to an admin.' using errcode = 'P0001';
  end if;

  update public.profiles set full_name = v_name, university = v_org, title = coalesce(v_title, title),
    account_type = case when p_role = 'student' then 'student' else 'professional' end, registered_at = now()
   where id = me.id;
  -- the account is what was chosen: the student role every new login starts with goes away again
  if p_role <> 'student' then delete from public.user_roles where user_id = me.id and role = 'student'; end if;
  insert into public.user_roles (user_id, role) values (me.id, p_role) on conflict do nothing;
  if p_role = 'mentor' then
    insert into public.mentors (user_id, organization, expertise, mentor_type) values (me.id, v_org, v_title, 'pro') on conflict (user_id) do nothing;
  elsif coalesce(p_expert, p_partner) is not null then
    insert into public.role_requests (user_id, role, organisation, message, expert_id, partner_id)
    values (me.id, p_role, v_org, 'Registered with this profile. Please check that it is theirs.', p_expert, p_partner)
    on conflict (user_id, role) where status = 'pending' do nothing;
    v_asked := true;
  end if;
  return jsonb_build_object('ok', true, 'role', p_role, 'profile_requested', v_asked);
end $$;
revoke all on function public.register_account(text, text, text, text, uuid, uuid) from public, anon;
grant execute on function public.register_account(text, text, text, text, uuid, uuid) to authenticated, service_role;

-- ======================================================================
-- 3. who may accept a mentor
-- ======================================================================
-- An accepted mentor reads every entry of the program.
create or replace function public.guard_mentor_invite() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or public.is_admin() then return new; end if;      -- the server, an admin
  if new.program_id <> old.program_id or new.mentor_id <> old.mentor_id or new.direction <> old.direction then
    raise exception 'An invite stays with its program and its mentor.' using errcode = 'P0001';
  end if;
  if new.status is distinct from old.status and not public.manages_program(old.program_id)
     and not (new.status = 'accepted' and old.direction = 'invite' and old.status = 'invited')
     and new.status <> 'declined' then
    raise exception 'The organiser answers this request.' using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists mentor_invites_guard on public.mentor_invites;
create trigger mentor_invites_guard before update on public.mentor_invites
  for each row execute function public.guard_mentor_invite();
