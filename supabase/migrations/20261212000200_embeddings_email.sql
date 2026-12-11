-- IndustryBridge · ib:embed fallback column (#11) and email receipts (#14). Safe to run more than once.

-- expert_embeddings: Gemini vectors (768) in `embedding`; ILMU bge-m3 fallback vectors (1024)
-- in their own column and index, never mixed (PLAN.md 8.8 ib:embed).
alter table public.expert_embeddings alter column embedding drop not null;
alter table public.expert_embeddings add column if not exists embedding_bge extensions.vector(1024);
alter table public.expert_embeddings add column if not exists model text;
do $$ begin
  alter table public.expert_embeddings add constraint expert_embeddings_some_vector
    check (embedding is not null or embedding_bge is not null);
exception when duplicate_object then null; end $$;

-- A new submission queues its receipt email (sent by the jobs worker, agent email.receipt).
create or replace function public.queue_submission_receipt() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.jobs (kind, payload)
  values ('email.receipt', jsonb_build_object('submission_id', new.id, 'is_demo', new.is_demo));
  return new;
end $$;
drop trigger if exists submissions_queue_receipt on public.submissions;
create trigger submissions_queue_receipt after insert on public.submissions
  for each row execute function public.queue_submission_receipt();

-- Guardian helper: true if the address opted out of everything.
create or replace function public.is_opted_out(addr text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.optouts where lower(email) = lower(addr) and scope = 'all')
$$;
revoke all on function public.is_opted_out(text) from public, anon, authenticated;
