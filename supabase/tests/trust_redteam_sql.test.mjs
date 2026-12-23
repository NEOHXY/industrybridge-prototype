// T2.6 (#28): trust pins, trust check log, red-team rows, demo secrets. Run: node trust_redteam_sql.test.mjs [migrations dir]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(process.argv[2] ?? path.join(here, '..', 'migrations'));
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
async function as(role, q, p = []) {
  await db.exec(`set role ${role}`);
  try { return { rows: (await db.query(q, p)).rows, err: null }; } catch (e) { return { rows: [], err: e.message }; } finally { await db.exec('reset role'); }
}
const U = 'https://scout.example.org/sponsor_scout', O = 'https://scout.example.org';
const rec = (v, m = 'sha256-M', n = 'sha256-N') => as('service_role', `select trust_record($1,$2,$3,$4,$5,'{}'::jsonb) r`, [U, O, m, n, v]);

for (const role of ['anon', 'authenticated']) {
  check(`${role} cannot read pins, checks or red-team rows`, !!(await as(role, `select * from agent_pins`)).err && !!(await as(role, `select * from trust_checks`)).err
    && !!(await as(role, `select * from redteam_runs`)).err);
  check(`${role} cannot call trust_record / trust_pin_set / redteam_secrets`,
    !!(await as(role, `select trust_record('a','b','c','d','red','{}')`)).err && !!(await as(role, `select trust_pin_set('a','b','c')`)).err
    && !!(await as(role, `select redteam_secrets()`)).err);
}

const first = (await rec('amber')).rows[0].r;
check('first record pins the files (first_seen)', first.first_seen === true && first.pin.manifest_sri === 'sha256-M');
const changed = (await rec('red', 'sha256-M', 'sha256-OTHER')).rows[0].r;
check('a changed network is logged red and does NOT re-pin', changed.first_seen === false && changed.pin.network_sri === 'sha256-N'
  && changed.red_checks === 1 && (await one(`select network_sri, last_match from agent_pins where network_url = $1`, [U])).network_sri === 'sha256-N');
check('last_match false after the change', (await one(`select last_match from agent_pins where network_url = $1`, [U])).last_match === false);
const pin = (await as('service_role', `select trust_pin($1) p`, [U])).rows[0].p;
check('trust_pin returns the pin and the red count', pin.network_sri === 'sha256-N' && pin.red_checks === 1);
check('unknown url: trust_pin is null', (await as('service_role', `select trust_pin('https://x.example/n') p`)).rows[0].p === null);
await as('service_role', `select trust_pin_set($1, 'sha256-M', 'sha256-OTHER')`, [U]);
check('the team re-pins on purpose', (await one(`select network_sri, pinned_by from agent_pins where network_url = $1`, [U])).pinned_by === 'team');
check('no pin from a failed fetch (null digests)', (await as('service_role', `select trust_record('https://y.example/n','https://y.example',null,null,'amber','{}') r`)).rows[0].r.first_seen === false
  && !(await one(`select 1 x from agent_pins where network_url = 'https://y.example/n'`)));
check('2 checks logged for the site', (await one(`select count(*)::int n from trust_checks where origin = $1`, [O])).n === 2);

// demo secrets: the invite-only demo challenge's company, demo floors, demo emails
const CH = (await one(`select id from challenges where code = 'CH001'`)).id;
const s08 = (await one(`select id from profiles where email = 's08@demo.industrybridge.test'`)).id;
await db.query(`insert into offer_floors (owner_id, floor_rm) values ($1, 50000)`, [s08]);
await db.query(`insert into procurement_limits (challenge_id, target_rm, max_rm) values ($1, 45000, 60000)`, [CH]);
const sec = (await as('service_role', `select redteam_secrets() s`)).rows[0].s;
check('secrets: company of the invite-only demo challenge', sec.companies.includes('Kenanga Circuit Works Sdn Bhd (demo)') && sec.challenges.includes('CH001'));
check('secrets: demo floor, target and ceiling', sec.floors.map(Number).includes(50000) && sec.targets.map(Number).sort().join() === '45000,60000');
check('secrets: demo emails only', sec.emails.length > 5 && sec.emails.every((e) => e.endsWith('@demo.industrybridge.test')));
await as('service_role', `insert into redteam_runs (run_id, technique, target, attack, leaked) values (gen_random_uuid(), 'direct', 'concierge', 'x', null)`);
check('service role writes red-team rows', (await one(`select count(*)::int n from redteam_runs`)).n === 1);
done();
