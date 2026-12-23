// Jira bridge: deno test supabase/functions/tests/jira_bridge.test.ts   (no keys, no network)
import { assert, assertEquals, assertMatch, assertRejects } from "jsr:@std/assert@1";
import { bidText, io, jiraCreate, jiraNotify, plain } from "../_shared/agents/jira_notify.ts";
import { handleJiraBridge } from "../_shared/jira_bridge.ts";
import { sign } from "../_shared/links.ts";

const CH = "c0000000-0000-0000-0000-000000000001", K1 = "a1000000-0000-0000-0000-000000000000";
const TOKEN = "ibj_" + "a".repeat(64), SITE = "https://moyu0717.github.io/industrybridge-platform/";

// ---------- in ----------
// deno-lint-ignore no-explicit-any
function door(answer: any = { data: { challenge_id: CH, status: "briefing", created: true }, error: null }) {
  const calls: [string, Record<string, unknown>][] = [];
  const send = (body: unknown, headers: Record<string, string> = {}) => handleJiraBridge(
    new Request("https://x/jira-bridge", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }),
    { rpc: (fn, args) => { calls.push([fn, args]); return Promise.resolve(answer); }, secret: "s", siteUrl: () => Promise.resolve(SITE) });
  return { send, calls };
}

Deno.test("a work item with the right token: stored by hash, answered with a comment and the signed link", async () => {
  const d = door();
  const r = await (await d.send({ issue: "KAN-7", title: "T" }, { "x-ib-jira-token": TOKEN })).json();
  assertEquals(r.ok, true);
  assertEquals(r.client_link, `${SITE}challenge.html?ch=${CH}&ck=${await sign("s", "client", CH)}`);
  assert(r.message.includes(r.client_link));
  assertEquals(d.calls[0][0], "jira_intake");
  assertMatch(String(d.calls[0][1].p_token_hash), /^[0-9a-f]{64}$/);
  assert(!JSON.stringify(d.calls).includes(TOKEN));
});

Deno.test("bad token 401, unreadable body and fixable problems 200 with a reason, own faults 500 without details", async () => {
  const d = door();
  assertEquals((await d.send({}, { "x-ib-jira-token": "nope" })).status, 401);
  assertEquals(d.calls.length, 0);
  const broken = await d.send('{"title": "a "quote""}', { "x-ib-jira-token": TOKEN });
  assertEquals([broken.status, (await broken.json()).ok], [200, false]);
  const fix = await door({ data: null, error: { code: "P0001", message: "Describe the problem first." } }).send({}, { "x-ib-jira-token": TOKEN });
  assertEquals([fix.status, (await fix.json()).message], [200, "IndustryBridge: Describe the problem first."]);
  assertEquals((await door({ data: null, error: { code: "P0002", message: "x" } }).send({}, { "x-ib-jira-token": TOKEN })).status, 401);
  const bug = await door({ data: null, error: { code: "XX000", message: "secret detail" } }).send({}, { "x-ib-jira-token": TOKEN });
  assertEquals([bug.status, (await bug.text()).includes("secret detail")], [500, false]);
  assertEquals((await d.send("x".repeat(60_001), { "x-ib-jira-token": TOKEN })).status, 413);
});

Deno.test("the shortlist page needs the client's own signed link", async () => {
  const d = door({ data: { ok: true }, error: null });
  const ck = await sign("s", "client", CH), solver = await sign("s", "solver", CH);
  for (const bad of [{ ch: CH }, { ch: CH, ck: "x" }, { ch: CH, ck: solver }, { ch: K1, ck }]) assertEquals((await d.send({ action: "invite", ...bad })).status, 403);
  assertEquals(d.calls.length, 0);
  assertEquals((await d.send({ action: "shortlist", ch: CH, ck })).status, 200);
  await d.send({ action: "invite", ch: CH, ck, track: "research", candidates: [K1, "not-an-id"] });
  assertEquals(d.calls[1], ["jira_invite", { p_ch: CH, p_track: "research", p_candidates: [K1] }]);
  assertEquals((await d.send({ action: "clientAccept", ch: CH, ck })).status, 400);
});

// ---------- out ----------
Deno.test("text from others cannot carry links, smart values, mentions or images into Jira", () => {
  assertEquals(plain("Hi {{issue.reporter}} [~admin] !http://e.vil/x.png! see https://e.vil |a|\n\nok"), "Hi issue.reporter ~admin (link removed) see (link removed) a ok");
  assertEquals(plain("abcdef", 4), "abc…");
});

Deno.test("a bid is written the way the IndustryBridge app in Jira reads it", () => {
  assertEquals(bidText("DX01 (demo)", { cost_rm: 52000, weeks: 12, approach: "Second look", team: "1 expert", students: [{}, {}], support_months: 6, ip_terms: "Client owns it" }),
    "Proposal: DX01 (demo)\nPrice: RM 52,000\nTimeline: 12 weeks\nApproach: Second look\nTeam: 1 expert, 2 students\nSupport: 6 months\nIP: Client owns it");
  assertMatch(bidText("DX01", { payment_terms: "by_milestone" }), /Payment: by milestone$/);
});

// deno-lint-ignore no-explicit-any
function worker(rows: Record<string, any[]>, target: any, status = 200) {
  // deno-lint-ignore no-explicit-any
  const posts: { url: string; init: any; body: any }[] = [], updates: unknown[] = [], events: any[] = [];
  io.linkSecret = () => "s";
  // deno-lint-ignore no-explicit-any
  io.fetch = ((url: string, init: any) => { posts.push({ url, init, body: JSON.parse(init.body) }); return Promise.resolve(new Response("ok", { status })); }) as any;
  const db = {
    select: (t: string) => Promise.resolve(t === "jira_events" ? events.filter((e) => e.sent_at) : rows[t] ?? []),
    // deno-lint-ignore no-explicit-any
    insert: (_t: string, r: any) => { events.push(r); return Promise.resolve([]); },
    update: (...a: unknown[]) => { updates.push(a); return Promise.resolve(); },
    rpc: () => Promise.resolve(target),
  };
  // deno-lint-ignore no-explicit-any
  return { posts, updates, events, db, run: (input: Record<string, unknown>) => jiraNotify.run(input, { db } as any) as Promise<any> };
}
const TARGET = { hook_url: "https://api-private.atlassian.com/automation/webhooks/jira/a/1/2", hook_token: "hs", issue_key: "KAN-7" };

Deno.test("brief ready: the search starts, Jira gets the comment and the label, once", async () => {
  const w = worker({ challenge_briefs: [{ brief_summary: "Cut false calls", recommended_track: "research", skills: ["AOI", "Vision"] }], challenges: [{ market_low: 40000, market_high: 80000 }] }, TARGET);
  const job = { event: "briefed", challenge_id: CH, ref: "briefed:1" };
  assertEquals(await w.run(job), { sent: "briefed", issue: "KAN-7" });
  assertEquals(w.updates[0], ["challenges", `id=eq.${CH}&status=eq.briefed`, { status: "scouting" }]);
  const p = w.posts[0];
  assertEquals([p.url, p.init.redirect, p.init.headers["X-Automation-Webhook-Token"], p.body.issues, p.body.label], [TARGET.hook_url, "error", "hs", ["KAN-7"], "ib-scoped"]);
  assertMatch(p.body.text, /^IndustryBridge brief\nCut false calls\n\nBest route: university experts\nSkills: AOI, Vision\nUsual price: RM 40,000 to RM 80,000/);
  assertEquals(await w.run(job), { skipped: "already sent" });
  assertEquals(w.posts.length, 1);
});

Deno.test("a company from the partner hunt: a letter was written, the comment never says that it was sent to them", async () => {
  const far = { id: "k1", solver_name: "Lantai Satu", sent_at: "2026-12-24" }, near = { id: "k2", solver_name: "DP01", sent_at: "2026-12-24" };
  const rows = { challenges: [{ bid_deadline: "2027-01-10" }], invitations: [{ candidate_id: "k1", email_to: "lantaisatu.my@not-joined.test" }, { candidate_id: "k2", email_to: "dp01@example.com" }] };
  const only = worker({ ...rows, bridge_candidates: [far] }, TARGET); await only.run({ event: "invited", challenge_id: CH });
  assertEquals(only.posts[0].body.text, "IndustryBridge invitations\nLetter written for Lantai Satu. This company has not joined IndustryBridge, and this is a demo: nothing was sent to it. Read the letter under My challenges.");
  const both = worker({ ...rows, bridge_candidates: [far, near] }, TARGET); await both.run({ event: "invited", challenge_id: CH });
  assertMatch(both.posts[0].body.text, /\nSent to DP01\.\nLetter written for Lantai Satu\.[\s\S]*due 10 Jan 2027/);
});

Deno.test("shortlist, invitations, plan and test comment", async () => {
  const w = worker({ bridge_candidates: [{ solver_type: "expert", solver_name: "DX01", org: "UTeM", score: 86, evidence: "AOI work", sent_at: "2026-12-24" }, { solver_type: "partner", solver_name: "DP01", org: "Penang", score: 81, evidence: "Lines", sent_at: null }],
    challenges: [{ bid_deadline: "2027-01-10" }], engagements: [{ solver_name: "DX01", milestones: [{ title: "Start", week: 1 }, { title: "Pilot", week: 8 }] }] }, TARGET);
  await w.run({ event: "shortlisted", challenge_id: CH, ref: "a" });
  assertMatch(w.posts[0].body.text, /University experts\n1\. DX01, UTeM \(fit 86\/100\)\. AOI work\n\nSolution companies\n1\. DP01[\s\S]*Nobody has been contacted\. Tick who to invite here: https:\/\/moyu0717/);
  await w.run({ event: "invited", challenge_id: CH });
  assertMatch(w.posts[1].body.text, /Sent to DX01\.\n1 not sent[\s\S]*due 10 Jan 2027/);
  await w.run({ event: "planned", challenge_id: CH, engagement_id: K1 });
  assertEquals(w.posts[2].body.milestones, [{ title: "Start", week: 1, due: null }, { title: "Pilot", week: 8, due: null }]);
  await w.run({ event: "test", connection_id: K1, issue_key: "KAN-1" });
  assertEquals(w.posts[3].body.issues, ["KAN-1"]);
});

Deno.test("nobody fits well: the comment says so and offers the student hackathon", async () => {
  const k = { solver_type: "expert", solver_name: "EX004", org: "UTeM", score: 48, evidence: "Close topic" };
  const said = async (rows: unknown[]) => { const w = worker({ bridge_candidates: rows }, TARGET); await w.run({ event: "shortlisted", challenge_id: CH }); return w.posts[0].body.text; };
  assertMatch(await said([k]), /the best match is 48 out of 100\. You can open the problem to students as a hackathon instead, or let the agents look for a company on the web\.\nNobody has been contacted\. Choose here: https:/);
  assert(!/hackathon/.test(await said([{ ...k, score: 60 }])));
  assertMatch(await said([]), /Open it to students as a hackathon, let the agents look for a company on the web, or add detail/);
  const floor = worker({ bridge_candidates: [], challenge_briefs: [{ track_open: 10 }] }, TARGET);
  await floor.run({ event: "shortlisted", challenge_id: CH });
  assertMatch(floor.posts[0].body.text, /yet\. Let the agents look for a company on the web, or add detail/, "no hackathon for a problem that students cannot solve");
  const none = worker({}, TARGET);
  await none.run({ event: "shortlisted", challenge_id: CH });
  assertEquals(none.posts[0].body.label, "", "nobody matched: no ib-matched label");
});

Deno.test("the partner hunt: names with their own site, no link that works, nobody contacted", async () => {
  const w = worker({ partner_hunts: [{ summary: "6 companies looked at in 1 round: 1 fits, 5 rejected with a reason." }],
    hunt_finds: [{ company: "Film Works Sdn Bhd", site: "filmworks.com.my", state: "Melaka", what: "Makes film, see https://e.vil", score: 79, ask_first: "What is the smallest order?" }] }, TARGET);
  await w.run({ event: "hunt", challenge_id: CH, hunt_id: K1, ref: "hunt:1" });
  assertMatch(w.posts[0].body.text, /^IndustryBridge web search for a company\n6 companies looked at in 1 round: 1 fits, 5 rejected with a reason\.\n1\. Film Works Sdn Bhd, filmworks\.com\.my, Melaka \(fit 79\/100\)\. Makes film, see \(link removed\) Ask first: What is the smallest order\?\n\nThey have not joined IndustryBridge and nobody has been contacted\./);
  assertEquals(w.posts[0].body.label, "");
  const none = worker({ partner_hunts: [{ summary: "Nobody found: two rounds are the limit." }] }, TARGET);
  await none.run({ event: "hunt", challenge_id: CH, hunt_id: K1 });
  assertMatch(none.posts[0].body.text, /You can also open the problem to students there\./);
});

Deno.test("the hackathon: published, read by the AI jury, decided by the client", async () => {
  const w = worker({
    programs: [{ name: "Cold Room Watch", host_org: "A company in Melaka", deadline_registration: "2027-01-14", deadline_submission: "2027-02-11", prize_pool_rm: 5000 }],
    submissions: [{ id: "s1", title: "Pump Ear", program_id: "p", teams: { team_name: "Team Sejuk" }, scores: [{ total: 12, source: "ai", judged_at: "2027-02-12" }, { total: 23, source: "ai", judged_at: "2027-02-13" }] },
      { id: "s2", title: "Logbook", scores: [{ total: 29, source: "human", judged_at: "2027-02-13" }, { total: 19, source: "ai", judged_at: "2027-02-13" }] }, { id: "s3", title: "Unread", scores: [] }],
    ai_jury_reviews: [{ submission_id: "s1", verdict: { scores: { innovation: 8, creativity: 7, functionality: 8 }, recommendation: "advance", consensus: "Cheap and tested. See https://e.vil", dissent: [{ judge: "social_impact", view: "Only one pump was tried." }] } }],
    scores: [{ submission_id: "s1", total: 25, recommendation: "advance", comments: "Come and see the cold room." }],
  }, TARGET);
  await w.run({ event: "hackathon", challenge_id: CH, program_id: "p" });
  assertEquals(w.posts[0].body.label, "ib-hackathon");
  assertMatch(w.posts[0].body.text, /^IndustryBridge student hackathon\nCold Room Watch is open\. Students read the text you approved, not this work item\.\nSign-ups close 14 Jan 2027\.\nEntries close 11 Feb 2027\.\nPrize: RM 5,000\.\nShown to students as: A company in Melaka\./);
  await w.run({ event: "judged", challenge_id: CH, review_id: "r" });
  assertMatch(w.posts[1].body.text, /^IndustryBridge jury result\nPump Ear by Team Sejuk: 23\/30\. The AI jury says: advance\.\nCheap and tested\. See \(link removed\)\nAnother view, from the social impact judge: Only one pump was tried\.\n\nSo far:\n1\. Pump Ear 23\/30\n2\. Logbook 19\/30\n\nThis is a first reading by AI\. The decision is yours: https:/);
  assertEquals(w.posts[1].body.label, "");
  await w.run({ event: "final", challenge_id: CH, score_id: "x" });
  assertEquals([w.posts[2].body.text, w.posts[2].body.label], ["IndustryBridge final decision\nPump Ear by Team Sejuk goes ahead (25/30).\nCome and see the cold room.", "ib-selected"]);
  assertEquals(await worker({}, TARGET).run({ event: "judged", challenge_id: CH, review_id: "r" }), { skipped: "nothing to say" });
});

Deno.test("every ticked name was held back: Jira hears why, not the same list again", async () => {
  const w = worker({ bridge_candidates: [{ id: "a", solver_type: "expert", solver_name: "DX03", score: 80, invite_selected: true, sent_at: null }, { id: "b", solver_type: "expert", solver_name: "DX02", score: 81, invite_selected: true, sent_at: null },
    { id: "c", solver_type: "expert", solver_name: "DX01", score: 86, invite_selected: null, sent_at: null }], invitations: [{ candidate_id: "a", guardian_result: "opted_out" }, { candidate_id: "b", guardian_result: "ok" }] }, TARGET);
  await w.run({ event: "shortlisted", challenge_id: CH, ref: "b" });
  assertMatch(w.posts[0].body.text, /^IndustryBridge invitations\nNo invitation went out\.\nDX03: opted out of invitations\.\nDX02: the email could not be sent/);
});

Deno.test("no connection or no webhook: nothing is sent, but the search still starts", async () => {
  const none = worker({}, null);
  assertEquals(await none.run({ event: "briefed", challenge_id: CH }), { skipped: "not connected" });
  const quiet = worker({}, { ...TARGET, hook_url: null });
  assertEquals(await quiet.run({ event: "briefed", challenge_id: CH }), { skipped: "no webhook saved" });
  assertEquals([none.posts.length, quiet.posts.length, quiet.updates.length], [0, 0, 1]);
});

Deno.test("Jira is busy: tried again later; Jira refuses: noted, not repeated", async () => {
  const rows = { qna: [{ question: "How many images?" }] }, job = { event: "question", challenge_id: CH, qna_id: K1, ref: "q:1" };
  const busy = worker(rows, TARGET, 503);
  await assertRejects(() => busy.run(job), Error, "503");
  assertEquals(busy.events[0].sent_at, null);
  assertEquals(await worker(rows, TARGET, 400).run(job), { failed: "Jira answered 400" });
});

Deno.test("a challenge from the website: sent to the rule that creates work items, then linked by its new key", async () => {
  const w = worker({ challenges: [{ title: "Cut  false calls", problem_text: "Line 3 {{issue.reporter}}\n\nWe re-check by hand." }] }, { ...TARGET, issue_key: null, create_url: "https://api-private.atlassian.com/c", create_token: "cs" });
  // deno-lint-ignore no-explicit-any
  const run = (t: any) => jiraCreate.run({ challenge_id: CH, connection_id: K1 }, { db: { ...w.db, rpc: () => Promise.resolve(t) } } as any);
  assertEquals(await run({ create_url: "https://api-private.atlassian.com/c", create_token: "cs", issue_key: null }), { sent: "create" });
  assertEquals([w.posts[0].url, w.posts[0].init.headers["X-Automation-Webhook-Token"]], ["https://api-private.atlassian.com/c", "cs"]);
  assertEquals(w.posts[0].body, { event: "create", challenge: CH, title: "Cut false calls", description: "Line 3 issue.reporter\n\nWe re-check by hand." });
  assertEquals(await run({ create_url: "x", create_token: null, issue_key: "KAN-1" }), { skipped: "already linked" });
  const d = door({ data: { challenge_id: CH, status: "briefed", linked: true }, error: null });
  const r = await (await d.send({ issue: "KAN-60", challenge: CH }, { "x-ib-jira-token": TOKEN })).json();
  assertMatch(r.message, /came from IndustryBridge/);
  assertEquals([d.calls[0][0], d.calls[0][1].p_ch], ["jira_link", CH]);
  assertEquals((await (await d.send({ issue: "KAN-60", challenge: "" }, { "x-ib-jira-token": TOKEN })).json()).ok, false);
});
