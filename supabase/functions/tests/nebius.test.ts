// deno test supabase/functions/tests/  (no keys, no network: fetch is mocked)
// Nebius Token Factory as the website's first choice (Nebius AI Builder Hackathon): off by default, never for the Jira app,
// and confidential work only once Zero Data Retention is confirmed (NEBIUS_ZDR=on).
import { assert, assertEquals } from "jsr:@std/assert@1";
import { createLlm } from "../_shared/llm/router.ts";
import { MemoryStore } from "../_shared/llm/store.ts";
import { CHAINS, chainFor, M } from "../_shared/llm/config.ts";
import { agentChain, handleAgentLlm } from "../_shared/agent_llm.ts";

const BASE: Record<string, string> = { GROQ_API_KEY: "k", CF_API_TOKEN: "k", CF_ACCOUNT_ID: "acc", GEMINI_API_KEY: "k" };
const envOf = (extra: Record<string, string>) => (k: string) => ({ ...BASE, ...extra } as Record<string, string>)[k];
const ON = { NEBIUS_API_KEY: "nb", NEBIUS_PRIMARY: "on", NEBIUS_ZDR: "on" };

function okFetch(seen: { url: string; model: string }[]) {
  return (async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    seen.push({ url, model: body.model });
    return Response.json({ choices: [{ message: { content: '{"reply":"ok"}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  }) as unknown as typeof fetch;
}

Deno.test("Nebius stays out of every chain until NEBIUS_PRIMARY=on", () => {
  assertEquals(chainFor("ib:fast", envOf({ NEBIUS_API_KEY: "nb" })), CHAINS["ib:fast"]);
  assertEquals(chainFor("ib:fast", envOf(ON))[0], M.nbLight);
  assertEquals(chainFor("ib:fast", envOf(ON)).slice(1), CHAINS["ib:fast"]);   // free providers stay as fallbacks
  assertEquals(chainFor("ib:malaysia", envOf(ON)), CHAINS["ib:malaysia"]);    // ILMU keeps Malay work
});

Deno.test("the Jira app's agent chain never changes", () => {
  assertEquals(agentChain(envOf(ON), true), agentChain());
  assertEquals(agentChain(envOf(ON), false)[0], M.nbSuper);
});

Deno.test("confidential agent work skips Nebius until NEBIUS_ZDR=on", () => {
  const noZdr = agentChain(envOf({ NEBIUS_API_KEY: "nb", NEBIUS_PRIMARY: "on" }), false);
  assert(noZdr.every((m) => m.provider !== "nebius"));
});

Deno.test("llm(): website call goes to Nebius Token Factory directly", async () => {
  const seen: { url: string; model: string }[] = [];
  const llm = createLlm({ store: new MemoryStore(), env: envOf(ON), fetch: okFetch(seen) });
  const r = await llm({ jobClass: "ib:confidential", prompt: "hi" });
  assertEquals(r.provider, "nebius");
  assertEquals(seen[0].url, "https://api.tokenfactory.nebius.com/v1/chat/completions");
});

Deno.test("llm(): confidential call without ZDR falls to the old chain", async () => {
  const seen: { url: string; model: string }[] = [];
  const llm = createLlm({ store: new MemoryStore(), env: envOf({ NEBIUS_API_KEY: "nb", NEBIUS_PRIMARY: "on" }), fetch: okFetch(seen) });
  const r = await llm({ jobClass: "ib:confidential", prompt: "hi" });
  assertEquals(r.model, CHAINS["ib:confidential"][0].model);
  assert(r.attempts[0].reason?.includes("NEBIUS_ZDR"));
});

Deno.test("agent-llm: website visitor is answered by Nebius, Jira app by the old chain", async () => {
  const run = async (headers: Record<string, string>) => {
    const seen: { url: string; model: string }[] = [];
    const res = await handleAgentLlm(new Request("https://x.supabase.co/functions/v1/agent-llm/chat/completions", {
      method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    }), { env: envOf(ON), store: new MemoryStore(), fetch: okFetch(seen), countBrowserCalls: async () => 0 });
    await res.body?.cancel();
    return res.headers.get("x-ib-model");
  };
  assertEquals(await run({}), "nebius/nvidia/Nemotron-3.5-Super-VL");
  assertEquals(await run({ "x-ib-client": "jira-forge", "x-ib-site": "0123456789abcdef" }), `groq/${CHAINS["ib:agent"][0].model}`);
});

Deno.test("agent-llm: the trial's judges answer with their own Nebius model; the Jira app cannot ask for a seat", async () => {
  assertEquals(agentChain(envOf(ON), false, "technical")[0], M.nbQwen);
  assertEquals(agentChain(envOf(ON), false, "technical").slice(1), agentChain(envOf(ON), false));
  assertEquals(agentChain(envOf(ON), false, "nobody"), agentChain(envOf(ON), false));
  assertEquals(agentChain(envOf(ON), true, "technical"), agentChain());
  assertEquals(agentChain(envOf({ NEBIUS_API_KEY: "nb" }), false, "technical"), agentChain());
  const seen: { url: string; model: string }[] = [];
  await handleAgentLlm(new Request("https://x.supabase.co/functions/v1/agent-llm/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "ib-jury/chair", messages: [{ role: "user", content: "hi" }] }),
  }), { env: envOf(ON), store: new MemoryStore(), fetch: okFetch(seen), countBrowserCalls: async () => 0 });
  assertEquals(seen[0].model, M.nbUltra.model);
});

Deno.test("Nebius models are told not to think first, and have room if they do; other providers get neither", async () => {
  const bodies: Record<string, unknown>[] = [];
  const f = (async (_u: string, init: RequestInit) => { bodies.push(JSON.parse(init.body as string)); return Response.json({ choices: [{ message: { content: "ok" } }] }); }) as unknown as typeof fetch;
  await createLlm({ store: new MemoryStore(), env: envOf(ON), fetch: f })({ jobClass: "ib:fast", prompt: "hi", maxTokens: 300 });
  await createLlm({ store: new MemoryStore(), env: envOf({}), fetch: f })({ jobClass: "ib:fast", prompt: "hi", maxTokens: 300 });
  assertEquals([bodies[0].reasoning_effort, bodies[0].max_tokens], ["none", 2300]);
  assertEquals([bodies[1].reasoning_effort, bodies[1].max_tokens], [undefined, 300]);
});

Deno.test("agent-llm: a question with a picture only goes to models that can see and do not train on it", async () => {
  const ask = async (env: Record<string, string>, status = 200) => {
    const seen: { url: string; model: string }[] = [], ok = okFetch(seen);
    const f = (async (u: string, i: RequestInit) => status === 200 ? ok(u, i) : (await ok(u, i), new Response("Rate limit in organization `org_01abcdefgh`", { status }))) as unknown as typeof fetch;
    const res = await handleAgentLlm(new Request("https://x.supabase.co/functions/v1/agent-llm/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/" } }] }] }),
    }), { env: envOf(env), store: new MemoryStore(), fetch: f, countBrowserCalls: async () => 0 });
    return { seen, text: await res.text() };
  };
  assertEquals((await ask(ON)).seen[0].model, M.nbSuper.model);
  const free = await ask({}, 429);
  assertEquals(free.seen.map((s) => s.model), [M.cfGemma.model, M.groqQwen.model]);
  assert(/busy right now/.test(free.text) && !/org_01/.test(free.text));   // nor does the answer name our account
});
