// The partner hunt (20261224500000_partner_hunt.sql): only the owner of a problem starts one and reads it, a few a day, and a
// company found on the web can be added to the directory but never written to.
//   node partner_hunt_sql.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(path.join(here, '..', 'migrations'));
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
await db.exec(fs.readFileSync(path.join(here, '..', 'migrations', '20261224500000_partner_hunt.sql'), 'utf8'));   // twice is fine
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const as = async (role, uid) => { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [uid ?? '']); if (role) await db.exec(`set role ${role}`); };
const fails = async (q, p, re) => { try { await db.query(q, p); return false; } catch (e) { if (!re.test(e.message)) console.log('   ' + e.message); return re.test(e.message); } };

const CH = await one(`select id, owner_id, org_id from challenges where code = 'CH001'`), owner = CH.owner_id;
const student = (await one(`select r.user_id id from user_roles r where role = 'student' and not exists (select 1 from user_roles x where x.user_id = r.user_id and x.role <> 'student') and not exists (select 1 from org_members m where m.user_id = r.user_id) limit 1`)).id;
const rival = (await one(`select r.user_id id from user_roles r where role = 'client' and user_id <> $1 and not exists (select 1 from org_members m where m.user_id = r.user_id and m.org_id = $2) limit 1`, [owner, CH.org_id])).id;
const admin = (await one(`select r.user_id id from user_roles r where role not in ('client') and r.user_id not in ('${student}', '${rival}') and not exists (select 1 from org_members m where m.user_id = r.user_id) limit 1`)).id;
await db.query(`insert into user_roles (user_id, role) values ($1, 'admin') on conflict do nothing`, [admin]);
const make = async (status, brief = true) => { await as(null); const id = (await one(`insert into challenges (owner_id, org_id, title, problem_text, status) values ($1, $2, 'Chips go soft', 'Our cassava chips turn soft after three weeks.', $3) returning id`, [owner, CH.org_id, status])).id;
  if (brief) await db.query(`insert into challenge_briefs (challenge_id, brief_summary) values ($1, 'Chips must stay crisp.')`, [id]); return id; };
const ch = await make('shortlisted');

// ---- who may start one ----
for (const [who, uid] of [['a student', student], ['another company', rival]]) { await as('authenticated', uid); check(`${who} cannot start a hunt`, await fails(`select hunt_partners($1)`, [ch], /not found/)); }
await as('anon'); check('a visitor cannot either', await fails(`select hunt_partners($1)`, [ch], /permission denied/));
const early = await make('briefed'), bare = await make('shortlisted', false);
await as('authenticated', owner);
check('not before the shortlist', await fails(`select hunt_partners($1)`, [early], /not possible/));
check('not without a brief', await fails(`select hunt_partners($1)`, [bare], /brief first/));
const hunt = (await one(`select hunt_partners($1) id`, [ch])).id;
check('pressing twice starts one hunt', (await one(`select hunt_partners($1) id`, [ch])).id === hunt);
await as(null);
const job = await db.query(`select payload p from jobs where kind = 'partner.hunt'`);
check('one job, and the problem is not in it', job.rows.length === 1 && job.rows[0].p.hunt_id === hunt && !/cassava/.test(JSON.stringify(job.rows)));

// ---- what the crew writes, as the server ----
await as('service_role');
await db.query(`update partner_hunts set status = 'done', summary = 's' where id = $1`, [hunt]);
const facts = JSON.stringify([{ kind: 'service', claim: 'Makes high barrier film for snack food', quote: 'We make high barrier film', url: 'https://filmworks.com.my/' }, { kind: 'client', claim: 'Sells to three snack makers.', quote: 'three snack makers', url: 'https://filmworks.com.my/' }, { kind: 'answer', claim: 'It did it for this client', quote: 'q', url: 'u' }]);
const put = (h, company, site, verdict, score) => one(`insert into hunt_finds (hunt_id, challenge_id, company, website, site, state, what, lane, facts, objection, verdict, score) values ($1, $2, $3, $4, $5, 'Melaka', 'Barrier film for snack food', 'Film makers', $6, 'secret objection', $7, $8) returning id`,
  [h, ch, company, `https://${site}/`, site, facts, verdict, score]);
const film = (await put(hunt, 'Film Works Sdn Bhd', 'filmworks.com.my', 'fits', 78)).id, bad = (await put(hunt, 'Trade House Sdn Bhd', 'tradehouse.com.my', 'rejected', null)).id;

// ---- who may read it ----
const reads = async uid => { await as('authenticated', uid); return [(await one(`select count(*)::int n from partner_hunts`)).n, (await one(`select count(*)::int n from hunt_finds`)).n].join(); };
check('the owner reads the hunt and its finds', await reads(owner) === '1,2');
check('an admin does too', await reads(admin) === '1,2');
check('nobody else does', await reads(rival) === '0,0' && await reads(student) === '0,0');
await as('anon'); check('a visitor cannot', await fails(`select * from hunt_finds`, [], /permission denied/));
await as('authenticated', owner);
check('nobody writes by hand', await fails(`update hunt_finds set score = 100`, [], /permission denied/) && await fails(`insert into partner_hunts (challenge_id) values ($1)`, [ch], /permission denied/));
check('there is no place for an address', !(await db.query(`select column_name c from information_schema.columns where table_schema = 'public' and table_name in ('hunt_finds', 'partner_hunts')`)).rows.some(r => /mail|phone|contact/.test(r.c)));

// ---- what people decide ----
check('the owner puts a find aside, and takes it back', await (async () => { await db.query(`select hunt_review($1, 'aside')`, [film]); const a = (await one(`select review r from hunt_finds where id = $1`, [film])).r; await db.query(`select hunt_review($1, 'found')`, [film]); return a === 'aside' && (await one(`select review r from hunt_finds where id = $1`, [film])).r === 'found'; })());
check('only an admin adds to the directory', await fails(`select hunt_review($1, 'added')`, [film], /Only an admin/));
await as('authenticated', rival); check('another company cannot touch it', await fails(`select hunt_review($1, 'aside')`, [film], /not found/));
await as('service_role');
const recall = async (q) => { await as('service_role'); return (await one(`select hunt_recall($1, 2) r`, [q])).r; };
const r = await recall('high barrier film makers snack food');
check('the crew remembers what was proved, without the problem it was for', r.length === 1 && r[0].site === 'filmworks.com.my' && r[0].facts.length === 2 && !/secret|objection|Chips|lane|score/.test(JSON.stringify(r)));
check('it does not remember a rejected one, or for other work', (await recall('trade house packaging machines import')).length === 0);
await as('authenticated', owner); check('nobody but the server asks the memory', await fails(`select hunt_recall('film', 2)`, [], /permission denied/));
await as('authenticated', admin);
check('a rejected company is not added', await fails(`select hunt_review($1, 'added')`, [bad], /rejected/));
const pid = (await one(`select hunt_review($1, 'added') id`, [film])).id;
check('added once, not twice', (await one(`select hunt_review($1, 'added') id`, [film])).id === pid);
await as(null);
const p = await one(`select * from partners where id = $1`, [pid]);
check('it is a public record that nobody has claimed', p.source === 'public web' && p.claimed_by === null && p.verified && /high barrier film/i.test(p.services) && p.clients === 'Sells to three snack makers.' && p.is_demo === false);
check('it is matched from now on', (await one(`select mcp_search_partners('barrier film snack', null, 5) r`)).r.some(x => x.company === 'Film Works Sdn Bhd'));
const cand = (await one(`insert into candidates (challenge_id, solver_type, partner_id, rank) values ($1, 'partner', $2, 1) returning id`, [ch, pid])).id;
check('and it can never be written to before it joins', await fails(`insert into invitations (candidate_id, selected, email_to) values ($1, true, 'info@filmworks.com.my')`, [cand], /has not joined/));
check('the same company under the same website is not added again', await (async () => {
  await as('service_role'); const h2 = (await one(`insert into partner_hunts (challenge_id, status) values ($1, 'done') returning id`, [ch])).id, again = (await put(h2, 'Filmworks (M) Sdn Bhd', 'filmworks.com.my', 'maybe', 50)).id;
  await as('authenticated', admin); return (await one(`select hunt_review($1, 'added') id`, [again])).id === pid; })());

// ---- stopped half way ----
await as(null); await db.query(`update partner_hunts set status = 'failed', board = '{"phase":"doubt"}', note = 'busy' where id = $1`, [hunt]);
await db.query(`update partner_hunts set created_at = created_at - interval '1 minute' where id <> $1`, [hunt]);
const jobs = async () => (await one(`select count(*)::int n from jobs where kind = 'partner.hunt' and payload ->> 'hunt_id' = $1`, [hunt])).n, before = await jobs();
await as('authenticated', owner);
check('a hunt that stopped half way goes on, it is not a new one', (await one(`select hunt_partners($1) id`, [ch])).id === hunt);
await as(null);
check('from its own board', await (async () => { const h = await one(`select status, note, board ->> 'phase' p from partner_hunts where id = $1`, [hunt]); return h.status === 'queued' && h.note === null && h.p === 'doubt' && await jobs() === before + 1; })());
await db.query(`update partner_hunts set status = 'done', board = '{"phase":"done"}' where id = $1`, [hunt]);

// ---- the problem came from Jira ----
await as(null);
const con = (await one(`insert into jira_connections (owner_id, name, token_hash) values ($1, 'Plant', repeat('a', 64)) returning id`, [owner])).id;
const notes = async () => (await db.query(`select payload p from jobs where kind = 'jira.notify' and payload ->> 'event' = 'hunt'`)).rows.map(r => r.p);
await db.query(`update partner_hunts set status = 'running' where id = $1`, [hunt]); await db.query(`update partner_hunts set status = 'done' where id = $1`, [hunt]);
check('no comment for a problem that is not in Jira', (await notes()).length === 0);
await db.query(`insert into jira_links (challenge_id, connection_id, issue_key) values ($1, $2, 'KAN-16')`, [ch, con]);
await db.query(`update partner_hunts set status = 'running' where id = $1`, [hunt]); await db.query(`update partner_hunts set status = 'done' where id = $1`, [hunt]); await db.query(`update partner_hunts set note = null where id = $1`, [hunt]);
check('a finished hunt becomes one comment', await (async () => { const n = await notes(); return n.length === 1 && n[0].hunt_id === hunt && n[0].challenge_id === ch; })());

// ---- a few a day ----
await as('authenticated', owner);
await db.query(`select hunt_partners($1)`, [ch]); await as(null); await db.query(`update partner_hunts set status = 'failed'`); await as('authenticated', owner);
check('three a day for one problem', await fails(`select hunt_partners($1)`, [ch], /three times today/));
await as(null); const other = await make('shortlisted');
await db.query(`insert into partner_hunts (challenge_id, status) select $1, 'done' from generate_series(1, 9)`, [early]);
await as('authenticated', owner); check('twelve a day for everybody', await fails(`select hunt_partners($1)`, [other], /used up/));
await as(null); await db.query(`update partner_hunts set created_at = now() - interval '25 hours'`);
await as('authenticated', owner); check('and again the next day', !!(await one(`select hunt_partners($1) id`, [other])).id);
await as(null); await db.query(`delete from challenges where id = $1`, [ch]);
check('a deleted problem takes its hunts along, the directory keeps the company', (await one(`select count(*)::int n from hunt_finds`)).n === 0 && !!(await one(`select 1 x from partners where id = $1`, [pid])));
done();
