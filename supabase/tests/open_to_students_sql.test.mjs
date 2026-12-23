// The Open route (20261224100100_open_to_students.sql): a problem nobody fits becomes a student hackathon, only its owner can
// open it, students see the approved text and nothing else, and a stranger's program never writes into a company's Jira.
//   node open_to_students_sql.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(path.join(here, '..', 'migrations'));
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
await db.exec(fs.readFileSync(path.join(here, '..', 'migrations', '20261224100100_open_to_students.sql'), 'utf8'));   // twice is fine
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const as = async (role, uid) => { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [uid ?? '']); if (role) await db.exec(`set role ${role}`); };
const fails = async (q, p, re) => { try { await db.query(q, p); return false; } catch (e) { if (!re.test(e.message)) console.log('   ' + e.message); return re.test(e.message); } };
const jobs = async ev => { await as(null); return (await db.query(`select payload p from jobs where kind = 'jira.notify' and payload ->> 'event' = $1`, [ev])).rows.map(r => r.p); };
const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

const CH = await one(`select id, owner_id, org_id from challenges where code = 'CH001'`), owner = CH.owner_id;
const org = (await one(`select name from organisations where id = $1`, [CH.org_id])).name;
const student = (await one(`select r.user_id id from user_roles r where role = 'student' and not exists (select 1 from user_roles x where x.user_id = r.user_id and x.role <> 'student') and not exists (select 1 from org_members m where m.user_id = r.user_id) limit 1`)).id;
const rival = (await one(`select r.user_id id from user_roles r where role = 'client' and user_id <> $1 and not exists (select 1 from org_members m where m.user_id = r.user_id and m.org_id = $2) limit 1`, [owner, CH.org_id])).id;
await as(null);
const secret = 'The pump is made by Omega Pumps and the night guard sleeps.';
const ch = (await one(`insert into challenges (owner_id, org_id, title, problem_text, location_state, status) values ($1, $2, 'Cold room pump stops without warning', $3, 'Melaka', 'shortlisted') returning id`, [owner, CH.org_id, secret])).id;
await db.query(`insert into challenge_briefs (challenge_id, brief_summary, success_kpi) values ($1, $2, 'A warning one day before')`, [ch, `${org} keeps material in a cold room. The pump stopped three times this year.`]);
await as('authenticated', owner);
const con = (await one(`select jira_connect('Plant') r`)).r.id;
await db.query(`select jira_set_hook($1, 'https://api-private.atlassian.com/automation/webhooks/jira/a/1/2', 's')`, [con]);
await as(null);
await db.query(`insert into jira_links (challenge_id, connection_id, issue_key) values ($1, $2, 'KAN-16')`, [ch, con]);

// ---- the text students will read ----
await as('authenticated', owner);
const text = (await one(`select open_text($1) t`, [ch])).t;
check('the suggested text comes from the brief, without the company', /^Cold room pump stops without warning\. the company keeps material/.test(text) && /Goal: A warning one day before\.$/.test(text) && !text.includes(org.split(' ')[0]) && !text.includes('Omega'), text);
await as(null); await db.query(`update challenge_briefs set brief_summary = repeat('A sentence of words here. ', 40) where challenge_id = $1`, [ch]); await as('authenticated', owner);
const long = (await one(`select open_text($1) t`, [ch])).t;
check('a long brief is cut at the end of a sentence', long.length <= 500 && long.length > 440 && long.endsWith('.'), String(long.length));
for (const [who, uid] of [['a student', student], ['another company', rival]]) { await as('authenticated', uid);
  check(`${who} cannot read it`, await fails(`select open_text($1)`, [ch], /not found/));
  check(`${who} cannot open it`, await fails(`select open_to_students($1, $2)`, [ch, text], /Only a company|not found/)); }
await as('anon');
check('a visitor cannot either', await fails(`select open_to_students($1, $2)`, [ch, text], /permission denied/));

// ---- opening ----
await as('authenticated', owner);
check('too short a text is refused', await fails(`select open_to_students($1, 'Fix it')`, [ch], /40 to 500/));
const plan = (await one(`select open_to_students($1, $2) id`, [ch, text])).id;
check('pressing twice starts one design', (await one(`select open_to_students($1, $2) id`, [ch, text])).id === plan);
await as(null);
const job = await db.query(`select payload p from jobs where kind = 'program.design' and payload ->> 'plan_id' = $1`, [plan]);
check('one job for the Program Designer, and the private text is not in the plan', job.rows.length === 1 && (await one(`select brief b from ai_plans where id = $1`, [plan])).b === text && !JSON.stringify(job.rows).includes('Omega'));
await as('authenticated', owner);
const open = (extra = '', args = []) => fails(`select open_hackathon($1, $2, $3${extra})`, [plan, day(20), day(50), ...args], /plan is not ready/);
check('not before the plan is ready', await open());
await as(null);
await db.query(`update ai_plans set status = 'ready', draft = $2 where id = $1`, [plan, JSON.stringify({ plan: { program_name: 'Cold Room Watch', theme: 'Maintenance', description: 'Warn a day before.', tracks: ['Sensors'], skills: ['Python'], format: 'hybrid', min_team_size: 2, max_team_size: 4 }, milestones: [{ week: 1, title: 'Start', description: 'x' }] })]);
await as('authenticated', owner);
check('a date in the past is refused', await fails(`select open_hackathon($1, $2, $3)`, [plan, day(-2), day(50)], /in the past/));
check('entries cannot close before sign-ups', await fails(`select open_hackathon($1, $2, $3)`, [plan, day(20), day(10)], /after sign-ups/));
check('placeholders must be replaced', await fails(`select open_hackathon($1, $2, $3, null, null, 'Win [prize]!')`, [plan, day(20), day(50)], /square brackets/));
await as('authenticated', rival);
check('another company cannot publish it', await fails(`select open_hackathon($1, $2, $3)`, [plan, day(20), day(50)], /not found/));
await as('authenticated', owner);
const prog = (await one(`select open_hackathon($1, $2, $3, 5000, 'Cold Room Watch 2027') id`, [plan, day(20), day(50)])).id;
await as(null);
const g = await one(`select name, status, host_org, prize_pool_rm::int prize, challenge_id from programs where id = $1`, [prog]);
check('one press publishes it, without the company name', g.status === 'open' && g.name === 'Cold Room Watch 2027' && g.host_org === 'A company in Melaka' && g.prize === 5000 && g.challenge_id === ch, JSON.stringify(g));
const after = await one(`select program_id, selected_track, status from challenges where id = $1`, [ch]);
check('the problem is on the Open route', after.program_id === prog && after.selected_track === 'open' && after.status === 'shortlisted', JSON.stringify(after));
check('Jira hears it once', (await jobs('hackathon')).length === 1 && (await jobs('hackathon'))[0].program_id === prog);
await as('authenticated', owner);
check('it cannot be opened twice', await fails(`select open_to_students($1, $2)`, [ch, text], /already open/) && await fails(`select open_hackathon($1, $2, $3)`, [plan, day(20), day(50)], /already open/));

// ---- what a student sees ----
await as('authenticated', student);
check('a student sees the hackathon, not the problem behind it', !!(await one(`select 1 x from programs where id = $1`, [prog])) && !(await one(`select 1 x from challenges where id = $1`, [ch])) && !(await one(`select 1 x from challenge_briefs where challenge_id = $1`, [ch])));
const team = (await one(`select register_solo($1) id`, [prog])).id;
const sub = (await one(`insert into submissions (team_id, program_id, submitted_by, title) values ($1, $2, $3, 'Pump Ear') returning id`, [team, prog, student])).id;
check('a student cannot ask the jury', await fails(`select request_jury($1)`, [sub], /.+/));
await as('authenticated', owner);
await db.query(`select request_jury($1)`, [sub]);
await as('service_role');
await db.query(`insert into scores (submission_id, source, innovation, creativity, functionality, recommendation) values ($1, 'ai', 8, 7, 8, 'advance')`, [sub]);
await db.query(`insert into ai_jury_reviews (submission_id, judges, debate, verdict) values ($1, '[]', '[]', '{}')`, [sub]);
check('the verdict of the AI jury goes to Jira', (await jobs('judged')).length === 1 && (await jobs('final')).length === 0);
await as('authenticated', owner);
await db.query(`insert into scores (submission_id, judge_id, source, innovation, creativity, functionality, recommendation) values ($1, $2, 'human', 9, 8, 8, 'advance')`, [sub, owner]);
check("and so does the company's own decision", (await jobs('final')).length === 1);
await as('service_role');
const page = (await one(`select jira_shortlist($1) r`, [ch])).r;
check('the page behind the comment lists the entries with both scores', page.hackathon.name === 'Cold Room Watch 2027' && page.hackathon.teams === 1 && page.hackathon.entries[0].ai === 23 && page.hackathon.entries[0].final === 25, JSON.stringify(page.hackathon));

// ---- a stranger's program ----
await as('authenticated', rival);
const spy = (await one(`insert into programs (name, host_id, status, challenge_id) values ('Looks related', $1, 'open', $2) returning id`, [rival, ch])).id;
check("a stranger's program with our challenge id tells our Jira nothing", (await jobs('hackathon')).length === 1 && (await one(`select program_id p from challenges where id = $1`, [ch])).p === prog);
await as(null);
const t2 = (await one(`insert into teams (program_id, team_name) values ($1, 'x') returning id`, [spy])).id, s2 = (await one(`insert into submissions (team_id, program_id, title) values ($1, $2, 'x') returning id`, [t2, spy])).id;
await db.query(`insert into ai_jury_reviews (submission_id, judges, debate, verdict) values ($1, '[]', '[]', '{}')`, [s2]);
check('nor do its verdicts', (await jobs('judged')).length === 1);

// ---- with bids in, and an ordinary program ----
await as('authenticated', owner);
await as(null);
const kan = (await one(`insert into candidates (challenge_id, solver_type, expert_id, rank) select $1, 'expert', id, 1 from experts limit 1 returning id`, [CH.id])).id;
await db.query(`insert into proposals (challenge_id, candidate_id, approach, weeks, cost_rm, team, ip_terms) values ($1, $2, 'a', 4, 40000, 't', 'i')`, [CH.id, kan]);
await db.query(`update challenges set status = 'receiving' where id = $1`, [CH.id]);
await as('authenticated', owner);
check('with bids in, the company decides on them first', await fails(`select open_to_students($1, $2)`, [CH.id, text], /A bid is in/));
const p2 = (await one(`select request_program_design('A weekend hackathon about food waste') id`)).id;
await as(null); await db.query(`update ai_plans set status = 'ready', draft = '{"plan":{"program_name":"Plain"}}' where id = $1`, [p2]);
await as('authenticated', owner);
const plain = (await one(`select create_program_from_plan($1) id`, [p2])).id;
check('a program without a problem works as before', (await one(`select status s from programs where id = $1`, [plain])).s === 'draft' && await fails(`select open_hackathon($1, $2, $3)`, [p2, day(20), day(50)], /not found/));
done();
