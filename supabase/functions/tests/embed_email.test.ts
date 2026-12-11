// deno test supabase/functions/tests/   (no keys, no network)
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { createLlm, LlmError } from "../_shared/llm/router.ts";
import { MemoryStore } from "../_shared/llm/store.ts";
import { createSendEmail } from "../_shared/email/send.ts";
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
    const dims = body.model === "bge-m3" ? 1024 : body.dimensions;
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

// ---------- email ----------

/** Fake Db: canned select results by table, records inserts and rpc calls. */
function fakeDb(selects: Record<string, any[]> = {}, optedOut: string[] = []) {
  const inserts: { table: string; rows: any }[] = [];
  const db: Db = {
    async select(table) { return selects[table] ?? []; },
    async insert(table, rows) { inserts.push({ table, rows }); return []; },
    async update() {},
    async rpc(fn, args: any) { return (fn === "is_opted_out" ? optedOut.includes(args.addr) : null) as any; },
  };
  return { db, inserts };
}
function brevoFetch(sent: any[], status = 201) {
  return (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body as string) });
    return status < 300 ? Response.json({ messageId: "<m1@brevo>" }, { status }) : new Response("bad sender", { status });
  }) as unknown as typeof fetch;
}
const ENV: Record<string, string> = { BREVO_API_KEY: "bk", BREVO_SENDER_EMAIL: "sender@example.com", DEMO_INBOX: "inbox@example.edu" };

Deno.test("sendEmail: DEMO_MODE (default) redirects to DEMO_INBOX and logs", async () => {
  const sent: any[] = [];
  const { db, inserts } = fakeDb();
  const r = await createSendEmail({ db, env: (k) => ENV[k], fetch: brevoFetch(sent) })({ to: "student@x.my", subject: "Hi", html: "<p>x</p>", kind: "receipt" });
  assert(r.ok && r.redirected);
  assertEquals(sent[0].body.to, [{ email: "inbox@example.edu" }]);
  assertEquals(sent[0].body.sender.email, "sender@example.com");
  assert(sent[0].body.subject.includes("student@x.my"));
  assertEquals(sent[0].headers["api-key"], "bk");
  assertEquals(inserts[0].table, "email_log");
  assertEquals(inserts[0].rows.demo_redirected, true);
  assertEquals(inserts[0].rows.to_email, "student@x.my");
  assertEquals(inserts[0].rows.provider_id, "<m1@brevo>");
});

Deno.test("sendEmail: DEMO_MODE on without DEMO_INBOX sends nothing", async () => {
  const sent: any[] = [];
  const env: Record<string, string> = { ...ENV, DEMO_INBOX: "" };
  const r = await createSendEmail({ db: fakeDb().db, env: (k) => env[k], fetch: brevoFetch(sent) })({ to: "a@b.co", subject: "s", html: "h", kind: "receipt" });
  assert(!r.ok);
  assertEquals(sent.length, 0);
});

Deno.test("sendEmail: DEMO_MODE=false sends to the real address", async () => {
  const sent: any[] = [];
  const env: Record<string, string> = { ...ENV, DEMO_MODE: "false" };
  await createSendEmail({ db: fakeDb().db, env: (k) => env[k], fetch: brevoFetch(sent) })({ to: "a@b.co", subject: "s", html: "h", kind: "invite" });
  assertEquals(sent[0].body.to, [{ email: "a@b.co" }]);
});

Deno.test("sendEmail: opted-out address is blocked for invites, Brevo error is logged", async () => {
  const sent: any[] = [];
  const { db, inserts } = fakeDb({}, ["out@x.my"]);
  const send = createSendEmail({ db, env: (k) => ENV[k], fetch: brevoFetch(sent, 400) });
  const r1 = await send({ to: "out@x.my", subject: "s", html: "h", kind: "invite", respectOptout: true });
  assertEquals(r1.skipped, "opted out");
  const r2 = await send({ to: "ok@x.my", subject: "s", html: "h", kind: "invite" });
  assert(!r2.ok && r2.error!.includes("400"));
  assertEquals(sent.length, 1);
  assert(inserts.every((i) => i.rows.error));
});

// ---------- agents through the worker ----------

Deno.test("worker: email.receipt sends one receipt per team member with the code", async () => {
  const sent: any[] = [];
  const { db } = fakeDb({
    submissions: [{ id: "11111111-1111-1111-1111-111111111111", title: "FloodWatch", round: "Round 1", receipt_code: "IB-1a2b3c4d",
      submitted_at: "2026-12-22T10:00:00Z", app_url: "https://x.app", video_url: null, team_id: "t1",
      programs: { name: "AI for Melaka" }, teams: { team_name: "Team <Kopi>" } }],
    team_members: [{ profiles: { email: "a@x.my", full_name: "Aina" } }, { profiles: { email: "b@x.my", full_name: "Ben" } }],
  });
  const jobs = new MemoryJobsStore();
  jobs.enqueue("email.receipt", { submission_id: "11111111-1111-1111-1111-111111111111" });
  const sendEmail = createSendEmail({ db, env: (k) => ENV[k], fetch: brevoFetch(sent) });
  const llm = createLlm({ store: new MemoryStore(), env: () => undefined });
  const [r] = await runWorker({ jobs, llm, agents: AGENTS, db, sendEmail });
  assertEquals(r.status, "done");
  assertEquals(sent.length, 2);
  assert(sent[0].body.htmlContent.includes("IB-1a2b3c4d"));
  assert(sent[0].body.htmlContent.includes("Team &lt;Kopi&gt;"), "HTML escaped");
  assertEquals((jobs.runs[0] as any).output, { sent: 2, failed: 0, redirected: true });
});

Deno.test("worker: embed.experts embeds new/changed experts only and upserts the right column", async () => {
  const { db, inserts } = fakeDb({
    experts: [
      { id: "e1", fields: ["Flood modelling"], university: "UTeM", publications: [{ title: "Rain", citations: 3 }], expert_embeddings: null },
      { id: "e2", fields: ["IoT"], university: "USM", publications: [], expert_embeddings: { fingerprint: "Fields: IoT\nUSM" } },
    ],
  });
  const jobs = new MemoryJobsStore();
  jobs.enqueue("embed.experts", {});
  const llm = createLlm({ store: new MemoryStore(), env: (k) => KEYS[k], fetch: embedFetch({}) });
  const [r] = await runWorker({ jobs, llm, agents: AGENTS, db });
  assertEquals(r.status, "done");
  const up = inserts.find((i) => i.table === "expert_embeddings")!;
  assertEquals(up.rows.length, 1);
  assertEquals(up.rows[0].expert_id, "e1");
  assert(up.rows[0].embedding.startsWith("["));
  assertEquals(up.rows[0].embedding_bge, null);
  assertEquals((jobs.runs[0] as any).output, { experts: 2, embedded: 1, byModel: { "gemini-embedding-001": 1 } });
});
