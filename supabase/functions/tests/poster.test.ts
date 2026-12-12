// poster.design (#16 part 3): no keys, no network.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { createLlm } from "../_shared/llm/router.ts";
import { MemoryStore } from "../_shared/llm/store.ts";
import { createImage, IMAGE_MODELS } from "../_shared/llm/image.ts";
import { MemoryJobsStore, runWorker } from "../_shared/agents/framework.ts";
import { AGENTS } from "../_shared/agents/registry.ts";
import { cleanBrief, codeQa, contrast, drawable, drawPrompt, factsFrom, norm, typeset, yes } from "../_shared/agents/poster.ts";
import type { Db } from "../_shared/db.ts";

const KEYS: Record<string, string> = { GROQ_API_KEY: "k", GEMINI_API_KEY: "k", CF_API_TOKEN: "t", CF_ACCOUNT_ID: "a" };
const PROGRAM = {
  id: "p1", code: "P009", name: "Melaka AI Tourism Challenge", theme: "AI for tourism", description: "d", tracks: ["Heritage"],
  starts_on: "2027-03-01", ends_on: "2027-04-12", deadline_registration: "2027-02-20", prize_pool_rm: 10000, format: "hybrid", host_org: "UTeM",
};
const BRIEF = { headline: "Hack Melaka", tagline: "Build AI for heritage tourism", palette: ["#0B132B", "#F4A261", "#E9F5DB"],
  style: "flat vector", image_prompt: "Melaka river at sunset with trishaws", headline_zone: "top", font: "Poppins", icons: ["landmark", "cpu", "nope"] };

Deno.test("poster helpers: drawable headline, brief clean-up, facts only from the database", () => {
  assert(drawable("Hack Melaka 2027"));
  assert(!drawable("Hackathon untuk pelajar Melaka tahun ini"));   // > 5 words
  assert(!drawable("黑客松"));
  const b = cleanBrief({ ...BRIEF, palette: ["#0b132b", "red"], font: "Comic Sans" }, "x");
  assertEquals(b.palette.length, 3);
  assertEquals(b.font, "Poppins");
  assertEquals(b.icons, ["landmark", "cpu"]);
  const f = factsFrom(PROGRAM, ["PayNet"], "https://ib.example/");
  assertEquals(f.dates, "1 Mar 2027 – 12 Apr 2027");
  assertEquals(f.register_by, "Register by 20 Feb 2027");
  assertEquals(f.prize, "RM 10,000 prize pool");
  assertEquals(f.link, "https://ib.example/?program=P009");
  const none = factsFrom({ id: "p2", name: "x" }, [], "https://ib.example");
  assertEquals(Object.keys(none), ["link"]);   // missing facts are left out, never invented
  assertEquals(norm("Hack  melaka!"), "HACKMELAKA");
});

Deno.test("typesetter: every text layer passes 4.5:1, stays in frame, and facts equal the database", () => {
  const b = cleanBrief(BRIEF, "x");
  const facts = factsFrom(PROGRAM, ["PayNet", "Maxis"], "https://ib.example");
  const layout = typeset(b, facts, "https://img", false);
  assertEquals(Object.keys(layout.formats), ["square", "story", "a4"]);
  assert(codeQa(layout, facts).every((c) => c.ok), JSON.stringify(codeQa(layout, facts)));
  assert(contrast(layout.colors.ink, layout.colors.backing) >= 4.5);
  assert(!layout.formats.square.some((l) => l.role === "headline"), "drawn headline is not repeated in HTML");
  // a pale palette still gets a readable backing
  const pale = typeset(cleanBrief({ ...BRIEF, palette: ["#FFFFFF", "#FAFAFA", "#F0F0F0"] }, "x"), facts, "u", true);
  assert(codeQa(pale, facts).every((c) => c.ok));
  assert(pale.formats.story.some((l) => l.role === "headline"));
  // a changed fact is caught
  const bad = structuredClone(layout);
  bad.formats.a4.find((l) => l.role === "prize")!.text = "RM 50,000 prize pool";
  assert(codeQa(bad, facts).some((c) => !c.ok && c.check === "facts"));
});

// ---------- the whole pipeline through the worker ----------

function world(reads: string[]) {
  const poster: any = { id: "po1", program_id: "p1", status: "generating", step: "brief", tries: 0, drafts: [], qa: [], headline_in_html: false, is_demo: true };
  const jobs = new MemoryJobsStore();
  jobs.enqueue("poster.design", { poster_id: "po1" });
  const uploads: string[] = [];
  const db = {
    async select(table: string): Promise<any[]> {
      if (table === "posters") return [structuredClone(poster)];
      if (table === "programs") return [PROGRAM];
      if (table === "ai_plans") return [{ draft: { poster_copy: { headline: "Hack Melaka" } } }];
      if (table === "sponsor_outreach") return [{ sponsors: { name: "PayNet" } }];
      return [];
    },
    async insert(table: string, rows: any[]) { if (table === "jobs") for (const r of rows) jobs.enqueue(r.kind, r.payload); return []; },
    async update(_t: string, _f: string, patch: any) { Object.assign(poster, structuredClone(patch)); },
    async rpc() { return null; },
  } as unknown as Db;
  const seen: any[] = [];
  const f = (async (url: string, init: RequestInit) => {
    if (url.includes("/ai/run/")) {
      seen.push({ image: url.split("/ai/run/")[1] });
      return Response.json({ result: { image: btoa("\x89PNG" + "x".repeat(200)) } });
    }
    const body = JSON.parse(init.body as string);
    const all = JSON.stringify(body.messages);
    seen.push({ model: body.model, vision: all.includes("image_url") });
    let out: unknown = {};
    if (all.includes("art director")) out = BRIEF;
    else if (all.includes("image_url")) {
      const read = reads.length > 1 ? reads.shift()! : reads[0];
      out = { headline_read: read, other_text: false, garbled_text: false, text_over_subject: false, unsafe: false };
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(out) } }] });
  }) as unknown as typeof fetch;
  const store = new MemoryStore();
  const llm = createLlm({ store, env: (k) => KEYS[k], fetch: f });
  const image = createImage({ store, env: (k) => KEYS[k], fetch: f });
  const files = new Map<string, Uint8Array>();
  const storage = {
    async upload(b: string, p: string, bytes: Uint8Array) { uploads.push(`${b}/${p}`); files.set(`https://s/${b}/${p}`, bytes); return `https://s/${b}/${p}`; },
    async read(url: string) { return { bytes: files.get(url)!, mime: "image/png" }; },
  };
  return { poster, jobs, db, llm, image, storage, seen, uploads };
}

async function drain(w: ReturnType<typeof world>) {
  for (let i = 0; i < 20; i++) {
    const r = await runWorker({ jobs: w.jobs, llm: w.llm, agents: AGENTS, db: w.db, image: w.image, storage: w.storage });
    if (!r.length) break;
    assert(r.every((x) => x.status === "done"), JSON.stringify(r));
  }
}

Deno.test("poster.design: brief -> draft read correctly -> Phoenix final -> typeset, ready for approval", async () => {
  const w = world(["HACK MELAKA"]);
  await drain(w);
  assertEquals(w.poster.status, "ready");
  assertEquals(w.poster.step, "done");
  assertEquals(w.poster.image_model, IMAGE_MODELS.phoenix.model);
  assertEquals(w.poster.image_url, "https://s/posters/po1/final.png");
  assertEquals(w.poster.headline_in_html, false);
  const sq = w.poster.layers.formats.square;
  assertEquals(sq.find((l: any) => l.role === "prize").text, "RM 10,000 prize pool");
  assertEquals(sq.find((l: any) => l.role === "sponsors").text, "Sponsors: PayNet");
  assert(w.seen.some((s) => s.vision));
});

Deno.test("poster.design: a misspelt headline is redrawn; 3 failures -> text-free background + HTML headline", async () => {
  const w = world(["HACK MELAKKA", "HAK MELAKA", "HACK  MALAKA", ""]);
  await drain(w);
  assertEquals(w.poster.status, "ready");
  assertEquals(w.poster.tries, 3);
  assertEquals(w.poster.headline_in_html, true);
  assertEquals(w.poster.drafts.length, 4);
  assert(w.poster.drafts[3].plain);
  assert(w.poster.layers.formats.a4.some((l: any) => l.role === "headline" && l.text === "Hack Melaka"));
  assert(!w.seen.some((s) => s.image === IMAGE_MODELS.phoenix.model), "no Phoenix final when the headline is HTML");
});

Deno.test("poster.design: second try passes after one misread", async () => {
  const w = world(["HACK MELAKKA", "HACK MELAKA"]);
  await drain(w);
  assertEquals([w.poster.status, w.poster.tries, w.poster.headline_in_html], ["ready", 2, false]);
  assert(w.poster.qa.some((q: any) => q.ok === false && /MELAKKA/.test(q.detail)));
});

Deno.test("qa_reviewer: loose yes/no fields (a model wrote the garbled text into a boolean), no text-bearing objects in prompts", () => {
  assertEquals([yes(true), yes(false), yes("false"), yes("No"), yes(""), yes("fnovdah ievs"), yes("true")], [true, false, false, false, false, true, true]);
  assert(/No screens, monitors, signs/.test(drawPrompt(cleanBrief(BRIEF, "x"), true)));
});
