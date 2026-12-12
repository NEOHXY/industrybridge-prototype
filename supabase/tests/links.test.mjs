// T2.2 test: signed Bid Room links (supabase/functions/_shared/links.ts). Runs in Node 22.6+ (type stripping).
import { sign, verify, solverUrl, clientUrl } from '../functions/_shared/links.ts';
import { reporter } from './_setup.mjs';

const { check, done } = reporter();
const secret = 'test-secret-' + 'x'.repeat(40);
const cand = '2dff4706-d39b-5393-b57d-3524ccbb3a25', other = '0b1c2d3e-4f50-5617-8899-aabbccddeeff';

const k = await sign(secret, 'solver', cand);
check('a signature is 32 url-safe characters', /^[A-Za-z0-9_-]{32}$/.test(k));
check('the same id signs the same way every time', k === await sign(secret, 'solver', cand));
check('the right signature passes', await verify(secret, 'solver', cand, k));
check('another candidate id fails with that signature', !(await verify(secret, 'solver', other, k)));
check('a solver signature does not open the client Bid Room', !(await verify(secret, 'client', cand, k)));
check('one changed character fails', !(await verify(secret, 'solver', cand, (k[0] === 'A' ? 'B' : 'A') + k.slice(1))));
check('a different secret fails', !(await verify(secret + '!', 'solver', cand, k)));
check('missing signature or secret fails', !(await verify(secret, 'solver', cand, '')) && !(await verify('', 'solver', cand, k)));

const site = 'https://neohxy.github.io/industrybridge-prototype/';
const su = await solverUrl(secret, site, cand), cu = await clientUrl(secret, site, cand);
const sq = new URL(su).searchParams, cq = new URL(cu).searchParams;
check('solver link: challenge.html?inv=…&k=… and it verifies', su.startsWith(site + 'challenge.html?inv=') && await verify(secret, 'solver', sq.get('inv'), sq.get('k')));
check('client link: challenge.html?ch=…&ck=… and it verifies', cu.startsWith(site + 'challenge.html?ch=') && await verify(secret, 'client', cq.get('ch'), cq.get('ck')));

done();
