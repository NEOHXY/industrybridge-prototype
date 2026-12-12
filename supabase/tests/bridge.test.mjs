// T2.2 test: "every bid-room action works". Fresh database + the demo seed, CH001 opened for bids with the four
// fictional solvers (DX01, DX02 experts; DP01, DP02 partners), then every bridge_* function is called the way the
// `bridge` Edge Function calls it (service role), through a full sealed-bid round to a selected winner.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(path.join(here, '..', 'migrations'));
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];

// ---- open CH001 for bids, as the agents would have left it (brief, market range, shortlist, invites sent) ----
const CH = (await one(`select id from challenges where code = 'CH001'`)).id;
await db.query(`update challenges set status = 'invited', market_low = 40000, market_high = 80000, bid_deadline = current_date + 30 where id = $1`, [CH]);
await db.query(`insert into challenge_briefs (challenge_id, brief_summary, domain) values ($1, 'Cut AOI false calls on solder joints', 'Electronics manufacturing')`, [CH]);
const cand = {};
for (const [code, type, rank, score] of [['DX01', 'expert', 1, 86], ['DX02', 'expert', 2, 74], ['DP01', 'partner', 1, 81], ['DP02', 'partner', 2, 69]]) {
  const col = type === 'expert' ? 'expert_id' : 'partner_id', tbl = type === 'expert' ? 'experts' : 'partners';
  cand[code] = (await one(`insert into candidates (challenge_id, solver_type, ${col}, rank, score, evidence)
    select $1, $2, id, $3, $4, 'demo evidence' from ${tbl} where code = $5 returning id`, [CH, type, rank, score, code])).id;
  await db.query(`insert into invitations (candidate_id, selected, email_to, sent_at) values ($1, true, $2, now())`, [cand[code], `${code.toLowerCase()}@demo.industrybridge.test`]);
}

await db.exec(`set role service_role`);
const call = async (fn, ...args) => {
  const ph = args.map((_, i) => `$${i + 1}`).join(', ');
  return (await one(`select public.${fn}(${ph}) as r`, args)).r;
};
const fails = async (fn, args, re) => {
  try { await call(fn, ...args); return false; } catch (e) { return re.test(e.message) ? e.message : false; }
};
const bid = (approach, weeks, cost, extra = {}) => JSON.stringify({ approach, weeks, cost_rm: cost, team: '1 expert, 2 FYP students',
  ip_terms: 'Factory owns the model', payment_terms: 'By milestone', support_months: 3,
  students: [{ name: 'Aina', role: 'FYP' }], ...extra });

// ---- who may call: only the service role ----
await db.exec(`reset role`);
for (const role of ['anon', 'authenticated']) {
  await db.exec(`set role ${role}`);
  let denied = false;
  try { await db.query(`select public.bridge_solver_view($1)`, [cand.DX01]); } catch (e) { denied = /permission denied/.test(e.message); }
  check(`${role} cannot call the bridge functions directly`, denied);
  await db.exec(`reset role`);
}
await db.exec(`set role service_role`);

// ---- solver opens the sealed Bid Room ----
let v = await call('bridge_solver_view', cand.DX01);
check('solver view: invited, no bid yet, company hidden ("A company in Melaka")',
  v.state === 'invited' && v.proposal === null && v.challenge.owner === 'A company in Melaka' && !JSON.stringify(v).includes('Kenanga'));
check('a made-up link is refused', !!(await fails('bridge_solver_view', ['00000000-0000-0000-0000-000000000000'], /not valid/)));

// ---- respond ----
let r = await call('bridge_respond', cand.DX02, 'Declined', 'Fully booked until June');
check('DX02 declines with a reason', r.response === 'declined'
  && (await one(`select decline_reason from invitations where candidate_id = $1`, [cand.DX02])).decline_reason === 'Fully booked until June');

// ---- submit bids ----
check('an incomplete bid is refused', !!(await fails('bridge_submit_bid', [cand.DX01, JSON.stringify({ approach: 'x' })], /fill in approach/)));
r = await call('bridge_submit_bid', cand.DX01, bid('16-week research project', 16, 48000));
check('DX01 bids RM48,000: within market, round 1', r.vs_market === 'within' && r.bid_round === 1);
check('the first bid moves CH001 from invited to receiving', (await one(`select status from challenges where id = $1`, [CH])).status === 'receiving');
r = await call('bridge_submit_bid', cand.DP01, bid('Edge AOI filter, on-premise', 10, 70000));
r = await call('bridge_submit_bid', cand.DP02, bid('Cloud AOI review service', 8, 95000));
check('DP02 bids RM95,000: above market', r.vs_market === 'above');
r = await call('bridge_submit_bid', cand.DX01, bid('16-week research project, pilot in week 10', 16, 46000));
check('DX01 revises: round 2, still one bid', r.bid_round === 2
  && (await one(`select count(*)::int n from proposals where candidate_id = $1`, [cand.DX01])).n === 1);
check('students are stored as "name (role)"', (await one(`select students from proposals where candidate_id = $1`, [cand.DX01])).students === 'Aina (FYP)');

// ---- sealed: a solver never sees another solver's price ----
v = await call('bridge_solver_view', cand.DX01);
check('sealed: DX01 sees its own RM46,000 and nothing about DP01 / DP02',
  Number(v.proposal.cost_rm) === 46000 && !JSON.stringify(v).match(/70000|95000|Edge AOI|Cloud AOI/));

// ---- questions ----
r = await call('bridge_ask', cand.DX01, 'Can we get 500 images before the kickoff?');
const Q = r.qna_id;
check('an empty question is refused', !!(await fails('bridge_ask', [cand.DX01, '  '], /type a question/)));
await call('bridge_client_answer', CH, Q, 'Yes, 500 labelled images in week 1.', null);
v = await call('bridge_solver_view', cand.DX01);
check('the client answers; the asking solver sees the answer', v.qna.length === 1 && v.qna[0].answer.startsWith('Yes'));
check('other solvers do not see that question', (await call('bridge_solver_view', cand.DP01)).qna.length === 0);

// ---- client view ----
let cv = await call('bridge_client_view', CH);
check('client sees all 3 bids with prices and match scores, and the company name',
  cv.bids.length === 3 && cv.bids.every(b => b.cost_rm && b.match) && cv.challenge.owner_org.includes('Kenanga'));

// ---- counter-offers ----
const P = code => cv.bids.find(b => b.cand_id === cand[code]).proposal_id;
r = await call('bridge_client_counter', CH, P('DP01'), 62000, '10 weeks, by milestone', 'Can you start in January?');
check('client counters DP01 at RM62,000; CH001 → negotiating; notify has the solver email',
  r.notify.email_to === 'dp01@demo.industrybridge.test' && (await one(`select status from challenges where id = $1`, [CH])).status === 'negotiating');
check('an empty counter is refused', !!(await fails('bridge_client_counter', [CH, P('DX01'), 0, '', ''], /price, terms or a note/)));
v = await call('bridge_solver_view', cand.DP01);
check('DP01 sees the open counter', v.counterOpen === true && Number(v.proposal.counter_price) === 62000);
await call('bridge_respond_counter', cand.DP01, 'Accept', null);
v = await call('bridge_solver_view', cand.DP01);
check('DP01 accepts: price becomes RM62,000, within market, counter closed',
  Number(v.proposal.cost_rm) === 62000 && v.proposal.vs_market === 'within' && v.counterOpen === false && v.proposal.counter_status === 'accepted');
check('answering a counter that is not open is refused', !!(await fails('bridge_respond_counter', [cand.DP01, 'Accept', null], /no open counter/)));

await call('bridge_client_counter', CH, P('DX01'), 44000, null, null);
r = await call('bridge_respond_counter', cand.DX01, 'Revise', bid('Same plan, fewer site visits', 16, 45000));
v = await call('bridge_solver_view', cand.DX01);
check('DX01 answers the counter with a revised bid: round 3, counter marked revised',
  v.proposal.bid_round === 3 && v.proposal.counter_status === 'revised' && Number(v.proposal.cost_rm) === 45000);

await call('bridge_client_counter', CH, P('DP02'), 60000, null, 'Must stay on-premise');
await call('bridge_respond_counter', cand.DP02, 'Withdraw', null);
check('DP02 withdraws', (await call('bridge_solver_view', cand.DP02)).decision === 'withdrawn');
check('the client cannot counter a withdrawn bid', !!(await fails('bridge_client_counter', [CH, P('DP02'), 50000, null, null], /withdrawn/)));

// ---- live view (no prices) ----
let lv = await call('bridge_live', CH);
check('live view: 4 candidates, 2 live bids, and no prices anywhere',
  lv.cands.length === 4 && Number(lv.bids.count) === 2 && !JSON.stringify(lv).match(/cost_rm|45000|62000/));

// ---- select the winner ----
r = await call('bridge_client_accept', CH, P('DP01'));
const ch = await one(`select status, selected_proposal_id from challenges where id = $1`, [CH]);
const st = Object.fromEntries((await db.query(`select candidate_id, status from proposals where challenge_id = $1`, [CH])).rows.map(x => [x.candidate_id, x.status]));
check('select DP01: DP01 selected, DX01 not selected, DP02 stays withdrawn, CH001 engaged',
  st[cand.DP01] === 'selected' && st[cand.DX01] === 'not_selected' && st[cand.DP02] === 'withdrawn'
  && ch.status === 'engaged' && ch.selected_proposal_id === P('DP01'));
check('an engagement row and a project.start job for the Project Planner',
  !!(await one(`select 1 from engagements where proposal_id = $1 and agreement_type = 'Service agreement'`, [P('DP01')]))
  && !!(await one(`select 1 from jobs where kind = 'project.start' and payload ->> 'proposal_id' = $1`, [P('DP01')])));
check('notify lists the winner and the one not selected', r.notify.winner.solver_name.includes('Lensa') && r.notify.others.length === 1);
check('after the decision: no new bids', !!(await fails('bridge_submit_bid', [cand.DX01, bid('late', 4, 1000)], /already decided/)));
check('after the decision: no second selection', !!(await fails('bridge_client_accept', [CH, P('DX01')], /already decided/)));
v = await call('bridge_solver_view', cand.DX01);
check('DX01 sees "not_selected"; DP01 sees "selected" with its engagement',
  v.decision === 'not_selected' && (await call('bridge_solver_view', cand.DP01)).milestones?.status === 'active');
lv = await call('bridge_live', CH);
check('live view shows the winner', lv.selected?.solver_name?.includes('Lensa'));

// ---- opt-out and undo ----
r = await call('bridge_optout', cand.DX02, 'Topic', 'Not my field');
check('DX02 opts out of this topic', r.scope === 'topic' && r.topic === 'Electronics manufacturing'
  && (await call('bridge_solver_view', cand.DX02)).optedOut === true);
await call('bridge_undo_optout', cand.DX02, r.optout_id);
check('undo the opt-out', (await call('bridge_solver_view', cand.DX02)).optedOut === false);
check('undo twice is refused', !!(await fails('bridge_undo_optout', [cand.DX02, r.optout_id], /Nothing to undo/)));
check('another solver cannot undo someone else\'s opt-out', await (async () => {
  const o = await call('bridge_optout', cand.DX02, 'All', null);
  const refused = !!(await fails('bridge_undo_optout', [cand.DX01, o.optout_id], /Nothing to undo/));
  await call('bridge_undo_optout', cand.DX02, o.optout_id);
  return refused;
})());

// ---- deadline ----
await db.exec(`reset role`);
const CH2 = (await one(`insert into challenges (code, title, problem_text, status, bid_deadline) values ('CH-T', 'Old one', 'x', 'invited', current_date - 1) returning id`)).id;
const K2 = (await one(`insert into candidates (challenge_id, solver_type, expert_id) select $1, 'expert', id from experts where code = 'DX01' returning id`, [CH2])).id;
await db.exec(`set role service_role`);
check('bids after the deadline are refused', !!(await fails('bridge_submit_bid', [K2, bid('late', 4, 1000)], /deadline has passed/)));
check('solver view says the deadline passed', (await call('bridge_solver_view', K2)).deadlinePassed === true);

// ---- link targets (for signed links) ----
check('link targets: the 4 CH001 solvers', (await call('bridge_link_targets', CH)).length === 4);

await db.exec(`reset role`);
done();
