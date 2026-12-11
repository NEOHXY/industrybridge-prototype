// IndustryBridge · sendEmail() on Brevo (T1.5, M15). Every email the platform sends goes through here.
//
// Secrets (Supabase → Edge Functions → Secrets):
//   BREVO_API_KEY   required
//   BREVO_SENDER_EMAIL  optional, the Brevo-verified sender address (default below; EMAIL_SENDER also read)
//   DEMO_MODE       "true" (default) redirects EVERY email to DEMO_INBOX; set "false" only for real users
//   DEMO_INBOX      required while DEMO_MODE is on: the team inbox that receives every demo email
//
// Guardrails in code, not prompts (PLAN 8): demo mode on by default, fictional .test addresses never mailed,
// every send (and every failure) written to email_log, one send per `ref` (no duplicates).
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.49.4';

export type Email = {
  to: string;
  toName?: string;
  subject: string;
  html: string;
  text: string;
  kind: string;            // receipt, invite, reminder, newsletter…
  ref?: string;            // dedupe key: the same ref is never sent twice
  cc?: string[];
};
export type SendResult = { sent: boolean; skipped?: string; to?: string; messageId?: string; error?: string };

const DEFAULT_SENDER = 'celine.chbl@gmail.com';   // verified in Brevo (T0.4)

export function admin(): SupabaseClient {
  return createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  });
}

const isTestAddress = (a: string) => /\.test$/i.test(a.trim());

export async function sendEmail(e: Email, db: SupabaseClient = admin()): Promise<SendResult> {
  const demo = (Deno.env.get('DEMO_MODE') ?? 'true').toLowerCase() !== 'false';
  const inbox = Deno.env.get('DEMO_INBOX') ?? '';
  const key = Deno.env.get('BREVO_API_KEY') ?? '';
  const sender = Deno.env.get('BREVO_SENDER_EMAIL') ?? Deno.env.get('EMAIL_SENDER') ?? DEFAULT_SENDER;

  if (e.ref) {
    const { data } = await db.from('email_log').select('id').eq('ref', e.ref).is('error', null).limit(1);
    if (data?.length) return { sent: false, skipped: 'already sent' };
  }

  let to = e.to;
  let cc = e.cc ?? [];
  if (demo) {
    if (!inbox) return log(db, e, { sent: false, error: 'DEMO_MODE is on but DEMO_INBOX is not set' });
    to = inbox;
    cc = [];
  } else if (isTestAddress(to)) {
    return log(db, e, { sent: false, skipped: 'fictional .test address' });
  }
  if (!key) return log(db, e, { sent: false, error: 'BREVO_API_KEY is not set' });

  const subject = demo ? `[DEMO for ${e.to}] ${e.subject}` : e.subject;
  try {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': key, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: 'IndustryBridge', email: sender },
        to: [{ email: to, name: demo ? undefined : e.toName }],
        ...(cc.filter(c => !isTestAddress(c)).length ? { cc: cc.filter(c => !isTestAddress(c)).map(email => ({ email })) } : {}),
        subject,
        htmlContent: e.html,
        textContent: e.text,
        tags: [e.kind],
      }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return log(db, e, { sent: false, to, error: `Brevo ${r.status}: ${body.message ?? r.statusText}` }, demo);
    return log(db, e, { sent: true, to, messageId: body.messageId }, demo);
  } catch (err) {
    return log(db, e, { sent: false, to, error: `Brevo unreachable: ${(err as Error).message}` }, demo);
  }
}

async function log(db: SupabaseClient, e: Email, res: SendResult, demo = false): Promise<SendResult> {
  await db.from('email_log').insert({
    to_email: res.to ?? e.to,
    original_to: demo ? e.to : null,
    kind: e.kind,
    subject: e.subject,
    demo_redirected: demo,
    provider_id: res.messageId ?? null,
    error: res.error ?? (res.skipped ? `skipped: ${res.skipped}` : null),
    ref: res.sent ? e.ref ?? null : null,
  });
  return res;
}

export const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
