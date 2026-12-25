// deno test supabase/functions/tests/   (no keys, no network)
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { createLlm, LlmError } from "../_shared/llm/router.ts";
import { MemoryStore } from "../_shared/llm/store.ts";
import { MemoryJobsStore, runWorker } from "../_shared/agents/framework.ts";
import { AGENTS } from "../_shared/agents/registry.ts";
import type { Db } from "../_shared/db.ts";

const KEYS: Record<string, string> = { GEMINI_API_KEY: "k", ILMU_API_KEY: "k" };
const vec = (n: number) => Array.from({ length: n }, (_, i) => i / n);

function embedFetch(plan: Record<string, number | "ok">, seen: any[] = []) {
  return (async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    seen.push({ url, body });
    const r = plan[body.model] ?? "ok";
    if (r !== "ok") return new Response("err", { status: r });
    const dims = body.model.endsWith("bge-m3") ? 1024 : body.dimensions;
    return Response.json({ data: body.input.map((_: string, i: number) => ({ index: i, embedding: vec(dims) })), usage: { prompt_tokens: 7 } });
  }) as unknown as typeof fetch;
}

Deno.test("embed: Gemini 768 dims into `embedding`", async () => {
  const seen: any[] = [];
  const llm = createLlm({ store: new MemoryStore(), env: (k) => KEYS[k], fetch: embedFetch({}, seen) });
  const r = await llm.embed({ texts: ["a", "b"] });
  assertEquals([r.provider, r.dims, r.column, r.vectors.length], ["gemini", 768, "embedding", 2]);
  assertEquals(seen[0].body.dimensions, 768);
  assert(seen[0].url.endsWith("/openai/embeddings"));
});

Deno.test("embed: 429 on Gemini falls back to ILMU bge-m3 in its own column, logged", async () => {
  const store = new MemoryStore();
  const llm = createLlm({ store, env: (k) => KEYS[k], fetch: embedFetch({ "gemini-embedding-001": 429 }) });
  const r = await llm.embed({ texts: ["a"] });
  assertEquals([r.provider, r.dims, r.column, r.fallback], ["ilmu", 1024, "embedding_bge", true]);
  assertEquals(store.calls.map((c) => [c.provider, c.status, c.job_class]), [["gemini", 429, "ib:embed"], ["ilmu", 200, "ib:embed"]]);
});

Deno.test("embed: confidential text skips Gemini", async () => {
  const seen: any[] = [];
  const llm = createLlm({ store: new MemoryStore(), env: (k) => KEYS[k], fetch: embedFetch({}, seen) });
  const r = await llm.embed({ texts: ["secret brief"], confidential: true });
  assertEquals(r.provider, "ilmu");
  assert(!seen.some((s) => s.url.includes("googleapis")));
});

const CF = { ...KEYS, CF_API_TOKEN: "k", CF_ACCOUNT_ID: "acc" } as Record<string, string>;
Deno.test("embed: ILMU credit stopped -> confidential text goes to Cloudflare's bge-m3, same column, never Gemini", async () => {
  const store = new MemoryStore(), seen: any[] = [];
  store.tokensUsed = () => Promise.resolve(800_000);
  const llm = createLlm({ store, env: (k) => CF[k], fetch: embedFetch({}, seen) });
  const r = await llm.embed({ texts: ["secret brief"], confidential: true });
  assertEquals([r.provider, r.model, r.dims, r.column], ["cloudflare", "@cf/baai/bge-m3", 1024, "embedding_bge"]);
  assertEquals(seen.map((s) => s.url), ["https://api.cloudflare.com/client/v4/accounts/acc/ai/v1/embeddings"]);
});

Deno.test("embed: all down -> LlmError (caller uses keyword scoring)", async () => {
  const llm = createLlm({ store: new MemoryStore(), env: (k) => KEYS[k], fetch: embedFetch({ "gemini-embedding-001": 500, "bge-m3": 500 }) });
  const e = await assertRejects(() => llm.embed({ texts: ["a"] }), LlmError);
  assertEquals(e.code, "all_failed");
});

Deno.test("logging failure never breaks a model call", async () => {
  const store = new MemoryStore();
  store.logCall = () => Promise.reject(new Error("column does not exist"));
  const llm = createLlm({ store, env: (k) => KEYS[k], fetch: embedFetch({}) });
  const r = await llm.embed({ texts: ["a"] });
  assertEquals(r.provider, "gemini");
});

/** Fake Db: canned select results by table, records inserts. */
function fakeDb(selects: Record<string, any[]> = {}) {
  const inserts: { table: string; rows: any }[] = [];
  const db: Db = {
    async select(table) { return selects[table] ?? []; },
    async insert(table, rows) { inserts.push({ table, rows }); return []; },
    async update() {},
    async rpc() { return null as any; },
  };
  return { db, inserts };
}

Deno.test("worker: embed.experts embeds new/changed experts with every model, each in its own column", async () => {
  const { db, inserts } = fakeDb({
    experts: [
      { id: "e1", fields: ["Flood modelling"], university: "UTeM", publications: [{ title: "Rain", citations: 3 }], expert_embeddings: null },
      { id: "e2", fields: ["IoT"], university: "USM", publications: [], expert_embeddings: { fingerprint: "Fields: IoT\nUSM", model: "gemini-embedding-001 + bge-m3" } },
    ],
  });
  const jobs = new MemoryJobsStore();
  jobs.enqueue("embed.experts", {});
  const seen: any[] = [];
  const llm = createLlm({ store: new MemoryStore(), env: (k) => KEYS[k], fetch: embedFetch({}, seen) });
  const [r] = await runWorker({ jobs, llm, agents: AGENTS, db });
  assertEquals(r.status, "done");
  const ups = inserts.filter((i) => i.table === "expert_embeddings");
  assertEquals(ups.length, 1);
  const row = ups[0].rows[0];
  assertEquals(ups[0].rows.length, 1);
  assertEquals(row.expert_id, "e1");
  assert(row.embedding.startsWith("[") && row.embedding_bge.startsWith("["), "both columns filled");
  assertEquals(JSON.parse(row.embedding_bge).length, 1024);
  assertEquals(row.model, "gemini-embedding-001 + bge-m3");
  assertEquals((jobs.runs[0] as any).output, { experts: 2, embedded: 1, byModel: { "gemini-embedding-001": 1, "bge-m3": 1 } });
});

Deno.test("worker: an expert with only the Gemini vector gets just the bge-m3 one; Gemini's is kept", async () => {
  const { db, inserts } = fakeDb({
    experts: [{ id: "e2", fields: ["IoT"], university: "USM", publications: [], expert_embeddings: { fingerprint: "Fields: IoT\nUSM", model: "gemini-embedding-001" } }],
  });
  const jobs = new MemoryJobsStore();
  jobs.enqueue("embed.experts", {});
  const seen: any[] = [];
  const llm = createLlm({ store: new MemoryStore(), env: (k) => KEYS[k], fetch: embedFetch({}, seen) });
  await runWorker({ jobs, llm, agents: AGENTS, db });
  const row = inserts.find((i) => i.table === "expert_embeddings")!.rows[0];
  assert(!("embedding" in row), "the Gemini vector is not touched");
  assert(row.embedding_bge.startsWith("["));
  assertEquals(row.model, "gemini-embedding-001 + bge-m3");
  assertEquals(seen.map((x) => x.body.model), ["bge-m3"]);
});

Deno.test("worker: Cloudflare fills in for ILMU, and is not asked again for experts who have a vector", async () => {
  const run = async (model: string | null, plan: Record<string, number>) => {
    const { db, inserts } = fakeDb({
      experts: [{ id: "e2", fields: ["IoT"], university: "USM", publications: [], expert_embeddings: model && { fingerprint: "Fields: IoT\nUSM", model } }],
    });
    const jobs = new MemoryJobsStore(), seen: any[] = [];
    jobs.enqueue("embed.experts", {});
    const llm = createLlm({ store: new MemoryStore(), env: (k) => CF[k], fetch: embedFetch(plan, seen) });
    await runWorker({ jobs, llm, agents: AGENTS, db });
    return { row: inserts.find((i) => i.table === "expert_embeddings")?.rows[0], asked: seen.map((x) => x.body.model) };
  };
  const a = await run(null, { "bge-m3": 500 });
  assertEquals(a.row.model, "gemini-embedding-001 + @cf/baai/bge-m3");
  assert(a.row.embedding.startsWith("[") && a.row.embedding_bge.startsWith("["));
  assertEquals((await run("gemini-embedding-001 + bge-m3", {})).asked, []);
  assertEquals((await run("gemini-embedding-001 + @cf/baai/bge-m3", {})).asked, []);
});

Deno.test("worker: if ILMU is down the Gemini vector is still saved, and the job says why", async () => {
  const { db, inserts } = fakeDb({
    experts: [{ id: "e1", fields: ["Flood modelling"], university: "UTeM", publications: [], expert_embeddings: null }],
  });
  const jobs = new MemoryJobsStore();
  jobs.enqueue("embed.experts", {});
  const llm = createLlm({ store: new MemoryStore(), env: (k) => KEYS[k], fetch: embedFetch({ "bge-m3": 500 }) });
  const [r] = await runWorker({ jobs, llm, agents: AGENTS, db });
  assertEquals(r.status, "done");
  const row = inserts.find((i) => i.table === "expert_embeddings")!.rows[0];
  assert(row.embedding.startsWith("[") && row.embedding_bge === null);
  assertEquals(row.model, "gemini-embedding-001");
  assert((jobs.runs[0] as any).output.errors[0].startsWith("bge-m3"));
});
