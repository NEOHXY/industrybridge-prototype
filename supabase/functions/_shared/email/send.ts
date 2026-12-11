// sendEmail() on Brevo (PLAN.md 07, M15). Every send is logged to email_log.
// DEMO_MODE (default on) redirects every email to DEMO_INBOX. Addresses come from
// secrets, never from code: BREVO_API_KEY, BREVO_SENDER_EMAIL, BREVO_SENDER_NAME, DEMO_INBOX.
import type { Db } from "../db.ts";

export interface Email {
  to: string;
  subject: string;
  html: string;
  /** email_log.kind: receipt, invite, reminder, newsletter… */
  kind: string;
  /** Marketing-type mail is refused for opted-out addresses; receipts are not. */
  respectOptout?: boolean;
}

export interface SendResult { ok: boolean; to: string; redirected: boolean; providerId?: string; error?: string; skipped?: string }

export function createSendEmail(deps: { db: Db; env: (k: string) => string | undefined; fetch?: typeof fetch }) {
  const f = deps.fetch ?? fetch;
  return async function sendEmail(mail: Email): Promise<SendResult> {
    const env = deps.env;
    const demo = (env("DEMO_MODE") ?? "true").toLowerCase() !== "false";
    const inbox = env("DEMO_INBOX");
    const sender = env("BREVO_SENDER_EMAIL");
    const key = env("BREVO_API_KEY");
    const log = (r: { to: string; redirected: boolean; providerId?: string | null; error?: string | null }) =>
      deps.db.insert("email_log", {
        to_email: r.to, kind: mail.kind, subject: mail.subject,
        demo_redirected: r.redirected, provider_id: r.providerId ?? null, error: r.error ?? null,
      }).catch((e) => console.error("email_log failed:", e.message));

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail.to)) {
      await log({ to: mail.to, redirected: false, error: "invalid address" });
      return { ok: false, to: mail.to, redirected: false, error: "invalid address" };
    }
    if (mail.respectOptout && await deps.db.rpc<boolean>("is_opted_out", { addr: mail.to })) {
      await log({ to: mail.to, redirected: false, error: "blocked: opted out" });
      return { ok: false, to: mail.to, redirected: false, skipped: "opted out" };
    }
    if (demo && !inbox) {
      // Never send to real people by accident when the demo inbox is missing.
      await log({ to: mail.to, redirected: false, error: "DEMO_MODE on but DEMO_INBOX not set" });
      return { ok: false, to: mail.to, redirected: false, error: "DEMO_INBOX not set" };
    }
    if (!key || !sender) {
      await log({ to: mail.to, redirected: false, error: "BREVO_API_KEY or BREVO_SENDER_EMAIL not set" });
      return { ok: false, to: mail.to, redirected: false, error: "Brevo not configured" };
    }
    const to = demo ? inbox! : mail.to;
    const subject = demo ? `[demo → ${mail.to}] ${mail.subject}` : mail.subject;
    const res = await f("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": key, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { email: sender, name: env("BREVO_SENDER_NAME") ?? "IndustryBridge" },
        to: [{ email: to }],
        subject,
        htmlContent: mail.html,
      }),
    });
    if (!res.ok) {
      const error = `Brevo ${res.status} ${(await res.text().catch(() => "")).slice(0, 300)}`;
      await log({ to: mail.to, redirected: demo, error });
      return { ok: false, to: mail.to, redirected: demo, error };
    }
    const providerId = (await res.json().catch(() => ({})))?.messageId ?? null;
    await log({ to: mail.to, redirected: demo, providerId });
    return { ok: true, to: mail.to, redirected: demo, providerId: providerId ?? undefined };
  };
}

export type SendEmail = ReturnType<typeof createSendEmail>;

export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
