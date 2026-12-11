// T0.3 test: run every migration twice on an empty Postgres, then check the D3 rules.
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
const db = new PGlite({ extensions: { vector } });

// What a fresh Supabase project already has: auth schema, auth.uid(), extensions schema, API roles.
await db.exec(`
  create schema if not exists auth;
  create schema if not exists extensions;
  create table if not exists auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
  create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  do $$ begin create role anon; exception when duplicate_object then null; end $$;
  do $$ begin create role authenticated; exception when duplicate_object then null; end $$;
  do $$ begin create role service_role; exception when duplicate_object then null; end $$;
`);

let ok = 0, bad = 0;
const pass = m => { ok++; console.log('PASS', m); };
const fail = m => { bad++; console.log('FAIL', m); };

for (const round of [1, 2]) {
  for (const f of files) {
    try { await db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); pass(`round ${round}: ${f}`); }
    catch (e) { fail(`round ${round}: ${f}: ${e.message}`); }
  }
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const expectError = async (label, sql, params, match) => {
  try { await db.query(sql, params); fail(`${label}: no error`); }
  catch (e) { (!match || match.test(e.message)) ? pass(`${label} (refused: ${e.message.slice(0, 80)})`) : fail(`${label}: wrong error ${e.message}`); }
};

const t = await one(`select count(*)::int n from information_schema.tables where table_schema = 'public'`);
console.log('public tables:', t.n);
const norls = await db.query(`select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`);
norls.rows.length ? fail('RLS off on: ' + norls.rows.map(r => r.relname).join(', ')) : pass('RLS on for every public table');

// new login → profile + prefs + student role
const U1 = '11111111-1111-1111-1111-111111111111', U2 = '22222222-2222-2222-2222-222222222222';
await db.query(`insert into auth.users (id, email, raw_user_meta_data) values ($1, 'a@x.my', '{"full_name":"Ali"}'), ($2, 'b@x.my', '{}')`, [U1, U2]);
const prof = await one(`select p.full_name, (select role from user_roles where user_id = p.id) role, (select mode from user_prefs where user_id = p.id) mode from profiles p where id = $1`, [U1]);
prof?.full_name === 'Ali' && prof.role === 'student' && prof.mode === 'competition' ? pass('sign-up creates profile, student role, prefs') : fail('sign-up trigger ' + JSON.stringify(prof));

// programs: A and B overlap and are exclusive, C is not exclusive
const prog = async (name, excl, from, to) => (await one(
  `insert into programs (name, status, exclusive, starts_on, ends_on) values ($1, 'open', $2, $3, $4) returning id`, [name, excl, from, to])).id;
const A = await prog('A', true, '2027-01-01', '2027-02-01');
const B = await prog('B', true, '2027-01-15', '2027-03-01');
const C = await prog('C', false, '2027-01-10', '2027-01-20');
const D = await prog('D', true, '2027-04-01', '2027-05-01');
const team = async (p, n) => (await one(`insert into teams (program_id, team_name) values ($1, $2) returning id`, [p, n])).id;
const A1 = await team(A, 'A1'), A2 = await team(A, 'A2'), B1 = await team(B, 'B1'), C1 = await team(C, 'C1'), D1 = await team(D, 'D1');
const join = (tm, u) => db.query(`insert into team_members (team_id, program_id, user_id) values ($1, '00000000-0000-0000-0000-000000000000', $2)`, [tm, u]);

await join(A1, U1); pass('join a team (program_id filled from the team)');
const pid = await one(`select program_id from team_members where team_id = $1 and user_id = $2`, [A1, U1]);
pid.program_id === A ? pass('program_id copied from the team, not trusted from input') : fail('program_id not copied');
await expectError('second team in the same program', `insert into team_members (team_id, program_id, user_id) values ($1, $2, $3)`, [A2, A, U1], /one_team_per_program|duplicate/);
await expectError('overlapping exclusive program', `insert into team_members (team_id, program_id, user_id) values ($1, $2, $3)`, [B1, B, U1], /exclusive/);
await join(C1, U1); pass('non-exclusive program at the same time is allowed');
await join(D1, U1); pass('exclusive program with dates that do not overlap is allowed');
await join(B1, U2); pass('another student can join the exclusive program B');

// receipts and score totals
const sub = await one(`insert into submissions (team_id, program_id, title) values ($1, $2, 'CrackSpotter') returning receipt_code`, [A1, A]);
/^IB-[0-9a-f]{8}$/.test(sub.receipt_code) ? pass('receipt code ' + sub.receipt_code) : fail('receipt code ' + sub.receipt_code);
const sc = await one(`insert into scores (submission_id, innovation, creativity, functionality) select id, 8, 7, 8 from submissions limit 1 returning total`);
sc.total === 23 ? pass('score total 8+7+8 = 23') : fail('score total ' + sc.total);
await expectError('score above 10', `insert into scores (submission_id, innovation, creativity, functionality) select id, 11, 7, 8 from submissions limit 1`, [], /check/);

// Bridge Match: challenge status list, one solver per candidate, vector column
const ch = await one(`insert into challenges (code, title, problem_text, status) values ('CH001', 'Catch cracked chip packages', 'x', 'selecting') returning id`);
await expectError('unknown challenge status', `update challenges set status = 'bogus' where id = $1`, [ch.id], /check/);
const ex = await one(`insert into experts (name) values ('Dr. Choo') returning id`);
await db.query(`insert into expert_embeddings (expert_id, embedding) values ($1, $2)`, [ex.id, '[' + Array(768).fill(0.01).join(',') + ']']);
pass('768-dim expert embedding stored');
await expectError('candidate with both expert and partner missing', `insert into candidates (challenge_id, solver_type) values ($1, 'expert')`, [ch.id], /one_solver|check/);

console.log(`\n${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
