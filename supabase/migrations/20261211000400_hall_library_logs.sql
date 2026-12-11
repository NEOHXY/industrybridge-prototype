-- IndustryBridge · M5: Meetup Hall, hackathon library, sponsors, scraping, agent jobs and logs.
-- Safe to run more than once. Design: docs/supabase-schema.md §3.5, §3.7, §3.10.

-- ---------- Meetup Hall ----------
create table if not exists public.rooms (
  id            uuid primary key default gen_random_uuid(),
  code          text unique,                                 -- R001
  program_id    uuid not null references public.programs (id) on delete cascade,
  host_id       uuid not null references public.profiles (id) on delete cascade,
  description   text,
  need          text[] not null default '{}',
  chat_link     text,
  status        text not null default 'open' check (status in ('open', 'closed')),
  megaphone_at  timestamptz,
  team_id       uuid references public.teams (id) on delete set null,
  created_at    timestamptz not null default now(),
  is_demo       boolean not null default false
);

create table if not exists public.room_members (
  id            uuid primary key default gen_random_uuid(),
  room_id       uuid not null references public.rooms (id) on delete cascade,
  user_id       uuid not null references public.profiles (id) on delete cascade,
  role          text not null default 'member' check (role in ('host', 'member')),
  state         text not null default 'requested' check (state in ('requested', 'invited', 'accepted', 'rejected', 'left', 'kicked')),
  direction     text check (direction in ('request', 'invite')),
  created_at    timestamptz not null default now(),
  responded_at  timestamptz,
  is_demo       boolean not null default false,
  unique (room_id, user_id)
);

create table if not exists public.hall_records (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.profiles (id) on delete cascade,
  program_id    uuid references public.programs (id) on delete set null,
  program_name  text not null,
  result        text not null check (result in ('winner', 'finalist', 'participant')),
  project       text,
  photos_url    text,
  created_at    timestamptz not null default now(),
  is_demo       boolean not null default false
);

-- ---------- library and sponsors ----------
create table if not exists public.sponsor_topics (
  topic       text primary key,
  color       text,
  created_at  timestamptz not null default now()
);

create table if not exists public.hackathon_library (
  id              uuid primary key default gen_random_uuid(),
  code            text unique,                               -- H001
  title           text not null,
  held_on         date,
  date_label      text,
  organiser       text,
  city            text,
  type            text check (type in ('online', 'physical', 'hybrid')),
  topic           text references public.sponsor_topics (topic) on update cascade on delete set null,
  sponsors_text   text,
  participants    text,
  prize           text,
  winner          text,
  source_url      text,
  program_id      uuid references public.programs (id) on delete set null,   -- when archived from our own program
  created_at      timestamptz not null default now(),
  is_demo         boolean not null default false
);

create table if not exists public.sponsors (
  id           uuid primary key default gen_random_uuid(),
  name         text not null unique,
  initials     text,
  brand_color  text,
  topics       text[] not null default '{}',
  created_at   timestamptz not null default now(),
  is_demo      boolean not null default false
);

create table if not exists public.sponsor_events (
  sponsor_id    uuid not null references public.sponsors (id) on delete cascade,
  hackathon_id  uuid not null references public.hackathon_library (id) on delete cascade,
  primary key (sponsor_id, hackathon_id)
);

create table if not exists public.sponsor_outreach (
  id          uuid primary key default gen_random_uuid(),
  sponsor_id  uuid not null references public.sponsors (id) on delete cascade,
  program_id  uuid not null references public.programs (id) on delete cascade,
  contact     text,
  message     text,
  stage       text not null default 'to_contact' check (stage in ('to_contact', 'intro_sent', 'in_talks', 'committed', 'not_now')),
  notes       text,
  created_by  uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (sponsor_id, program_id)
);
drop trigger if exists sponsor_outreach_touch on public.sponsor_outreach;
create trigger sponsor_outreach_touch before update on public.sponsor_outreach
  for each row execute function public.touch_updated_at();

-- ---------- Event Scout (scraping) ----------
create table if not exists public.sources (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('devpost', 'luma', 'web', 'rss', 'instagram')),
  url         text not null,
  label       text,
  status      text not null default 'active' check (status in ('active', 'pending', 'paused')),
  created_at  timestamptz not null default now(),
  unique (kind, url)
);

create table if not exists public.scrape_runs (
  id           uuid primary key default gen_random_uuid(),
  source_id    uuid references public.sources (id) on delete set null,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  found        int not null default 0,
  added        int not null default 0,
  error        text
);

create table if not exists public.scraped_items (
  id              uuid primary key default gen_random_uuid(),
  source_id       uuid references public.sources (id) on delete set null,
  run_id          uuid references public.scrape_runs (id) on delete set null,
  url             text not null,
  url_normalised  text not null unique,
  title           text,
  extracted       jsonb not null default '{}',
  confidence      numeric(3, 2),
  status          text not null default 'new' check (status in ('new', 'published', 'review', 'rejected', 'duplicate')),
  program_id      uuid references public.programs (id) on delete set null,
  created_at      timestamptz not null default now()
);

-- ---------- agent jobs and logs ----------
create table if not exists public.jobs (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null,
  payload     jsonb not null default '{}',
  status      text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  attempts    int not null default 0,
  run_after   timestamptz not null default now(),
  error       text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists jobs_queue_idx on public.jobs (status, run_after);
drop trigger if exists jobs_touch on public.jobs;
create trigger jobs_touch before update on public.jobs
  for each row execute function public.touch_updated_at();

create table if not exists public.agent_runs (
  id            uuid primary key default gen_random_uuid(),
  job_id        uuid references public.jobs (id) on delete set null,
  challenge_id  uuid references public.challenges (id) on delete cascade,
  program_id    uuid references public.programs (id) on delete cascade,
  agent         text not null,
  status        text not null default 'running' check (status in ('running', 'done', 'failed', 'blocked')),
  note          text,
  input         jsonb,
  output        jsonb,
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  is_demo       boolean not null default false
);
create index if not exists agent_runs_challenge_idx on public.agent_runs (challenge_id, started_at desc);

create table if not exists public.ai_calls (
  id            uuid primary key default gen_random_uuid(),
  agent_run_id  uuid references public.agent_runs (id) on delete cascade,
  job_class     text,                                       -- e.g. ib:confidential
  provider      text,
  model         text,
  tokens_in     int,
  tokens_out    int,
  ms            int,
  cached        boolean not null default false,
  error         text,
  created_at    timestamptz not null default now()
);

create table if not exists public.email_log (
  id               uuid primary key default gen_random_uuid(),
  to_email         text not null,
  kind             text not null,                            -- invite, receipt, reminder, newsletter…
  subject          text,
  demo_redirected  boolean not null default false,
  provider_id      text,
  error            text,
  created_at       timestamptz not null default now()
);

alter table public.rooms             enable row level security;
alter table public.room_members      enable row level security;
alter table public.hall_records      enable row level security;
alter table public.sponsor_topics    enable row level security;
alter table public.hackathon_library enable row level security;
alter table public.sponsors          enable row level security;
alter table public.sponsor_events    enable row level security;
alter table public.sponsor_outreach  enable row level security;
alter table public.sources           enable row level security;
alter table public.scrape_runs       enable row level security;
alter table public.scraped_items     enable row level security;
alter table public.jobs              enable row level security;
alter table public.agent_runs        enable row level security;
alter table public.ai_calls          enable row level security;
alter table public.email_log         enable row level security;
