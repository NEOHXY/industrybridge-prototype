-- IndustryBridge · M3 part 2: programs, teams, judging, mentors, media.
-- Safe to run more than once. Design: docs/supabase-schema.md §3.2–3.4, §3.6.

-- ---------- programs (hackathons, challenges, workshops) ----------
create table if not exists public.programs (
  id                     uuid primary key default gen_random_uuid(),
  code                   text unique,                       -- P001
  name                   text not null,
  host_org               text,
  host_id                uuid references public.profiles (id) on delete set null,
  kind                   text not null default 'hackathon' check (kind in ('hackathon', 'challenge', 'workshop')),
  theme                  text,
  description            text,
  tracks                 text[] not null default '{}',
  skills                 text[] not null default '{}',
  format                 text check (format in ('online', 'physical', 'hybrid')),
  status                 text not null default 'draft' check (status in ('draft', 'open', 'closed', 'archived')),
  starts_on              date,
  deadline_registration  date,
  deadline_submission    date,
  ends_on                date,
  prize_pool_rm          numeric(12, 2) check (prize_pool_rm >= 0),
  min_team_size          int not null default 1 check (min_team_size >= 1),
  max_team_size          int not null default 5,
  exclusive              boolean not null default false,    -- D3: no overlapping exclusive programs per person
  cover_path             text,                              -- Storage bucket "covers"
  photos_url             text,
  source_url             text,                              -- set for events found by Event Scout
  source_platform        text,
  confidence             numeric(3, 2) check (confidence between 0 and 1),
  last_checked           date,
  review_status          text not null default 'approved' check (review_status in ('pending', 'approved', 'rejected')),
  claimed_by             uuid references public.profiles (id) on delete set null,
  hidden_reason          text,
  sponsor_topic          text,
  sponsor_topic2         text,
  certs_issued_at        timestamptz,
  challenge_id           uuid,                              -- FK added in the Bridge Match migration
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  is_demo                boolean not null default false,
  constraint programs_team_size check (max_team_size >= min_team_size)
);
drop trigger if exists programs_touch on public.programs;
create trigger programs_touch before update on public.programs
  for each row execute function public.touch_updated_at();

create table if not exists public.ai_plans (
  id              uuid primary key default gen_random_uuid(),
  program_id      uuid references public.programs (id) on delete set null,
  created_by      uuid references public.profiles (id) on delete set null,
  program_name    text,
  brief           text,
  theme           text,
  duration_weeks  int check (duration_weeks > 0),
  format          text,
  prize_rm        numeric(12, 2),
  objective       text,
  milestones      jsonb not null default '[]',
  status          text not null default 'generating' check (status in ('generating', 'ready', 'failed')),
  created_at      timestamptz not null default now(),
  is_demo         boolean not null default false
);

create table if not exists public.modules (
  id            uuid primary key default gen_random_uuid(),
  program_id    uuid not null references public.programs (id) on delete cascade,
  title         text not null,
  description   text,
  video_url     text,
  duration_min  int,
  order_num     int not null default 0,
  is_locked     boolean not null default false,
  category      text,
  created_at    timestamptz not null default now(),
  is_demo       boolean not null default false
);

create table if not exists public.program_resources (
  id          uuid primary key default gen_random_uuid(),
  program_id  uuid not null references public.programs (id) on delete cascade,
  title       text not null,
  kind        text check (kind in ('link', 'file', 'video', 'template')),
  url         text,
  file_path   text,
  sort_order  int not null default 0,
  note        text,
  created_by  uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),
  is_demo     boolean not null default false
);

create table if not exists public.saved_programs (
  user_id     uuid not null references public.profiles (id) on delete cascade,
  program_id  uuid not null references public.programs (id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (user_id, program_id)
);

create table if not exists public.reminders (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles (id) on delete cascade,
  program_id  uuid not null references public.programs (id) on delete cascade,
  remind_on   date not null,
  sent_at     timestamptz,
  created_at  timestamptz not null default now(),
  unique (user_id, program_id, remind_on)
);

create table if not exists public.claim_requests (
  id              uuid primary key default gen_random_uuid(),
  program_id      uuid not null references public.programs (id) on delete cascade,
  user_id         uuid not null references public.profiles (id) on delete cascade,
  organisation    text,
  official_email  text,
  proof_url       text,
  message         text,
  status          text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  review_note     text,
  reviewed_by     uuid references public.profiles (id) on delete set null,
  reviewed_at     timestamptz,
  created_at      timestamptz not null default now()
);

-- ---------- teams ----------
create table if not exists public.teams (
  id             uuid primary key default gen_random_uuid(),
  code           text unique,                               -- T001
  program_id     uuid not null references public.programs (id) on delete cascade,
  team_name      text not null,
  university     text,
  status         text not null default 'forming' check (status in ('forming', 'registered', 'submitted', 'withdrawn')),
  leader_id      uuid references public.profiles (id) on delete set null,
  registered_at  timestamptz,
  created_at     timestamptz not null default now(),
  is_demo        boolean not null default false,
  unique (id, program_id)                                   -- lets team_members point at (team, program) together
);

-- D3: a person is in at most one team per program (unique program_id + user_id).
create table if not exists public.team_members (
  team_id     uuid not null,
  program_id  uuid not null,
  user_id     uuid not null references public.profiles (id) on delete cascade,
  role        text not null default 'member' check (role in ('leader', 'member')),
  joined_at   timestamptz not null default now(),
  primary key (team_id, user_id),
  constraint team_members_one_team_per_program unique (program_id, user_id),
  constraint team_members_team_fk foreign key (team_id, program_id)
    references public.teams (id, program_id) on delete cascade
);

-- Fill program_id from the team, then apply the "exclusive" rule (D3):
-- joining an exclusive program is refused while the person is in another exclusive program whose dates overlap.
create or replace function public.team_members_check() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  p public.programs;
  clash text;
begin
  select pr.* into p from public.teams t join public.programs pr on pr.id = t.program_id where t.id = new.team_id;
  if p.id is null then
    raise exception 'Team % does not exist', new.team_id;
  end if;
  new.program_id := p.id;

  if p.exclusive then
    select o.name into clash
    from public.team_members m
    join public.programs o on o.id = m.program_id
    where m.user_id = new.user_id
      and o.id <> p.id
      and o.exclusive
      and o.status in ('draft', 'open')
      and daterange(coalesce(o.starts_on, o.deadline_registration, '-infinity'::date),
                    coalesce(o.ends_on, o.deadline_submission, 'infinity'::date), '[]')
       && daterange(coalesce(p.starts_on, p.deadline_registration, '-infinity'::date),
                    coalesce(p.ends_on, p.deadline_submission, 'infinity'::date), '[]')
    limit 1;
    if clash is not null then
      raise exception 'Already in "%", which does not allow joining another exclusive program at the same time', clash
        using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists team_members_check on public.team_members;
create trigger team_members_check before insert or update of team_id, user_id on public.team_members
  for each row execute function public.team_members_check();

create table if not exists public.tasks (
  id              uuid primary key default gen_random_uuid(),
  team_id         uuid not null references public.teams (id) on delete cascade,
  program_id      uuid references public.programs (id) on delete cascade,
  title           text not null,
  description     text,
  due_date        date,
  status          text not null default 'todo' check (status in ('todo', 'doing', 'done')),
  priority        text not null default 'medium' check (priority in ('low', 'medium', 'high')),
  assigned_to     uuid references public.profiles (id) on delete set null,
  completed_at    timestamptz,
  hours           numeric(5, 2),
  start_hour      time,
  mentor_slot_id  uuid,                                      -- FK added below, after mentor_slots
  created_at      timestamptz not null default now(),
  is_demo         boolean not null default false
);

create table if not exists public.submissions (
  id             uuid primary key default gen_random_uuid(),
  team_id        uuid not null references public.teams (id) on delete cascade,
  program_id     uuid not null references public.programs (id) on delete cascade,
  round          text not null default 'Round 1',
  title          text not null,
  description    text,
  app_url        text,
  video_url      text,
  evidence_path  text,                                       -- Storage bucket "evidence"
  submitted_by   uuid references public.profiles (id) on delete set null,
  submitted_at   timestamptz not null default now(),
  status         text not null default 'submitted' check (status in ('submitted', 'judging', 'advanced', 'held', 'rejected', 'winner')),
  receipt_code   text not null unique default public.short_code('IB'),
  is_demo        boolean not null default false
);

create table if not exists public.scores (
  id              uuid primary key default gen_random_uuid(),
  submission_id   uuid not null references public.submissions (id) on delete cascade,
  judge_id        uuid references public.profiles (id) on delete set null,
  source          text not null default 'human' check (source in ('human', 'ai')),
  innovation      int not null check (innovation between 0 and 10),
  creativity      int not null check (creativity between 0 and 10),
  functionality   int not null check (functionality between 0 and 10),
  total           int generated always as (innovation + creativity + functionality) stored,
  comments        text,
  recommendation  text check (recommendation in ('advance', 'hold', 'reject')),
  judged_at       timestamptz not null default now(),
  is_demo         boolean not null default false
);

-- ---------- mentors ----------
create table if not exists public.mentors (
  user_id          uuid primary key references public.profiles (id) on delete cascade,
  organization     text,
  expertise        text,
  mentor_type      text not null default 'student' check (mentor_type in ('student', 'pro')),
  company_website  text,
  verified         boolean not null default false,
  verified_by      uuid references public.profiles (id) on delete set null,
  verified_at      timestamptz,
  created_at       timestamptz not null default now(),
  is_demo          boolean not null default false
);

create table if not exists public.mentor_applications (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.profiles (id) on delete cascade,
  company       text,
  position      text,
  cv_path       text,                                        -- Storage bucket "cv"
  linkedin_url  text,
  status        text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  review_note   text,
  reviewed_by   uuid references public.profiles (id) on delete set null,
  reviewed_at   timestamptz,
  created_at    timestamptz not null default now()
);

create table if not exists public.mentor_invites (
  id            uuid primary key default gen_random_uuid(),
  program_id    uuid not null references public.programs (id) on delete cascade,
  mentor_id     uuid not null references public.mentors (user_id) on delete cascade,
  status        text not null default 'invited' check (status in ('invited', 'requested', 'accepted', 'declined', 'rejected')),
  direction     text not null default 'invite' check (direction in ('invite', 'request')),
  message       text,
  created_by    uuid references public.profiles (id) on delete set null,
  created_at    timestamptz not null default now(),
  responded_at  timestamptz,
  unique (program_id, mentor_id)
);

create table if not exists public.mentor_invite_links (
  code        text primary key,                              -- e.g. GNC26-MENTOR
  program_id  uuid not null references public.programs (id) on delete cascade,
  note        text,
  created_by  uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now()
);

create table if not exists public.mentor_slots (
  id            uuid primary key default gen_random_uuid(),
  mentor_id     uuid not null references public.mentors (user_id) on delete cascade,
  program_id    uuid references public.programs (id) on delete cascade,
  starts_at     timestamptz not null,
  ends_at       timestamptz not null,
  kind          text not null default 'online' check (kind in ('online', 'in_person')),
  status        text not null default 'open' check (status in ('open', 'booked', 'cancelled')),
  team_id       uuid references public.teams (id) on delete set null,
  booked_by     uuid references public.profiles (id) on delete set null,
  topic         text,
  meeting_link  text,
  mentor_notes  text,
  created_at    timestamptz not null default now(),
  is_demo       boolean not null default false,
  constraint mentor_slots_time check (ends_at > starts_at)
);

do $$ begin
  alter table public.tasks add constraint tasks_mentor_slot_fk
    foreign key (mentor_slot_id) references public.mentor_slots (id) on delete set null;
exception when duplicate_object then null;
end $$;

create table if not exists public.mentor_reviews (
  id             uuid primary key default gen_random_uuid(),
  mentor_id      uuid not null references public.mentors (user_id) on delete cascade,
  program_id     uuid references public.programs (id) on delete set null,
  reviewer_id    uuid references public.profiles (id) on delete set null,
  reviewer_role  text check (reviewer_role in ('student', 'client')),
  stars          int not null check (stars between 1 and 5),
  comment        text,
  created_at     timestamptz not null default now()
);

create table if not exists public.mentor_comments (
  id             uuid primary key default gen_random_uuid(),
  submission_id  uuid not null references public.submissions (id) on delete cascade,
  author_id      uuid references public.profiles (id) on delete set null,
  author_role    text check (author_role in ('mentor', 'client', 'admin')),
  comment        text not null,
  tag            text check (tag in ('strength', 'needs_work', 'question', 'next_step')),
  meeting_link   text,
  resolved       boolean not null default false,
  created_at     timestamptz not null default now()
);

-- ---------- media and certificates ----------
create table if not exists public.event_media (
  id           uuid primary key default gen_random_uuid(),
  program_id   uuid not null references public.programs (id) on delete cascade,
  user_id      uuid references public.profiles (id) on delete set null,
  photo_path   text not null,                               -- Storage bucket "event-photos"
  caption      text,
  uploaded_by  uuid references public.profiles (id) on delete set null,
  created_at   timestamptz not null default now(),
  is_demo      boolean not null default false
);

create table if not exists public.certificates (
  id           uuid primary key default gen_random_uuid(),
  program_id   uuid not null references public.programs (id) on delete cascade,
  user_id      uuid not null references public.profiles (id) on delete cascade,
  verify_code  text not null unique default public.short_code('CERT'),
  file_path    text,                                        -- Storage bucket "certificates"
  stage        text not null default 'judging' check (stage in ('judging', 'issued')),
  issued_at    timestamptz,
  created_at   timestamptz not null default now(),
  is_demo      boolean not null default false,
  unique (program_id, user_id)
);

alter table public.programs            enable row level security;
alter table public.ai_plans            enable row level security;
alter table public.modules             enable row level security;
alter table public.program_resources   enable row level security;
alter table public.saved_programs      enable row level security;
alter table public.reminders           enable row level security;
alter table public.claim_requests      enable row level security;
alter table public.teams               enable row level security;
alter table public.team_members        enable row level security;
alter table public.tasks               enable row level security;
alter table public.submissions         enable row level security;
alter table public.scores              enable row level security;
alter table public.mentors             enable row level security;
alter table public.mentor_applications enable row level security;
alter table public.mentor_invites      enable row level security;
alter table public.mentor_invite_links enable row level security;
alter table public.mentor_slots        enable row level security;
alter table public.mentor_reviews      enable row level security;
alter table public.mentor_comments     enable row level security;
alter table public.event_media         enable row level security;
alter table public.certificates        enable row level security;
