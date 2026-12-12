# Edge Functions: llm() router and jobs worker (T1.3, #12)

PLAN.md 8 and 8.8. Every agent calls `llm()` with a **job class** (`ib:fast`, `ib:confidential`, …), never a provider.

| Path | What |
| --- | --- |
| `_shared/llm/config.ts` | providers, model ids, limits, job-class fallback chains, jury map, ILMU budget. Edit here after #4 measures real limits |
| `_shared/llm/router.ts` | `createLlm()` → `llm(req)`: fallback on 429 / 5xx / 20 s timeout / invalid JSON (one repair try), near-limit skip, 3-failure 10-min cooldown, confidential rule, ILMU guard (30K/day, stop at 80% of 1M), cache by prompt hash, max 3 calls in flight, every attempt logged to `ai_calls` |
| `_shared/llm/store.ts` | `SupabaseStore` (ai_calls, ai_cache over PostgREST) and `MemoryStore` for tests |
| `_shared/agents/framework.ts` | `runWorker()`: claim jobs → run agent → `agent_runs`; retries with backoff (3 attempts); "waiting for quota" requeues without using an attempt |
| `_shared/agents/registry.ts` | job kind → agent. Only `dummy.echo` for now; #15 / #16 add the real agents |
| `_shared/agents/jury.ts` | `jury.panel` job (#16): 5 judges score alone, debate once, chair writes consensus + dissent; consensus saved in `scores` (source `ai`, advisory), full record in `ai_jury_reviews`. Organiser starts it with `select request_jury('<submission id>')`. Private submissions (`is_public = false`, the default) never go to Gemini/OpenRouter |
| `_shared/agents/program_designer.ts` | `program.design` job (#16): one line → plan, milestones, rubric, poster copy, outreach EN + BM, saved to `ai_plans.draft` part by part; past Malaysian hackathons from `hackathon_library` for grounding; invented amounts/dates flagged in `draft.warnings`. Organiser: `select request_program_design('…')`, then `select create_program_from_plan('<plan id>')` makes a draft program (dates and prize left empty) |
| `_shared/agents/poster.ts` | `poster.design` job (#16, plan 8.7.4): art_director brief (headline, palette, one of 5 templates, scene) → 3 code-drawn backgrounds (`poster/backgrounds.js` styles) → status `ready`, step `pick`, with `layers.facts` from the database. Optional `request_ai_backgrounds(id)`: FLUX.2 klein text-free scenes, vision QA rejects drawn text (max 6 draws). Organiser picks in `poster/preview.html?poster=<id>` (`choose_poster(id, draft, template)`; an AI pick gets a Phoenix final), then `approve_poster(id)`. All words are HTML from `poster/templates.js`. Images in the public Storage bucket `posters` |
| `_shared/agents/bridge.ts` | Bridge Match agents (#15, plan 8.1): a challenge status change queues the step's job (trigger in `20261212300100_bridge_agents.sql`). `challenge.brief` Scoper + Router (brief, 3 route scores, recommendation, market range checked against the budget band) · `challenge.scout` Matchmaker (pgvector `mcp_search_experts` + `mcp_search_partners`, 5 fit scores with caps in code, evidence from the database) · `challenge.invite` Guardian (opted out, invited in the last 7 days, no contact: code rules) + Messenger (one call drafts every email, ≤120 words, company name removed for invite-only challenges, signed Bid Room + opt-out links, `sendEmail`) · `challenge.compare` Proposal Analyst (score, strengths, gaps, questions, summary → `selecting`) · `project.start` Project Planner (4–5 milestones inside the bid's weeks, payments add to 100%). All model calls are confidential. Client steps: `challenge_brief`, `challenge_scout`, `challenge_invite(id, track, candidate ids)`, `challenge_compare` |
| `_shared/llm/image.ts` | `image({quality:"draft"|"final"})` on Cloudflare Workers AI; Phoenix capped at 3 a day; logged to `ai_calls` as `ib:image` |
| `jobs-worker/` | Edge Function pg_cron calls every minute |
| `llm-ping/` | one test call per provider, both embedding models, and a Brevo key check (the #4 test) |
| `_shared/agents/embed_experts.ts` | `embed.experts` job (#11): embeds new or changed experts through `llm.embed` (ib:embed: Gemini 768 → ILMU bge-m3 1024 in `embedding_bge`) |

## Secrets (Dashboard → Edge Functions → Secrets)

`GROQ_API_KEY`, `GEMINI_API_KEY`, `CF_API_TOKEN` and `CF_ACCOUNT_ID` (or `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`), `MISTRAL_API_KEY`, `OPENROUTER_API_KEY`, `ILMU_API_KEY`, `BREVO_API_KEY`, `WORKER_SECRET` (any long random string). Email (`sendEmail()`, DEMO_MODE / DEMO_INBOX) is Kai Li's #14 code. A missing key just removes that provider from every chain.

## Deploy and run

Migrations: run the new files in the SQL Editor, in number order (the team does not use `db push`).

Automatic: `.github/workflows/supabase-deploy.yml` tests, deploys both functions and runs llm-ping on every push to main that touches `supabase/functions/` (repo secrets `SUPABASE_ACCESS_TOKEN`, `WORKER_SECRET`). By hand:

```sh
supabase functions deploy jobs-worker --no-verify-jwt
supabase functions deploy llm-ping --no-verify-jwt
curl -X POST https://<project>.supabase.co/functions/v1/llm-ping -H "x-worker-secret: $WORKER_SECRET"
```

Schedule the worker (SQL editor, once; needs the pg_cron and pg_net extensions):

```sql
select vault.create_secret('<WORKER_SECRET>', 'worker_secret');
select cron.schedule('jobs-worker', '* * * * *', $$
  select net.http_post(
    url := 'https://<project>.supabase.co/functions/v1/jobs-worker',
    headers := jsonb_build_object('x-worker-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'worker_secret')),
    body := '{}'::jsonb)
$$);
```

Try it: `insert into jobs (kind, payload) values ('dummy.echo', '{"text":"hello"}');` then read `agent_runs` and `ai_calls`.

## Tests (no keys, no network)

```sh
deno test supabase/functions/tests/                 # router + worker, fetch mocked (36 tests)
cd supabase/tests && node llm_router_sql.test.mjs ../migrations   # claim_jobs, ai_calls, ai_cache
```
