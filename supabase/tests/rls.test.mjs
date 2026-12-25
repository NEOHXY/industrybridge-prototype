// T1.1 test: Row Level Security, one block per role (anon, student, mentor, client, expert, partner, admin).
// Runs every migration on an empty in-memory Postgres (PGlite) set up like a fresh Supabase project,
// then acts as each role the way PostgREST does: SET ROLE anon/authenticated + the JWT "sub" claim.
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] || '../migrations';
const db = new PGlite({ extensions: { vector } });

// ---- what a fresh Supabase project already has ----
await db.exec(`
  create schema if not exists auth;
  create schema if not exists extensions;
  create table if not exists auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
  create or replace function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
  do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
  do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then null; end $$;
  grant usage on schema public, auth, extensions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`);
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));

// ---- people ----
const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const P = { s1: id(1), s2: id(2), mentor: id(3), client: id(4), client2: id(5), expert: id(6), partner: id(7), admin: id(8) };
for (const [k, u] of Object.entries(P)) await db.query(`insert into auth.users (id, email) values ($1, $2)`, [u, `${k}@demo.my`]);
const roles = { mentor: 'mentor', client: 'client', client2: 'client', expert: 'expert', partner: 'partner', admin: 'admin' };
for (const [k, r] of Object.entries(roles)) await db.query(`insert into user_roles (user_id, role) values ($1, $2)`, [P[k], r]);

// ---- data, written as the database owner (like the seed loader) ----
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
const OPEN = (await one(`insert into programs (code, name, host_id, status) values ('P001', 'Open hack', $1, 'open') returning id`, [P.client])).id;
const DRAFT = (await one(`insert into programs (code, name, host_id, status) values ('P002', 'Draft hack', $1, 'draft') returning id`, [P.client])).id;
const TEAM = (await one(`insert into teams (program_id, team_name, leader_id) values ($1, 'AI Forge', $2) returning id`, [OPEN, P.s1])).id;
await db.query(`insert into team_members (team_id, program_id, user_id, role) values ($1, $2, $3, 'leader')`, [TEAM, OPEN, P.s1]);
const SUB = (await one(`insert into submissions (team_id, program_id, title, submitted_by) values ($1, $2, 'CrackSpotter', $3) returning id`, [TEAM, OPEN, P.s1])).id;
await db.query(`insert into mentors (user_id) values ($1)`, [P.mentor]);
await db.query(`insert into mentor_invites (program_id, mentor_id, status) values ($1, $2, 'accepted')`, [OPEN, P.mentor]);
const EXP = (await one(`insert into experts (name, claimed_by) values ('Dr. Choo', $1) returning id`, [P.expert])).id;
const EXP2 = (await one(`insert into experts (name) values ('Dr. Other') returning id`)).id;
await db.query(`insert into experts (name, hidden) values ('Dr. Hidden', true)`);
await db.query(`insert into expert_contacts (expert_id, email) values ($1, 'expert@example.test')`, [EXP]);
const PTN = (await one(`insert into partners (company, claimed_by) values ('Visynamics', $1) returning id`, [P.partner])).id;
const PTN2 = (await one(`insert into partners (company) values ('Other Sdn Bhd') returning id`)).id;
const CH = (await one(`insert into challenges (code, owner_id, title, problem_text, status) values ('CH001', $1, 'Cracked chips', 'x', 'receiving') returning id`, [P.client])).id;
const CAND = (await one(`insert into candidates (challenge_id, solver_type, expert_id) values ($1, 'expert', $2) returning id`, [CH, EXP])).id;
const CAND2 = (await one(`insert into candidates (challenge_id, solver_type, expert_id) values ($1, 'expert', $2) returning id`, [CH, EXP2])).id;
await db.query(`insert into candidates (challenge_id, solver_type, partner_id) values ($1, 'partner', $2)`, [CH, PTN]);
await db.query(`insert into proposals (challenge_id, candidate_id, approach, cost_rm) values ($1, $2, 'Vision model', 95000)`, [CH, CAND]);
await db.query(`insert into proposals (challenge_id, candidate_id, approach, cost_rm) values ($1, $2, 'Other plan', 120000)`, [CH, CAND2]);
// a real researcher and a real company from public records: listed and matched, but they never joined
const REAL = (await one(`insert into experts (name, source) values ('Prof. Public Record', 'OpenAlex') returning id`)).id;
const REALCO = (await one(`insert into partners (company, source) values ('Public Record Sdn Bhd', 'public web') returning id`)).id;
const DEMOX = (await one(`insert into experts (name, source) values ('Dr. Persona', 'demo') returning id`)).id;
const PICK = (await one(`insert into challenges (code, owner_id, title, problem_text, status) values ('CH009', $1, 'Snacks go soft', 'x', 'shortlisted') returning id`, [P.client2])).id;
const invite = async (type, col, solver) => (await one(`insert into invitations (candidate_id) values ($1) returning id`,
  [(await one(`insert into candidates (challenge_id, solver_type, ${col}) values ($1, $2, $3) returning id`, [PICK, type, solver])).id])).id;
const [I_REAL, I_REALCO, I_DEMO] = [await invite('expert', 'expert_id', REAL), await invite('partner', 'partner_id', REALCO), await invite('expert', 'expert_id', DEMOX)];
await db.query(`insert into hackathon_library (title) values ('Past hack')`);
await db.query(`insert into jobs (kind) values ('noop')`);

// ---- acting as someone ----
async function as(who, fn) {
  await db.exec(who === 'anon' ? `set role anon` : `set role authenticated`);
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [who === 'anon' ? '' : P[who]]);
  try { return await fn(); } finally { await db.exec(`reset role`); await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
}
const rows = async (sql, p = []) => (await db.query(sql, p)).rows;
const count = async (sql, p = []) => (await rows(sql, p)).length;
const affected = async (sql, p = []) => (await db.query(sql, p)).affectedRows ?? 0;
async function denied(sql, p = []) { try { await db.query(sql, p); return false; } catch (e) { return /row-level security|permission denied/.test(e.message); } }

let ok = 0, bad = 0;
const check = (role, label, cond) => { cond ? ok++ : bad++; console.log(`${cond ? 'PASS' : 'FAIL'} [${role}] ${label}`); };

// anon
await as('anon', async () => {
  check('anon', 'sees the open program, not the draft', (await count(`select 1 from programs`)) === 1);
  check('anon', 'sees the hackathon library', (await count(`select 1 from hackathon_library`)) === 1);
  check('anon', 'sees public experts but not the hidden one', (await count(`select * from experts`)) === 4);
  check('anon', 'cannot read profiles', await denied(`select * from profiles`));
  check('anon', 'cannot read challenges', (await count(`select 1 from challenges`).catch(() => 0)) === 0);
  check('anon', 'cannot create a program', await denied(`insert into programs (name) values ('x')`));
});

// student
await as('s1', async () => {
  check('student', 'reads only their own profile row', (await count(`select * from profiles`)) === 1);
  check('student', 'reads other people through profile_cards (no email column)', (await count(`select * from profile_cards`)) === 8
        && !('email' in (await rows(`select * from profile_cards limit 1`))[0]));
  check('student', 'can edit their own bio', (await affected(`update profiles set bio = 'hi' where id = $1`, [P.s1])) === 1);
  check('student', 'cannot raise their own XP', await denied(`update profiles set xp_points = 9999 where id = $1`, [P.s1]));
  check('student', 'cannot give themselves the admin role', await denied(`insert into user_roles (user_id, role) values ($1, 'admin')`, [P.s1]));
  check('student', 'cannot create a program (not a client)', await denied(`insert into programs (name, host_id) values ('x', $1)`, [P.s1]));
  check('student', 'sees their own team submission', (await count(`select 1 from submissions`)) === 1);
  // the pages read a new row back in the same request (insert ... returning)
  check('student', 'hands in an entry and gets the receipt', (await affected(`insert into submissions (team_id, program_id, submitted_by, title) values ($1, $2, $3, 'Second try') returning receipt_code`, [TEAM, OPEN, P.s1])) === 1);
  check('student', 'adds a task to the planner', (await affected(`insert into tasks (team_id, program_id, title) values ($1, $2, 'Test it') returning *`, [TEAM, OPEN])) === 1);
  check('student', 'cannot see an invited-only challenge', (await count(`select 1 from challenges`)) === 0);
  check('student', 'cannot read expert emails', await denied(`select * from expert_contacts`) || (await count(`select * from expert_contacts`)) === 0);
  check('student', 'cannot score their own submission', await denied(
    `insert into scores (submission_id, judge_id, innovation, creativity, functionality) values ($1, $2, 10, 10, 10)`, [SUB, P.s1]));
  check('student', 'can open a Meetup Hall room', (await affected(`insert into rooms (program_id, host_id) values ($1, $2)`, [OPEN, P.s1])) === 1);
});
await as('s2', async () => {
  check('student', 'another student cannot see that submission', (await count(`select 1 from submissions`)) === 0);
  check('student', 'cannot join a team as someone else', await denied(
    `insert into team_members (team_id, program_id, user_id) values ($1, $2, $3)`, [TEAM, OPEN, P.s1]));
  check('student', 'can sign up alone with register_solo (under RLS)', !!(await rows(`select public.register_solo($1) t`, [OPEN]))[0].t);
  check('student', 'register_solo refuses a draft program', await denied(`select public.register_solo($1)`, [DRAFT])
        || await (async () => { try { await db.query(`select public.register_solo($1)`, [DRAFT]); return false; } catch (e) { return /not taking sign-ups|does not exist/.test(e.message); } })());
});
await as('anon', async () => {
  check('anon', 'cannot call register_solo', await denied(`select public.register_solo($1)`, [OPEN]));
});

// mentor
await as('mentor', async () => {
  check('mentor', 'sees submissions of a program they mentor', (await count(`select 1 from submissions`)) === 2);
  check('mentor', 'can leave feedback on it', (await affected(
    `insert into mentor_comments (submission_id, author_id, author_role, comment, tag) values ($1, $2, 'mentor', 'Nice', 'strength')`, [SUB, P.mentor])) === 1);
  check('mentor', 'cannot verify themselves', await denied(`update mentors set verified = true where user_id = $1`, [P.mentor]));
  check('mentor', 'can open a booking slot', (await affected(
    `insert into mentor_slots (mentor_id, starts_at, ends_at) values ($1, now() + interval '1 day', now() + interval '1 day 1 hour')`, [P.mentor])) === 1);
});

// client
await as('client', async () => {
  check('client', 'sees their own draft program too', (await count(`select 1 from programs`)) === 2);
  check('client', 'can create a program they host', (await affected(`insert into programs (name, host_id) values ('New', $1) returning id`, [P.client])) === 1);
  check('client', 'sees all bids on their challenge', (await count(`select 1 from proposals`)) === 2);
  check('client', 'can score a submission in their program', (await affected(
    `insert into scores (submission_id, judge_id, innovation, creativity, functionality) values ($1, $2, 8, 7, 8)`, [SUB, P.client])) === 1);
  check('client', 'cannot pass off a score as AI', await denied(
    `insert into scores (submission_id, judge_id, source, innovation, creativity, functionality) values ($1, $2, 'ai', 8, 7, 8)`, [SUB, P.client]));
  check('client', 'can post a new challenge (draft)', (await affected(
    `insert into challenges (owner_id, title, problem_text) values ($1, 't', 'p') returning id`, [P.client])) === 1);
});
await as('client2', async () => {
  check('client', "another client cannot see the first client's challenge or bids",
        (await count(`select 1 from challenges where id = $1`, [CH])) === 0 && (await count(`select 1 from proposals`)) === 0);
  check('client', 'can tick who to invite', (await affected(`update invitations set selected = true where id = $1`, [I_REAL])) === 1);
  check('client', 'cannot type an email address into an invitation', await denied(`update invitations set email_to = 'someone@uni.edu.my' where id = $1`, [I_REAL])
        && await denied(`update invitations set selected = true, email_to = 'someone@uni.edu.my' where id = $1`, [I_DEMO]));
  check('client', "cannot edit someone else's program", (await affected(`update programs set name = 'x' where id = $1`, [OPEN])) === 0);
});

// expert (claimed profile)
await as('expert', async () => {
  check('expert', 'sees only their own candidate row', (await count(`select 1 from candidates`)) === 1);
  check('expert', 'sees only their own bid, not the competing one', (await count(`select 1 from proposals`)) === 1);
  check('expert', 'can edit their claimed expert card', (await affected(`update experts set open_to_industry = true where id = $1`, [EXP])) === 1);
  check('expert', "cannot edit another expert's card", (await affected(`update experts set open_to_industry = true where id = $1`, [EXP2])) === 0);
  check('expert', 'cannot write bids directly (bridge API only)', await denied(
    `update proposals set cost_rm = 1 where candidate_id = $1`, [CAND]) || (await affected(`update proposals set cost_rm = 1 where candidate_id = $1`, [CAND])) === 0);
});

// partner (claimed company)
await as('partner', async () => {
  check('partner', 'can edit their own company card', (await affected(`update partners set services = 'AOI' where id = $1`, [PTN])) === 1);
  check('partner', "cannot edit another company's card", (await affected(`update partners set services = 'x' where id = $1`, [PTN2])) === 0);
  check('partner', 'sees their own candidate row only', (await count(`select 1 from candidates`)) === 1);
});

// admin
await as('admin', async () => {
  check('admin', 'sees every profile', (await count(`select 1 from profiles`)) === 8);
  check('admin', 'sees draft programs', (await count(`select 1 from programs where status = 'draft'`)) >= 1);
  check('admin', 'reads the job queue', (await count(`select 1 from jobs`)) === 1);
  check('admin', 'can grant a role', (await affected(`insert into user_roles (user_id, role) values ($1, 'mentor')`, [P.s2])) === 1);
});

// people and companies from public records: not even the server (the agents' service key) can give them an address
const refused = async (sql, p) => { try { await db.query(sql, p); return false; } catch (e) { return /has not joined/.test(e.message); } };
check('server', 'a real researcher who has not joined can get no email address', await refused(`insert into expert_contacts (expert_id, email) values ($1, 'x@uni.edu.my')`, [REAL]));
check('server', 'an invitation to a real researcher or company who has not joined can hold no address',
  await refused(`update invitations set email_to = 'x@uni.edu.my' where id = $1`, [I_REAL]) && await refused(`update invitations set email_to = 'x@co.my' where id = $1`, [I_REALCO]));
check('server', 'the block is still recorded on the invitation', (await affected(`update invitations set guardian_result = 'no_contact', email_to = null where id = $1`, [I_REAL])) === 1);
check('server', 'a fictional persona can still be invited', (await affected(`insert into expert_contacts (expert_id, email) values ($1, 'dx@uni.test')`, [DEMOX])) === 1
  && (await affected(`update invitations set email_to = 'dx@uni.test' where id = $1`, [I_DEMO])) === 1);
await db.query(`update experts set claimed_by = $1 where id = $2`, [P.s2, REAL]);
check('server', 'once they join and claim the profile, they can be invited', (await affected(`insert into expert_contacts (expert_id, email) values ($1, 'x@uni.edu.my')`, [REAL])) === 1);

console.log(`\n${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
