// Jira bridge, the way out: a step on a challenge that came from Jira becomes a comment and a stage label on the work item.
// The jobs come from the triggers in 20261223100100_jira_bridge.sql. No AI is used here: the text is what the agents already
// saved. It goes to the "Incoming webhook" rule the client made in Jira Automation, so IndustryBridge holds no Jira login.
import type { AgentContext, AgentDef } from "./framework.ts";
import { clientUrl, linkSecret } from "../links.ts";
import { isStandIn } from "./bridge.ts";

export const io = { fetch: ((...a: Parameters<typeof fetch>) => fetch(...a)) as typeof fetch, linkSecret };

const LABEL: Record<string, string> = { briefed: "ib-scoped", shortlisted: "ib-matched", selecting: "ib-comparing", engaged: "ib-selected", hackathon: "ib-hackathon" };
const TRACK: Record<string, string> = { research: "university experts", partner: "solution companies", open: "a student hackathon" };
const HELD: Record<string, string> = { opted_out: "opted out of invitations", too_soon: "was invited in the last week", no_contact: "has no contact address" };
const MAX = 3000;
/** Below this fit out of 100 the comment says that nobody fits well and offers the student hackathon. The page uses the same number (organiser.js). */
export const WEAK = 60;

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
      // a problem that students cannot solve (a new factory floor) is not offered to them: the Router's own score decides
      const students = ((await one("challenge_briefs", `challenge_id=eq.${ch}&select=track_open`))?.track_open ?? 50) >= 50;
      if (!k.length) return { link, label: "", text: `IndustryBridge expert shortlist\nNobody on IndustryBridge fits this problem yet. ${students ? "Open it to students as a hackathon, let the agents look for a company on the web," : "Let the agents look for a company on the web,"} or add detail to the work item and send it again: ${link}` };
      const best = Math.max(...k.map((x) => x.score ?? 0));
      return { link, text: ["IndustryBridge expert shortlist", ...list("expert", "University experts"), ...list("partner", "Solution companies"), "",
        best < WEAK && `Nobody fits well: the best match is ${best} out of 100. ${students ? "You can open the problem to students as a hackathon instead, or let the agents look for a company on the web." : "The agents can look for a company on the web instead."}`,
        `Nobody has been contacted. ${best < WEAK ? "Choose here" : "Tick who to invite here"}: ${link}`].filter((x) => x !== false).join("\n") };
    }
    // the partner hunt (20261224500000_partner_hunt.sql): companies the agents found on the web. Shown, never written to.
    case "hunt": {
      const h = await one("partner_hunts", `id=eq.${input.hunt_id}&challenge_id=eq.${ch}&select=summary`);
      if (!h) return null;
      const f = await db.select("hunt_finds", `hunt_id=eq.${input.hunt_id}&verdict=neq.rejected&select=company,site,state,what,score,ask_first&order=score.desc&limit=3`);
      return { link, label: "", text: ["IndustryBridge web search for a company", plain(h.summary, 300),
        ...f.map((x, i) => `${i + 1}. ${plain(x.company, 100)}, ${plain([x.site, x.state].filter(Boolean).join(", "), 120)} (fit ${x.score}/100). ${plain(x.what, 200)}${x.ask_first ? ` Ask first: ${plain(x.ask_first, 180)}` : ""}`), "",
        f.length ? "They have not joined IndustryBridge and nobody has been contacted. The proof from their own websites, and who was rejected and why, is under My challenges."
          : "Nobody has been contacted. Who was looked at and why nobody fits is under My challenges. You can also open the problem to students there.", `The shortlist: ${link}`].join("\n") };
    }
    case "invited": {
      const k = await db.select("bridge_candidates", `challenge_id=eq.${ch}&invite_selected=is.true&select=id,solver_name,sent_at`);
      const c = await one("challenges", `id=eq.${ch}&select=bid_deadline`);
      const sent = k.filter((x) => x.sent_at), held = k.length - sent.length;
      // a company the partner hunt found: its letter went to a stand-in address, so never say that it was sent to them
      const inv = sent.length ? await db.select("invitations", `candidate_id=in.(${sent.map((x) => x.id).join(",")})&select=candidate_id,email_to`) : [];
      const far = new Set(inv.filter((x) => isStandIn(x.email_to)).map((x) => x.candidate_id));
      const names = (of: typeof sent) => of.map((x) => plain(x.solver_name, 80)).join(", "), near = sent.filter((x) => !far.has(x.id)), out = sent.filter((x) => far.has(x.id));
      return { link, text: ["IndustryBridge invitations", near.length > 0 && `Sent to ${names(near)}.`, !sent.length && "No invitation was sent.",
        out.length > 0 && `Letter written for ${names(out)}. ${out.length === 1 ? "This company has" : "These companies have"} not joined IndustryBridge, and this is a demo: nothing was sent to ${out.length === 1 ? "it" : "them"}. Read the letter under My challenges.`,
        held > 0 && `${held} not sent: they opted out, were invited in the last week, or have no contact address.`,
        near.length > 0 && c?.bid_deadline && `Bids are due ${day(c.bid_deadline)}. Each bid is added here as a comment.`].filter(Boolean).join("\n") };
    }
    case "bid": case "withdrawn": {
      const p = await one("proposals", `id=eq.${input.proposal_id}&challenge_id=eq.${ch}&select=*`);
      if (!p) return null;
      if (event === "withdrawn") return { link, text: `IndustryBridge update\n${plain(await name(p.candidate_id), 100)} withdrew its bid.` };
      return { link, text: bidText(await name(p.candidate_id), p) };
    }
    case "question": {
      const q = await one("qna", `id=eq.${input.qna_id}&challenge_id=eq.${ch}&select=question`);
      return q ? { link, text: `IndustryBridge question\nAn invited solver asks: ${plain(q.question, 800)}\nAnswer it here. Only the solver who asked sees your answer: ${link}` } : null;
    }
    case "selecting": {
      const c = await one("challenges", `id=eq.${ch}&select=compare_summary`);
      return { link, text: ["IndustryBridge comparison", plain(c?.compare_summary, 1500), "", `The choice is yours. Counter or select here: ${link}`].join("\n") };
    }
    // the Open route (20261224100100_open_to_students.sql): published, read by the AI jury, decided by the client
    case "hackathon": {
      const g = await one("programs", `id=eq.${input.program_id}&challenge_id=eq.${ch}&select=name,host_org,deadline_registration,deadline_submission,prize_pool_rm`);
      if (!g) return null;
      return { link, text: ["IndustryBridge student hackathon", `${plain(g.name, 120)} is open. Students read the text you approved, not this work item.`,
        g.deadline_registration && `Sign-ups close ${day(g.deadline_registration)}.`, g.deadline_submission && `Entries close ${day(g.deadline_submission)}.`,
        g.prize_pool_rm != null && `Prize: ${rm(g.prize_pool_rm)}.`, `Shown to students as: ${plain(g.host_org, 100)}.`, "",
        `What the AI jury says about an entry comes here. Follow the entries: ${link}`].filter((x) => x === "" || x).join("\n") };
    }
    case "judged": case "final": {
      const review = event === "judged" ? await one("ai_jury_reviews", `id=eq.${input.review_id}&select=submission_id,verdict`) : null;
      const score = event === "final" ? await one("scores", `id=eq.${input.score_id}&source=eq.human&select=submission_id,total,recommendation,comments`) : null;
      const sid = (review ?? score)?.submission_id;
      const s = sid && await one("submissions", `id=eq.${sid}&select=title,program_id,teams(team_name)`);
      if (!s) return null;
      const who = `${plain(s.title, 100)} by ${plain(s.teams?.team_name ?? "a team", 80)}`;
      if (score) return { link, label: score.recommendation === "advance" ? "ib-selected" : "", text: ["IndustryBridge final decision",
        `${who} ${({ advance: "goes ahead", hold: "is on hold", reject: "does not go ahead" } as Record<string, string>)[score.recommendation] ?? "was scored"} (${score.total}/30).`,
        score.comments && plain(score.comments, 600)].filter(Boolean).join("\n") };
      const v = review!.verdict ?? {}, sum = (x: Record<string, number> = {}) => (x.innovation ?? 0) + (x.creativity ?? 0) + (x.functionality ?? 0);
      const dissent = (Array.isArray(v.dissent) ? v.dissent : []).slice(0, 2).map((d: Record<string, any>) => `Another view, from the ${plain(d.judge, 30).replace(/_/g, " ")} judge: ${plain(d.view, 260)}`);
      const all = await db.select("submissions", `program_id=eq.${s.program_id}&select=id,title,scores(total,source,judged_at)&order=submitted_at.asc&limit=200`);
      const rank = all.map((x) => ({ title: x.title, total: [...(x.scores ?? [])].filter((y) => y.source === "ai").sort((a, b) => a.judged_at < b.judged_at ? 1 : -1)[0]?.total }))
        .filter((x) => x.total != null).sort((a, b) => b.total - a.total);
      return { link, text: ["IndustryBridge jury result", `${who}: ${sum(v.scores)}/30. The AI jury says: ${plain(v.recommendation, 20)}.`, plain(v.consensus, 700), ...dissent,
        ...(rank.length > 1 ? ["", "So far:", ...rank.slice(0, 5).map((x, i) => `${i + 1}. ${plain(x.title, 100)} ${x.total}/30`)] : []),
        "", `This is a first reading by AI. The decision is yours: ${link}`].join("\n") };
    }
    // the funding step (20261224600000_funding.sql): a draft is ready. Money and checks are from code (funding.js), not from the model
    case "funding": {
      const d = (await one("funding_drafts", `id=eq.${input.draft_id}&challenge_id=eq.${ch}&status=eq.ready&select=draft`))?.draft;
      if (!d) return null;
      return { link, text: ["IndustryBridge funding", `A first draft of an application for ${plain(d.scheme, 80)} is ready.`, `Project with ${plain(d.solver, 100)}: ${rm(d.cost_rm)}.`,
        d.grant_rm != null && `The scheme could pay ${d.guess ? "up to " : ""}${rm(d.grant_rm)}. The company pays ${d.guess ? "at least " : ""}${rm(d.own_rm)}.`, "", "Check before you apply:",
        ...(Array.isArray(d.confirm) ? d.confirm : []).slice(0, 5).map((x: string) => `- ${plain(x, 260)}`), "",
        "Nothing was sent to an agency. The full draft is under My challenges on IndustryBridge."].filter((x) => x === "" || x).join("\n") };
    }
    case "engaged": case "planned": {
      const e = event === "planned" ? await one("engagements", `id=eq.${input.engagement_id}&challenge_id=eq.${ch}&select=*`) : await one("engagements", `challenge_id=eq.${ch}&select=*&order=created_at.desc&limit=1`);
      if (event === "engaged") return { link, text: `IndustryBridge decision\n${e ? `${plain(e.solver_name, 100)} was selected.` : "A solver was selected."} The project plan comes next.\nBefore you sign: a government scheme may pay a part of it. See Government funding under My challenges on IndustryBridge.` };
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
    const res = await post(target.hook_url, target.hook_token, { issues: [key], event, text, label: up.label ?? LABEL[event] ?? "", link: up.link ?? "", milestones: up.milestones ?? [] });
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
