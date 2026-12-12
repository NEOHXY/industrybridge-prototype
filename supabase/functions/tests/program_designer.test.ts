// deno test supabase/functions/tests/   (no keys, no network)
import { assert, assertEquals } from "jsr:@std/assert@1";
import { createLlm } from "../_shared/llm/router.ts";
import { MemoryStore } from "../_shared/llm/store.ts";
import { MemoryJobsStore, runWorker } from "../_shared/agents/framework.ts";
import { AGENTS } from "../_shared/agents/registry.ts";
import { factWarnings, pickLibrary } from "../_shared/agents/program_designer.ts";
import type { Db } from "../_shared/db.ts";

const KEYS: Record<string, string> = { GROQ_API_KEY: "k", GEMINI_API_KEY: "k", ILMU_API_KEY: "k", MISTRAL_API_KEY: "k" };
const PLAN = "33333333-3333-3333-3333-333333333333";
const LIB = [
  { code: "H001", title: "PayHack 2023", organiser: "PayNet", topic: "Fintech", date_label: "May 2023", participants: 440, prize: "RM20,000 grand prize", source_url: "https://x" },
  { code: "H002", title: "Melaka Smart Tourism Jam", organiser: "UTeM", topic: "Tourism", date_label: "Aug 2025", participants: 120, prize: null, source_url: "https://y" },
];

function designFetch(seen: any[], opts: { badPoster?: boolean; ilmuDown?: boolean } = {}) {
  return (async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    const all = body.messages.map((m: any) => m.content).join("\n");
    seen.push({ url, model: body.model, all });
    if (opts.ilmuDown && url.includes("ilmu")) return new Response("down", { status: 503 });
    let out: unknown;
    if (/program_designer/.test(all)) out = { program_name: "Melaka AI Tourism Challenge", theme: "AI for tourism", objective: "o", description: "d",
      tracks: ["Smart tourism", "Heritage"], skills: ["Python"], format: "hybrid", duration_weeks: 6, min_team_size: 2, max_team_size: 4,
      audience: "UTeM students", keywords: ["tourism", "melaka", "AI"] };
    else if (/timelines/.test(all)) out = { milestones: [{ week: 1, title: "Kick-off", description: "k" }, { week: 6, title: "Demo day", description: "On 15 March [venue]" }] };
    else if (/rubrics/.test(all)) out = { criteria: [{ name: "innovation", what_good_looks_like: "x", weight: 40 }, { name: "creativity", what_good_looks_like: "x", weight: 30 }, { name: "functionality", what_good_looks_like: "x", weight: 30 }] };
    else if (/poster copy/.test(all)) out = opts.badPoster ? "not json" : { headline: "Code Melaka Forward", tagline: "t", call_to_action: "Join now" };
    else if (/Bahasa Malaysia/.test(all)) out = { email_subject: "Jemputan", email_body: "b", social_post: "s" };
    else if (/outreach/.test(all)) out = { email_subject: "Invite", email_body: "Win RM50,000! [prize]", social_post: "s" };
    else out = {};
    return Response.json({ choices: [{ message: { content: typeof out === "string" ? out : JSON.stringify(out) } }] });
  }) as unknown as typeof fetch;
}
function fakeDb() {
  const updates: any[] = [];
  const db = {
    async select(table: string): Promise<any[]> {
      if (table === "ai_plans") return [{ id: PLAN, brief: "a 6-week AI for Melaka tourism challenge for UTeM students", status: "generating" }];
      if (table === "hackathon_library") return LIB;
      return [];
    },
    async insert() { return []; },
    async update(_t: string, _f: string, patch: any) { updates.push(structuredClone(patch)); },
    async rpc() { return null; },
  } as unknown as Db;
  return { db, updates };
}
async function runJob(opts: { badPoster?: boolean; ilmuDown?: boolean } = {}) {
  const seen: any[] = [];
  const { db, updates } = fakeDb();
  const jobs = new MemoryJobsStore();
  jobs.enqueue("program.design", { plan_id: PLAN });
  const llm = createLlm({ store: new MemoryStore(), env: (k) => KEYS[k], fetch: designFetch(seen, opts) });
  const [r] = await runWorker({ jobs, llm, agents: AGENTS, db });
  return { r, seen, updates, last: updates[updates.length - 1] };
}

Deno.test("program.design: one line -> plan, milestones, rubric, poster copy, outreach EN+BM; saved part by part", async () => {
  const { r, updates, last } = await runJob();
  assertEquals(r.status, "done");
  assertEquals(last.status, "ready");
  assertEquals(last.sections, { plan: "ready", milestones: "ready", rubric: "ready", poster_copy: "ready", outreach: "ready" });
  assert(updates.length >= 5, "page fills in live: one save per part");
  assertEquals(updates[0].sections, { plan: "ready" });
  assertEquals(last.draft.plan.program_name, "Melaka AI Tourism Challenge");
  assertEquals(last.draft.outreach.bm.email_subject, "Jemputan");
  assertEquals(last.draft.library_refs.map((x: any) => x.code), ["H002"]);
});

Deno.test("program.design: invented prize and date are flagged, placeholders are fine", async () => {
  const { last } = await runJob();
  const w = last.draft.warnings.join("\n");
  assert(w.includes('"RM50,000"'));
  assert(w.includes('"15 March"'));
  assert(!w.includes("[prize]"));
});

Deno.test("program.design: a failed part does not sink the draft; BM is optional", async () => {
  const { r, last } = await runJob({ badPoster: true, ilmuDown: true });
  assertEquals(r.status, "done");
  assertEquals(last.status, "ready");
  // poster copy: invalid JSON from every model -> failed section, others still ready
  assertEquals(last.sections.poster_copy, "failed");
  assertEquals(last.sections.milestones, "ready");
});

Deno.test("pickLibrary ranks by shared words; factWarnings allows amounts from the library", () => {
  assertEquals(pickLibrary(LIB, ["fintech payments"]).map((x) => x.code), ["H001"]);
  assertEquals(factWarnings("x", "Past winner got RM20,000 grand prize", "PayHack prize RM20,000 grand prize"), []);
  assertEquals(factWarnings("x", "Win RM 5,000", "brief").length, 1);
});
