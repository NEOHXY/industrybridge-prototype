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

// #11: bge-m3 fallback vector in its own column; a row needs at least one vector
const [ex] = await rows(`insert into public.experts (name) values ('Dr. A') returning id`);
await db.query(`insert into public.expert_embeddings (expert_id, embedding_bge, model) values ($1, $2, 'bge-m3')`, [ex.id, '[' + Array(1024).fill(0.01).join(',') + ']']);
check(true, '1024-dim bge-m3 vector stored in embedding_bge');
const [ex2] = await rows(`insert into public.experts (name) values ('Dr. B') returning id`);
try { await db.query(`insert into public.expert_embeddings (expert_id) values ($1)`, [ex2.id]); check(false, 'row with no vector refused'); }
catch (e) { check(/some_vector/.test(e.message), 'row with no vector refused'); }

// #16: AI jury request
const HOST = '00000000-0000-0000-0000-0000000000a1', OTHER = '00000000-0000-0000-0000-0000000000b2';
await db.query(`insert into auth.users (id, email) values ($1, 'host@x.my'), ($2, 'other@x.my')`, [HOST, OTHER]);
const [jp] = await rows(`insert into public.programs (name, status, host_id) values ('Jury demo', 'open', $1) returning id`, [HOST]);
const [jt] = await rows(`insert into public.teams (program_id, team_name) values ($1, 'J') returning id`, [jp.id]);
const [js] = await rows(`insert into public.submissions (team_id, program_id, title) values ($1, $2, 'Y') returning id, is_public`, [jt.id, jp.id]);
check(js.is_public === false, 'submissions are private by default');
const as = async (uid, sql, p) => { await db.exec(`select set_config('request.jwt.claim.sub', '${uid}', false)`); return rows(sql, p); };
let refused = false;
try { await as(OTHER, `select public.request_jury($1)`, [js.id]); } catch (e) { refused = /only the program host/.test(e.message); }
check(refused, 'request_jury refused for someone who does not host the program');
const [{ request_jury: j1 }] = await as(HOST, `select public.request_jury($1)`, [js.id]);
const [{ request_jury: j2 }] = await as(HOST, `select public.request_jury($1)`, [js.id]);
check(j1 && j1 === j2, 'host can request; a second request reuses the pending job');
await db.exec(`select set_config('request.jwt.claim.sub', '', false)`);
check((await rows(`select relname from pg_class where relname = 'ai_jury_reviews' and relrowsecurity`)).length === 1, 'RLS on ai_jury_reviews');

// #16 part 2: one sentence -> program
await db.query(`insert into public.user_roles (user_id, role) values ($1, 'client') on conflict do nothing`, [HOST]);
let refused2 = false;
try { await as(OTHER, `select public.request_program_design('a 6-week AI for Melaka tourism challenge')`); } catch (e) { refused2 = /only organisers/.test(e.message); }
check(refused2, 'request_program_design refused for a non-organiser');
const [{ request_program_design: planId }] = await as(HOST, `select public.request_program_design('a 6-week AI for Melaka tourism challenge')`);
const pj = await rows(`select payload from public.jobs where kind = 'program.design'`);
check(pj.length === 1 && pj[0].payload.plan_id === planId, 'request queues program.design with the plan id');
let notReady = false;
try { await as(HOST, `select public.create_program_from_plan($1)`, [planId]); } catch (e) { notReady = /not ready/.test(e.message); }
check(notReady, 'a plan still generating cannot become a program');
await db.query(`update public.ai_plans set status = 'ready', draft = $2 where id = $1`, [planId, JSON.stringify({
  plan: { program_name: 'Melaka AI Tourism Challenge', theme: 'AI', description: 'd', tracks: ['Heritage'], skills: ['Python'], format: 'hybrid', min_team_size: 2, max_team_size: 4 },
  milestones: [{ week: 1, title: 'Kick-off' }, { week: 6, title: 'Demo day' }] })]);
const [{ create_program_from_plan: progId }] = await as(HOST, `select public.create_program_from_plan($1)`, [planId]);
const [prog] = await rows(`select name, status, host_id, tracks, starts_on, prize_pool_rm, max_team_size from public.programs where id = $1`, [progId]);
const mods = await rows(`select title from public.modules where program_id = $1 order by order_num`, [progId]);
check(prog.name === 'Melaka AI Tourism Challenge' && prog.status === 'draft' && prog.host_id === HOST && prog.tracks[0] === 'Heritage', 'organiser action creates a draft program they host');
check(prog.starts_on === null && prog.prize_pool_rm === null, 'dates and prize stay empty (never invented)');
check(mods.map(m => m.title).join('|') === 'Kick-off|Demo day', 'milestones become modules in order');
const [{ create_program_from_plan: again }] = await as(HOST, `select public.create_program_from_plan($1)`, [planId]);
check(again === progId, 'calling it twice returns the same program');
await db.exec(`select set_config('request.jwt.claim.sub', '', false)`);

// #16 part 3: posters
let refused3 = false;
try { await as(OTHER, `select public.request_poster($1)`, [progId]); } catch (e) { refused3 = /only the program host/.test(e.message); }
check(refused3, 'request_poster refused for someone who does not host the program');
const [{ request_poster: po1 }] = await as(HOST, `select public.request_poster($1, 'blue and gold')`, [progId]);
const [{ request_poster: po2 }] = await as(HOST, `select public.request_poster($1)`, [progId]);
check(po1 && po1 === po2, 'host can request a poster; a second request reuses the pending one');
const pjobs = await rows(`select payload from public.jobs where kind = 'poster.design'`);
check(pjobs.length === 1 && pjobs[0].payload.poster_id === po1, 'request queues one poster.design job');
let notReady2 = false;
try { await as(HOST, `select public.approve_poster($1)`, [po1]); } catch (e) { notReady2 = /pick a background/.test(e.message); }
check(notReady2, 'a poster still generating cannot be approved');
// #16 part 4: the agent stops at 'pick' with checked backgrounds; the host picks one and a template
const drafts = JSON.stringify([{ kind: 'code', style: 'aurora', seed: 3, qa: { ok: true } }, { url: 'u1', qa: { ok: false } }, { url: 'u2', qa: { ok: true } }]);
await db.query(`update public.posters set status = 'ready', step = 'pick', drafts = $2::jsonb where id = $1`, [po1, drafts]);
let noPick = false;
try { await as(HOST, `select public.approve_poster($1)`, [po1]); } catch (e) { noPick = /pick a background/.test(e.message); }
check(noPick, 'a ready poster without a picked background cannot be approved');
let aiTwice = false;
try { await as(HOST, `select public.request_ai_backgrounds($1)`, [po1]); } catch (e) { aiTwice = /already drawn/.test(e.message); }
check(aiTwice, 'AI backgrounds are drawn once per poster');
let badPick = false, badTpl = false, refused5 = false;
try { await as(HOST, `select public.choose_poster($1, 1, 'swiss')`, [po1]); } catch (e) { badPick = /checked backgrounds/.test(e.message); }
try { await as(HOST, `select public.choose_poster($1, 2, 'comic')`, [po1]); } catch (e) { badTpl = /unknown template/.test(e.message); }
try { await as(OTHER, `select public.choose_poster($1, 2, 'swiss')`, [po1]); } catch (e) { refused5 = /not found/.test(e.message); }
check(badPick && badTpl && refused5, 'choose_poster refuses a failed background, an unknown template and a non-host');
await as(HOST, `select public.choose_poster($1, 0, 'editorial')`, [po1]);
const [c0] = await rows(`select status, step, chosen, image_model from public.posters where id = $1`, [po1]);
check(c0.status === 'ready' && c0.step === 'done' && c0.chosen === 0 && c0.image_model === 'code:aurora', 'a code background is chosen at once, no job');
const jobsBefore = (await rows(`select 1 from public.jobs where kind = 'poster.design'`)).length;
await as(HOST, `select public.choose_poster($1, 2, 'songket')`, [po1]);
const [c1] = await rows(`select status, step, chosen, template from public.posters where id = $1`, [po1]);
const fjobs = await rows(`select payload from public.jobs where kind = 'poster.design'`);
check(c1.status === 'generating' && c1.step === 'final' && c1.chosen === 2 && c1.template === 'songket' && fjobs.length === jobsBefore + 1,
  'choosing an AI background queues the high-quality final');
await db.query(`update public.posters set status = 'ready', step = 'done', image_url = 'final' where id = $1`, [po1]);
await as(HOST, `select public.choose_poster($1, 2, 'riso')`, [po1]);
const [c2] = await rows(`select status, template, image_url from public.posters where id = $1`, [po1]);
check(c2.status === 'ready' && c2.template === 'riso' && c2.image_url === 'final', 'same background, new template: no redraw');
// a fresh poster with only code backgrounds can ask for AI ones
const [{ id: po3 }] = await rows(`insert into public.posters (program_id, status, step, drafts) values ($1, 'ready', 'pick', '[{"kind":"code","style":"waves","seed":1,"qa":{"ok":true}}]') returning id`, [progId]);
await as(HOST, `select public.request_ai_backgrounds($1)`, [po3]);
const [c3] = await rows(`select status, step from public.posters where id = $1`, [po3]);
check(c3.status === 'generating' && c3.step === 'draw', 'request_ai_backgrounds queues the AI drafts');
let refused4 = false;
try { await as(OTHER, `select public.approve_poster($1)`, [po1]); } catch (e) { refused4 = /not found/.test(e.message); }
check(refused4, 'only the host can approve');
await as(HOST, `select public.approve_poster($1)`, [po1]);
check((await rows(`select status from public.posters where id = $1`, [po1]))[0].status === 'approved', 'host approves a ready poster');
await db.exec(`select set_config('request.jwt.claim.sub', '', false)`);
check((await rows(`select relname from pg_class where relname = 'posters' and relrowsecurity`)).length === 1, 'RLS on posters');

console.log(`\n${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
