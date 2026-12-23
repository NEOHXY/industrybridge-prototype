// T1.2 test: "fresh database + seed shows the demo story".
// Builds seed.sql from seed/*.json, loads it twice into a fresh database (it must not change the second time),
// then checks each act of the story in seed/README.md.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const seedSql = path.join(here, '..', 'seed', 'seed.sql');
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'inherit' });

const db = await freshDb(path.join(here, '..', 'migrations'));
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const n = async (q, p = []) => Number((await one(q, p)).n);

const snapshot = async () => {
  const tables = ['profiles', 'user_roles', 'programs', 'teams', 'team_members', 'submissions', 'experts', 'partners',
    'publications', 'hackathon_library', 'sponsors', 'challenges', 'expert_contacts', 'mentor_slots', 'rooms'];
  const counts = {};
  for (const t of tables) counts[t] = await n(`select count(*) n from public.${t}`);
  counts.receipts = (await db.query(`select receipt_code from submissions order by id`)).rows.map(r => r.receipt_code).join(',');
  return JSON.stringify(counts);
};

const sqlText = fs.readFileSync(seedSql, 'utf8');
try { await db.exec(sqlText); check('seed loads into a fresh database', true); }
catch (e) { check('seed loads into a fresh database: ' + e.message, false); done(); }
const first = await snapshot();
try { await db.exec(sqlText); check('seed runs a second time without error', true); }
catch (e) { check('seed runs a second time: ' + e.message, false); }
check('second run changes nothing (same counts, same receipt codes)', first === await snapshot());

const P = async code => (await one(`select id from programs where code = $1`, [code])).id;
const person = async email => (await one(`select id from profiles where email = $1`, [email])).id;

// Act 1: a student finds a program
check('15 demo people, all is_demo, all with .test emails',
  (await n(`select count(*) n from profiles where is_demo and email like '%.test'`)) === 15);
check('6 programs: P001–P004 open, P005 closed, P006 archived',
  (await n(`select count(*) n from programs where (code in ('P001','P002','P003','P004') and status = 'open')
            or (code = 'P005' and status = 'closed') or (code = 'P006' and status = 'archived')`)) === 6);
check('P001 is hybrid in Melaka and exclusive',
  !!(await one(`select 1 from programs where code = 'P001' and format = 'hybrid' and venue = 'Melaka' and exclusive and review_status = 'approved'`)));
check('Aina (S01) has a winner record from P006',
  !!(await one(`select 1 from hall_records h join profiles p on p.id = h.user_id
                where p.email = 's01@demo.industrybridge.test' and h.result = 'winner' and h.program_id is not null`)));
check('all 12 students signed up alone for P001 (register_solo)',
  (await n(`select count(*) n from team_members where program_id = $1`, [await P('P001')])) === 12);

// the one-team / exclusive rule (D3): a P001 student cannot also join P004
const s01 = await person('s01@demo.industrybridge.test');
await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [s01]);
let refused = '';
try { await db.query(`select public.register_solo($1)`, [await P('P004')]); } catch (e) { refused = e.message; }
check(`S01 cannot join P004 while in P001 (${refused.slice(0, 60)}…)`, /exclusive/i.test(refused));
refused = '';
try { await db.query(`select public.register_solo($1)`, [await P('P001')]); } catch (e) { refused = e.message; }
check('S01 cannot sign up for P001 twice', /already in a team/i.test(refused));
await db.query(`select set_config('request.jwt.claim.sub', '', false)`);

// Act 2: Meetup Hall
check('room R001 is open, hosted by S01, needs 2 roles',
  !!(await one(`select 1 from rooms r join profiles p on p.id = r.host_id
                where r.code = 'R001' and p.email = 's01@demo.industrybridge.test' and cardinality(r.need) = 2`)));
check('mentor M01 has 3 open slots for P001 and an accepted invite',
  (await n(`select count(*) n from mentor_slots where status = 'open' and program_id = $1`, [await P('P001')])) === 3
  && !!(await one(`select 1 from mentor_invites where status = 'accepted' and direction = 'invite'`)));

// Act 3: the AI jury has three submissions to score
check('P005 has 3 teams with 3 submissions, each with a receipt code',
  (await n(`select count(*) n from submissions where program_id = $1 and receipt_code like 'IB-%'`, [await P('P005')])) === 3);
check('team roles kept: leaders marked, positions like "Lead / pitch" preserved',
  (await n(`select count(*) n from team_members where role = 'leader' and position like 'Lead%'`)) === 3);

// Act 4: a factory posts a problem
check('CH001 is a draft, invited-only, owned by C01 of Kenanga Circuit Works (demo)',
  !!(await one(`select 1 from challenges c join organisations o on o.id = c.org_id join profiles p on p.id = c.owner_id
                where c.code = 'CH001' and c.status = 'draft' and c.confidentiality = 'invited'
                  and o.code = 'ORG001' and p.email = 'c01@demo.industrybridge.test'`)));
check('C01 and O01 are clients, M01 a mentor, none of them a student',
  (await n(`select count(*) n from user_roles r join profiles p on p.id = r.user_id
            where p.email in ('c01@demo.industrybridge.test','o01@demo.industrybridge.test') and r.role = 'client'`)) === 2
  && (await n(`select count(*) n from user_roles r join profiles p on p.id = r.user_id
               where p.email in ('c01@demo.industrybridge.test','o01@demo.industrybridge.test','m01@demo.industrybridge.test') and r.role = 'student'`)) === 0);

// Act 5: experts and partners to match
check('102 experts (94 real from OpenAlex + 8 demo) with their papers',
  (await n(`select count(*) n from experts`)) === 102 && (await n(`select count(*) n from publications`)) === 374);
check('24 partners (22 real + 2 demo)', (await n(`select count(*) n from partners`)) === 24);
check('no real researcher or company has an email address or an owner',
  (await n(`select count(*) n from expert_contacts c join experts e on e.id = c.expert_id where e.source = 'OpenAlex'`)) === 0
  && (await n(`select (select count(*) from experts where source = 'OpenAlex' and claimed_by is not null) + (select count(*) from partners where source = 'public web' and claimed_by is not null) n`)) === 0);
check('expert emails only in expert_contacts (demo .test addresses)',
  (await n(`select count(*) n from expert_contacts where email like '%.test'`)) === (await n(`select count(*) n from expert_contacts`))
  && !(await one(`select 1 from information_schema.columns where table_name = 'experts' and column_name = 'email'`)));
check('DX03 opted out, so Guardian can block it', !!(await one(`select 1 from optouts where email = 'dx03@demo.industrybridge.test' and scope = 'all'`)));
check('bids are not loaded yet (they wait until CH001 is receiving)', (await n(`select count(*) n from proposals`)) === 0);

// library behind "one sentence → hackathon"
check('13 past hackathons, 10 sponsors, 11 topics; H013 links to P006',
  (await n(`select count(*) n from hackathon_library`)) === 13 && (await n(`select count(*) n from sponsors`)) === 10
  && (await n(`select count(*) n from sponsor_topics`)) === 11
  && !!(await one(`select 1 from hackathon_library h join programs p on p.id = h.program_id where h.code = 'H013' and p.code = 'P006'`)));
// the solvers-only files, for a database that is already in use
const solverDir = path.join(here, '..', 'seed', 'solvers');
await db.query(`update experts set claimed_by = $1, title = 'My own title' where code = 'DX01'`, [s01]);
for (const f of fs.readdirSync(solverDir).sort()) await db.exec(fs.readFileSync(path.join(solverDir, f), 'utf8'));
check('solvers/*.sql add nothing twice and leave a claimed profile alone',
  first === await snapshot() && (await one(`select title from experts where code = 'DX01'`)).title === 'My own title');

check('exactly one embed.experts job is queued, even after two seed runs',
  (await n(`select count(*) n from jobs where kind = 'embed.experts' and status = 'queued'`)) === 1);
check('every row the seed wrote is flagged is_demo',
  (await n(`select (select count(*) from programs where not is_demo) + (select count(*) from experts where not is_demo)
                 + (select count(*) from hackathon_library where not is_demo) + (select count(*) from teams where code is not null and not is_demo) n`)) === 0);

done();
