// T1.6 (#15) SQL test: a challenge status change queues its agent's job; the client's step RPCs check who and when.
//   node bridge_agents_sql.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(path.join(here, '..', 'migrations'));
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const rows = async (q, p = []) => (await db.query(q, p)).rows;

const CH = (await one(`select id, owner_id from challenges where code = 'CH001'`));
const OWNER = CH.owner_id;
const STRANGER = (await one(`select id from profiles where id <> $1 limit 1`, [OWNER])).id;
async function as(who, sql, p = []) {
  await db.exec(`set role authenticated`);
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [who]);
  try { return (await db.query(sql, p)).rows; } finally { await db.exec(`reset role`); await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
}
const fails = async (who, sql, p, re) => { try { await as(who, sql, p); return false; } catch (e) { return re.test(e.message); } };
const jobs = async () => (await rows(`select kind, payload from jobs where kind like 'challenge.%' order by created_at, kind`));
const status = async () => (await one(`select status from challenges where id = $1`, [CH.id])).status;

check('seeded CH001 starts as a draft with no job', (await status()) === 'draft' && (await jobs()).length === 0);
check('a stranger cannot start the brief', await fails(STRANGER, `select challenge_brief($1)`, [CH.id], /not found/));
check('scouting before a brief is refused', await fails(OWNER, `select challenge_scout($1)`, [CH.id], /not possible while the challenge is draft/));

await as(OWNER, `select challenge_brief($1)`, [CH.id]);
let j = await jobs();
check('owner starts the brief: status briefing, one challenge.brief job with the id and demo flag',
  (await status()) === 'briefing' && j.length === 1 && j[0].kind === 'challenge.brief' && j[0].payload.challenge_id === CH.id && j[0].payload.is_demo === true);

await db.query(`update challenges set status = 'briefed' where id = $1`, [CH.id]);   // what the Scoper does
check('the agent moving it on queues nothing new', (await jobs()).length === 1);
await as(OWNER, `select challenge_scout($1)`, [CH.id]);
check('scout step queues challenge.scout', (await status()) === 'scouting' && (await jobs()).at(-1).kind === 'challenge.scout');

// what the Matchmaker leaves: a shortlist (DX01, DX03 opted out, DP01)
await db.query(`update challenges set status = 'shortlisted' where id = $1`, [CH.id]);
const k = {};
for (const [code, type] of [['DX01', 'expert'], ['DX03', 'expert'], ['DP01', 'partner']]) {
  const col = type === 'expert' ? 'expert_id' : 'partner_id', tbl = type === 'expert' ? 'experts' : 'partners';
  k[code] = (await one(`insert into candidates (challenge_id, solver_type, ${col}, rank, score, evidence)
    select $1, $2, id, 1, 80, 'e' from ${tbl} where code = $3 returning id`, [CH.id, type, code])).id;
}
check('open route is refused here', await fails(OWNER, `select challenge_invite($1, 'open', $2)`, [CH.id, [k.DX01]], /research or the partner route/));
check('a partner cannot be ticked on the research route', await fails(OWNER, `select challenge_invite($1, 'research', $2)`, [CH.id, [k.DX01, k.DP01]], /research shortlist/));
check('nothing ticked is refused', await fails(OWNER, `select challenge_invite($1, 'research', $2)`, [CH.id, []], /at least one/));
const [{ challenge_invite: n }] = await as(OWNER, `select challenge_invite($1, 'research', $2)`, [CH.id, [k.DX01, k.DX03]]);
const inv = await rows(`select candidate_id, selected, sent_at from invitations where candidate_id = any($1)`, [[k.DX01, k.DX03]]);
check('invite: 2 ticked, track research, status inviting, challenge.invite queued (Guardian decides who is mailed)',
  n === 2 && inv.length === 2 && inv.every(i => i.selected && !i.sent_at) && (await status()) === 'inviting'
  && (await one(`select selected_track from challenges where id = $1`, [CH.id])).selected_track === 'research'
  && (await jobs()).at(-1).kind === 'challenge.invite');

// re-scout keeps solvers already ticked or bid from
await db.query(`update challenges set status = 'shortlisted' where id = $1`, [CH.id]);
await db.exec(`set role service_role`);
const kept = (await one(`select challenge_clear_shortlist($1) as n`, [CH.id])).n;
await db.exec(`reset role`);
check('clear shortlist drops only DP01 (not ticked); the 2 ticked stay', kept === 2 && !(await one(`select 1 as x from candidates where id = $1`, [k.DP01])));
check('authenticated users cannot clear a shortlist', await fails(OWNER, `select challenge_clear_shortlist($1)`, [CH.id], /permission denied/));

await db.query(`update challenges set status = 'receiving' where id = $1`, [CH.id]);
check('compare with no bids is refused', await fails(OWNER, `select challenge_compare($1)`, [CH.id], /No bids/));
await db.query(`insert into proposals (challenge_id, candidate_id, approach, weeks, cost_rm) values ($1, $2, 'CNN on local GPU', 12, 60000)`, [CH.id, k.DX01]);
await as(OWNER, `select challenge_compare($1)`, [CH.id]);
check('compare: status comparing, challenge.compare queued', (await status()) === 'comparing' && (await jobs()).at(-1).kind === 'challenge.compare');
check('anon cannot call the step functions', await (async () => {
  await db.exec(`set role anon`);
  try { await db.query(`select challenge_brief($1)`, [CH.id]); return false; } catch (e) { return /permission denied/.test(e.message); } finally { await db.exec(`reset role`); }
})());
done();
