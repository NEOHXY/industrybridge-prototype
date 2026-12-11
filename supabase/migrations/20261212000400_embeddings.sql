-- IndustryBridge · ib:embed fallback column (#11). Safe to run more than once.

-- expert_embeddings: Gemini vectors (768) in `embedding`; ILMU bge-m3 fallback vectors (1024)
-- in their own column and index, never mixed (PLAN.md 8.8 ib:embed).
alter table public.expert_embeddings alter column embedding drop not null;
alter table public.expert_embeddings add column if not exists embedding_bge extensions.vector(1024);
alter table public.expert_embeddings add column if not exists model text;
do $$ begin
  alter table public.expert_embeddings add constraint expert_embeddings_some_vector
    check (embedding is not null or embedding_bge is not null);
exception when duplicate_object then null; end $$;

