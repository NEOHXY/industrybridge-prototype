// The entrances: asking for a role, a solver's own invitations, booking a mentor, the "new competitions" email.
// Runs every migration + the demo seed in PGlite. Run: node entrances_sql.test.mjs [migrations dir]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2] ?? path.join(here, '..', 'migrations');
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(dir);
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
await db.exec(fs.readFileSync(path.join(dir, '20261224200000_entrances.sql'), 'utf8'));   // twice: safe to run again
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const U = {};
for (const e of ['s01', 's02', 's08', 'm01', 'o01', 'c01']) U[e] = (await one(`select id from profiles where email = $1`, [e + '@demo.industrybridge.test'])).id;
U.boss = U.s08;
await db.query(`insert into user_roles (user_id, role) values ($1, 'admin')`, [U.boss]);
async function as(who, q, p = []) {
  await db.exec(`set role ${who === 'anon' ? 'anon' : who === 'server' ? 'service_role' : 'authenticated'}`);
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [U[who] ?? '']);
  try { return { rows: (await db.query(q, p)).rows, err: null }; }
  catch (e) { return { rows: [], err: e.message }; }
  finally { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
}
const v = async (who, q, p) => { const x = await as(who, q, p); return x.err ? { err: x.err } : Object.values(x.rows[0])[0]; };
const says = (x, re) => re.test(x?.err ?? '');

// ---------- asking for a role ----------
const DX = (await one(`select id, name from experts where code = 'DX01'`)), DP = (await one(`select id from partners where code = 'DP01'`)).id;
check('anon cannot ask for a role', says(await v('anon', `select request_role('client','X Sdn Bhd')`), /permission denied/));
check('nobody can ask to be an admin', says(await v('s02', `select request_role('admin','X Sdn Bhd')`), /Choose the role/));
check('an organisation is needed', says(await v('s02', `select request_role('client','')`), /organisation/));
const r1 = await v('s02', `select request_role('client','Lumi Foods Sdn Bhd','We have a packing line problem')`);
check('a student asks for the client role', typeof r1 === 'string');
check('asking twice is refused while the first waits', says(await v('s02', `select request_role('client','Lumi Foods Sdn Bhd')`), /already asked/));
check('the person sees their own request', (await as('s02', `select * from role_requests`)).rows.length === 1);
check('another student sees none', (await as('s01', `select * from role_requests`)).rows.length === 0);
check('nobody can write the table directly', /permission denied/.test((await as('s02', `insert into role_requests (user_id, role) values ($1, 'client')`, [U.s02])).err ?? ''));
check('nobody can approve their own request', says(await v('s02', `select decide_role_request($1, true)`, [r1]), /Only an admin/));
check('the admin sees every request', (await as('boss', `select * from role_requests`)).rows.length === 1);
const d1 = await v('boss', `select decide_role_request($1, true, 'Welcome')`, [r1]);
check('approving gives the role', d1.status === 'approved' && !!(await one(`select 1 x from user_roles where user_id = $1 and role = 'client'`, [U.s02])));
check('a request is answered once', says(await v('boss', `select decide_role_request($1, false)`, [r1]), /already answered/));
check('a role you hold cannot be asked for again', says(await v('s02', `select request_role('client','Lumi')`), /already have/));

check('an unknown directory profile is refused', says(await v('s01', `select request_role('expert','UTeM',null,$1)`, ['00000000-0000-4000-8000-00000000ffff']), /not in the directory/));
const r2 = await v('s01', `select request_role('expert','UTeM','This is me',$1)`, [DX.id]);
const d2 = await v('boss', `select decide_role_request($1, true)`, [r2]);
check('approving an expert links the profile they named', d2.linked === true && (await one(`select claimed_by from experts where id = $1`, [DX.id])).claimed_by === U.s01);
check('a claimed profile cannot be asked for by somebody else', says(await v('o01', `select request_role('expert','UTeM',null,$1)`, [DX.id]), /already claimed/));
const r3 = await v('o01', `select request_role('partner','Lensa')`);
const d3 = await v('boss', `select decide_role_request($1, true, null, null, $2)`, [r3, DP]);
check('the admin can choose the company profile', d3.linked === true && (await one(`select claimed_by from partners where id = $1`, [DP])).claimed_by === U.o01);
const r4 = await v('m01', `select request_role('client','Nobody')`);
const d4 = await v('boss', `select decide_role_request($1, false, 'Please add your company registration')`, [r4]);
check('refusing gives no role and keeps the reason', d4.status === 'rejected' && !(await one(`select 1 x from user_roles where user_id = $1 and role = 'client'`, [U.m01]))
  && (await as('m01', `select review_note from role_requests`)).rows[0].review_note.startsWith('Please add'));
check('after a refusal the person can ask again', typeof (await v('m01', `select request_role('client','Nobody Sdn Bhd')`)) === 'string');

// ---------- my invitations ----------
const cand = async (code, col) => one(`select k.id, k.challenge_id from candidates k join ${col === 'expert_id' ? 'experts' : 'partners'} x on x.id = k.${col} where x.code = $1 limit 1`, [code]);
let K = await cand('DX01', 'expert_id');
if (!K) { const ch = (await one(`select id from challenges where code = 'CH001'`)).id; K = await one(`insert into candidates (challenge_id, solver_type, expert_id, score) values ($1, 'expert', $2, 80) returning id, challenge_id`, [ch, DX.id]); }
await db.query(`delete from proposals where candidate_id = $1`, [K.id]); await db.query(`delete from invitations where candidate_id = $1`, [K.id]);
await db.query(`update challenges set confidentiality = 'invited' where id = $1`, [K.challenge_id]);
check('on the shortlist but not invited: nothing is shown', (await v('s01', `select my_invitations()`)).length === 0 && (await v('s01', `select is_invited_solver($1)`, [K.id])) === false);
await db.query(`insert into invitations (candidate_id, selected, email_to, subject, body, sent_at) values ($1, true, 'x@y.test', 'Join us', 'Dear expert', now())`, [K.id]);
const inv = await v('s01', `select my_invitations()`);
check('a sent invitation shows with its brief', inv.length === 1 && inv[0].cand_id === K.id && !!inv[0].challenge.title && inv[0].body === 'Dear expert');
check('the company stays unnamed on an invite-only problem', /^A company in/.test(inv[0].challenge.owner));
check('the email address is not in the answer', !JSON.stringify(inv).includes('x@y.test'));
check('the Bid Room opens for the invited expert only', (await v('s01', `select is_invited_solver($1)`, [K.id])) === true && (await v('s02', `select is_invited_solver($1)`, [K.id])) === false);
check('another person has no invitations', (await v('s02', `select my_invitations()`)).length === 0);
check('anon cannot call it', says(await v('anon', `select my_invitations()`), /permission denied/));

// ---------- booking a mentor ----------
const T1 = await one(`select t.id, t.program_id, t.leader_id from teams t join team_members m on m.team_id = t.id where m.user_id = $1 and t.program_id = (select id from programs where code = 'P001') limit 1`, [U.s01]);
const slot = async (program, hours = 48, who = U.m01) => (await one(`insert into mentor_slots (mentor_id, program_id, starts_at, ends_at, meeting_link) values ($1, $2, now() + $3 * interval '1 hour', now() + ($3 + 1) * interval '1 hour', 'https://meet.example/x') returning id`, [who, program, hours])).id;
await db.query(`delete from mentor_slots where status = 'booked'`);
const A = await slot(T1.program_id), B = await slot(T1.program_id, 72), C = await slot(T1.program_id, 96), past = await slot(T1.program_id, -2);
const list = who => v(who, `select team_mentor_slots($1)`, [T1.id]);
const l0 = await list('s01');
check('a team sees the open slots ahead of it, without the link', [A, B, C].every(x => l0.some(s => s.id === x && !s.mine && s.meeting_link === null && !!s.mentor)) && !l0.some(s => s.id === past));
check('someone outside the team sees none', (await list('c01')).length === 0);
const book = (who, s, t = T1.id, topic = 'Which sensor should we use?') => v(who, `select book_mentor_slot($1, $2, $3)`, [s, t, topic]);
check('someone outside the team cannot book for it', says(await book('c01', A), /member of the team/));
check('a topic is needed', says(await book('s01', A, T1.id, 'hi'), /few words/));
const b1 = await book('s01', A);
check('a member books an open slot and gets the link', b1.ok === true && b1.meeting_link.startsWith('https://') && (await one(`select status, team_id, booked_by from mentor_slots where id = $1`, [A])).team_id === T1.id);
check('the booked slot is marked as the team\'s own, with the link', (l => l.mine && l.topic.startsWith('Which') && l.meeting_link.startsWith('https://'))((await list('s01')).find(s => s.id === A)));
const reads = async who => (await as(who, `select id, topic, meeting_link from mentor_slots where id = any ($1)`, [[A, B]])).rows;
check('only the mentor and the team that booked can read a slot, its question and its link', (await reads('s01')).length === 1 && (await reads('m01')).length === 2 && (await reads('s02')).length === 0 && (await reads('c01')).length === 0);
check('a taken slot cannot be booked again', says(await book('s01', A), /just taken/));
check('a slot in the past cannot be booked', says(await book('s01', past), /already started/));
await book('s01', B);
check('a team holds two bookings at most', says(await book('s01', C), /two meetings/));
check('only the team can give a booking back', says(await v('c01', `select cancel_mentor_booking($1)`, [B]), /has not booked/));
await v('s01', `select cancel_mentor_booking($1)`, [B]);
check('a cancelled booking is open again', (await one(`select status, team_id, topic from mentor_slots where id = $1`, [B])).status === 'open');
const other = (await one(`select id from programs where id <> $1 and code is not null limit 1`, [T1.program_id])).id;
check('a slot of another program is refused', says(await book('s01', await slot(other)), /not on your program/));
await db.query(`delete from mentor_invites where mentor_id = $1 and program_id = $2`, [U.m01, T1.program_id]);
const any = await slot(null, 120);
check('and is not listed before', !(await list('s01')).some(s => s.id === any));
check('a general slot needs a mentor who accepted the program', says(await book('s01', any), /not on your program/));
await db.query(`insert into mentor_invites (program_id, mentor_id, status, direction) values ($1, $2, 'accepted', 'invite')`, [T1.program_id, U.m01]);
check('it is listed once they have', (await list('s01')).some(s => s.id === any && !s.mine));
check('and can be booked', (await book('s01', any)).ok === true);

// ---------- the pool for a team from the agents ----------
await db.query(`delete from hall_consents where program_id = $1`, [T1.program_id]);
const pool = who => v(who, `select hall_pool($1)`, [T1.program_id]);
check('an empty pool', (p => p.waiting === 0 && p.joined === false)(await pool('s02')));
await db.query(`insert into hall_consents (program_id, user_id) values ($1, $2)`, [T1.program_id, U.s02]);
check('the pool says how many wait and whether you do', (p => p.waiting === 1 && p.joined === true)(await pool('s02')) && (await pool('s08')).joined === false);
check('anon cannot read it', says(await v('anon', `select hall_pool($1)`, [T1.program_id]), /permission denied/));

// ---------- new competitions by email ----------
const take = () => v('server', `select take_program_alerts()`);
check('people cannot call the sender', says(await v('s01', `select take_program_alerts()`), /permission denied/));
await db.query(`update user_prefs set alerts_on = false`);
check('switched off: nobody is due', (await take()).length === 0);
await db.query(`update programs set opened_at = now() - interval '30 days' where opened_at is not null`);
const pref = (who, x) => as(who, `update user_prefs set alerts_on = $2, alert_topics = $3, alert_format = $4, alert_frequency = $5 where user_id = $1`, [U[who], x.on, x.topics ?? [], x.format ?? 'any', x.freq ?? 'daily']);
await pref('s01', { on: true }); await pref('s02', { on: true, topics: ['fintech'] }); await pref('m01', { on: true, format: 'online' });
check('competitions that were already open are not sent', (await take()).length === 0);
const mk = async (name, o = {}) => (await one(`insert into programs (name, theme, status, review_status, format, deadline_registration, host_id, opened_at) values ($1, $2, $3, 'approved', $4, current_date + 20, $5, null) returning id, opened_at`, [name, o.theme ?? 'IoT', o.status ?? 'open', o.format ?? 'physical', o.host ?? null]));
await db.query(`update user_prefs set alerts_since = now() - interval '1 hour' where alerts_on`);
const draft = await mk('Draft Cup', { status: 'draft' }), iot = await mk('Smart Pallet Cup'), fin = await mk('Fintech Cup', { theme: 'Fintech', format: 'online' });
check('a draft has no opening time, an open one does', draft.opened_at === null && iot.opened_at !== null);
const mail = await take(), of = who => (mail.find(m => m.user_id === U[who])?.programs ?? []).map(p => p.name).sort().join();
check('no filter: every new competition', of('s01') === 'Fintech Cup,Smart Pallet Cup');
check('topics filter', of('s02') === 'Fintech Cup');
check('format filter', of('m01') === 'Fintech Cup');
check('a second call sends nothing twice', (await take()).length === 0);
await v('server', `select release_program_alerts($1, $2)`, [U.s02, [fin.id]]);
check('an email that failed is tried again', (await take()).map(m => m.user_id).join() === U.s02);
await db.query(`update programs set status = 'open' where id = $1`, [draft.id]);
await pref('s02', { on: true, freq: 'weekly' }); await db.query(`update user_prefs set alerts_since = now() - interval '1 hour' where user_id = $1`, [U.s02]);
const next = await take();
check('publishing a draft makes it new', next.some(m => m.user_id === U.s01 && m.programs[0].name === 'Draft Cup'));
check('weekly: not again within the week', !next.some(m => m.user_id === U.s02));
await db.query(`update program_alerts set created_at = now() - interval '7 days'`);
check('weekly: the rest comes a week later', (await take()).some(m => m.user_id === U.s02 && m.programs.map(p => p.name).sort().join() === 'Draft Cup,Smart Pallet Cup'));

done();
