// T2.4 (#26), Kai Li's part: offers table + make_offer floor check.
// "Done when": three expert agents negotiate; no offer under a floor; nothing binds without accept.
// Runs every migration + the demo seed in PGlite, then plays a negotiation on CH001 as agents (service role),
// the client (c01) and the experts' owners (s08, s02, s03). Run: node offers.test.mjs [migrations dir]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(process.argv[2] ?? path.join(here, '..', 'migrations'));
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const U = {};
for (const e of ['s01', 's02', 's03', 's08', 'c01']) U[e] = (await one(`select id from profiles where email = $1`, [e + '@demo.industrybridge.test'])).id;

// run one statement as a role: 'server' (agents, service role), 'anon', or a demo user
async function as(who, q, p = []) {
  const role = who === 'server' ? 'service_role' : who === 'anon' ? 'anon' : 'authenticated';
  await db.exec(`set role ${role}`);
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [U[who] ?? '']);
  try { return { rows: (await db.query(q, p)).rows, err: null }; }
  catch (e) { return { rows: [], err: e.message }; }
  finally { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
}
const r1 = async (who, q, p) => { const x = await as(who, q, p); return x.err ? { err: x.err } : Object.values(x.rows[0])[0]; };
const offer = (who, k, side, price, agent = null) =>
  r1(who, `select public.make_offer(p_candidate => $1, p_side => $2, p_price_rm => $3, p_agent => $4)`, [k, side, price, agent]);
const respond = (who, id, action) => r1(who, `select public.respond_offer($1, $2)`, [id, action]);

// ---------- demo setup: CH001 in selecting, three experts claimed by team members, each shortlisted ----------
const CH = (await one(`select id from challenges where code = 'CH001'`)).id;
await db.query(`update challenges set status = 'selecting' where id = $1`, [CH]);
const K = {};
for (const [code, who] of [['DX01', 's08'], ['DX02', 's02'], ['DX03', 's03']]) {
  const ex = (await one(`select id from experts where code = $1`, [code])).id;
  await db.query(`update experts set claimed_by = $1 where id = $2`, [U[who], ex]);
  K[who] = (await one(`insert into candidates (challenge_id, solver_type, expert_id, rank) values ($1, 'expert', $2, 1)
                       on conflict (challenge_id, expert_id) do update set rank = 1 returning id`, [CH, ex])).id;
}
const exOther = (await one(`select id from experts where code not in ('DX01','DX02','DX03') and claimed_by is null limit 1`)).id;
const kUnclaimed = (await one(`insert into candidates (challenge_id, solver_type, expert_id, rank) values ($1, 'expert', $2, 9)
                               on conflict (challenge_id, expert_id) do update set rank = 9 returning id`, [CH, exOther])).id;

// ---------- floors: only the owner sets and sees them ----------
check('anon cannot set a floor', !!(await r1('anon', `select public.set_my_floor(1000)`)).err);
check('a zero floor is refused', /above zero/.test((await r1('s08', `select public.set_my_floor(0)`)).err ?? ''));
for (const [who, f] of [['s08', 50000], ['s02', 45000], ['s03', 40000]]) await r1(who, `select public.set_my_floor($1)`, [f]);
check('the owner reads their own floor', (await as('s08', `select floor_rm from offer_floors`)).rows.map(r => +r.floor_rm).join() === '50000');
check('the client cannot read any floor', (await as('c01', `select * from offer_floors`)).rows.length === 0);
check('anon cannot read floors', !!(await as('anon', `select * from offer_floors`)).err || (await as('anon', `select * from offer_floors`)).rows.length === 0);
check('nobody writes offer_floors directly', !!(await as('s08', `update offer_floors set floor_rm = 1`)).err);

// ---------- three expert agents offer ----------
check('a client counter before any solver offer is refused', /not made an offer/.test((await offer('server', K.s08, 'client', 60000, 'procurement')).err ?? ''));
const o1 = await offer('server', K.s08, 'solver', 62000, 'agent-s08');
const o2 = await offer('server', K.s02, 'solver', 55000, 'agent-s02');
const o3 = await offer('server', K.s03, 'solver', 48000, 'agent-s03');
check('three expert agents make opening offers (round 1, open)', [o1, o2, o3].every(o => o.ok && o.round === 1 && o.status === 'open'));
const low = await offer('server', K.s03, 'solver', 39000, 'agent-s03');
check('an agent offer under its owner floor is refused', low.ok === false && low.status === 'refused' && low.reason === 'below_floor');
check('the refusal never carries the floor', !JSON.stringify(low).includes('40000'));
check('the refused offer did not replace the live one',
  (await one(`select status from offers where id = $1`, [o3.offer_id])).status === 'open');
check('an unclaimed profile cannot get an agent offer', /not claimed/.test((await offer('server', kUnclaimed, 'solver', 60000)).err ?? ''));

// ---------- people may only use their own side ----------
check('anon cannot offer', !!(await offer('anon', K.s08, 'solver', 70000)).err);
check('an expert cannot offer in another expert thread', /Only the invited solver/.test((await offer('s02', K.s08, 'solver', 70000)).err ?? ''));
check('an expert cannot counter as the client', /Only the client/.test((await offer('s08', K.s08, 'client', 1000)).err ?? ''));
check('a person cannot insert into offers directly',
  !!(await as('c01', `insert into offers (challenge_id, candidate_id, round, side, price_rm) values ($1, $2, 1, 'client', 1)`, [CH, K.s08])).err);

// ---------- procurement agent counters; the demo moment ----------
const c1 = await offer('server', K.s08, 'client', 45000, 'procurement');
check('a counter under the solver floor is refused for them (demo moment)', c1.ok === false && c1.reason === 'below_floor');
const c2 = await offer('server', K.s08, 'client', 55000, 'procurement');
check('a counter at or above the floor goes through as round 1', c2.ok && c2.round === 1 && c2.status === 'open');
check('the counter moves the challenge to negotiating', (await one(`select status from challenges where id = $1`, [CH])).status === 'negotiating');
check('the countered offer is marked countered', (await one(`select status from offers where id = $1`, [o1.offer_id])).status === 'countered');
const a2 = await offer('server', K.s08, 'solver', 58000, 'agent-s08');
check('the expert agent answers in round 2', a2.ok && a2.round === 2);
const c3 = await offer('server', K.s08, 'client', 56000, 'procurement');
const a3 = await offer('server', K.s08, 'solver', 57000, 'agent-s08');
const c4 = await offer('server', K.s08, 'client', 56500, 'procurement');
check('counters 2 and 3 go through, answer is round 3', c3.ok && a3.ok && a3.round === 3 && c4.ok && c4.round === 3);
check('a fourth counter is refused (3 rounds max)', /at most 3/.test((await offer('server', K.s08, 'client', 56800, 'procurement')).err ?? ''));

// ---------- what each side sees ----------
const seenByClient = (await as('c01', `select side, status, price_rm from offers where candidate_id = $1`, [K.s03])).rows;
check('the client does not see the expert agent refused low offer', !seenByClient.some(r => r.status === 'refused'));
check('the expert sees their own refused offer', (await as('s03', `select 1 from offers where candidate_id = $1 and status = 'refused'`, [K.s03])).rows.length === 1);
check('an expert cannot see another expert thread', (await as('s02', `select 1 from offers where candidate_id = $1`, [K.s08])).rows.length === 0);
check('anon sees no offers', (await as('anon', `select 1 from offers`)).rows.length === 0 || !!(await as('anon', `select 1 from offers`)).err);
const mcp = await r1('c01', `select public.mcp_get_offers('CH001')`);
check('MCP get_offers lists the new offers for the client', Array.isArray(mcp) && mcp.filter(x => x.source === 'offer').length >= 8);
check('MCP get_offers never shows a floor', !JSON.stringify(mcp).includes('floor_rm') && !JSON.stringify(mcp).includes('50000'));

// ---------- nothing binds without a human accept ----------
check('an agent cannot accept', /Only a person/.test((await respond('server', c4.offer_id, 'accept')).err ?? ''));
check('the client cannot accept its own counter', /own offer/.test((await respond('c01', c4.offer_id, 'accept')).err ?? ''));
check('another expert cannot accept', /not yours/.test((await respond('s02', c4.offer_id, 'accept')).err ?? ''));
check('still nothing accepted', (await one(`select count(*)::int n from offers where status = 'accepted'`)).n === 0);
const acc = await respond('s08', c4.offer_id, 'accept');
check('the expert (a person) accepts the counter', acc.ok && acc.status === 'accepted');
check('the accept records who and when', !!(await one(`select decided_by, decided_at from offers where id = $1 and decided_by = $2`, [c4.offer_id, U.s08])));
check('no more offers after an accept in that thread', /already accepted/.test((await offer('server', K.s08, 'solver', 60000)).err ?? ''));
check('an accepted offer cannot be answered again', /no longer open/.test((await respond('s08', c4.offer_id, 'decline')).err ?? ''));

// ---------- the accepted price is the bid ----------
const bidOf = k => one(`select cost_rm, status, approach from proposals where candidate_id = $1`, [k]);
const b8 = await bidOf(K.s08);
check('the accepted price is the bid price, without bidding again', +b8.cost_rm === 56500 && b8.status === 'submitted' && !!b8.approach);
check('the invitation counts as answered', (await one(`select response from invitations where candidate_id = $1`, [K.s08])).response === 'interested');

// ---------- decline and withdraw ----------
check('an agent may decline the other side offer', (await respond('server', o2.offer_id, 'decline')).status === 'declined');
check('the expert cannot withdraw the client offer', /only withdraw your own/.test((await respond('s03', (await offer('server', K.s03, 'client', 41000, 'procurement')).offer_id, 'withdraw')).err ?? ''));
check('the expert withdraws their own offer', (await respond('s03', (await offer('s03', K.s03, 'solver', 47000)).offer_id, 'withdraw')).status === 'withdrawn');

// ---------- an earlier bid takes the agreed price; a declined invitation ends its talk ----------
await db.query(`insert into proposals (challenge_id, candidate_id, approach, cost_rm, weeks, team, ip_terms) values ($1, $2, 'Our plan', 52000, 9, 'Two', 'Ours')
  on conflict (candidate_id) do update set approach = 'Our plan', cost_rm = 52000, weeks = 9, status = 'submitted'`, [CH, K.s03]);
const o9 = await offer('s03', K.s03, 'solver', 47500);
check('the client accepts', (await respond('c01', o9.offer_id, 'accept')).status === 'accepted');
const b3 = await one(`select cost_rm, weeks, approach from proposals where candidate_id = $1`, [K.s03]);
check('the bid keeps its plan and takes the agreed price', +b3.cost_rm === 47500 && b3.weeks === 9 && b3.approach === 'Our plan');
const o10 = await offer('s02', K.s02, 'solver', 51000);
await db.query(`select public.bridge_respond($1, 'declined', 'No time')`, [K.s02]);
check('a declined invitation leaves no offer to accept', (await one(`select status from offers where id = $1`, [o10.offer_id])).status === 'withdrawn');

// ---------- closed challenges take no offers; set_my_floor(null) clears ----------
await db.query(`update challenges set status = 'closed' where id = $1`, [CH]);
check('a closed challenge takes no offers', /not open for offers/.test((await offer('server', K.s02, 'solver', 50000)).err ?? ''));
await r1('s02', `select public.set_my_floor(null)`);
check('set_my_floor(null) clears the floor', (await as('s02', `select 1 from offer_floors`)).rows.length === 0);

done();
