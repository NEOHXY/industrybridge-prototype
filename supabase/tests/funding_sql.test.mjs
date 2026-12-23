// The funding step (20261224600000_funding.sql): only the company sees its answers and drafts, one draft at a time, daily
// limits, only bids of the own problem, and a comment for a linked Jira work item.
//   node funding_sql.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';
import { cleanFacts, DRAFTS, SALES, SECTORS, STAGES } from '../functions/_shared/funding.js';

const here = path.dirname(fileURLToPath(import.meta.url)), file = path.join(here, '..', 'migrations', '20261224600000_funding.sql');
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(path.join(here, '..', 'migrations'));
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
await db.exec(fs.readFileSync(file, 'utf8'));   // twice is fine
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const as = async (role, uid) => { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [uid ?? '']); if (role) await db.exec(`set role ${role}`); };
const fails = async (q, p, re) => { try { await db.query(q, p); return false; } catch (e) { if (!re.test(e.message)) console.log('   ' + e.message); return re.test(e.message); } };

const CH = await one(`select id, owner_id, org_id from challenges where code = 'CH001'`), owner = CH.owner_id;
const rival = (await one(`select r.user_id id from user_roles r where role = 'client' and user_id <> $1 and not exists (select 1 from org_members m where m.user_id = r.user_id and m.org_id = $2) limit 1`, [owner, CH.org_id])).id;
const solver = '00000000-0000-4000-8000-00000000dd01';
await db.query(`insert into auth.users (id, email) values ($1, 'solver@demo.industrybridge.test')`, [solver]);
await db.query(`update experts set claimed_by = $1 where code = 'DX01'`, [solver]);
const mk = async (title, status) => { const ch = (await one(`insert into challenges (owner_id, org_id, title, problem_text, status) values ($1, $2, $3, 'The pump stops at night and nobody hears it.', $4) returning id`, [owner, CH.org_id, title, status])).id;
  await db.query(`insert into challenge_briefs (challenge_id, brief_summary) values ($1, 'A pump stops.')`, [ch]);
  const k = (await one(`insert into candidates (code, challenge_id, solver_type, expert_id) select $2, $1, 'expert', id from experts where code = 'DX01' returning id`, [ch, title])).id;
  await db.query(`insert into invitations (candidate_id, selected, sent_at) values ($1, true, now())`, [k]);
  const p = (await one(`insert into proposals (challenge_id, candidate_id, approach, weeks, cost_rm) values ($1, $2, 'Listen to the pump', 12, 30000) returning id`, [ch, k])).id;
  return { ch, p }; };
const A = await mk('Pump one', 'receiving'), B = await mk('Pump two', 'receiving');
const FACTS = { sector: 'manufacturing', sales: 's6', stage: 'trial', staff: 180, years: 12, malaysian: true, product: true, evil: 'x' };
const save = (ch, f) => db.query(`select save_funding_facts($1, $2) f`, [ch, JSON.stringify(f)]);
const ask = (ch, scheme, p) => db.query(`select request_funding_draft($1, $2, $3) id`, [ch, scheme, p]);

// ---- the form ----
await as('authenticated', owner);
check('a draft needs the answers first', await fails(`select request_funding_draft($1, 'pprn', $2)`, [A.ch, A.p], /Answer the questions/));
const kept = (await save(A.ch, FACTS)).rows[0].f;
check('the answers are kept, unknown ones are dropped', kept.staff === 180 && kept.malaysian === true && kept.big_group === false && kept.kwh === null && !('evil' in kept));
check('the page and the database agree on the answers', JSON.stringify(cleanFacts(kept)) === JSON.stringify(cleanFacts(FACTS)));
await save(A.ch, { ...FACTS, staff: '200', kwh: 120000 });
check('saving again replaces them', (await one(`select facts from funding_facts where challenge_id = $1`, [A.ch])).facts.staff === 200);
for (const [what, f, re] of [['sector', { sector: 'x' }, /what your company does/], ['sales', { sales: 's9' }, /yearly sales/], ['stage', { stage: '' }, /how far/], ['people', { staff: '-1' }, /whole numbers/], ['years', { years: null }, /whole numbers/], ['electricity', { kwh: 'a lot' }, /kWh/]])
  check(`a wrong answer is refused: ${what}`, await fails(`select save_funding_facts($1, $2)`, [A.ch, JSON.stringify({ ...FACTS, ...f })], re));
let all = true; for (const s of SALES) for (const t of STAGES) for (const x of SECTORS) all = all && !!(await save(A.ch, { ...FACTS, sales: s.id, stage: t.id, sector: x.id })).rows[0];
check('every answer the page offers is accepted', all);
check('nobody writes into the tables directly', await fails(`insert into funding_facts (challenge_id, facts) values ($1, '{}')`, [B.ch], /permission denied/) && await fails(`update funding_drafts set status = 'ready'`, [], /permission denied/));

// ---- who sees it ----
for (const [who, uid] of [['another company', rival], ['the solver who made the bid', solver]]) {
  await as('authenticated', uid);
  check(`${who} cannot read the answers`, (await db.query(`select * from funding_facts`)).rows.length === 0);
  check(`${who} cannot save or ask`, await fails(`select save_funding_facts($1, $2)`, [A.ch, JSON.stringify(FACTS)], /not found/) && await fails(`select request_funding_draft($1, 'pprn', $2)`, [A.ch, A.p], /not found/));
}
await as('anon');
check('a visitor can do nothing', await fails(`select * from funding_facts`, [], /permission denied/) && await fails(`select * from funding_drafts`, [], /permission denied/) && await fails(`select save_funding_facts($1, '{}')`, [A.ch], /permission denied/));

// ---- the draft ----
await as('authenticated', owner);
check('an unknown scheme is refused', await fails(`select request_funding_draft($1, 'dtd', $2)`, [A.ch, A.p], /no draft for this scheme/));
check('a bid of another problem is refused', await fails(`select request_funding_draft($1, 'pprn', $2)`, [A.ch, B.p], /Pick a bid/) && await fails(`select request_funding_draft($1, 'pprn', null)`, [A.ch], /Pick a bid/));
const id = (await ask(A.ch, 'pprn', A.p)).rows[0].id;
check('pressed twice is one draft', (await ask(A.ch, 'crest', A.p)).rows[0].id === id);
check('the owner sees it being written', (await one(`select status from funding_drafts where id = $1`, [id])).status === 'writing');
await as(null);
check('one job is queued for the writer', (await db.query(`select payload from jobs where kind = 'funding.draft'`)).rows.length === 1 && (await one(`select payload p from jobs where kind = 'funding.draft'`)).p.draft_id === id);
await as('authenticated', rival); check('another company cannot read the draft', (await db.query(`select * from funding_drafts`)).rows.length === 0);
await as(null); await db.query(`update funding_drafts set status = 'ready', draft = '{"title":"x"}' where id = $1`, [id]);
check('a problem without a work item tells Jira nothing', (await db.query(`select 1 from jobs where payload ->> 'event' = 'funding'`)).rows.length === 0);

// ---- Jira ----
await as('authenticated', owner);
const con = (await one(`select jira_connect('Plant') r`)).r.id;
await as(null); await db.query(`insert into jira_links (challenge_id, connection_id, issue_key) values ($1, $2, 'KAN-9')`, [A.ch, con]);
await as('authenticated', owner); const id2 = (await ask(A.ch, 'crest', A.p)).rows[0].id;
await as(null); await db.query(`update funding_drafts set status = 'ready', draft = '{"title":"y"}' where id = $1`, [id2]); await db.query(`update funding_drafts set draft = '{"title":"z"}' where id = $1`, [id2]);
const told = (await db.query(`select payload p from jobs where kind = 'jira.notify' and payload ->> 'event' = 'funding'`)).rows;
check('a ready draft is told to the work item, once', told.length === 1 && told[0].p.draft_id === id2 && told[0].p.ref === 'funding:' + id2);

// ---- limits ----
for (const s of DRAFTS) { await as('authenticated', owner); const x = (await ask(A.ch, s, A.p)).rows[0].id; await as(null); await db.query(`update funding_drafts set status = 'failed' where id = $1`, [x]); }
await as('authenticated', owner);
check('every scheme with a draft is accepted, and the seventh draft of a day is refused', await fails(`select request_funding_draft($1, 'pprn', $2)`, [A.ch, A.p], /Six drafts/));
await save(B.ch, FACTS);
await as(null); await db.query(`insert into funding_drafts (challenge_id, proposal_id, scheme, status, created_at) values ($1, $2, 'pprn', 'writing', now() - interval '1 hour')`, [B.ch, B.p]);
await as('authenticated', owner); const late = (await ask(B.ch, 'pprn', B.p)).rows[0].id;
check('a draft whose job was lost does not block the next one', (await db.query(`select id, status from funding_drafts where challenge_id = $1 order by created_at desc`, [B.ch])).rows.map(r => r.status).join() === 'writing,failed' && !!late);
await as(null); await db.query(`update funding_drafts set status = 'failed'`); await db.query(`insert into funding_drafts (challenge_id, proposal_id, scheme, status) select $1, $2, 'pprn', 'failed' from generate_series(1, 30)`, [A.ch, A.p]);
await as('authenticated', owner); check('30 a day for everybody', await fails(`select request_funding_draft($1, 'pprn', $2)`, [B.ch, B.p], /free AI of today/));
await as(null); await db.query(`delete from funding_drafts`); await db.query(`update challenges set status = 'shortlisted' where id = $1`, [B.ch]);
await as('authenticated', owner); check('no draft before a bid is in', await fails(`select request_funding_draft($1, 'pprn', $2)`, [B.ch, B.p], /not possible while the challenge is shortlisted/));
await as(null); await db.query(`update challenges set status = 'engaged', selected_proposal_id = $2 where id = $1`, [B.ch, B.p]);
await as('authenticated', owner); check('after the choice, a draft for the selected solver', !!(await ask(B.ch, 'pprn', B.p)).rows[0].id);
await as(null); await db.query(`delete from challenges where id = $1`, [B.ch]);
check('deleting the problem deletes the answers and drafts', (await one(`select (select count(*) from funding_facts where challenge_id = $1) + (select count(*) from funding_drafts where challenge_id = $1) n`, [B.ch])).n == 0);
done();
