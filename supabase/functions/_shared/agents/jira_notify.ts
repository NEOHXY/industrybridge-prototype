// Jira bridge, the way out: a step on a challenge that came from Jira becomes a comment and a stage label on the work item.
// The jobs come from the triggers in 20261223100100_jira_bridge.sql. No AI is used here: the text is what the agents already
// saved. It goes to the "Incoming webhook" rule the client made in Jira Automation, so IndustryBridge holds no Jira login.
import type { AgentContext, AgentDef } from "./framework.ts";
import { clientUrl, linkSecret } from "../links.ts";

export const io = { fetch: ((...a: Parameters<typeof fetch>) => fetch(...a)) as typeof fetch, linkSecret };

const LABEL: Record<string, string> = { briefed: "ib-scoped", shortlisted: "ib-matched", selecting: "ib-comparing", engaged: "ib-selected" };
const TRACK: Record<string, string> = { research: "university experts", partner: "solution companies", open: "a student hackathon" };
const HELD: Record<string, string> = { opted_out: "opted out of invitations", too_soon: "was invited in the last week", no_contact: "has no contact address" };
const MAX = 3000;

/** Text written by others: one line, no links, nothing Jira would read as a smart value, a mention or an image. */
export const plain = (v: unknown, n = 400): string => {
  const s = String(v ?? "").replace(/https?:\/\/\S+/gi, "(link removed)").replace(/[{}\[\]|]/g, "").replace(/!(?=\S)/g, "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s;
};
export const rm = (v: unknown): string => `RM ${Math.round(Number(v)).toLocaleString("en-US")}`;
const day = (d: unknown) => new Date(String(d)).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kuala_Lumpur" });

async function post(url: string, token: string | null, body: unknown): Promise<Response> {
  const res = await io.fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json", ...(token ? { "X-Automation-Webhook-Token": token } : {}) }, body: JSON.stringify(body),
  });
  await res.body?.cancel();
  return res;
}

export interface Update { text: string; label?: string; link?: string; milestones?: { title: string; week: number | null; due: string | null }[] }

/** The bid in the form the IndustryBridge app in Jira reads ("Proposal:" on the first line). */
export function bidText(name: unknown, p: Record<string, any>): string {
  const team = [plain(p.team, 160), ...(Array.isArray(p.students) ? [`${p.students.length} student${p.students.length === 1 ? "" : "s"}`] : [])].filter(Boolean).join(", ");
  return [
    `Proposal: ${plain(name, 100)}`,
    p.cost_rm != null && `Price: ${rm(p.cost_rm)}`,
    p.weeks != null && `Timeline: ${p.weeks} weeks`,
    p.approach && `Approach: ${plain(p.approach, 1200)}`,
    team && `Team: ${team}`,
    p.support_months != null && `Support: ${p.support_months} months`,
    p.ip_terms && `IP: ${plain(p.ip_terms, 200)}`,
    p.payment_terms && `Payment: ${plain(p.payment_terms, 200).replace(/_/g, " ")}`,
  ].filter(Boolean).join("\n");
}

async function compose(event: string, input: Record<string, unknown>, ctx: AgentContext, ch: string, link: string): Promise<Update | null> {
  const db = ctx.db, one = async (t: string, q: string) => (await db.select(t, q))[0];
  const name = async (cand: string) => (await one("bridge_candidates", `id=eq.${cand}&select=solver_name`))?.solver_name ?? "A solver";
  switch (event) {
    case "briefed": {
      const b = await one("challenge_briefs", `challenge_id=eq.${ch}&select=*`);
      const c = await one("challenges", `id=eq.${ch}&select=market_low,market_high`);
      if (!b) return null;
      return { link, text: ["IndustryBridge brief", plain(b.brief_summary, 900), "",
        b.recommended_track && `Best route: ${TRACK[b.recommended_track] ?? b.recommended_track}`,
        Array.isArray(b.skills) && b.skills.length && `Skills: ${b.skills.slice(0, 6).map((s: string) => plain(s, 40)).join(", ")}`,
        b.success_kpi && `Success looks like: ${plain(b.success_kpi, 240)}`,
        c?.market_low && c?.market_high && `Usual price: ${rm(c.market_low)} to ${rm(c.market_high)}`,
        "", "Next: finding experts and companies. The shortlist comes here in a few minutes."].filter((x) => x === "" || x).join("\n") };
    }
    case "shortlisted": {
      const k = await db.select("bridge_candidates", `challenge_id=eq.${ch}&select=id,solver_type,solver_name,org,score,evidence,rank,invite_selected,sent_at&order=rank.asc`);
      // back from the invitations with nobody invited: say why instead of repeating the list
      const held = k.filter((x) => x.invite_selected && !x.sent_at);
      if (held.length && !k.some((x) => x.sent_at)) {
        const why = await db.select("invitations", `candidate_id=in.(${held.map((x) => x.id).join(",")})&select=candidate_id,guardian_result`);
        const said = (id: string) => HELD[why.find((x) => x.candidate_id === id)?.guardian_result] ?? "the email could not be sent. Try again in a few minutes";
        return { link, text: ["IndustryBridge invitations", "No invitation went out.", ...held.map((x) => `${plain(x.solver_name, 80)}: ${said(x.id)}.`), `Tick who to invite here: ${link}`].join("\n") };
      }
      const list = (type: string, title: string) => {
        const rows = k.filter((x) => x.solver_type === type).slice(0, 3);
        return rows.length ? ["", title, ...rows.map((x, i) => `${i + 1}. ${plain(x.solver_name, 100)}, ${plain(x.org, 120)}${x.score != null ? ` (fit ${x.score}/100)` : ""}. ${plain(x.evidence, 260)}`)] : [];
      };
      if (!k.length) return { link, text: `IndustryBridge expert shortlist\nNobody on IndustryBridge fits this problem yet. Add detail to the work item and send it again, or look at the other routes here: ${link}` };
      return { link, text: ["IndustryBridge expert shortlist", ...list("expert", "University experts"), ...list("partner", "Solution companies"), "", `Nobody has been contacted. Tick who to invite here: ${link}`].join("\n") };
    }
    case "invited": {
      const k = await db.select("bridge_candidates", `challenge_id=eq.${ch}&invite_selected=is.true&select=solver_name,sent_at`);
      const c = await one("challenges", `id=eq.${ch}&select=bid_deadline`);
      const sent = k.filter((x) => x.sent_at), held = k.length - sent.length;
      return { link, text: ["IndustryBridge invitations", sent.length ? `Sent to ${sent.map((x) => plain(x.solver_name, 80)).join(", ")}.` : "No invitation was sent.",
        held > 0 && `${held} not sent: they opted out, were invited in the last week, or have no contact address.`,
        sent.length && c?.bid_deadline && `Bids are due ${day(c.bid_deadline)}. Each bid is added here as a comment.`].filter(Boolean).join("\n") };
    }
    case "bid": case "withdrawn": {
      const p = await one("proposals", `id=eq.${input.proposal_id}&challenge_id=eq.${ch}&select=*`);
      if (!p) return null;
      if (event === "withdrawn") return { link, text: `IndustryBridge update\n${plain(await name(p.candidate_id), 100)} withdrew its bid.` };
      return { link, text: bidText(await name(p.candidate_id), p) };
    }
    case "question": {
      const q = await one("qna", `id=eq.${input.qna_id}&challenge_id=eq.${ch}&select=question`);
      return q ? { link, text: `IndustryBridge question\nAn invited solver asks: ${plain(q.question, 800)}\nYour answer goes to everyone who was invited: ${link}` } : null;
    }
    case "selecting": {
      const c = await one("challenges", `id=eq.${ch}&select=compare_summary`);
      return { link, text: ["IndustryBridge comparison", plain(c?.compare_summary, 1500), "", `The choice is yours. Counter or select here: ${link}`].join("\n") };
    }
    case "engaged": case "planned": {
      const e = event === "planned" ? await one("engagements", `id=eq.${input.engagement_id}&challenge_id=eq.${ch}&select=*`) : await one("engagements", `challenge_id=eq.${ch}&select=*&order=created_at.desc&limit=1`);
      if (event === "engaged") return { link, text: `IndustryBridge decision\n${e ? `${plain(e.solver_name, 100)} was selected.` : "A solver was selected."} The project plan comes next.` };
      if (!e) return null;
      const ms: NonNullable<Update["milestones"]> = (Array.isArray(e.milestones) ? e.milestones : []).slice(0, 12)
        .map((m: Record<string, any>) => ({ title: plain(m.title ?? m.name, 120), week: m.week ?? null, due: m.due ?? null }));
      return { link, milestones: ms, text: ["IndustryBridge project plan", `With ${plain(e.solver_name, 100)}`, ...ms.map((m, i) => `${i + 1}. ${m.week != null ? `Week ${m.week}: ` : ""}${m.title}`)].join("\n") };
    }
  }
  return null;
}

export const jiraNotify: AgentDef = {
  name: "jira_bridge",
  async run(input, ctx) {
    const event = String(input.event ?? ""), ch = input.challenge_id ? String(input.challenge_id) : null, ref = input.ref ? String(input.ref) : null;
    const target = await ctx.db.rpc<{ hook_url: string | null; hook_token: string | null; issue_key: string | null } | null>("jira_target", { p_ch: ch, p_connection: input.connection_id ?? null });
    if (!target) return { skipped: "not connected" };
    // From Jira there is no "Find solvers" button to press: the search follows the brief by itself. It contacts nobody.
    if (event === "briefed" && !input.keep_status) await ctx.db.update("challenges", `id=eq.${ch}&status=eq.briefed`, { status: "scouting" });
    if (!target.hook_url) return { skipped: "no webhook saved" };
    if (ref && (await ctx.db.select("jira_events", `ref=eq.${encodeURIComponent(ref)}&sent_at=not.is.null&select=ref`)).length) return { skipped: "already sent" };

    let up: Update | null;
    if (event === "test") up = { text: "IndustryBridge test\nThe connection works. Updates about this work item will appear here." };
    else {
      if (!ch) return { skipped: "no challenge" };
      const [s] = await ctx.db.select("app_settings", "key=eq.jira_site_url&select=value");
      const site = String(s?.value ?? "https://moyu0717.github.io/industrybridge-platform/").replace(/\/?$/, "/");
      up = await compose(event, input, ctx, ch, await clientUrl(io.linkSecret(), site, ch));
    }
    if (!up) return { skipped: "nothing to say" };
    const key = String(event === "test" ? input.issue_key : target.issue_key);
    const text = up.text.slice(0, MAX);
    const res = await post(target.hook_url, target.hook_token, { issues: [key], event, text, label: LABEL[event] ?? "", link: up.link ?? "", milestones: up.milestones ?? [] });
    const error = res.ok ? null : `Jira answered ${res.status}`;
    if (ref) await ctx.db.insert("jira_events", { ref, challenge_id: ch, event, text, sent_at: res.ok ? new Date().toISOString() : null, error }, { upsertOn: "ref" });
    if (error && (res.status === 429 || res.status >= 500)) throw new Error(error);     // worth another try
    return error ? { failed: error } : { sent: event, issue: key };
  },
};

/** "Send to Jira": the owner's own title and text go to the rule that creates a work item. The rule calls jira-bridge back with the new key. */
export const jiraCreate: AgentDef = {
  name: "jira_bridge",
  async run(input, ctx) {
    const ch = String(input.challenge_id);
    const target = await ctx.db.rpc<{ create_url: string | null; create_token: string | null; issue_key: string | null } | null>("jira_target", { p_ch: ch, p_connection: input.connection_id });
    if (!target?.create_url) return { skipped: "not connected" };
    if (target.issue_key) return { skipped: "already linked" };
    const [c] = await ctx.db.select("challenges", `id=eq.${ch}&select=title,problem_text`);
    if (!c) return { skipped: "challenge not found" };
    const own = (v: unknown, n: number) => String(v ?? "").replace(/\{\{|\}\}/g, "").trim().slice(0, n);
    const res = await post(target.create_url, target.create_token, { event: "create", challenge: ch, title: own(c.title, 200).replace(/\s+/g, " "), description: own(c.problem_text, 6000) });
    if (res.ok) return { sent: "create" };
    if (res.status === 429 || res.status >= 500) throw new Error(`Jira answered ${res.status}`);
    await ctx.db.update("jira_events", `challenge_id=eq.${ch}&event=eq.create&sent_at=is.null`, { error: `Jira answered ${res.status}` });
    return { failed: `Jira answered ${res.status}` };
  },
};
export const JIRA_AGENTS: Record<string, AgentDef> = { "jira.notify": jiraNotify, "jira.create": jiraCreate };
