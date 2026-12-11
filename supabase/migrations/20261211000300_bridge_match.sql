-- IndustryBridge · M4: Bridge Match (client challenges, solvers, bids) and the expert index.
-- Safe to run more than once. Design: docs/supabase-schema.md §3.8–3.9.

-- ---------- client organisations ----------
create table if not exists public.organisations (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  reg_no          text,
  official_email  text,
  domain          text,
  verified        boolean not null default false,
  plan            text not null default 'starter',
  created_by      uuid references public.profiles (id) on delete set null,
  created_at      timestamptz not null default now(),
  is_demo         boolean not null default false
);

create table if not exists public.org_members (
  org_id      uuid not null references public.organisations (id) on delete cascade,
  user_id     uuid not null references public.profiles (id) on delete cascade,
  org_role    text not null default 'member' check (org_role in ('owner', 'admin', 'member')),
  created_at  timestamptz not null default now(),
  primary key (org_id, user_id)
);

-- ---------- expert index ----------
create table if not exists public.experts (
  id                   uuid primary key default gen_random_uuid(),
  code                 text unique,                          -- EXP008 / OpenAlex id
  name                 text not null,
  title                text,
  university           text,
  faculty              text,
  department           text,
  fields               text[] not null default '{}',
  email                text,
  profile_url          text,
  openalex_id          text unique,
  h_index              int,
  citations            int,
  works_count          int,
  students_supervised  int,
  industry_grants      int,
  claimed_by           uuid references public.profiles (id) on delete set null,
  open_to_industry     boolean not null default false,
  hidden               boolean not null default false,
  source               text,
  last_crawled         date,
  created_at           timestamptz not null default now(),
  is_demo              boolean not null default false
);

create table if not exists public.publications (
  id          uuid primary key default gen_random_uuid(),
  expert_id   uuid not null references public.experts (id) on delete cascade,
  title       text not null,
  year        int,
  venue       text,
  citations   int,
  doi         text,
  created_at  timestamptz not null default now(),
  is_demo     boolean not null default false
);

create table if not exists public.grants (
  id          uuid primary key default gen_random_uuid(),
  expert_id   uuid not null references public.experts (id) on delete cascade,
  year        int,
  title       text not null,
  type        text,
  amount_rm   numeric(14, 2),
  role        text,
  source      text,
  created_at  timestamptz not null default now(),
  is_demo     boolean not null default false
);

-- gemini-embedding-001 with output_dimensionality = 768
create table if not exists public.expert_embeddings (
  expert_id    uuid primary key references public.experts (id) on delete cascade,
  embedding    extensions.vector(768) not null,
  fingerprint  text,                                         -- text the embedding was made from
  updated_at   timestamptz not null default now()
);

create table if not exists public.partners (
  id            uuid primary key default gen_random_uuid(),
  code          text unique,
  company       text not null,
  website       text,
  state         text,
  size          text,
  services      text,
  clients       text,
  source        text,
  verified      boolean not null default false,
  claimed_by    uuid references public.profiles (id) on delete set null,
  hidden        boolean not null default false,
  last_crawled  timestamptz,
  created_at    timestamptz not null default now(),
  is_demo       boolean not null default false
);

create table if not exists public.partner_projects (
  id          uuid primary key default gen_random_uuid(),
  partner_id  uuid not null references public.partners (id) on delete cascade,
  title       text not null,
  client      text,
  industry    text,
  tech        text,
  year        int,
  team_size   int,
  source_url  text,
  created_at  timestamptz not null default now(),
  is_demo     boolean not null default false
);

-- ---------- challenges ----------
create table if not exists public.challenges (
  id                    uuid primary key default gen_random_uuid(),
  code                  text unique,                         -- CH001
  org_id                uuid references public.organisations (id) on delete set null,
  owner_id              uuid references public.profiles (id) on delete set null,
  title                 text not null,
  problem_text          text not null,
  budget_band           text,
  deadline              date,
  location_state        text,
  confidentiality       text not null default 'invited' check (confidentiality in ('public', 'invited')),
  status                text not null default 'draft' check (status in (
                          'draft', 'briefing', 'briefed', 'scouting', 'shortlisted', 'inviting', 'invited',
                          'receiving', 'comparing', 'selecting', 'negotiating', 'engaged', 'closed')),
  selected_track        text check (selected_track in ('research', 'partner', 'open')),
  program_id            uuid references public.programs (id) on delete set null,   -- open route → hackathon
  market_low            numeric(14, 2),
  market_high           numeric(14, 2),
  market_note           text,
  bid_deadline          date,
  selected_proposal_id  uuid,                                -- FK added after proposals
  compare_summary       text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  is_demo               boolean not null default false,
  constraint challenges_market check (market_high is null or market_low is null or market_high >= market_low)
);
drop trigger if exists challenges_touch on public.challenges;
create trigger challenges_touch before update on public.challenges
  for each row execute function public.touch_updated_at();

do $$ begin
  alter table public.programs add constraint programs_challenge_fk
    foreign key (challenge_id) references public.challenges (id) on delete set null;
exception when duplicate_object then null;
end $$;

-- the AI-written part of a challenge (Scoper + Router + Route Compare)
create table if not exists public.challenge_briefs (
  challenge_id       uuid primary key references public.challenges (id) on delete cascade,
  brief_summary      text,
  domain             text,
  keywords           text[] not null default '{}',
  skills             text[] not null default '{}',
  deliverables       text[] not null default '{}',
  readiness          text,
  success_kpi        text,
  data_needed        text,
  funding_hint       text,
  track_research     int check (track_research between 0 and 100),
  track_partner      int check (track_partner between 0 and 100),
  track_open         int check (track_open between 0 and 100),
  track_reason       text,
  est_research       text,
  est_partner        text,
  est_open           text,
  why_research       text,
  why_partner        text,
  why_open           text,
  recommended_track  text check (recommended_track in ('research', 'partner', 'open')),
  recommend_reason   text,
  updated_at         timestamptz not null default now()
);

-- one shortlisted solver (Matchmaker output)
create table if not exists public.candidates (
  id             uuid primary key default gen_random_uuid(),
  code           text unique,                                -- CH001-E1
  challenge_id   uuid not null references public.challenges (id) on delete cascade,
  solver_type    text not null check (solver_type in ('expert', 'partner')),
  expert_id      uuid references public.experts (id) on delete cascade,
  partner_id     uuid references public.partners (id) on delete cascade,
  rank           int,
  score          int check (score between 0 and 100),
  fit_topic      int,
  fit_industry   int,
  fit_recent     int,
  fit_impact     int,
  fit_capacity   int,
  evidence       text,
  risks          text,
  created_at     timestamptz not null default now(),
  is_demo        boolean not null default false,
  constraint candidates_one_solver check (
    (solver_type = 'expert' and expert_id is not null and partner_id is null) or
    (solver_type = 'partner' and partner_id is not null and expert_id is null)),
  unique (challenge_id, expert_id),
  unique (challenge_id, partner_id)
);

-- the client's tick, the Guardian check and the email (Guardian + Messenger)
create table if not exists public.invitations (
  id               uuid primary key default gen_random_uuid(),
  candidate_id     uuid not null unique references public.candidates (id) on delete cascade,
  selected         boolean not null default false,
  email_to         text,
  subject          text,
  body             text,
  guardian_result  text check (guardian_result in ('ok', 'opted_out', 'too_soon', 'no_contact')),
  sent_at          timestamptz,
  response         text check (response in ('interested', 'declined')),
  decline_reason   text,
  responded_at     timestamptz,
  created_at       timestamptz not null default now()
);

-- a sealed bid
create table if not exists public.proposals (
  id               uuid primary key default gen_random_uuid(),
  challenge_id     uuid not null references public.challenges (id) on delete cascade,
  candidate_id     uuid not null references public.candidates (id) on delete cascade,
  approach         text not null,
  weeks            int check (weeks > 0),
  cost_rm          numeric(14, 2) check (cost_rm > 0),
  team             text,
  students         text,
  payment_terms    text check (payment_terms in ('one_payment', 'by_milestone')),
  ip_terms         text,
  support_months   int check (support_months >= 0),
  vs_market        text check (vs_market in ('below', 'within', 'above')),
  bid_round        int not null default 1,
  status           text not null default 'submitted' check (status in ('submitted', 'selected', 'not_selected', 'withdrawn')),
  ai_score         int check (ai_score between 0 and 100),
  ai_strengths     text,
  ai_gaps          text,
  ai_questions     text,
  ai_track_note    text,
  counter_price    numeric(14, 2),
  counter_terms    text,
  counter_note     text,
  counter_status   text check (counter_status in ('pending', 'accepted', 'revised', 'withdrawn')),
  submitted_at     timestamptz not null default now(),
  decided_at       timestamptz,
  is_demo          boolean not null default false,
  unique (candidate_id)                                      -- one live bid per solver; revisions bump bid_round
);

do $$ begin
  alter table public.challenges add constraint challenges_selected_proposal_fk
    foreign key (selected_proposal_id) references public.proposals (id) on delete set null;
exception when duplicate_object then null;
end $$;

create table if not exists public.engagements (
  id                uuid primary key default gen_random_uuid(),
  challenge_id      uuid not null references public.challenges (id) on delete cascade,
  proposal_id       uuid not null unique references public.proposals (id) on delete cascade,
  solver_type       text check (solver_type in ('expert', 'partner')),
  solver_name       text,
  lead_email        text,
  agreement_type    text,
  agreement_status  text,
  start_date        date,
  end_date          date,
  status            text not null default 'active' check (status in ('active', 'done', 'cancelled')),
  milestones        jsonb not null default '[]',
  client_rating     int check (client_rating between 1 and 5),
  solver_rating     int check (solver_rating between 1 and 5),
  created_at        timestamptz not null default now(),
  is_demo           boolean not null default false
);

create table if not exists public.engagement_members (
  id             uuid primary key default gen_random_uuid(),
  engagement_id  uuid not null references public.engagements (id) on delete cascade,
  user_email     text not null,
  member_role    text check (member_role in ('lead', 'researcher', 'student', 'client')),
  status         text not null default 'invited' check (status in ('invited', 'accepted', 'declined')),
  invited_at     timestamptz not null default now(),
  responded_at   timestamptz
);

create table if not exists public.qna (
  id            uuid primary key default gen_random_uuid(),
  challenge_id  uuid not null references public.challenges (id) on delete cascade,
  proposal_id   uuid references public.proposals (id) on delete set null,
  candidate_id  uuid references public.candidates (id) on delete set null,
  question      text not null,
  answer        text,
  answered_by   uuid references public.profiles (id) on delete set null,
  asked_at      timestamptz not null default now(),
  answered_at   timestamptz
);

create table if not exists public.optouts (
  id          uuid primary key default gen_random_uuid(),
  email       text not null,
  scope       text not null default 'all' check (scope in ('all', 'topic')),
  topic       text,
  reason      text,
  created_at  timestamptz not null default now(),
  constraint optouts_topic check (scope = 'all' or topic is not null)
);
create index if not exists optouts_email_idx on public.optouts (lower(email));

alter table public.organisations      enable row level security;
alter table public.org_members        enable row level security;
alter table public.experts            enable row level security;
alter table public.publications       enable row level security;
alter table public.grants             enable row level security;
alter table public.expert_embeddings  enable row level security;
alter table public.partners           enable row level security;
alter table public.partner_projects   enable row level security;
alter table public.challenges         enable row level security;
alter table public.challenge_briefs   enable row level security;
alter table public.candidates         enable row level security;
alter table public.invitations        enable row level security;
alter table public.proposals          enable row level security;
alter table public.engagements        enable row level security;
alter table public.engagement_members enable row level security;
alter table public.qna                enable row level security;
alter table public.optouts            enable row level security;
