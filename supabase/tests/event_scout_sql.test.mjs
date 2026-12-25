// Event Scout and deleting a problem (20261225100000_event_scout.sql, 20261225200000_challenge_delete.sql).
//   node event_scout_sql.test.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), dir = path.join(here, '..', 'migrations');
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(dir);
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
for (const f of ['20261225100000_event_scout.sql', '20261225200000_challenge_delete.sql']) await db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));   // twice is fine
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const U = {};
for (const e of ['s01', 's08', 'o01', 'c01']) U[e] = (await one(`select id from profiles where email = $1`, [e + '@demo.industrybridge.test'])).id;
U.boss = U.s08; await db.query(`insert into user_roles (user_id, role) values ($1, 'admin')`, [U.boss]);
async function as(who, q, p = []) {
  await db.exec(`set role ${who === 'anon' ? 'anon' : who === 'server' ? 'service_role' : 'authenticated'}`);
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [U[who] ?? '']);
  try { return { rows: (await db.query(q, p)).rows, err: null }; } catch (e) { return { rows: [], err: e.message }; }
  finally { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
}

// ---- who may start it, and how often ----
for (const who of ['s01', 'c01', 'o01']) check(`${who} cannot start Event Scout`, /Only an admin/.test((await as(who, `select scout_events()`)).err));
check('a visitor cannot either', /permission denied/.test((await as('anon', `select scout_events()`)).err));
check('nor call the server function', /permission denied/.test((await as('boss', `select queue_event_scout()`)).err));
const first = (await as('boss', `select scout_events() id`)).rows[0].id;
check('pressing twice is one run', (await as('boss', `select scout_events() id`)).rows[0].id === first && (await one(`select count(*)::int n from jobs where kind = 'events.scout'`)).n === 1);
check('the job names its run', (await one(`select payload->>'run_id' r from jobs where kind = 'events.scout'`)).r === first);
const end = () => db.query(`update scrape_runs set finished_at = now() where finished_at is null`);
await end(); check('the daily run counts too', !(await as('server', `select queue_event_scout()`)).err); await end();
await as('boss', `select scout_events()`); await end();
check('three a day', /three times today/.test((await as('boss', `select scout_events()`)).err));
await db.query(`update scrape_runs set started_at = now() - interval '25 hours'`); await db.query(`insert into scrape_runs (started_at) values (now() - interval '2 hours')`);
const next = (await as('boss', `select scout_events() id`)).rows[0]?.id;
check('a run that crashed does not block the next', !!next && (await one(`select count(*)::int n from scrape_runs where error like 'It stopped%'`)).n === 1);

// ---- a find is only for admins until one publishes it ----
await as('server', `insert into programs (name, status, review_status, source_url) values ('Found Cup', 'open', 'pending', 'https://demo.org/cup')`);
const sees = async who => (await as(who, `select 1 from programs where name = 'Found Cup'`)).rows.length;
check('waiting: an admin sees it, nobody else', await sees('boss') === 1 && await sees('s01') === 0 && await sees('anon') === 0);
await as('boss', `update programs set review_status = 'approved' where name = 'Found Cup'`);
check('published: students see it', await sees('s01') === 1);

// ---- deleting a problem ----
const make = async status => (await one(`insert into challenges (owner_id, title, problem_text, status) values ($1, 'T', 'P', $2) returning id`, [U.c01, status])).id;
const del = async (who, id) => (await as(who, `delete from challenges where id = $1 returning id`, [id])).rows.length;
const a = await make('shortlisted');
check('another person cannot delete it', await del('s01', a) === 0);
check('the owner can, before anybody was invited', await del('c01', a) === 1);
const b = await make('shortlisted'), x = await one(`select id from experts limit 1`);
const k = (await one(`insert into candidates (challenge_id, solver_type, expert_id) values ($1, 'expert', $2) returning id`, [b, x.id])).id;
await db.query(`insert into invitations (candidate_id, selected, sent_at) values ($1, true, now())`, [k]);
check('not after an invitation', await del('c01', b) === 0);
check('not while it takes bids', await del('c01', await make('receiving')) === 0);
check('but it can be closed', (await as('c01', `update challenges set status = 'closed' where id = $1 returning id`, [b])).rows.length === 1);
done();
