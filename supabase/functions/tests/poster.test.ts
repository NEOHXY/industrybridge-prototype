// poster.design (#16 part 4): templates + text-free backgrounds. No keys, no network.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { createLlm } from "../_shared/llm/router.ts";
import { MemoryStore } from "../_shared/llm/store.ts";
import { createImage, IMAGE_MODELS } from "../_shared/llm/image.ts";
import { MemoryJobsStore, runWorker } from "../_shared/agents/framework.ts";
import { AGENTS } from "../_shared/agents/registry.ts";
import { CANDIDATES, cleanBrief, CODE_BGS, drawPrompt, factsFrom, MAX_DRAWS, norm, STYLES, yes } from "../_shared/agents/poster.ts";
import type { Db } from "../_shared/db.ts";

const KEYS: Record<string, string> = { GROQ_API_KEY: "k", GEMINI_API_KEY: "k", CF_API_TOKEN: "t", CF_ACCOUNT_ID: "a" };
const PROGRAM = {
  id: "p1", code: "P009", name: "Melaka AI Tourism Challenge", theme: "AI for tourism", description: "d", tracks: ["Heritage"],
  starts_on: "2027-03-01", ends_on: "2027-04-12", deadline_registration: "2027-02-20", prize_pool_rm: 10000, format: "hybrid", host_org: "UTeM",
};
const BRIEF = { headline: "Hack Melaka", tagline: "Build AI for heritage tourism", kicker: "Hackathon 2027", palette: ["#0B132B", "#F4A261", "#E9F5DB"],
  template: "songket", scene: "Melaka river at sunset with trishaws", icons: ["landmark", "cpu", "nope"] };

Deno.test("poster helpers: brief clean-up, text-free prompts, facts only from the database", () => {
  const b = cleanBrief({ ...BRIEF, palette: ["#0b132b", "red"], template: "comic" }, "x");
  assertEquals(b.palette.length, 3);
  assertEquals(b.template, "editorial");             // unknown template -> default
  assertEquals(b.icons, ["landmark", "cpu"]);
  assertEquals(cleanBrief({}, "Fallback").headline, "Fallback");
  const good = cleanBrief(BRIEF, "x");
  const p0 = drawPrompt(good, 0), p1 = drawPrompt(good, 1);
  assert(p0.includes(STYLES.songket) && p0.includes("no text") && !p0.includes("Hack Melaka"), "style in, headline never in the prompt");
  assert(p0 !== p1, "candidates use different framings");
  assert(drawPrompt(good, 0, true).includes("not even tiny"));
  const f = factsFrom(PROGRAM, ["PayNet"], "https://ib.example/");
  assertEquals(f.dates, "1 Mar 2027 – 12 Apr 2027");
  assertEquals(f.register_by, "Register by 20 Feb 2027");
  assertEquals(f.prize, "RM 10,000 prize pool");
  assertEquals(f.link, "https://ib.example/?program=P009");
  const none = factsFrom({ id: "p2", name: "x" }, [], "https://ib.example");
  assertEquals(Object.keys(none), ["link"]);   // missing facts are left out, never invented
  assertEquals(norm("Hack  melaka!"), "HACKMELAKA");
  assert(yes("true") && yes("a sign") && !yes("no") && !yes(""));
});

// ---------- the whole pipeline through the worker ----------

function world(reads: string[]) {
  const poster: any = { id: "po1", program_id: "p1", status: "generating", step: "brief", tries: 0, drafts: [], qa: [], headline_in_html: false, chosen: null, is_demo: true };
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
      out = { text_seen: read, any_text: read !== "", garbled: false, unsafe: false };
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

async function pick(w: ReturnType<typeof world>, draft: number, template: string) {
  // what choose_poster does in SQL for an AI background
  Object.assign(w.poster, { template, chosen: draft, image_url: null, status: "generating", step: "final" });
  w.jobs.enqueue("poster.design", { poster_id: "po1" });
  await drain(w);
}
async function askAi(w: ReturnType<typeof world>) {
  // what request_ai_backgrounds does in SQL
  Object.assign(w.poster, { status: "generating", step: "draw" });
  w.jobs.enqueue("poster.design", { poster_id: "po1" });
  await drain(w);
}
const aiDrafts = (w: ReturnType<typeof world>) => w.poster.drafts.filter((d: any) => d.kind !== "code");

Deno.test("poster.design: brief -> 3 code backgrounds at once, no image calls, facts from the database", async () => {
  const w = world([""]);
  await drain(w);
  assertEquals([w.poster.status, w.poster.step, w.poster.template], ["ready", "pick", "songket"]);
  assertEquals(w.poster.drafts.map((d: any) => d.style), CODE_BGS.songket);
  assert(w.poster.drafts.every((d: any) => d.kind === "code" && d.qa.ok && Number.isInteger(d.seed)));
  assertEquals(w.seen.filter((s) => s.image).length, 0);
  assertEquals(w.poster.layers.facts.prize, "RM 10,000 prize pool");
  assertEquals(w.poster.layers.facts.sponsors, "Sponsors: PayNet");
});

Deno.test("poster.design: AI backgrounds on request -> 3 clean ones -> organiser picks -> Phoenix final", async () => {
  const w = world([""]);
  await drain(w);
  await askAi(w);
  assertEquals([w.poster.status, w.poster.step], ["ready", "pick"]);
  assertEquals(aiDrafts(w).length, CANDIDATES);
  assert(aiDrafts(w).every((d: any) => d.qa.ok && d.prompt && Number.isInteger(d.seed)));
  assertEquals(w.poster.drafts.length, 3 + CANDIDATES, "code backgrounds stay");
  await pick(w, 4, "editorial");
  assertEquals([w.poster.status, w.poster.step], ["ready", "done"]);
  assertEquals(w.poster.image_model, IMAGE_MODELS.phoenix.model);
  assertEquals(w.poster.image_url, "https://s/posters/po1/final-5.png");
});

Deno.test("poster.design: an AI background with drawn text is dropped and redrawn more strictly", async () => {
  const w = world(["HACKATIHOM", "", ""]);
  await drain(w);
  await askAi(w);
  const ai = aiDrafts(w);
  assertEquals(ai.length, CANDIDATES + 1);
  assertEquals(ai[0].qa.ok, false);
  assert(ai[1].prompt.includes("not even tiny"));
  assert(w.poster.qa.some((q: any) => q.ok === false && /HACKATIHOM/.test(q.detail)));
});

Deno.test("poster.design: no clean AI background in 6 draws -> still ready with the code backgrounds", async () => {
  const w = world(["ABC"]);
  await drain(w);
  await askAi(w);
  assertEquals([w.poster.status, w.poster.step], ["ready", "pick"]);
  assertEquals(aiDrafts(w).length, MAX_DRAWS);
  assert(w.poster.qa.some((q: any) => /code backgrounds remain/.test(q.detail ?? "")));
});
