-- IndustryBridge · T1.3 (#12): llm() router and jobs worker support.
-- Builds on M5 (jobs, agent_runs, ai_calls). Safe to run more than once.
-- Design: PLAN.md 8 and 8.8.

-- ai_calls: one row per model attempt, including failed attempts and cache hits.
alter table public.ai_calls add column if not exists job_id     uuid references public.jobs (id) on delete set null;
alter table public.ai_calls add column if not exists agent      text;
alter table public.ai_calls add column if not exists fallback   boolean not null default false;  -- not the first model in the chain
alter table public.ai_calls add column if not exists attempt    int not null default 1;          -- position tried within one llm() call
alter table public.ai_calls add column if not exists status     int;                             -- HTTP status, 0 = timeout / network
create index if not exists ai_calls_provider_idx on public.ai_calls (provider, created_at desc);
create index if not exists ai_calls_run_idx      on public.ai_calls (agent_run_id);

-- Response cache by prompt hash (seeded demo runs never depend on live quota).
create table if not exists public.ai_cache (
  hash        text primary key,                 -- sha256 of job class + messages + schema
  job_class   text not null,
  provider    text not null,
  model       text not null,
  response    jsonb not null,                   -- { text, json }
  created_at  timestamptz not null default now(),
  expires_at  timestamptz                       -- null = keep (demo runs)
);
alter table public.ai_cache enable row level security;

-- agent_runs: link the run to its llm() calls' job class for the agent graph.
alter table public.agent_runs add column if not exists job_class text;

-- Worker: claim due jobs without two workers taking the same row.
create or replace function public.claim_jobs(max_jobs int default 5)
returns setof public.jobs
language sql
security definer
set search_path = public
as $$
  update public.jobs j
     set status = 'running', attempts = j.attempts + 1
   where j.id in (
     select id from public.jobs
      where status = 'queued' and run_after <= now()
      order by run_after
      limit greatest(1, least(max_jobs, 20))
      for update skip locked
   )
  returning j.*;
$$;

-- Jobs stuck in running for over 10 minutes (crashed worker) go back to the queue.
create or replace function public.requeue_stuck_jobs()
returns int
language sql
security definer
set search_path = public
as $$
  with r as (
    update public.jobs set status = 'queued', run_after = now()
     where status = 'running' and updated_at < now() - interval '10 minutes'
    returning 1
  ) select count(*)::int from r;
$$;

-- Only the service role (Edge Functions) may call the worker functions.
revoke all on function public.claim_jobs(int)      from public, anon, authenticated;
revoke all on function public.requeue_stuck_jobs() from public, anon, authenticated;

-- Admins may read the logs (the agent graph reads them through the service role).
drop policy if exists ai_calls_admin_read on public.ai_calls;
create policy ai_calls_admin_read on public.ai_calls for select using (public.has_role('admin'));
drop policy if exists agent_runs_admin_read on public.agent_runs;
create policy agent_runs_admin_read on public.agent_runs for select using (public.has_role('admin'));
