// email.receipt (#14, M17): queued by a trigger when a submission is inserted;
// sends the receipt to every team member (DEMO_MODE redirects to DEMO_INBOX).
import type { AgentDef } from "./framework.ts";
import { esc } from "../email/send.ts";

export function receiptHtml(s: { title: string; receipt_code: string; round: string; submitted_at: string; app_url?: string | null; video_url?: string | null }, program: string, team: string, name?: string | null) {
  const when = new Date(s.submitted_at).toLocaleString("en-MY", { timeZone: "Asia/Kuala_Lumpur", dateStyle: "medium", timeStyle: "short" });
  const link = (label: string, url?: string | null) => url ? `<li>${label}: <a href="${esc(url)}">${esc(url)}</a></li>` : "";
  return `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1d1d1f">
<p>Hi ${esc(name || "there")},</p>
<p>We received <b>${esc(team)}</b>'s submission for <b>${esc(program)}</b> (${esc(s.round)}).</p>
<p style="font-size:20px;letter-spacing:1px">Receipt code: <b>${esc(s.receipt_code)}</b></p>
<ul><li>Project: ${esc(s.title)}</li><li>Submitted: ${esc(when)} (Malaysia time)</li>${link("App", s.app_url)}${link("Video", s.video_url)}</ul>
<p>Keep this code: organisers use it if anything about your submission needs checking.</p>
<p>IndustryBridge</p></div>`;
}

export const emailReceipt: AgentDef = {
  name: "email_receipt",
  async run(input, ctx) {
    const id = String(input.submission_id ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("submission_id missing");
    const [s] = await ctx.db.select("submissions",
      `select=id,title,round,receipt_code,submitted_at,app_url,video_url,team_id,programs(name),teams(team_name)&id=eq.${id}`);
    if (!s) throw new Error(`submission ${id} not found`);
    const members = await ctx.db.select("team_members", `select=profiles(email,full_name)&team_id=eq.${s.team_id}`);
    const program = s.programs?.name ?? "the program";
    const team = s.teams?.team_name ?? "your team";
    const results = [];
    for (const m of members) {
      const p = m.profiles;
      if (!p?.email) continue;
      results.push(await ctx.sendEmail({
        to: p.email, kind: "receipt",
        subject: `Submission received: ${s.title} (${s.receipt_code})`,
        html: receiptHtml(s, program, team, p.full_name),
      }));
    }
    const failed = results.filter((r) => !r.ok && !r.skipped);
    if (results.length && failed.length === results.length) throw new Error(`receipt not sent: ${failed[0].error}`);
    return { sent: results.filter((r) => r.ok).length, failed: failed.length, redirected: results.some((r) => r.redirected) };
  },
};
