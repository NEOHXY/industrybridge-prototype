-- IndustryBridge · T1.7 (#16) part 1: AI jury panel (PLAN.md 8.7.3). Safe to run more than once.
-- 5 judges score alone, debate one round, a chair writes the consensus and keeps the dissent.
-- The consensus goes into `scores` as source = 'ai' (advisory, first pass); a human makes the final call.

-- Only a submission the team made public may be read by judges whose provider trains on data
-- (Gemini, Mistral: celine, Dec 11). Default private.
alter table public.submissions add column if not exists is_public boolean not null default false;

create table if not exists public.ai_jury_reviews (
  id             uuid primary key default gen_random_uuid(),
  submission_id  uuid not null references public.submissions (id) on delete cascade,
  agent_run_id   uuid references public.agent_runs (id) on delete set null,
  score_id       uuid references public.scores (id) on delete set null,
  judges         jsonb not null,          -- [{judge, provider, model, substitute, scores, strengths, concerns, summary}]
  debate         jsonb not null,          -- [{judge, revised_scores, changed, response}]
  verdict        jsonb not null,          -- {scores, recommendation, consensus, dissent[], rationale}
  created_at     timestamptz not null default now(),
  is_demo        boolean not null default false
);
create index if not exists ai_jury_reviews_submission_idx on public.ai_jury_reviews (submission_id, created_at desc);
alter table public.ai_jury_reviews enable row level security;

-- The program host (and admin) sees the scores, the debate and the dissent; nobody writes from the browser.
drop policy if exists ai_jury_reviews_read on public.ai_jury_reviews;
create policy ai_jury_reviews_read on public.ai_jury_reviews for select to authenticated
  using (public.manages_program((select program_id from public.submissions where id = submission_id)));

-- Organiser asks for a first-pass review: runs only when asked, not on every save (8.7.3 cost note).
create or replace function public.request_jury(p_submission uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_program uuid;
  v_demo boolean;
  v_job uuid;
begin
  select program_id, is_demo into v_program, v_demo from public.submissions where id = p_submission;
  if v_program is null then raise exception 'submission not found'; end if;
  if not public.manages_program(v_program) then raise exception 'only the program host can ask the AI jury'; end if;
  -- one pending request per submission
  select id into v_job from public.jobs
   where kind = 'jury.panel' and status in ('queued', 'running') and payload ->> 'submission_id' = p_submission::text;
  if v_job is not null then return v_job; end if;
  insert into public.jobs (kind, payload)
  values ('jury.panel', jsonb_build_object('submission_id', p_submission, 'is_demo', v_demo))
  returning id into v_job;
  return v_job;
end $$;
revoke all on function public.request_jury(uuid) from public, anon;
grant execute on function public.request_jury(uuid) to authenticated;
