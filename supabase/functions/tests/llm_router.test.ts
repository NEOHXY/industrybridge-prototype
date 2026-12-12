// deno test supabase/functions/tests/  (no keys, no network: fetch is mocked)
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { createLlm, LlmError } from "../_shared/llm/router.ts";
import { MemoryStore } from "../_shared/llm/store.ts";
import { MemoryJobsStore, runWorker } from "../_shared/agents/framework.ts";
import { AGENTS } from "../_shared/agents/registry.ts";
import { JURY, PROVIDERS, ROUTER } from "../_shared/llm/config.ts";

const ALL_KEYS: Record<string, string> = {
  GROQ_API_KEY: "k", GEMINI_API_KEY: "k", CF_API_TOKEN: "k", CF_ACCOUNT_ID: "acc",
  ILMU_API_KEY: "k", MISTRAL_API_KEY: "k", OPENROUTER_API_KEY: "k",
};
type Reply = number | string | "hang";
/** Mock fetch: `plan[model]` is a list of replies used in order (last one repeats). */
function mockFetch(plan: Record<string, Reply[]>, seen: { url: string; model: string; body: any }[] = []) {
  return (async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    seen.push({ url, model: body.model, body });
    const q = plan[body.model] ?? ['{"reply":"ok"}'];
    const r = q.length > 1 ? q.shift()! : q[0];
    if (r === "hang") {
      return await new Promise<Response>((_, rej) =>
        init.signal!.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
    }
    if (typeof r === "number") return new Response("rate limited", { status: r });
    return Response.json({ choices: [{ message: { content: r } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  }) as unknown as typeof fetch;
}
const schema = { type: "object" as const, required: ["reply"], properties: { reply: { type: "string" as const } } };

Deno.test("forced 429 falls back to the next model and both attempts are logged", async () => {
  const store = new MemoryStore();
  const llm = createLlm({ store, env: (k) => ALL_KEYS[k], fetch: mockFetch({ "openai/gpt-oss-20b": [429] }) });
  const r = await llm({ jobClass: "ib:fast", prompt: "hi", schema, ctx: { agentRunId: "run1" } });
  assertEquals(r.model, "qwen/qwen3.8-27b");
  assert(r.fallback);
  assertEquals(store.calls.length, 2);
  assertEquals(store.calls[0].status, 429);
  assert(store.calls[0].error?.includes("429"));
  assertEquals(store.calls[1].fallback, true);
  assertEquals(store.calls[1].agent_run_id, "run1");
  assertEquals(store.calls[1].error, undefined);
});

Deno.test("5xx and timeout also fall back", async () => {
  const store = new MemoryStore();
  const llm = createLlm({
    store, env: (k) => ALL_KEYS[k], timeoutMs: 50,
    fetch: mockFetch({ "openai/gpt-oss-20b": [503], "qwen/qwen3.8-27b": ["hang"] }),
  });
  const r = await llm({ jobClass: "ib:fast", prompt: "hi" });
  assertEquals(r.provider, "cloudflare");
  assertEquals(store.calls.map((c) => c.status), [503, 0, 200]);
  assert(store.calls[1].error?.startsWith("timeout"));
});

Deno.test("confidential work never reaches a provider that trains on data", async () => {
  const store = new MemoryStore();
  const seen: any[] = [];
  const llm = createLlm({ store, env: (k) => ALL_KEYS[k], fetch: mockFetch({}, seen) });
  // ib:design starts with Gemini; confidential flag must skip Gemini + OpenRouter
  const r = await llm({ jobClass: "ib:design", prompt: "company brief", confidential: true });
  assertEquals(r.provider, "groq");
  assert(!seen.some((s) => /googleapis|mistral|openrouter/.test(s.url)));
  assert(r.attempts.some((a) => a.outcome === "skipped" && a.reason!.startsWith("confidential")));
});

Deno.test("ib:confidential with every non-training provider down fails instead of leaking", async () => {
  const llm = createLlm({
    store: new MemoryStore(), env: (k) => ALL_KEYS[k],
    fetch: mockFetch({ "openai/gpt-oss-120b": [500], "@cf/meta/llama-3.3-70b-instruct-fp8-fast": [500], "ilmu-v3.1": [500] }),
  });
  const e = await assertRejects(() => llm({ jobClass: "ib:confidential", prompt: "x" }), LlmError);
  assertEquals(e.code, "all_failed");
});

Deno.test("invalid JSON gets one repair try on the same model", async () => {
  const store = new MemoryStore();
  const llm = createLlm({ store, env: (k) => ALL_KEYS[k], fetch: mockFetch({ "openai/gpt-oss-20b": ["not json", '{"reply":"fixed"}'] }) });
  const r = await llm({ jobClass: "ib:fast", prompt: "hi", schema });
  assertEquals((r.json as any).reply, "fixed");
  assertEquals(r.model, "openai/gpt-oss-20b");
  assertEquals(store.calls.length, 2);
});

Deno.test("invalid JSON twice moves to the next model", async () => {
  const llm = createLlm({ store: new MemoryStore(), env: (k) => ALL_KEYS[k], fetch: mockFetch({ "openai/gpt-oss-20b": ['{"nope":1}'] }) });
  const r = await llm({ jobClass: "ib:fast", prompt: "hi", schema });
  assertEquals(r.model, "qwen/qwen3.8-27b");
});

Deno.test("a model with 3 failures in a row is skipped for 10 minutes", async () => {
  let t = Date.parse("2026-12-21T01:00:00Z");
  const store = new MemoryStore(() => t);
  const llm = createLlm({ store, env: (k) => ALL_KEYS[k], now: () => t, fetch: mockFetch({ "openai/gpt-oss-20b": [500] }) });
  for (let i = 0; i < 3; i++) await llm({ jobClass: "ib:fast", prompt: "hi" + i });
  const r = await llm({ jobClass: "ib:fast", prompt: "again" });
  assertEquals(r.attempts[0].reason, "cooldown after 3 failures");
  t += ROUTER.cooldownMs + 1000;
  const r2 = await llm({ jobClass: "ib:fast", prompt: "later" });
  assertEquals(r2.attempts[0].outcome, "error"); // tried again after cooldown
});

Deno.test("near the minute limit the model is skipped before it fails", async () => {
  const store = new MemoryStore();
  const llm = createLlm({ store, env: (k) => ALL_KEYS[k], fetch: mockFetch({}) });
  for (let i = 0; i < 27; i++) {
    await store.logCall({ job_class: "ib:fast", provider: "groq", model: "openai/gpt-oss-20b", ms: 1, cached: false, fallback: false, attempt: 1, status: 200 });
  }
  const r = await llm({ jobClass: "ib:fast", prompt: "hi" });
  assertEquals(r.attempts[0].reason, "near minute limit");
  assertEquals(r.model, "qwen/qwen3.8-27b");
});

Deno.test("every model skipped for limits gives quota_wait, not a failure", async () => {
  const store = new MemoryStore();
  const llm = createLlm({ store, env: (k) => ALL_KEYS[k], fetch: mockFetch({}) });
  for (const [provider, model] of [["ilmu", "ilmu-mini-v3.3"], ["cloudflare", "@cf/aisingapore/gemma-sea-lion-v4-27b-it"], ["gemini", "gemini-3.5-flash"], ["groq", "openai/gpt-oss-120b"]]) {
    for (let i = 0; i < 60; i++) await store.logCall({ job_class: "x", provider, model, ms: 1, cached: false, fallback: false, attempt: 1, status: 200 });
  }
  const e = await assertRejects(() => llm({ jobClass: "ib:malaysia", prompt: "hai" }), LlmError);
  assertEquals(e.code, "quota_wait");
});

Deno.test("ILMU budget guard: daily 30K tokens and 80% of the 1M credit", async () => {
  const store = new MemoryStore();
  const llm = createLlm({ store, env: (k) => ALL_KEYS[k], fetch: mockFetch({}) });
  await store.logCall({ job_class: "ib:malaysia", provider: "ilmu", model: "ilmu-mini-v3.3", tokens_in: 20000, tokens_out: 10000, ms: 1, cached: false, fallback: false, attempt: 1, status: 200 });
  let r = await llm({ jobClass: "ib:malaysia", prompt: "hai" });
  assertEquals(r.attempts[0].reason, "ILMU daily budget used");
  assertEquals(r.provider, "cloudflare"); // SEA-LION, the non-training Malay backup

  const old = new MemoryStore();
  await old.logCall({ job_class: "ib:malaysia", provider: "ilmu", model: "ilmu-v3.1", tokens_in: 800000, tokens_out: 0, ms: 1, cached: false, fallback: false, attempt: 1, status: 200, created_at: "2026-01-01T00:00:00Z" });
  r = await createLlm({ store: old, env: (k) => ALL_KEYS[k], fetch: mockFetch({}) })({ jobClass: "ib:malaysia", prompt: "hai" });
  assertEquals(r.attempts[0].reason, "ILMU credit 80% used");
});

Deno.test("missing key skips the provider", async () => {
  const env: Record<string, string> = { ...ALL_KEYS, GROQ_API_KEY: "" };
  const r = await createLlm({ store: new MemoryStore(), env: (k) => env[k], fetch: mockFetch({}) })({ jobClass: "ib:fast", prompt: "hi" });
  assertEquals(r.provider, "cloudflare");
});

Deno.test("cache: second identical call is served from cache and logged as cached", async () => {
  const store = new MemoryStore();
  const seen: any[] = [];
  const llm = createLlm({ store, env: (k) => ALL_KEYS[k], fetch: mockFetch({}, seen) });
  await llm({ jobClass: "ib:fast", prompt: "demo", schema, cache: true });
  const r = await llm({ jobClass: "ib:fast", prompt: "demo", schema, cache: true });
  assert(r.cached);
  assertEquals(seen.length, 1);
  assertEquals(store.calls.filter((c) => c.cached).length, 1);
});

Deno.test("at most 3 model calls in flight", async () => {
  let active = 0, peak = 0;
  const f = (async () => {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 20));
    active--;
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  }) as unknown as typeof fetch;
  const llm = createLlm({ store: new MemoryStore(), env: (k) => ALL_KEYS[k], fetch: f });
  await Promise.all(Array.from({ length: 8 }, (_, i) => llm({ jobClass: "ib:fast", prompt: "p" + i })));
  assertEquals(peak, 3);
});

Deno.test("Cloudflare URL gets the account id; JSON mode only where supported", async () => {
  const seen: any[] = [];
  const env: Record<string, string> = { ...ALL_KEYS, GROQ_API_KEY: "" };
  await createLlm({ store: new MemoryStore(), env: (k) => env[k], fetch: mockFetch({}, seen) })({ jobClass: "ib:fast", prompt: "hi", schema });
  assertEquals(seen[0].url, "https://api.cloudflare.com/client/v4/accounts/acc/ai/v1/chat/completions");
  assertEquals(seen[0].body.response_format, undefined);
});

Deno.test("jury: private submission keeps Gemini/Mistral judges off it via substitutes", async () => {
  const seen: any[] = [];
  const llm = createLlm({ store: new MemoryStore(), env: (k) => ALL_KEYS[k], fetch: mockFetch({}, seen) });
  const pub = await llm({ jobClass: "ib:design", models: JURY.sponsor, prompt: "public work", confidential: false });
  assertEquals(pub.provider, "gemini");
  for (const judge of ["sponsor", "social_impact"]) {
    const r = await llm({ jobClass: "ib:design", models: JURY[judge], prompt: "private work", confidential: true });
    assert(!PROVIDERS[r.provider as keyof typeof PROVIDERS].trainsOnData, judge);
    assert(r.fallback, "marked as substitute model");
  }
  assert(!seen.slice(1).some((s) => /googleapis|mistral/.test(s.url)));
});

Deno.test("jury: every judge chain has a non-training model, so private work can always be judged", () => {
  for (const [judge, chain] of Object.entries(JURY)) {
    assert(chain.some((m) => !PROVIDERS[m.provider].trainsOnData), judge);
  }
});

Deno.test("Cloudflare secrets also work as CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID", async () => {
  const seen: any[] = [];
  const env: Record<string, string> = { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "acc2" };
  const r = await createLlm({ store: new MemoryStore(), env: (k) => env[k], fetch: mockFetch({}, seen) })({ jobClass: "ib:fast", prompt: "hi" });
  assertEquals(r.provider, "cloudflare");
  assert(seen[0].url.includes("/accounts/acc2/"));
});

// ---------- jobs worker ----------

Deno.test("worker: dummy agent runs, writes agent_runs and links ai_calls; 429 falls back", async () => {
  const store = new MemoryStore();
  const jobs = new MemoryJobsStore();
  const id = jobs.enqueue("dummy.echo", { text: "hello", is_demo: true });
  const llm = createLlm({ store, env: (k) => ALL_KEYS[k], fetch: mockFetch({ "openai/gpt-oss-20b": [429] }) });
  const res = await runWorker({ jobs, llm, agents: AGENTS });
  assertEquals(res, [{ id, kind: "dummy.echo", status: "done" }]);
  const run = jobs.runs[0] as any;
  assertEquals(run.status, "done");
  assertEquals(run.output.fallback, true);
  assertEquals(run.agent, "dummy_echo");
  assert(store.calls.every((c) => c.agent_run_id === run.id && c.job_id === id && c.agent === "dummy_echo"));
  assertEquals(store.calls[0].status, 429);
});

Deno.test("worker: failing job is retried with backoff, then marked failed after 3 attempts", async () => {
  let t = Date.parse("2026-12-21T01:00:00Z");
  const jobs = new MemoryJobsStore(() => t);
  jobs.enqueue("boom");
  const agents = { boom: { name: "boom", run: () => Promise.reject(new Error("bad input")) } };
  const llm = createLlm({ store: new MemoryStore(), env: () => undefined });
  for (let i = 0; i < 3; i++) { await runWorker({ jobs, llm, agents, now: () => t }); t += 11 * 60_000; }
  assertEquals(jobs.jobs[0].status, "failed");
  assertEquals(jobs.jobs[0].attempts, 3);
  assertEquals(jobs.runs.length, 3);
});

Deno.test("worker: quota_wait requeues the job and marks the run blocked", async () => {
  const jobs = new MemoryJobsStore();
  jobs.enqueue("dummy.echo", {});
  const llm = (async () => { throw new LlmError("waiting for quota", [], "quota_wait"); }) as any;
  const [r] = await runWorker({ jobs, llm, agents: AGENTS });
  assertEquals(r.status, "queued");
  assertEquals((jobs.runs[0] as any).status, "blocked");
});

Deno.test("worker: unknown job kind fails cleanly", async () => {
  const jobs = new MemoryJobsStore();
  jobs.enqueue("nope");
  const [r] = await runWorker({ jobs, llm: createLlm({ store: new MemoryStore(), env: () => undefined }), agents: AGENTS });
  assertEquals(r.status, "failed");
});
