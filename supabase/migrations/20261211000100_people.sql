-- IndustryBridge · M3 part 1: people, roles, shared helpers.
-- Safe to run more than once (T0.3 test). Design: docs/supabase-schema.md §3.1.
-- RLS is switched on for every table here; the policies come in T1.1 (M7). Until then only the service role can read or write.

create extension if not exists vector with schema extensions;

-- ---------- shared helpers ----------
create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- short human codes like IB-3f9a1c2e (receipts, certificate checks)
create or replace function public.short_code(prefix text) returns text
language sql volatile as $$
  select prefix || '-' || substr(md5(gen_random_uuid()::text), 1, 8)
$$;

-- ---------- avatars (pixel characters for the Meetup Hall) ----------
create table if not exists public.avatars (
  id          text primary key,
  name        text not null,
  image_path  text,               -- Storage bucket "avatars"
  w           int,
  h           int,
  created_at  timestamptz not null default now(),
  is_demo     boolean not null default false
);

-- ---------- profiles: one row per login ----------
create table if not exists public.profiles (
  id             uuid primary key references auth.users (id) on delete cascade,
  email          text not null,
  full_name      text,
  university     text,
  title          text,
  bio            text,
  skills         text[] not null default '{}',
  looking_for    text[] not null default '{}',
  portfolio_url  text,
  github_url     text,
  linkedin_url   text,
  avatar_id      text references public.avatars (id) on delete set null,
  xp_points      int not null default 0 check (xp_points >= 0),
  account_type   text check (account_type in ('student', 'professional')),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  is_demo        boolean not null default false
);
create unique index if not exists profiles_email_key on public.profiles (lower(email));

drop trigger if exists profiles_touch on public.profiles;
create trigger profiles_touch before update on public.profiles
  for each row execute function public.touch_updated_at();

-- ---------- roles (D1: "client" also runs hackathons; no separate organiser role) ----------
create table if not exists public.user_roles (
  user_id     uuid not null references public.profiles (id) on delete cascade,
  role        text not null check (role in ('student', 'mentor', 'client', 'expert', 'partner', 'admin')),
  created_at  timestamptz not null default now(),
  primary key (user_id, role)
);

-- ---------- per-user preferences (was UserState) ----------
create table if not exists public.user_prefs (
  user_id           uuid primary key references public.profiles (id) on delete cascade,
  mode              text not null default 'competition' check (mode in ('competition', 'mentor')),
  alerts_on         boolean not null default false,
  alert_topics      text[] not null default '{}',
  alert_format      text check (alert_format in ('online', 'physical', 'hybrid', 'any')),
  alert_local_only  boolean not null default false,
  alert_field       text,
  featured_idx      int not null default 0,
  updated_at        timestamptz not null default now()
);

drop trigger if exists user_prefs_touch on public.user_prefs;
create trigger user_prefs_touch before update on public.user_prefs
  for each row execute function public.touch_updated_at();

-- ---------- role check used by RLS policies (T1.1) ----------
create or replace function public.has_role(r text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.user_roles where user_id = auth.uid() and role = r)
$$;

-- ---------- a new login gets a profile, default prefs and the student role ----------
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, full_name)
  values (new.id, new.email, coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name'))
  on conflict (id) do nothing;
  insert into public.user_prefs (user_id) values (new.id) on conflict do nothing;
  insert into public.user_roles (user_id, role) values (new.id, 'student') on conflict do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- backfill: logins created before this trigger existed (e.g. the Part 1 test sign-ins)
insert into public.profiles (id, email, full_name)
  select id, email, coalesce(raw_user_meta_data ->> 'full_name', raw_user_meta_data ->> 'name') from auth.users
  on conflict (id) do nothing;
insert into public.user_prefs (user_id) select id from public.profiles on conflict do nothing;
insert into public.user_roles (user_id, role) select id, 'student' from public.profiles on conflict do nothing;

alter table public.avatars    enable row level security;
alter table public.profiles   enable row level security;
alter table public.user_roles enable row level security;
alter table public.user_prefs enable row level security;
