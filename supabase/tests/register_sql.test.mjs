// Registration: a new account chooses its role once, never admin; and only the organiser accepts a mentor who asks to help.
// Runs every migration in PGlite. Run: node register_sql.test.mjs [migrations dir]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, migrationFiles, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2] ?? path.join(here, '..', 'migrations'), FILE = '20261224400000_register.sql';
const db = await freshDb(dir, { migrate: false }), run = async f => db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const U = {};
const login = async who => { U[who] = (await one(`insert into auth.users (id, email, raw_user_meta_data) values (gen_random_uuid(), $1, '{"full_name":"Google Name"}') returning id`, [who + '@example.test'])).id; };
async function as(who, q, p = []) {
  await db.exec(`set role ${who === 'anon' ? 'anon' : who === 'server' ? 'service_role' : 'authenticated'}`);
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [U[who] ?? '']);
  try { return { rows: (await db.query(q, p)).rows, err: null }; }
  catch (e) { return { rows: [], err: e.message }; }
  finally { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
}
const v = async (who, q, p) => { const x = await as(who, q, p); return x.err ? { err: x.err } : Object.values(x.rows[0] ?? {})[0]; };
const says = (x, re) => re.test(x?.err ?? '');
const roles = async who => (await db.query(`select role from user_roles where user_id = $1 order by role`, [U[who]])).rows.map(r => r.role).join();
const reg = (who, role, name = 'Aina Sofea', org = 'UTeM', more = '') => v(who, `select register_account($1, $2, $3${more})`, [role, name, org]);

const files = migrationFiles(dir);
for (const f of files.filter(f => f < FILE)) await run(f);
await login('old');                                                        // an account from before the form
await run(FILE); await run(FILE);                                          // twice: safe to run again
for (const f of files.filter(f => f > FILE)) await run(f);
for (const w of ['stu', 'cli', 'exp', 'par', 'men', 'bad', 'boss', 'host']) await login(w);
await db.query(`insert into user_roles (user_id, role) values ($1, 'admin')`, [U.boss]);

// ---------- who has to register ----------
check('an account from before the form is registered', !!(await as('old', `select registered_at from profiles`)).rows[0].registered_at);
check('a new account is not', (await as('stu', `select registered_at from profiles`)).rows[0].registered_at === null);
await run(FILE);
check('running the file again registers nobody', (await as('stu', `select registered_at from profiles`)).rows[0].registered_at === null);
check('nobody can write it directly', /permission denied/.test((await as('stu', `update profiles set registered_at = now() where id = $1`, [U.stu])).err ?? ''));

// ---------- the form ----------
check('anon cannot register', says(await v('anon', `select register_account('student', 'Somebody', 'UTeM')`), /permission denied/));
check('nobody can choose to be an admin', says(await reg('bad', 'admin'), /Choose your role/) && await roles('bad') === 'student');
check('nor an invented role', says(await reg('bad', 'owner'), /Choose your role/) && says(await reg('bad', null), /Choose your role/));
check('nobody can write a role directly', !!(await as('bad', `insert into user_roles (user_id, role) values ($1, 'admin')`, [U.bad])).err && await roles('bad') === 'student');
check('a name and an organisation are needed', says(await reg('bad', 'student', ' '), /your name/) && says(await reg('bad', 'student', 'Aina', ''), /university or company/));
check('a student stays a student', (await reg('stu', 'student')).role === 'student' && await roles('stu') === 'student');
const p = await one(`select full_name, university, account_type, registered_at from profiles where id = $1`, [U.stu]);
check('the form fills in the profile', p.full_name === 'Aina Sofea' && p.university === 'UTeM' && p.account_type === 'student' && !!p.registered_at);
check('an account registers once', says(await reg('stu', 'client'), /registered already/) && await roles('stu') === 'student');
check('an account from before the form cannot use it to change its role', says(await reg('old', 'client'), /registered already/) && await roles('old') === 'student');
check('somebody an admin gave a role is registered already', says(await reg('boss', 'client'), /registered already/) && await roles('boss') === 'admin,student');
check('the account is what was chosen: a company', (await reg('cli', 'client', 'Lee Wen', 'Lumi Foods')).ok === true && await roles('cli') === 'client');
check('a company can post a problem at once', !(await as('cli', `insert into challenges (owner_id, title, problem_text) values ($1, 'Packing line stops', 'The line stops twice a day')`, [U.cli])).err);

// ---------- an expert or a company names a profile of the directory ----------
const E = (await one(`insert into experts (code, name, university, source) values ('TX1', 'Dr Test', 'UTeM', 'demo') returning id`)).id;
const x = await reg('exp', 'expert', 'Dr Test', 'UTeM', `, null, '${E}'`);
check('an expert gets the role, and the profile waits for an admin', x.profile_requested === true && await roles('exp') === 'expert'
  && (await one(`select claimed_by from experts where id = $1`, [E])).claimed_by === null && (await one(`select status from role_requests where user_id = $1`, [U.exp])).status === 'pending');
check('so no invitation of that profile can be read yet', (await v('exp', `select my_invitations()`)).length === 0);
const d = await v('boss', `select decide_role_request((select id from role_requests where user_id = $1), true)`, [U.exp]);
check('an admin links it', d.linked === true && (await one(`select claimed_by from experts where id = $1`, [E])).claimed_by === U.exp);
check('a claimed profile cannot be named by somebody else', says(await reg('par', 'expert', 'Someone', 'UTeM', `, null, '${E}'`), /already claimed/) && await roles('par') === 'student');
check('an unknown profile is refused', says(await reg('par', 'partner', 'Someone', 'Lensa', `, null, null, '00000000-0000-4000-8000-00000000ffff'`), /not in the directory/));
check('a solution company can register without a profile', (await reg('par', 'partner', 'Someone', 'Lensa')).profile_requested === false && await roles('par') === 'partner');

// ---------- mentors ----------
await reg('host', 'client', 'Host', 'UTeM'); await reg('men', 'mentor', 'Hafiz', 'Intel Penang', `, 'Machine vision'`);
const card = await one(`select organization, expertise, verified from mentors where user_id = $1`, [U.men]);
check('a mentor gets a card that nobody has checked yet', await roles('men') === 'mentor' && card.organization === 'Intel Penang' && card.expertise === 'Machine vision' && card.verified === false);
const prog = async name => (await one(`insert into programs (name, host_id, status) values ($1, $2, 'open') returning id`, [name, U.host])).id;
const A = await prog('A'), B = await prog('B');
const inv = async id => (await one(`select status, program_id from mentor_invites where id = $1`, [id]));
const ask = await v('men', `insert into mentor_invites (program_id, mentor_id, direction, status) values ($1, $2, 'request', 'requested') returning id`, [A, U.men]);
check('a mentor can ask to help', typeof ask === 'string');
check('but cannot accept that themselves', says(await v('men', `update mentor_invites set status = 'accepted' where id = $1 returning id`, [ask]), /organiser answers/) && (await inv(ask)).status === 'requested');
check('nor turn it into an invite', says(await v('men', `update mentor_invites set direction = 'invite', status = 'invited' where id = $1 returning id`, [ask]), /stays with/));
check('the organiser can', await v('host', `update mentor_invites set status = 'accepted' where id = $1 returning id`, [ask]) === ask && (await inv(ask)).status === 'accepted');
check('an accepted mentor cannot move to another program', says(await v('men', `update mentor_invites set program_id = $2 where id = $1 returning id`, [ask, B]), /stays with/) && (await inv(ask)).program_id === A);
const got = await v('host', `insert into mentor_invites (program_id, mentor_id, direction, status) values ($1, $2, 'invite', 'invited') returning id`, [B, U.men]);
check('a mentor accepts an invite of the organiser', await v('men', `update mentor_invites set status = 'accepted' where id = $1 returning id`, [got]) === got);
check('and can step back', await v('men', `update mentor_invites set status = 'declined' where id = $1 returning id`, [got]) === got);
check('but not come back alone', says(await v('men', `update mentor_invites set status = 'accepted' where id = $1 returning id`, [got]), /organiser answers/));

done();
