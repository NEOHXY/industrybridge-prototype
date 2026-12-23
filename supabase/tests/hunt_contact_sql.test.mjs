// Inviting companies that the partner hunt found (20261224700000_hunt_contact.sql): only the owner of the problem does it, the
// only address such a company can have is its stand-in, and its record stays out of the directory until an admin opens it.
//   node hunt_contact_sql.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freshDb, reporter } from './_setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [path.join(here, '..', 'seed', 'build-seed.mjs')], { stdio: 'ignore' });
const db = await freshDb(path.join(here, '..', 'migrations'));
await db.exec(fs.readFileSync(path.join(here, '..', 'seed', 'seed.sql'), 'utf8'));
await db.exec(fs.readFileSync(path.join(here, '..', 'migrations', '20261224700000_hunt_contact.sql'), 'utf8'));   // twice is fine
const { check, done } = reporter();
const one = async (q, p = []) => (await db.query(q, p)).rows[0];
const as = async (role, uid) => { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [uid ?? '']); if (role) await db.exec(`set role ${role}`); };
const fails = async (q, p, re) => { try { await db.query(q, p); return false; } catch (e) { if (!re.test(e.message)) console.log('   ' + e.message); return re.test(e.message); } };

const CH = await one(`select owner_id, org_id from challenges where code = 'CH001'`), owner = CH.owner_id;
const other = async sql => (await one(`select p.id from profiles p where p.id <> $1 and not exists (select 1 from org_members m where m.user_id = p.id and m.org_id = $2) ${sql} limit 1`, [owner, CH.org_id])).id;
const rival = await other(`and exists (select 1 from user_roles r where r.user_id = p.id and r.role = 'client')`), admin = await other(`and p.id <> '${rival}'`);
await db.query(`insert into user_roles (user_id, role) values ($1, 'admin') on conflict do nothing`, [admin]);
const make = async () => { await as(null); const id = (await one(`insert into challenges (owner_id, org_id, title, problem_text, status) values ($1, $2, 'Chips go soft', 'Our chips go soft.', 'shortlisted') returning id`, [owner, CH.org_id])).id;
  await db.query(`insert into challenge_briefs (challenge_id, brief_summary) values ($1, 'Chips must stay crisp.')`, [id]); return id; };
const facts = JSON.stringify([{ kind: 'service', claim: 'Makes barrier film.', quote: 'We make barrier film', url: 'https://filmworks.com.my/' }, { kind: 'client', claim: 'Sells to snack makers.', quote: 'snack makers', url: 'https://filmworks.com.my/' }]);
const hunt = async ch => (await one(`insert into partner_hunts (challenge_id, status) values ($1, 'done') returning id`, [ch])).id;
const put = async (h, ch, company, site, verdict = 'fits', score = 78) => (await one(`insert into hunt_finds (hunt_id, challenge_id, company, website, site, state, what, facts, fit, evidence, risks, verdict, score)
  values ($1, $2, $3, $4, $5, 'Melaka', 'Barrier film', $6, '{"topic":80,"industry":75,"recent":60,"impact":55,"capacity":85}', 'It makes the film.', 'Small orders?', $7, $8) returning id`, [h, ch, company, `https://${site}/`, site, facts, verdict, score])).id;

const ch = await make(), h = await hunt(ch);
const film = await put(h, ch, 'Film Works Sdn Bhd', 'filmworks.com.my'), pouch = await put(h, ch, 'Pouch Pro Sdn Bhd', 'pouchpro.com.my', 'maybe', 52), bad = await put(h, ch, 'Trade House Sdn Bhd', 'tradehouse.com.my', 'rejected', null);

// ---- who may invite, and whom ----
await as('anon'); check('a visitor cannot invite', await fails(`select hunt_invite($1, $2)`, [ch, [film]], /permission denied/));
await as('authenticated', rival); check('another company cannot', await fails(`select hunt_invite($1, $2)`, [ch, [film]], /not found/));
await as('authenticated', owner);
check('not a rejected one', await fails(`select hunt_invite($1, $2)`, [ch, [film, bad]], /rejected Trade House/));
check('not one that was put aside', await (async () => { await db.query(`select hunt_review($1, 'aside')`, [pouch]); const r = await fails(`select hunt_invite($1, $2)`, [ch, [pouch]], /aside/); await db.query(`select hunt_review($1, 'found')`, [pouch]); return r; })());
check('nobody ticked, nobody invited', await fails(`select hunt_invite($1, $2)`, [ch, []], /at least one/));
await as(null); const ch2 = await make(), foreign = await put(await hunt(ch2), ch2, 'Else Sdn Bhd', 'else.com.my');
await as('authenticated', owner); check('not a find of another problem', await fails(`select hunt_invite($1, $2)`, [ch, [foreign]], /at least one/));
check('nothing was left behind by the refusals', await (async () => { await as(null); return (await one(`select count(*)::int n from candidates where challenge_id = $1`, [ch])).n === 0 && (await one(`select count(*)::int n from partners where company like 'Trade House%'`)).n === 0; })());

// ---- the tick ----
await as('authenticated', owner);
check('two at once', (await one(`select hunt_invite($1, $2) n`, [ch, [pouch, film]])).n === 2);
const mine = (await db.query(`select k.id, k.code, k.score, k.fit_topic, k.evidence, k.risks, p.company from candidates k left join partners p on p.id = k.partner_id where k.challenge_id = $1 order by k.score desc`, [ch])).rows;
check('they are on the shortlist with the scores of the crew, and the client can read who they are', mine.length === 2 && mine[0].company === 'Film Works Sdn Bhd' && mine[0].score === 78 && mine[0].fit_topic === 80 && mine[0].evidence === 'It makes the film.' && /-W1$/.test(mine[0].code) && /-W2$/.test(mine[1].code));
await as(null);
check('the Messenger has one job', (await one(`select status s from challenges where id = $1`, [ch])).s === 'inviting' && (await one(`select count(*)::int n from jobs where kind = 'challenge.invite' and payload ->> 'challenge_id' = $1`, [ch])).n === 1);
const p = await one(`select * from partners where company = 'Film Works Sdn Bhd'`);
check('the record stays out of the directory', p.hidden && !p.verified && p.source === 'public web' && p.claimed_by === null);
for (const [who, uid] of [['another company', rival], [null, null]]) { await as(uid ? 'authenticated' : 'anon', uid); check(`${who || 'a visitor'} does not see it`, !(await one(`select 1 x from partners where id = $1`, [p.id]))); }

// ---- the only address there can be ----
await as('service_role');
const inv = (await one(`select id from invitations where candidate_id = $1`, [mine[0].id])).id, to = a => [`update invitations set email_to = $1 where id = $2`, [a, inv]];
for (const a of ['info@filmworks.com.my', 'filmworks.com.my@not-joined.test.com', 'pouchpro.com.my@not-joined.test', 'x@not-joined.test', 'filmworks.com.my@not-joined.test,info@filmworks.com.my']) check(`refused: ${a}`, await fails(...to(a), /has not joined/));
await db.query(`update invitations set email_to = 'filmworks.com.my@not-joined.test', sent_at = now() where id = $1`, [inv]);
check('its own stand-in is accepted', (await one(`select email_to e from invitations where id = $1`, [inv])).e === 'filmworks.com.my@not-joined.test');
await as(null); const listed = (await one(`select id from partners where source = 'public web' and claimed_by is null and not hidden limit 1`)).id;
const k2 = (await one(`insert into candidates (challenge_id, solver_type, partner_id) values ($1, 'partner', $2) returning id`, [ch, listed])).id;
await as('service_role'); check('a listed company that has not joined still can have none, not even a stand-in', await fails(`insert into invitations (candidate_id, selected, email_to) values ($1, true, 'x.com@not-joined.test')`, [k2], /has not joined/));

// ---- the Bid Room and opting out work for it ----
const bid = await (async () => { try { return (await one(`select bridge_optout($1, 'all', 'no thanks') r`, [mine[0].id])).r; } catch (e) { return e.message; } })();
check('it can opt out from the link, and that holds for the stand-in', bid.ok === true && (await one(`select email e from optouts order by created_at desc limit 1`)).e === 'filmworks.com.my@not-joined.test');

// ---- again ----
await as(null); await db.query(`update challenges set status = 'invited' where id = $1`, [ch]);
await as('authenticated', owner);
check('who is invited is not invited twice', await fails(`select hunt_invite($1, $2)`, [ch, [film]], /not invited yet/));
await as(null); await db.query(`update invitations set email_to = 'pouchpro.com.my@not-joined.test', sent_at = now() where candidate_id = $1`, [mine[1].id]);
await db.exec(`alter table invitations disable trigger no_address_before_joining`);
await db.query(`with n as (insert into partners (company, source, hidden) select 'Filler ' || g, 'public web', true from generate_series(1, 18) g returning id), k as (insert into candidates (challenge_id, solver_type, partner_id) select $1, 'partner', id from n returning id)
  insert into invitations (candidate_id, selected, email_to, sent_at) select id, true, 'f@not-joined.test', now() from k`, [ch2]);
await db.exec(`alter table invitations enable trigger no_address_before_joining`);
await as('authenticated', owner); check('twenty a day for everybody', await fails(`select hunt_invite($1, $2)`, [ch2, [foreign]], /used up/));
await as(null); await db.exec(`alter table invitations disable trigger no_address_before_joining; update invitations set sent_at = sent_at - interval '25 hours'; alter table invitations enable trigger no_address_before_joining`);
await as('authenticated', owner); check('and again the next day', (await one(`select hunt_invite($1, $2) n`, [ch2, [foreign]])).n === 1);

// ---- an admin opens the record; a company that joined and hid itself stays hidden ----
await as('authenticated', admin); const opened = (await one(`select hunt_review($1, 'added') id`, [film])).id;
await as('anon'); check('added by an admin: now it is in the directory, and it is the same record', opened === p.id && !!(await one(`select 1 x from partners where id = $1 and verified`, [p.id])));
await as(null); await db.query(`update partners set claimed_by = $1, hidden = true, verified = true where company = 'Pouch Pro Sdn Bhd'`, [rival]);
const again = await put(await hunt(ch2), ch2, 'Pouch Pro Sdn Bhd', 'pouchpro.com.my'); await db.query(`update challenges set status = 'invited' where id = $1`, [ch2]);
await as('authenticated', owner); check('a company that joined and hid itself is not invited', await fails(`select hunt_invite($1, $2)`, [ch2, [again]], /does not take invitations/));
await as('authenticated', admin); await db.query(`select hunt_review($1, 'added')`, [again]);
await as(null); check('and an admin does not open it by accident', (await one(`select hidden h from partners where company = 'Pouch Pro Sdn Bhd'`)).h === true);
done();
