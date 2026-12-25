// A project after a bid was chosen: milestones, how it ends, the stars (20261225500000_engagement_progress.sql).
//   node engagement_sql.test.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), dir = path.join(here, '..', 'migrations');
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(dir);
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
await db.exec(fs.readFileSync(path.join(dir, '20261225500000_engagement_progress.sql'), 'utf8'));   // twice is fine
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const U = {};
for (const e of ['s01', 's02', 'c01']) U[e] = (await one(`select id from profiles where email = $1`, [e + '@demo.industrybridge.test'])).id;
async function as(who, q, p = []) {
  await db.exec(`set role ${who === 'server' ? 'service_role' : 'authenticated'}`); await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [U[who] ?? '']);
  try { return { rows: (await db.query(q, p)).rows, err: null }; } catch (e) { return { rows: [], err: e.message }; }
  finally { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
}
// ---- a problem with one bid, whose solver is s02 ----
const x = (await one(`insert into experts (code, name, claimed_by) values ('T900', 'Test Expert', $1) returning id`, [U.s02])).id;
async function problem() {
  const c = (await one(`insert into challenges (owner_id, title, problem_text, status) values ($1, 'T', 'P', 'receiving') returning id`, [U.c01])).id;
  const k = (await one(`insert into candidates (challenge_id, solver_type, expert_id) values ($1, 'expert', $2) returning id`, [c, x])).id;
  const p = (await one(`insert into proposals (challenge_id, candidate_id, approach, weeks, cost_rm, status) values ($1, $2, 'a', 4, 1000, 'submitted') returning id`, [c, k])).id;
  return { c, k, p };
}
const b = await problem();
await db.query(`update proposals set status = 'selected' where id = $1`, [b.p]);

// ---- progress ----
const e = (await one(`insert into engagements (challenge_id, proposal_id, solver_type, milestones) values ($1, $2, 'expert', '[{"n":1,"title":"A","status":"pending"},{"n":2,"title":"B","status":"pending"}]') returning id`, [b.c, b.p])).id;
const step = (who, n, s) => as(who, `select engagement_milestone($1, $2, $3) m`, [e, n, s]), fails = (r, re) => re.test(r.err ?? '');
check('a stranger cannot touch it', fails(await step('s01', 1, 'delivered'), /not found/));
check('the company cannot deliver', fails(await step('c01', 1, 'delivered'), /not possible/));
check('the solver delivers', (await step('s02', 1, 'delivered')).rows[0]?.m[0].status === 'delivered');
check('the solver cannot accept the own work', fails(await step('s02', 1, 'done'), /not possible/));
check('the company accepts', (await step('c01', 1, 'done')).rows[0]?.m[0].status === 'done');
check('not done while a milestone is open', fails(await as('c01', `select engagement_close($1, 'done')`, [e]), /every milestone/));
check('no rating while it runs', fails(await as('c01', `select engagement_rate($1, 5)`, [e]), /after it has ended/));
await step('s02', 2, 'delivered'); await step('c01', 2, 'done');
check('only the company closes it', fails(await as('s02', `select engagement_close($1, 'done')`, [e]), /not found/));
check('closed', !(await as('c01', `select engagement_close($1, 'done')`, [e])).err && (await one(`select status s from engagements where id = $1`, [e])).s === 'done');
await as('c01', `select engagement_rate($1, 5)`, [e]); await as('s02', `select engagement_rate($1, 4)`, [e]);
check('each side rates in its own column', JSON.stringify(await one(`select client_rating c, solver_rating s from engagements where id = $1`, [e])) === '{"c":5,"s":4}');

done();
