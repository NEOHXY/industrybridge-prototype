// IndustryBridge · `bridge` Edge Function (T2.2, M8): the Bid Room API for challenge.html, live.html and optout.html.
//
//   POST /functions/v1/bridge   { "action": "...", ...params }      (GET ?action=...&... also works for reads)
//
// Solver actions need a signed solver link (inv + k) OR a logged-in expert or company that was invited (inv + Authorization header):
//   bid · respond {answer, reason} · submitBid {bid fields} · respondCounter {answer: accept|revise|withdraw, bid fields}
//   askQuestion {question} · optout {scope: all|topic, reason} · undoOptout {optout_id}
// Client actions need a signed client link (ch + ck) OR a logged-in user who owns the challenge (Authorization header):
//   clientBids · clientCounter {proposal_id, counter_price, counter_terms, counter_note} · clientAccept {proposal_id}
//   clientAnswer {qna_id, answer} · live
// Admin only (logged in): links {ch} → the client link and every solver link.
//
// The rules live in the bridge_* database functions (one transaction each, tested in supabase/tests/bridge.test.mjs).
// This function only checks who is calling, calls them with the service role, and sends the emails.
// Deploy with --no-verify-jwt: solvers have no login.
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { admin, esc, sendEmail } from '../_shared/email.ts';
import { clientUrl, linkSecret, solverUrl, verify } from '../_shared/links.ts';

const ALLOWED_ORIGINS = [
  /^https:\/\/neohxy\.github\.io$/, /^https:\/\/moyu0717\.github\.io$/, /^https:\/\/[a-z0-9-]+\.netlify\.app$/,
  /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/,
];
const SOLVER = new Set(['bid', 'respond', 'submitBid', 'respondCounter', 'askQuestion', 'optout', 'undoOptout']);
const CLIENT = new Set(['clientBids', 'clientCounter', 'clientAccept', 'clientAnswer', 'live']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

function cors(req: Request): Record<string, string> {
  const o = req.headers.get('origin') ?? '';
  return {
    ...(ALLOWED_ORIGINS.some(r => r.test(o)) ? { 'access-control-allow-origin': o, vary: 'origin' } : {}),
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info',
  };
}

Deno.serve(async req => {
  const h = { ...cors(req), 'content-type': 'application/json' };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  try {
    const p: Record<string, unknown> = Object.fromEntries(new URL(req.url).searchParams);
    if (req.method === 'POST') Object.assign(p, await req.json().catch(() => { throw new HttpError(400, 'JSON body expected.'); }));
    const out = await route(String(p.action ?? p.api ?? p.fn ?? ''), p, req);
    return new Response(JSON.stringify(out), { status: 200, headers: h });
  } catch (e) {
    const err = e as { status?: number; message?: string };
    const status = err.status ?? 500;
    const message = status === 500 ? 'Something went wrong. Please try again.' : err.message;
    if (status === 500) console.error(e);
    return new Response(JSON.stringify({ ok: false, error: message }), { status, headers: h });
  }
});

async function route(action: string, p: Record<string, unknown>, req: Request) {
  const db = admin();
  const secret = linkSecret();
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await db.rpc(fn, args);
    if (error) {
      // raise exception … in bridge_* → a message meant for people (P0001 rule broken, P0002 not found)
      if (error.code === 'P0001' || error.code === 'P0002') throw new HttpError(error.code === 'P0002' ? 404 : 400, error.message);
      throw new Error(`${fn}: ${error.message}`);
    }
    return data;
  };

  if (SOLVER.has(action)) {
    const inv = String(p.inv ?? '');
    if (!UUID.test(inv) || !(await verify(secret, 'solver', inv, String(p.k ?? '')) || await callerInvited(req, inv))) {
      throw new HttpError(403, 'This link is not valid. Please use the link in your invitation email, or sign in with the account that owns the profile.');
    }
    const bid = pick(p, ['approach', 'weeks', 'cost_rm', 'team', 'students', 'payment_terms', 'ip_terms', 'support_months']);
    switch (action) {
      case 'bid': return rpc('bridge_solver_view', { p_cand: inv });
      case 'respond': return rpc('bridge_respond', { p_cand: inv, p_answer: str(p.answer ?? p.response), p_reason: str(p.reason) });
      case 'submitBid': return rpc('bridge_submit_bid', { p_cand: inv, p_bid: bid });
      case 'respondCounter': return rpc('bridge_respond_counter', { p_cand: inv, p_answer: str(p.answer), p_bid: bid });
      case 'askQuestion': return rpc('bridge_ask', { p_cand: inv, p_question: str(p.question) });
      case 'optout': return rpc('bridge_optout', { p_cand: inv, p_scope: str(p.scope), p_reason: str(p.reason) });
      case 'undoOptout': return rpc('bridge_undo_optout', { p_cand: inv, p_optout: str(p.optout_id) });
    }
  }

  if (CLIENT.has(action)) {
    const ch = String(p.ch ?? '');
    if (!UUID.test(ch)) throw new HttpError(403, 'This client link is not valid.');
    const viaLink = await verify(secret, 'client', ch, String(p.ck ?? ''));
    const user = viaLink ? null : await callerOwning(req, ch);
    if (!viaLink && !user) throw new HttpError(403, 'This client link is not valid.');
    const site = await siteUrl(db);
    switch (action) {
      case 'clientBids': return rpc('bridge_client_view', { p_ch: ch });
      case 'live': return rpc('bridge_live', { p_ch: ch });
      case 'clientAnswer':
        return rpc('bridge_client_answer', { p_ch: ch, p_qna: str(p.qna_id), p_answer: str(p.answer), p_by: user });
      case 'clientCounter': {
        const r = await rpc('bridge_client_counter', {
          p_ch: ch, p_proposal: str(p.proposal_id), p_price: num(p.counter_price),
          p_terms: str(p.counter_terms), p_note: str(p.counter_note),
        });
        const n = r.notify;
        const link = await solverUrl(secret, site, n.cand_id);
        const lines = [n.counter_price ? `Price: RM ${Number(n.counter_price).toLocaleString('en-MY')}` : '',
          n.counter_terms ? `Terms: ${n.counter_terms}` : '', n.counter_note ? `Note: ${n.counter_note}` : ''].filter(Boolean);
        r.email = n.email_to ? await sendEmail({
          to: n.email_to, toName: n.solver_name, kind: 'counter',
          ref: `counter:${str(p.proposal_id)}:${n.bid_round}:${n.counter_price ?? ''}:${n.counter_terms ?? ''}`,
          subject: `Counter-offer on "${n.title}"`,
          text: `The company sent a counter-offer on your bid.\n\n${lines.join('\n')}\n\nAccept, revise or withdraw in your Bid Room:\n${link}\n— IndustryBridge`,
          html: page('Counter-offer on your bid', `<p>The company sent a counter-offer on your bid for <b>${esc(n.title)}</b>.</p>
            <ul>${lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul>${button(link, 'Open your Bid Room')}`),
        }, db) : { sent: false, skipped: 'no email on this invitation' };
        delete r.notify;
        return r;
      }
      case 'clientAccept': {
        const r = await rpc('bridge_client_accept', { p_ch: ch, p_proposal: str(p.proposal_id) });
        const n = r.notify, sent: unknown[] = [];
        for (const s of [{ ...n.winner, won: true }, ...n.others.map((o: object) => ({ ...o, won: false }))]) {
          if (!s.email_to) continue;
          const link = await solverUrl(secret, site, s.cand_id);
          sent.push(await sendEmail({
            to: s.email_to, toName: s.solver_name, kind: 'decision', ref: `decision:${s.proposal_id}`,
            subject: s.won ? `You were selected: "${n.title}"` : `Decision on "${n.title}"`,
            text: s.won
              ? `Good news: the company selected your bid. The project plan and milestones follow in your Bid Room:\n${link}\n— IndustryBridge`
              : `Thank you for your bid. The company chose another solver this time.\n${link}\n— IndustryBridge`,
            html: s.won
              ? page('You were selected', `<p>The company selected your bid for <b>${esc(n.title)}</b>. The project plan and milestones follow in your Bid Room.</p>${button(link, 'Open your Bid Room')}`)
              : page('Decision on your bid', `<p>Thank you for your bid for <b>${esc(n.title)}</b>. The company chose another solver this time.</p>${button(link, 'See the Bid Room')}`),
          }, db));
        }
        delete r.notify;
        return { ...r, emails: sent };
      }
    }
  }

  if (action === 'links') {
    const ch = String(p.ch ?? '');
    if (!UUID.test(ch)) throw new HttpError(400, 'ch is needed.');
    if (!(await callerIs(req, 'is_admin'))) throw new HttpError(403, 'Admin login needed.');
    const site = await siteUrl(db);
    const targets = await rpc('bridge_link_targets', { p_ch: ch });
    return {
      ok: true, clientLink: await clientUrl(secret, site, ch),
      links: await Promise.all(targets.map(async (t: { cand_id: string }) => ({ ...t, bid: await solverUrl(secret, site, t.cand_id) }))),
    };
  }

  throw new HttpError(400, `Unknown action "${action}".`);
}

// ---------- who is calling ----------
function asUser(req: Request) {
  const auth = req.headers.get('authorization') ?? '';
  if (!/^bearer\s+ey/i.test(auth)) return null;       // a user JWT, not the publishable key
  return createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: auth } }, auth: { persistSession: false },
  });
}
async function callerOwning(req: Request, ch: string): Promise<string | null> {
  const u = asUser(req);
  if (!u) return null;
  const { data: who } = await u.auth.getUser();
  if (!who?.user) return null;
  const { data } = await u.rpc('owns_challenge', { c: ch });
  return data === true ? who.user.id : null;
}
// the expert or company account that claimed the invited profile (is_invited_solver checks both)
async function callerInvited(req: Request, inv: string): Promise<boolean> {
  const u = asUser(req);
  if (!u) return false;
  const { data } = await u.rpc('is_invited_solver', { k: inv });
  return data === true;
}
async function callerIs(req: Request, fn: 'is_admin'): Promise<boolean> {
  const u = asUser(req);
  if (!u) return false;
  const { data } = await u.rpc(fn);
  return data === true;
}

// ---------- small helpers ----------
async function siteUrl(db: ReturnType<typeof admin>): Promise<string> {
  const { data } = await db.from('app_settings').select('value').eq('key', 'site_url').maybeSingle();
  const s = data?.value ?? 'https://neohxy.github.io/industrybridge-prototype/';
  return s.endsWith('/') ? s : s + '/';
}
const str = (v: unknown) => (v == null || v === '' ? null : String(v));
const num = (v: unknown) => { const n = Number(String(v ?? '').replace(/[^\d.]/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };
function pick(p: Record<string, unknown>, keys: string[]) {
  const o: Record<string, unknown> = {};
  for (const k of keys) if (p[k] !== undefined) o[k] = p[k];
  return o;
}
const button = (href: string, label: string) =>
  `<p style="margin:18px 0"><a href="${esc(href)}" style="background:#1b1f17;color:#fff;padding:10px 16px;border-radius:999px;text-decoration:none">${esc(label)}</a></p>`;
const page = (title: string, body: string) =>
  `<div style="font-family:Arial,sans-serif;max-width:520px;color:#1b1f17"><h2 style="font-size:18px;margin:0 0 8px">${esc(title)}</h2>${body}
   <p style="margin:16px 0 0;font-size:12px;color:#8a9080">IndustryBridge Bid Room · sealed bids: no other solver sees your price.</p></div>`;
