// A step that failed three times goes back to the step before (20261225600000).
//   node step_back_sql.test.mjs ../migrations
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const sql = fs.readFileSync(path.join(dir, '20261225600000_failed_step_goes_back.sql'), 'utf8');
const db = await freshDb(dir);
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const U = '00000000-0000-0000-0000-0000000000a1';
await db.query(`insert into auth.users (id, email) values ($1, 'owner@example.test')`, [U]);
await db.query(`insert into profiles (id, email) values ($1, 'owner@example.test') on conflict (id) do nothing`, [U]);
const problem = async s => (await one(`insert into challenges (owner_id, title, problem_text, status) values ($1, 'T', 'P', $2) returning id`, [U, s])).id;
const status = async c => (await one('select status from challenges where id = $1', [c])).status;
const last = async c => (await one(`select id, kind from jobs where payload ->> 'challenge_id' = $1 and kind like 'challenge.%' order by created_at desc, id limit 1`, [c]));
const fail = async id => { await db.query(`update jobs set status = 'running' where id = $1`, [id]); await db.query(`update jobs set status = 'failed', error = 'busy' where id = $1`, [id]); };
const jira = async c => (await one(`select count(*)::int n from jobs where kind = 'jira.notify' and payload ->> 'challenge_id' = $1`, [c])).n;

for (const [from, to] of [['briefing', 'draft'], ['scouting', 'briefed'], ['inviting', 'shortlisted'], ['comparing', 'receiving']]) {
  const c = await problem(from), j = await last(c);
  await db.query(`update jobs set status = 'running' where id = $1`, [j.id]);
  await db.query(`update jobs set status = 'queued', error = 'busy' where id = $1`, [j.id]);
  check(`${from}: a retry that is still to come changes nothing`, await status(c) === from);
  await fail(j.id);
  check(`${from}: after the last failure it is ${to}`, await status(c) === to);
}

// the owner tries again
const a = await problem('scouting'), a1 = await last(a);
await fail(a1.id);
await db.query(`update challenges set status = 'scouting' where id = $1`, [a]);
const n = await one(`select count(*)::int n from jobs where kind = 'challenge.scout' and payload ->> 'challenge_id' = $1`, [a]);
check('trying again queues one new search', n.n === 2);
await db.query(`update jobs set status = 'running' where id = $1`, [a1.id]); await db.query(`update jobs set status = 'failed' where id = $1`, [a1.id]);
check('an old failure does not stop the new search', await status(a) === 'scouting');

// a finished step and a job of another kind
const b = await problem('scouting'), b1 = await last(b);
await db.query(`update challenges set status = 'shortlisted' where id = $1`, [b]); await fail(b1.id);
check('a problem that moved on stays where it is', await status(b) === 'shortlisted');
await db.query(`insert into jobs (kind, payload, status) values ('events.scout', '{}', 'running')`);
await db.query(`update jobs set status = 'failed' where kind = 'events.scout'`);
check('other jobs may fail as before', (await one(`select status from jobs where kind = 'events.scout'`)).status === 'failed');

// linked to Jira: no comment, and the search does not start again by itself
const k = (await one(`insert into jira_connections (owner_id, name, token_hash) values ($1, 'J', 'h') returning id`, [U])).id;
const c = await problem('scouting');
await db.query(`insert into jira_links (challenge_id, connection_id, issue_key) values ($1, $2, 'FAC-1')`, [c, k]);
await fail((await last(c)).id);
check('Jira: back to briefed', await status(c) === 'briefed');
check('Jira: nothing is queued that would start the search again', await jira(c) === 0);
await db.query(`update challenges set status = 'scouting' where id = $1`, [c]); await db.query(`update challenges set status = 'shortlisted' where id = $1`, [c]);
check('Jira: the next real step is told as before', await jira(c) === 1);

// stuck before this file ran
const s = await problem('scouting'), s1 = await last(s);
await db.exec('alter table jobs disable trigger jobs_failed_step_back'); await fail(s1.id); await db.exec('alter table jobs enable trigger jobs_failed_step_back');
const w = await problem('scouting');
check('stuck: still waiting', await status(s) === 'scouting');
await db.exec(sql);
check('stuck: running the file lets it go', await status(s) === 'briefed');
check('a search that is still queued is left alone', await status(w) === 'scouting');

for (const role of ['anon', 'authenticated']) {
  await db.exec(`set role ${role}`);
  const e = await db.query(`select public.challenge_step_back($1, 'challenge.scout')`, [w]).then(() => null, x => x.message);
  await db.exec('reset role');
  check(`${role} cannot call it`, /permission denied/.test(e || ''));
}
done();
