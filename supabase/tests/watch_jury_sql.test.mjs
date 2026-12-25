// The organiser watches the AI jury (20261223400200, 20261223400400): who may, one run per job, and which judges can be turned off.
// Runs every migration in PGlite. Run: node watch_jury_sql.test.mjs [migrations dir]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), dir = process.argv[2] ?? path.join(here, '..', 'migrations');
const db = await freshDb(dir);
for (const f of ['20261223400200_watch_runs.sql', '20261223400400_watch_jury.sql']) await db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));   // safe to run again
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const HOST = '00000000-0000-0000-0000-0000000000a1', OTHER = '00000000-0000-0000-0000-0000000000b2';
/** One function call as somebody (null = not logged in): its result, or { err }. */
async function call(who, q, p = []) {
  await db.exec(`set role ${who ? 'authenticated' : 'anon'}`);
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [who ?? '']);
  try { return Object.values((await db.query(q, p)).rows[0])[0]; }
  catch (e) { return { err: e.message }; }
  finally { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
}

await db.query(`insert into auth.users (id, email) values ($1, 'host@example.test'), ($2, 'other@example.test')`, [HOST, OTHER]);
const g = await one(`insert into programs (name, status, host_id) values ('Jury demo', 'open', $1) returning id`, [HOST]);
const t = await one(`insert into teams (program_id, team_name) values ($1, 'J') returning id`, [g.id]);
const entry = async title => (await one(`insert into submissions (team_id, program_id, title) values ($1, $2, $3) returning id`, [t.id, g.id, title])).id;
const S = await entry('First');
const jobOf = async id => one(`select * from jobs where id = $1`, [id]);

check('only the host of the program can ask', /only the program host/.test((await call(OTHER, `select watch_jury($1)`, [S])).err));
check('nobody can ask without an account', /permission denied/.test((await call(null, `select watch_jury($1)`, [S])).err));
const a = await call(HOST, `select watch_jury($1)`, [S]), job = await jobOf(a.job);
check('the host gets a run to watch', !!a.run && a.token.length === 32);
check('the job knows its run, and never the token', job.kind === 'jury.panel' && job.payload.watch === a.run && job.payload.submission_id === S && !JSON.stringify(job.payload).includes(a.token));
check('one job, no more', (await one(`select count(*)::int n from jobs`)).n === 1);
const b = await call(HOST, `select watch_jury($1)`, [S]);
check('asked again: the same job and run, with a new token', b.job === a.job && b.run === a.run && b.token !== a.token);
check('the old token does not open it any more, the new one does', (await call(null, `select watch_run($1, $2)`, [a.run, a.token])) === null && (await call(null, `select watch_run($1, $2)`, [b.run, b.token])).kind === 'jury');

const off = (agent, yes = true) => call(null, `select watch_off($1, $2, $3, $4)`, [b.run, b.token, agent, yes]);
check('two judges can be turned off', (await off('ux')).off.length === 1 && (await off('sponsor')).off.length === 2);
check('a third one cannot: a jury needs three', /at least three judges/.test((await off('technical')).err));
check('the same one again is not a third one', (await off('ux')).off.length === 2);
check('after one came back another can go', (await off('ux', false)).off.length === 1 && (await off('technical')).off.length === 2);
check('the chair can always be turned off: that stops the jury', (await off('chair')).off.includes('chair'));
check('with the chair off the limit is the same', /at least three judges/.test((await off('ux')).err));

await db.query(`update jobs set status = 'running' where id = $1`, [a.job]);
check('a jury that works can still be opened again', (await call(HOST, `select watch_jury($1)`, [S])).run === a.run);
await db.query(`select watch_end($1)`, [a.run]);
check('a run that ended cannot', (await call(HOST, `select watch_jury($1)`, [S])).run === null);
await db.query(`update jobs set status = 'done' where id = $1`, [a.job]);
const c = await call(HOST, `select watch_jury($1)`, [S]);
check('asked again after the verdict: a new job and a new run', c.job !== a.job && c.run !== a.run);

// queued by request_jury (a page from before this file)
const S2 = await entry('Second'), old = await call(HOST, `select request_jury($1)`, [S2]);
const w2 = await call(HOST, `select watch_jury($1)`, [S2]);
check('a job that waits without a run gets one', w2.job === old && !!w2.run);
const S3 = await entry('Third'), busy = await call(HOST, `select request_jury($1)`, [S3]);
await db.query(`update jobs set status = 'running' where id = $1`, [busy]);
const w3 = await call(HOST, `select watch_jury($1)`, [S3]);
check('one that already works without a run says so', w3.job === busy && w3.run === null && !w3.token);
done();
