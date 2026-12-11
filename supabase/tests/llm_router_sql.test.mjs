// T1.3 (#12) SQL test: claim_jobs, requeue_stuck_jobs, ai_calls columns, ai_cache.
// Same setup as migrations.test.mjs:  node llm_router_sql.test.mjs ../migrations
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const db = new PGlite({ extensions: { vector } });
await db.exec(`
  create schema if not exists auth; create schema if not exists extensions;
  create table if not exists auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
  create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  do $$ begin create role anon; exception when duplicate_object then null; end $$;
  do $$ begin create role authenticated; exception when duplicate_object then null; end $$;
  do $$ begin create role service_role; exception when duplicate_object then null; end $$;
`);
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));

let ok = 0, bad = 0;
const check = (c, m) => { c ? ok++ : bad++; console.log(c ? 'PASS' : 'FAIL', m); };
const rows = async (sql, p) => (await db.query(sql, p)).rows;

await db.exec(`insert into public.jobs (kind) values ('a'), ('b'), ('c');
               insert into public.jobs (kind, run_after) values ('later', now() + interval '1 hour');`);
const first = await rows(`select * from public.claim_jobs(2)`);
check(first.length === 2 && first.every(j => j.status === 'running' && j.attempts === 1), 'claim_jobs takes 2, marks running, attempts=1');
const second = await rows(`select * from public.claim_jobs(5)`);
check(second.length === 1 && !first.some(j => j.id === second[0].id), 'second claim gets only the remaining due job');
check((await rows(`select * from public.claim_jobs(5)`)).length === 0, 'future job (run_after) is not claimed');

// the touch trigger would reset updated_at, so age the row with the trigger off
await db.exec(`alter table public.jobs disable trigger jobs_touch;
               update public.jobs set updated_at = now() - interval '11 minutes' where kind = 'a';
               alter table public.jobs enable trigger jobs_touch;`);
const [{ n }] = await rows(`select public.requeue_stuck_jobs() n`);
check(n === 1, 'requeue_stuck_jobs puts the 11-minute-old running job back');

const [run] = await rows(`insert into public.agent_runs (agent, job_class) values ('dummy_echo', 'ib:fast') returning id`);
await db.query(`insert into public.ai_calls (agent_run_id, job_class, provider, model, ms, fallback, attempt, status, error, agent)
                values ($1, 'ib:fast', 'groq', 'openai/gpt-oss-20b', 12, false, 1, 429, 'HTTP 429', 'dummy_echo'),
                       ($1, 'ib:fast', 'groq', 'qwen/qwen3-32b', 40, true, 2, 200, null, 'dummy_echo')`, [run.id]);
const calls = await rows(`select status, fallback from public.ai_calls where agent_run_id = $1 order by attempt`, [run.id]);
check(calls.length === 2 && calls[0].status === 429 && calls[1].fallback === true, 'ai_calls logs the 429 and the fallback');

await db.exec(`insert into public.ai_cache (hash, job_class, provider, model, response) values ('h1', 'ib:fast', 'groq', 'm', '{"text":"x"}')
               on conflict (hash) do update set response = excluded.response`);
check((await rows(`select * from public.ai_cache`)).length === 1, 'ai_cache upsert');

const rls = await rows(`select relname from pg_class where relname in ('ai_cache') and relrowsecurity`);
check(rls.length === 1, 'RLS on ai_cache');

// #14: a new submission queues its receipt job
const [prog] = await rows(`insert into public.programs (name, status) values ('Demo', 'open') returning id`);
const [tm] = await rows(`insert into public.teams (program_id, team_name) values ($1, 'T') returning id`, [prog.id]);
const [sub] = await rows(`insert into public.submissions (team_id, program_id, title) values ($1, $2, 'X') returning id`, [tm.id, prog.id]);
const rj = await rows(`select payload from public.jobs where kind = 'email.receipt'`);
check(rj.length === 1 && rj[0].payload.submission_id === sub.id, 'submission insert queues email.receipt job');

// #11: bge-m3 fallback vector in its own column; a row needs at least one vector
const [ex] = await rows(`insert into public.experts (name) values ('Dr. A') returning id`);
await db.query(`insert into public.expert_embeddings (expert_id, embedding_bge, model) values ($1, $2, 'bge-m3')`, [ex.id, '[' + Array(1024).fill(0.01).join(',') + ']']);
check(true, '1024-dim bge-m3 vector stored in embedding_bge');
const [ex2] = await rows(`insert into public.experts (name) values ('Dr. B') returning id`);
try { await db.query(`insert into public.expert_embeddings (expert_id) values ($1)`, [ex2.id]); check(false, 'row with no vector refused'); }
catch (e) { check(/some_vector/.test(e.message), 'row with no vector refused'); }
await db.exec(`insert into public.optouts (email) values ('Out@X.my')`);
const [{ o }] = await rows(`select public.is_opted_out('out@x.my') o`);
check(o === true, 'is_opted_out is case-insensitive');

console.log(`\n${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
