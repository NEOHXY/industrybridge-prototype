// A company asks a shortlisted solver by phone, and the watched runs behind it (20261223400200, 20261223400300).
// Runs every migration + the demo seed in PGlite. Run: node ask_by_phone_sql.test.mjs [migrations dir]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), dir = process.argv[2] ?? path.join(here, '..', 'migrations');
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(dir);
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
for (const f of ['20261223400200_watch_runs.sql', '20261223400300_ask_by_phone.sql']) await db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));   // safe to run again
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const val = async (q, p = []) => Object.values(await one(q, p))[0];
const U = {};
for (const e of ['s02', 's08', 'c01', 'c02']) U[e] = (await one(`select id from profiles where email = $1`, [e + '@demo.industrybridge.test']))?.id;
async function as(who, q, p = []) {
  await db.exec(`set role ${who === 'anon' ? 'anon' : 'authenticated'}`);
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [U[who] ?? '']);
  try { return { rows: (await db.query(q, p)).rows, err: '' }; }
  catch (e) { return { rows: [], err: e.message }; }
  finally { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
}
const r1 = async (who, q, p) => { const x = await as(who, q, p); return x.err ? { err: x.err } : Object.values(x.rows[0])[0]; };

const CH = await one(`select id, owner_id, status from challenges where code = 'CH001'`);
await db.query(`update challenges set status = 'negotiating', selected_proposal_id = null where id = $1`, [CH.id]);
const DX = await one(`select id, name from experts where code = 'DX01'`);
await db.query(`update experts set claimed_by = $1 where id = $2`, [U.s08, DX.id]);
await db.query(`insert into candidates (challenge_id, solver_type, expert_id, rank, is_demo) values ($1, 'expert', $2, 9, true) on conflict do nothing`, [CH.id, DX.id]);
const K = { ...await one(`select id from candidates where challenge_id = $1 and expert_id = $2`, [CH.id, DX.id]), name: DX.name };
await db.query(`delete from invitations where candidate_id = $1 and response = 'declined'`, [K.id]);

// ---------- "You may call me" ----------
check('no number yet', (await r1('s08', `select my_phone()`)).set === false);
check('anon cannot save a number', /permission denied/.test((await as('anon', `select set_my_phone('+60123456789', true)`)).err));
check('without the tick nothing is saved', /Tick the box/.test((await r1('s08', `select set_my_phone('+60123456789', false)`)).err));
check('somebody who is no solver cannot be called', /Only experts/.test((await r1('s02', `select set_my_phone('+60123456789', true)`)).err));
check('a number needs its country code', /country code/.test((await r1('s08', `select set_my_phone('12345', true)`)).err));
const mine = await r1('s08', `select set_my_phone('012-345 6789', true, 0, 24)`);
check('a Malaysian number is understood, and only its end is shown', mine.set && mine.ends === '789' && !JSON.stringify(mine).includes('3456'));
check('it waits for a code of six digits without a zero', mine.confirmed === false && /^[1-9]{6}$/.test(mine.code));
for (const who of ['anon', 's08', 'c01']) check(`${who} cannot read the numbers`, /permission denied/.test((await as(who, `select * from phone_lines`)).err));
check('nobody but the server can confirm a number', /permission denied/.test((await as('s08', `select phone_confirm('+60123456789', '${mine.code}')`)).err));
await db.query(`insert into app_settings (key, value) values ('phone_line', '+15550001111') on conflict (key) do update set value = excluded.value`);
check('everybody can see the number to dial', (await r1('anon', `select phone_line()`)) === '+15550001111');
check('a company does not see a solver whose number is not confirmed', (await r1('c01', `select who_takes_calls($1)`, [CH.id])).length === 0);
check('and cannot have it called', /does not take calls/.test((await r1('c01', `select ask_by_phone($1)`, [K.id])).err));
check('a wrong code does not confirm', (await val(`select phone_confirm('+60123456789', '000000')`)) === false);
check('the right code from another phone does not confirm', (await val(`select phone_confirm('+60199999999', $1)`, [mine.code])) === false);
check('the right code from this phone confirms, once', (await val(`select phone_confirm('+60123456789', $1)`, [mine.code])) === true && (await val(`select phone_confirm('+60123456789', $1)`, [mine.code])) === false);
const kept = await r1('s08', `select set_my_phone('', true, 8, 24)`);
check('changing the hours keeps the confirmed number', kept.confirmed && kept.from === 8 && kept.code === null);
await r1('s08', `select set_my_phone('', true, 0, 24)`);

// ---------- the company asks ----------
const list = await r1('c01', `select who_takes_calls($1)`, [CH.id]);
check('the company sees who takes calls, without a number', list.length === 1 && list[0].candidate_id === K.id && list[0].now === true && !JSON.stringify(list).includes('6789'));
check('another company sees nothing', (await r1('c02' in U && U.c02 ? 'c02' : 's02', `select who_takes_calls($1)`, [CH.id])).length === 0);
check('another person cannot ask', /not on your shortlist/.test((await r1('s08', `select ask_by_phone($1)`, [K.id])).err));
await db.query(`update phone_lines set from_hour = h, to_hour = h + 1 from (select ((extract(hour from now() at time zone 'Asia/Kuala_Lumpur')::int + 12) % 24) h) x`);
check('outside the hours it is refused, with the hours', /takes calls from/.test((await r1('c01', `select ask_by_phone($1)`, [K.id])).err));
await db.query(`update phone_lines set from_hour = 0, to_hour = 24`);
await db.query(`update phone_lines set paused = true`);
check('a pause is kept', /does not take calls/.test((await r1('c01', `select ask_by_phone($1)`, [K.id])).err));
await db.query(`update phone_lines set paused = false`);
const ask = await r1('c01', `select ask_by_phone($1)`, [K.id]);
check('the company gets a run to watch', ask.ask && ask.run && ask.token.length === 32);
check('a second call at the same time is refused', /on a call right now/.test((await r1('c01', `select ask_by_phone($1)`, [K.id])).err));
const f = await val(`select phone_ask_facts($1)`, [ask.ask]);
check('the server knows whom to call and what it may say', f.phone === '+60123456789' && f.may_call && f.solver === K.name && f.title && f.status === 'queued');
await db.query(`insert into procurement_limits (challenge_id, target_rm, max_rm) values ($1, 41111, 61111) on conflict (challenge_id) do update set target_rm = 41111, max_rm = 61111`, [CH.id]);
await db.query(`insert into offer_floors (owner_id, floor_rm) values ($1, 33333) on conflict (owner_id) do update set floor_rm = 33333`, [U.s08]);
check('no private limit of either side is in it', !/41111|61111|33333/.test(JSON.stringify(await val(`select phone_ask_facts($1)`, [ask.ask]))));
check('nobody but the server reads the facts', /permission denied/.test((await as('c01', `select phone_ask_facts($1)`, [ask.ask])).err));

// ---------- the call, step by step ----------
await db.query(`select phone_ask_set($1, 'dialing', '{"call_sid":"CA1"}')`, [ask.ask]);
await db.query(`select phone_ask_set($1, 'talking', '{"result":{"outcome":"nothing"}}')`, [ask.ask]);
await db.query(`select set_config('request.jwt.claims', '{"role":"service_role"}', false)`);
const low = await val(`select make_offer($1, 'solver', 30000, null, null, 8, 'phone')`, [K.id]);
check('a price under the lowest price is refused on the phone too', low.ok === false && low.reason === 'below_floor');
const good = await val(`select make_offer($1, 'solver', 38000, null, 'Said on the phone and read back.', 10, 'phone')`, [K.id]);
check('a fair price is a normal offer', good.ok === true);
await db.query(`select set_config('request.jwt.claims', '', false)`);
await db.query(`select phone_ask_set($1, 'done', '{"result":{"outcome":"offer","price_rm":38000,"weeks":10}}')`, [ask.ask]);
check('a call that ended stays ended', (await val(`select phone_ask_set($1, 'talking', '{}')`, [ask.ask])) === false);
const seen = (await as('c01', `select status, result, answered_at, ended_at from phone_asks`)).rows;
check('the company reads the outcome', seen.length === 1 && seen[0].status === 'done' && seen[0].result.price_rm === 38000 && seen[0].answered_at && seen[0].ended_at);
check('it cannot read the call id or the run', /permission denied/.test((await as('c01', `select call_sid from phone_asks`)).err) && /permission denied/.test((await as('c01', `select run from phone_asks`)).err));
check('the solver reads it too, others do not', (await as('s08', `select id from phone_asks`)).rows.length === 1 && (await as('s02', `select id from phone_asks`)).rows.length === 0);
check('the company still cannot see the refused price', !(await as('c01', `select price_rm from offers where candidate_id = $1`, [K.id])).rows.some((o) => Number(o.price_rm) === 30000));
check('one talk a day about one problem', /already talked/.test((await r1('c01', `select ask_by_phone($1)`, [K.id])).err));
await db.query(`update phone_asks set created_at = now() - interval '2 days'`);
for (let i = 0; i < 3; i++) { const a = await r1('c01', `select ask_by_phone($1)`, [K.id]); await db.query(`select phone_ask_set($1, 'no_answer', '{}')`, [a.ask]); }
check('at most three calls a day to one person', /three times today/.test((await r1('c01', `select ask_by_phone($1)`, [K.id])).err));
await db.query(`update phone_asks set created_at = now() - interval '2 days'`);
const last = await r1('c01', `select ask_by_phone($1)`, [K.id]);
await db.query(`select phone_stop($1)`, [last.ask]);
await db.query(`select phone_ask_set($1, 'done', '{"result":{"outcome":"no_calls"}}')`, [last.ask]);
check('"do not call me again" switches calls off', (await r1('s08', `select my_phone()`)).paused === true && (await r1('c01', `select who_takes_calls($1)`, [CH.id])).length === 0);
check('the owner can take the number away', (await r1('s08', `select set_my_phone(null)`)).set === false && (await val(`select count(*)::int from phone_lines`)) === 0);

// ---------- watching ----------
const run = ask.run, token = ask.token;
await db.query(`select watch_add($1, $2)`, [run, JSON.stringify([{ step: 'a', agent: 'caller', name: 'Caller', kind: 'agent', state: 'doing' }, { step: 'b', agent: 'caller', kind: 'note', state: 'done', text: 'Dialing' }])]);
await db.query(`select watch_add($1, $2)`, [run, JSON.stringify([{ step: 'c', agent: 'checker', parent: 'caller', kind: 'model', state: 'done', text: 'Checked', model: 'm', ms: 812.4 }])]);
const w = await r1('anon', `select watch_run($1, $2)`, [run, token]);
check('whoever has the token reads the lines in order', w.events.map((e) => e.seq).join() === '1,2,3' && w.events[2].ms === 812 && w.kind === 'phone_out' && w.ended === false);
check('and only the new ones', (await r1('anon', `select watch_run($1, $2, 2)`, [run, token])).events.length === 1);
check('a wrong token gives nothing', (await r1('anon', `select watch_run($1, 'x')`, [run])) === null);
for (const t of ['watch_runs', 'watch_events', 'watch_code_tries']) check(`${t} cannot be read directly`, /permission denied/.test((await as('c01', `select * from ${t}`)).err));
check('only the server writes lines', /permission denied/.test((await as('c01', `select watch_add($1, '[]')`, [run])).err));
check('a wrong token cannot turn anything off', /not valid/.test((await r1('anon', `select watch_off($1, 'x', 'caller')`, [run])).err));
check('the right one can, and the server hears it', (await r1('anon', `select watch_off($1, $2, 'caller')`, [run, token])).off.join() === 'caller' && (await val(`select watch_add($1)`, [run])).join() === 'caller');
check('and on again', (await r1('anon', `select watch_off($1, $2, 'caller', false)`, [run, token])).off.length === 0);
await db.query(`select watch_end($1)`, [run]);
check('a run that ended says so', (await r1('anon', `select watch_run($1, $2)`, [run, token])).ended === true && (await r1('anon', `select watch_off($1, $2, 'caller')`, [run, token])).ended === true);

const inb = await val(`select watch_start('phone_in', true)`);
check('a call to us has a code of six digits', /^\d{6}$/.test(inb.code));
const opened = await r1('anon', `select watch_code($1)`, [inb.code.slice(0, 3) + ' ' + inb.code.slice(3)]);
check('the code opens the call', opened.ok && opened.run === inb.run && (await r1('anon', `select watch_run($1, $2)`, [opened.run, opened.token])).kind === 'phone_in');
check('it works once', (await r1('anon', `select watch_code($1)`, [inb.code])).ok === false);
for (let i = 0; i < 30; i++) await r1('anon', `select watch_code('99999${i % 10}')`);
const two = await val(`select watch_start('phone_in', true)`);
check('after many wrong codes in a minute no code works', /wait a minute/.test((await r1('anon', `select watch_code($1)`, [two.code])).reason));
done();
