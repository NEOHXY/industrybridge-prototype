// agent-llm (T2.1, #23): the browser agents' default router. No keys, no network: fetch is mocked.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { AGENT_LIMITS, agentChain, checkBody, handleAgentLlm } from "../_shared/agent_llm.ts";
import { MemoryStore } from "../_shared/llm/store.ts";
import { PROVIDERS } from "../_shared/llm/config.ts";

const KEYS: Record<string, string> = { GROQ_API_KEY: "g", CF_API_TOKEN: "c", CF_ACCOUNT_ID: "acc", GEMINI_API_KEY: "x" };
const ORIGIN = "https://neohxy.github.io";

function req(body: unknown, init: { origin?: string; ip?: string; path?: string; method?: string } = {}) {
  return new Request(`https://x.supabase.co/functions/v1/agent-llm${init.path ?? "/chat/completions"}`, {
    method: init.method ?? "POST",
    headers: { origin: init.origin ?? ORIGIN, "x-forwarded-for": init.ip ?? "1.2.3.4", "content-type": "application/json" },
    body: init.method === "GET" || init.method === "OPTIONS" ? undefined : JSON.stringify(body),
  });
}
const chat = {
  model: "ib-agent", stream: true,
  messages: [{ role: "system", content: "You are concierge." }, { role: "user", content: "Find experts in machine vision" }],
  tools: [{ type: "function", function: { name: "matchmaker", parameters: { type: "object", properties: {} } } }],
};

function setup(plan: Record<string, number | "throw">, counts = { visitor: 0, all: 0 }) {
  const store = new MemoryStore();
  const seen: { url: string; body: any; auth: string }[] = [];
  const fetchMock = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    seen.push({ url, body, auth: (init.headers as Record<string, string>).authorization });
    const r = plan[body.model] ?? 200;
    if (r === "throw") throw new Error("network down");
    if (r !== 200) return new Response("busy", { status: r });
    return new Response("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
  const deps = {
    env: (n: string) => KEYS[n], store, fetch: fetchMock,
    countBrowserCalls: async (_a: string, _s: string, prefix: boolean) => prefix ? counts.all : counts.visitor,
  };
  return { deps, store, seen };
}

Deno.test("agent chain never uses a provider that trains on data", () => {
  const chain = agentChain();
  assert(chain.length >= 2);
  for (const m of chain) assertEquals(PROVIDERS[m.provider].trainsOnData, false, m.model);
});

Deno.test("streams the first model's answer with our key, not the visitor's", async () => {
  const { deps, store, seen } = setup({});
  const res = await handleAgentLlm(req(chat), deps);
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("access-control-allow-origin"), ORIGIN);
  assertEquals(res.headers.get("content-type"), "text/event-stream");
  assert((await res.text()).includes("[DONE]"));
  assertEquals(seen.length, 1);
  assertEquals(seen[0].url, "https://api.groq.com/openai/v1/chat/completions");
  assertEquals(seen[0].auth, "Bearer g");
  assertEquals(seen[0].body.model, agentChain()[0].model);    // the network's model name is only a hint
  assertEquals(seen[0].body.tools.length, 1);
  assertEquals(seen[0].body.stream, true);
  assertEquals(store.calls[0].job_class, "ib:agent");
  assert(store.calls[0].agent!.startsWith("browser:") && !store.calls[0].agent!.includes("1.2.3.4"));
});

Deno.test("falls back to the next model when one fails before answering", async () => {
  const chain = agentChain();
  const cf = chain.findIndex((m) => m.provider === "cloudflare");
  const plan: Record<string, number | "throw"> = {};
  chain.slice(0, cf).forEach((m, i) => (plan[m.model] = i % 2 ? "throw" : 429));
  const { deps, store, seen } = setup(plan);
  const res = await handleAgentLlm(req(chat), deps);
  assertEquals(res.status, 200);
  assertEquals(seen.map((s) => s.body.model), chain.slice(0, cf + 1).map((m) => m.model));
  assertEquals(res.headers.get("x-ib-model"), `cloudflare/${chain[cf].model}`);
  assert(seen[cf].url.includes("/accounts/acc/ai/v1/chat/completions"));
  assertEquals(store.calls.map((c) => c.fallback), chain.slice(0, cf + 1).map((_, i) => i > 0));
  assertEquals(store.calls[0].status, 429);
});

Deno.test("all models failing gives a clear 503", async () => {
  const plan: Record<string, number> = {};
  for (const m of agentChain()) plan[m.model] = 500;
  const { deps } = setup(plan);
  const res = await handleAgentLlm(req(chat), deps);
  assertEquals(res.status, 503);
  assert((await res.json()).error.message.includes("busy"));
});

Deno.test("visitor and site-wide limits answer 429 before any model call", async () => {
  let s = setup({}, { visitor: AGENT_LIMITS.perVisitorDay, all: 0 });
  let res = await handleAgentLlm(req(chat), s.deps);
  assertEquals(res.status, 429);
  assert((await res.json()).error.message.includes("own key"));
  assertEquals(s.seen.length, 0);
  s = setup({}, { visitor: 0, all: AGENT_LIMITS.allPerMinute });
  res = await handleAgentLlm(req(chat), s.deps);
  assertEquals(res.status, 429);
  assertEquals(s.seen.length, 0);
});

Deno.test("bad requests, preflight, model list and unknown origins", async () => {
  const { deps, seen } = setup({});
  assertEquals((await handleAgentLlm(req({ messages: [] }), deps)).status, 400);
  assertEquals((await handleAgentLlm(req({ messages: [{ role: "hacker", content: "x" }] }), deps)).status, 400);
  assertEquals(checkBody({ messages: [{ role: "user", content: "x".repeat(AGENT_LIMITS.chars) }] })?.includes("too long"), true);
  assertEquals((await handleAgentLlm(req(null, { method: "OPTIONS" }), deps)).status, 204);
  const models = await handleAgentLlm(req(null, { method: "GET", path: "/models" }), deps);
  assertEquals((await models.json()).data[0].id, "ib-agent");
  const other = await handleAgentLlm(req(chat, { origin: "https://evil.example" }), deps);
  assertEquals(other.headers.get("access-control-allow-origin"), null);   // the browser blocks the answer
  assertEquals((await handleAgentLlm(req(chat, { path: "/embeddings" }), deps)).status, 404);
  assertEquals(seen.length, 1);
});

// ---- the Jira (Forge) app's own bucket ----
function jiraReq(site: string | null, ip = "9.9.9.9") {
  const h: Record<string, string> = { "x-forwarded-for": ip, "content-type": "application/json", "x-ib-client": "jira-forge" };
  if (site !== null) h["x-ib-site"] = site;
  return new Request("https://x.supabase.co/functions/v1/agent-llm/chat/completions", { method: "POST", headers: h, body: JSON.stringify(chat) });
}
function jiraSetup(counts: Record<string, number>) {
  const s = setup({});
  const asked: string[] = [];
  s.deps.countBrowserCalls = async (a: string, since: string, prefix: boolean) => {
    const day = Date.now() - Date.parse(since) > 3_600_000;
    const k = prefix ? `${a}*${day ? "day" : "min"}` : a.startsWith("jira:") ? "site" : "visitor";
    asked.push(k);
    return counts[k] ?? 0;
  };
  return { ...s, asked };
}
const SITE = "a1b2c3d4-0000-4000-8000-123456789abc";

Deno.test("Jira app: its own bucket per Jira site, logged as jira:<hash>, never counted against the website", async () => {
  const s = jiraSetup({ visitor: AGENT_LIMITS.perVisitorDay, "browser:*min": AGENT_LIMITS.allPerMinute });
  const res = await handleAgentLlm(jiraReq(SITE), s.deps);
  assertEquals(res.status, 200, "a full website bucket does not block the Jira app");
  assertEquals(s.store.calls.length, 1);
  assert(/^jira:[0-9a-f]{12}$/.test(String(s.store.calls[0].agent)), String(s.store.calls[0].agent));
  assert(!String(s.store.calls[0].agent).includes(SITE.slice(0, 8)), "the cloudId is hashed");
  assertEquals(s.asked, ["site", "jira:*day", "jira:*min"]);
});

Deno.test("Jira app: per-site, whole-bucket daily and per-minute caps; a bad site id is refused", async () => {
  for (const [k, n] of [["site", AGENT_LIMITS.jira.perSiteDay], ["jira:*day", AGENT_LIMITS.jira.allDay], ["jira:*min", AGENT_LIMITS.jira.allPerMinute]] as const) {
    const s = jiraSetup({ [k]: n });
    const res = await handleAgentLlm(jiraReq(SITE), s.deps);
    assertEquals(res.status, 429, k);
    assertEquals(s.seen.length, 0, k);
  }
  for (const bad of [null, "x", "../../etc", "a".repeat(80)]) {
    const s = jiraSetup({});
    assertEquals((await handleAgentLlm(jiraReq(bad), s.deps)).status, 400, String(bad));
  }
});

Deno.test("website visitors keep their limits; a faked Jira header only reaches the Jira bucket", async () => {
  const s = jiraSetup({ visitor: AGENT_LIMITS.perVisitorDay });
  assertEquals((await handleAgentLlm(req(chat), s.deps)).status, 429, "website visitor limit unchanged");
  const f = jiraSetup({ "jira:*day": AGENT_LIMITS.jira.allDay, visitor: 0 });
  assertEquals((await handleAgentLlm(jiraReq(SITE), f.deps)).status, 429, "the Jira bucket's own cap holds");
});

Deno.test("JSON is asked for only where the provider can do it, and nothing else of response_format goes through", async () => {
  const chain = agentChain(), cf = chain.findIndex((m) => m.provider === "cloudflare"), plan: Record<string, number> = {};
  chain.slice(0, cf).forEach((m) => (plan[m.model] = 500));
  const { deps, seen } = setup(plan);
  await (await handleAgentLlm(req({ ...chat, tools: undefined, response_format: { type: "json_object", extra: 1 } }), deps)).text();
  assertEquals(seen[0].body.response_format, { type: "json_object" });
  assertEquals("response_format" in seen[cf].body, false);
  await (await handleAgentLlm(req({ ...chat, response_format: { type: "json_schema" } }), deps)).text();
  assertEquals("response_format" in seen[cf + 1].body, false);
});
