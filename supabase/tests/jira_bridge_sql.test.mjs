// Jira bridge (20261223100100_jira_bridge.sql): who may connect, a work item becomes one challenge, limits, invitations through
// the signed link, and a job for Jira at every step. Other challenges never queue anything.
//   node jira_bridge_sql.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(path.join(here, '..', 'migrations'));
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
for (const m of ['20261223100100_jira_bridge', '20261223100200_jira_send', '20261223500100_jira_connection_limit']) await db.exec(fs.readFileSync(path.join(here, '..', 'migrations', m + '.sql'), 'utf8'));   // safe to run twice
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const as = async (role, uid) => { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [uid ?? '']); if (role) await db.exec(`set role ${role}`); };
const fails = async (q, p, re) => { try { await db.query(q, p); return false; } catch (e) { return re.test(e.message); } };
const hash = (t) => createHash('sha256').update(t).digest('hex');
const jobs = async (ev) => { await as(null); return (await db.query(`select payload from jobs where kind = 'jira.notify' and payload ->> 'event' = $1 order by created_at`, [ev])).rows.map(r => r.payload); };

const CH1 = await one(`select id, owner_id, org_id from challenges where code = 'CH001'`);
const owner = CH1.owner_id;
const student = (await one(`select user_id from user_roles r where role = 'student' and not exists (select 1 from user_roles x where x.user_id = r.user_id and x.role = 'client') limit 1`)).user_id;

// ---- connecting ----
await as('authenticated', student);
check('a student cannot connect Jira', await fails(`select jira_connect('x')`, [], /as a company/));
await as('anon');
check('a visitor cannot connect Jira', await fails(`select jira_connect('x')`, [], /permission denied/));
await as('authenticated', owner);
const con = (await one(`select jira_connect('Plant Jira', $1) r`, [CH1.org_id])).r;
check('the client gets a token once', /^ibj_[0-9a-f]{64}$/.test(con.token));
check('the connection table is closed, even to its owner', await fails(`select * from jira_connections`, [], /permission denied/));
await as(null);
check('only the hash of the token is stored', (await one(`select token_hash h from jira_connections where id = $1`, [con.id])).h === hash(con.token));
await as('authenticated', owner);
for (const bad of ['http://api-private.atlassian.com/x', 'https://evil.com/atlassian.com/x', 'https://atlassian.com.evil.com/x', 'https://evil-atlassian.com/x', 'https://x@evil.com/.atlassian.net/'])
  check(`webhook address refused: ${bad}`, await fails(`select jira_set_hook($1, $2, 's')`, [con.id, bad], /atlassian\.com/));
await db.query(`select jira_set_hook($1, 'https://api-private.atlassian.com/automation/webhooks/jira/a/1/2', 'hook-secret')`, [con.id]);
const mine = (await one(`select my_jira() r`)).r;
check('the settings page shows the connection without any secret', mine.length === 1 && mine[0].sends_updates && !JSON.stringify(mine).includes('hook-secret') && !JSON.stringify(mine).includes(con.token) && !JSON.stringify(mine).includes('api-private'));
await as('authenticated', student);
check('someone else cannot change it', await fails(`select jira_set_hook($1, null, null)`, [con.id], /not found/));
check('someone else cannot remove it', await fails(`select jira_disconnect($1)`, [con.id], /not found/));
check('someone else cannot test it', await fails(`select jira_test($1, 'KAN-1')`, [con.id], /webhook first/));

// ---- a work item comes in ----
const intake = (item, t = con.token) => one(`select jira_intake($1, $2) r`, [hash(t), JSON.stringify(item)]).then(x => x.r);
const refused = (item, re, t = con.token) => fails(`select jira_intake($1, $2)`, [hash(t), JSON.stringify(item)], re);
const text = 'Our optical inspection flags 6,000 joints per shift and 92 percent of them are fine. Two people re-check them by hand.';
const item = { issue: 'kan-7', title: 'Cut false calls on solder joints', description: text, url: 'https://plant.atlassian.net/browse/KAN-7', deadline: '2027-03-31' };
for (const role of ['anon', 'authenticated']) { await as(role, owner); check(`${role} cannot call the intake directly`, await refused(item, /permission denied/)); }
await as('service_role');
check('a wrong token is refused', await refused(item, /not valid/, 'ibj_nope'));
check('no text: asks for a description', await refused({ ...item, description: 'Too short' }, /Describe the problem/));
check('no key: says what is missing', await refused({ ...item, issue: '' }, /key is missing/));
const a = await intake(item);
check('a new work item becomes a challenge and the Scoper starts', a.created && a.status === 'briefing');
await as(null);
const ch = await one(`select * from challenges where id = $1`, [a.challenge_id]);
check('it belongs to the client, is invite-only and keeps the date', ch.owner_id === owner && ch.confidentiality === 'invited' && ch.org_id === CH1.org_id && ch.deadline.toISOString().startsWith('2027-03-3'));
check('exactly one brief job', (await one(`select count(*)::int n from jobs where payload ->> 'challenge_id' = $1 and kind like '%brief%'`, [a.challenge_id])).n === 1);
await as('service_role');
const b = await intake(item);
check('the same work item again: same challenge, nothing new', b.challenge_id === a.challenge_id && !b.created && !b.updated);
await as(null); await db.query(`update challenges set status = 'briefed' where id = $1`, [a.challenge_id]);
await as('service_role');
const c2 = await intake({ ...item, description: text + ' We have 12 months of images.' });
check('changed text before anyone is invited: the brief is written again', c2.updated && c2.status === 'briefing');
check('an address outside atlassian.net is not kept', (await intake({ ...item, issue: 'KAN-8', url: 'https://evil.test/browse/KAN-8' })).created && await (async () => { await as(null); return (await one(`select issue_url u from jira_links where issue_key = 'KAN-8'`)).u === null; })());
await as('service_role');
for (let i = 0; i < 18; i++) await intake({ ...item, issue: `KAN-${100 + i}` });
check('the 21st problem in a day is refused', await refused({ ...item, issue: 'KAN-999' }, /20 problems today/));

// ---- shortlist and invitations through the signed link ----
await as(null);
const id = a.challenge_id, cand = {};
await db.query(`update challenges set status = 'briefed' where id = $1`, [id]);
for (const [code, type] of [['DX01', 'expert'], ['DX02', 'expert'], ['DP01', 'partner']]) {
  const col = type === 'expert' ? 'expert_id' : 'partner_id', tbl = type === 'expert' ? 'experts' : 'partners';
  cand[code] = (await one(`insert into candidates (challenge_id, solver_type, ${col}, rank, score, evidence) select $1, $2, id, 1, 80, 'demo' from ${tbl} where code = $3 returning id`, [id, type, code])).id;
}
const foreign = (await one(`insert into candidates (challenge_id, solver_type, expert_id, rank, score) select $1, 'expert', id, 1, 70 from experts where code = 'DX01' returning id`, [CH1.id])).id;
await as('service_role');
check('too early to invite', await fails(`select jira_invite($1, 'research', $2)`, [id, [cand.DX01]], /not possible while/));
await as(null); await db.query(`update challenges set status = 'shortlisted' where id = $1`, [id]); await as('service_role');
const sl = (await one(`select jira_shortlist($1) r`, [id])).r;
check('the shortlist shows names and no email address', sl.candidates.length === 3 && sl.issue.key === 'KAN-7' && !/@/.test(JSON.stringify(sl)));
check('a challenge that did not come from Jira is not served', await fails(`select jira_shortlist($1)`, [CH1.id], /did not come from Jira/) && await fails(`select jira_invite($1, 'research', $2)`, [CH1.id, [foreign]], /did not come from Jira/));
check('a name from another challenge is refused', await fails(`select jira_invite($1, 'research', $2)`, [id, [foreign]], /on this shortlist/));
check('a company on the expert route is refused', await fails(`select jira_invite($1, 'research', $2)`, [id, [cand.DP01]], /on this shortlist/));
check('nobody ticked is refused', await fails(`select jira_invite($1, 'research', $2)`, [id, []], /Tick 1 to 10/));
const inv = (await one(`select jira_invite($1, 'research', $2) r`, [id, [cand.DX01, cand.DX02]])).r;
check('two experts are ticked and the Guardian starts', inv.invited === 2 && (await one(`select status s from challenges where id = $1`, [id])).s === 'inviting');
const c3 = await intake({ ...item, description: text + ' Changed after the invitations.' });
await as(null);
check('after inviting, new text from Jira does not change the challenge', !c3.updated && !(await one(`select problem_text t from challenges where id = $1`, [id])).t.includes('after the invitations'));

// ---- every step queues one job for Jira ----
await db.query(`update invitations set sent_at = now() where candidate_id = any($1)`, [[cand.DX01, cand.DX02]]);
await db.query(`update challenges set status = 'invited', bid_deadline = current_date + 14 where id = $1`, [id]);
await as('service_role');
await db.query(`select bridge_submit_bid($1, $2)`, [cand.DX01, JSON.stringify({ approach: 'Second-look model on the flagged images', weeks: 12, cost_rm: 52000, team: '1 expert', ip_terms: 'Client owns the model', payment_terms: 'By milestone', support_months: 6 })]);
await db.query(`select bridge_ask($1, 'How many images do you keep?')`, [cand.DX02]);
await as(null);
const prop = (await one(`select id from proposals where challenge_id = $1`, [id])).id;
await db.query(`update proposals set ai_score = 80, ai_strengths = 'x' where id = $1`, [prop]);
check('the AI score on a bid is not a new bid', (await jobs('bid')).length === 1);
await db.query(`update proposals set cost_rm = 50000 where id = $1`, [prop]);
const bids = await jobs('bid');
check('a new price is told again', bids.length === 2 && bids.every(x => x.proposal_id === prop) && bids[0].ref !== undefined);
await db.query(`update challenges set status = 'comparing' where id = $1`, [id]);
await db.query(`update challenges set status = 'selecting', compare_summary = 'One bid' where id = $1`, [id]);
await as('service_role'); await db.query(`select bridge_client_accept($1, $2)`, [id, prop]); await as(null);
await db.query(`update engagements set milestones = '[{"title":"Start","week":1}]' where challenge_id = $1`, [id]);
for (const [ev, n] of [['briefed', 2], ['shortlisted', 1], ['invited', 1], ['question', 1], ['selecting', 1], ['engaged', 1], ['planned', 1]]) check(`jobs for Jira: ${ev}`, (await jobs(ev)).filter(x => x.challenge_id === id).length === n);
await db.query(`update challenges set status = 'invited' where id = $1`, [CH1.id]);
check('CH001 did not come from Jira: nothing is queued', (await one(`select count(*)::int n from jobs where kind = 'jira.notify' and payload ->> 'challenge_id' = $1`, [CH1.id])).n === 0);
await as('authenticated', owner);
check('the owner sees the link and the log', (await db.query(`select * from jira_links where challenge_id = $1`, [id])).rows.length === 1);
await as('authenticated', student);
check('someone else sees neither', (await db.query(`select * from jira_links`)).rows.length === 0 && (await db.query(`select * from jira_events`)).rows.length === 0);

// ---- the other direction: a challenge from the website becomes a work item ----
await as('authenticated', owner);
const send = (ch, re) => fails(`select jira_send($1, $2)`, [con.id, ch], re);
check('no rule for new work items yet: says so', await send(CH1.id, /creates work items first/));
check('a bad address is refused here too', await fails(`select jira_set_create($1, 'https://evil.com/x', 's')`, [con.id], /atlassian\.com/));
await db.query(`select jira_set_create($1, 'https://api-private.atlassian.com/automation/webhooks/jira/a/1/3', 'create-secret')`, [con.id]);
check('settings say it can create, without the secret', (await one(`select my_jira() r`)).r[0].can_create === true && !JSON.stringify((await one(`select my_jira() r`)).r).includes('create-secret'));
check('a challenge that is already in Jira is refused', await send(id, /already in Jira/));
await db.query(`select jira_send($1, $2)`, [con.id, CH1.id]);
check('pressing twice sends once', await send(CH1.id, /on its way/));
await as('authenticated', student);
check('someone else cannot send it', await send(CH1.id, /not found/));
await as(null);
check('one job to create it', (await one(`select count(*)::int n from jobs where kind = 'jira.create' and payload ->> 'challenge_id' = $1`, [CH1.id])).n === 1);
const link = (ch, item, tok = con.token) => one(`select jira_link($1, $2, $3) r`, [hash(tok), ch, JSON.stringify(item)]).then(x => x.r);
const other = (await one(`insert into challenges (owner_id, title, problem_text) values ($1, 'Not yours', 'x') returning id`, [student])).id;
await as('authenticated', owner);
check('the browser cannot link by itself', await fails(`select jira_link('x', $1, '{}')`, [CH1.id], /permission denied/));
await as('service_role');
check('a challenge of someone else cannot be linked', await fails(`select jira_link($1, $2, '{"issue":"KAN-50"}')`, [hash(con.token), other], /someone else/));
check('a work item that is taken cannot be linked again', await fails(`select jira_link($1, $2, '{"issue":"KAN-7"}')`, [hash(con.token), CH1.id], /already linked/));
check('Jira reports the new key: linked, twice is fine', (await link(CH1.id, { issue: 'kan-60', url: 'https://plant.atlassian.net/browse/KAN-60' })).linked && (await link(CH1.id, { issue: 'KAN-60' })).linked);
check('the new work item is brought up to date once', (await jobs('invited')).filter(x => x.challenge_id === CH1.id).length === 1);
await as('authenticated', owner);
check('the list says where each one started', (await one(`select my_jira() r`)).r[0].items.filter(x => x.from === 'website').map(x => x.issue_key).join() === 'KAN-60');

// ---- target, test comment, disconnecting ----
await as('authenticated', owner);
check('nobody can read the webhook address from the browser', await fails(`select jira_target($1, null)`, [id], /permission denied/));
for (let i = 0; i < 5; i++) await db.query(`select jira_test($1, 'kan-7')`, [con.id]);
check('test comments are limited to 5 an hour', await fails(`select jira_test($1, 'KAN-7')`, [con.id], /many tests/));
await as('service_role');
const t = (await one(`select jira_target($1, null) r`, [id])).r;
check('the worker gets the address, the secret and the key', t.hook_token === 'hook-secret' && t.issue_key === 'KAN-7' && /api-private/.test(t.hook_url));
await as('authenticated', owner); await db.query(`select jira_disconnect($1)`, [con.id]);
await as('service_role');
check('after disconnecting: no intake and no updates', await refused(item, /not valid/) && (await one(`select jira_target($1, null) r`, [id])).r == null);

// ---- the five places ----
await as('authenticated', owner);
const connect = async (n) => (await one(`select jira_connect($1) r`, [n])).r.id, places = [];
for (let i = 0; i < 5; i++) places.push(await connect('Place ' + i));
check('five connections at a time', await fails(`select jira_connect('Sixth')`, [], /already have 5/));
await db.query(`select jira_disconnect($1)`, [places[0]]);
check('removing one makes room for another', !!(await connect('Again')));
for (let i = 1; i < 4; i++) { await db.query(`select jira_disconnect($1)`, [places[i]]); await connect('Again ' + i); }
await db.query(`select jira_disconnect($1)`, [places[4]]);
check('but not more than ten new ones a day', await fails(`select jira_connect('Eleventh')`, [], /10 connections today/));
done();
