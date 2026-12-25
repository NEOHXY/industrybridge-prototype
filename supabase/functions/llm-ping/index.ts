// llm-ping (T0.4 / #4 "done when"): one tiny test call per provider, logged to ai_calls.
// POST with header x-worker-secret. Body {"all":true} pings every model in M (not one per provider);
// {"try":[{"provider":"groq","model":"…"}]} pings just those (to test a replacement before it goes in config.ts);
// {"image":true} draws one small test image with each image model and has each vision model read its text;
// {"list":true} also returns each provider's current model ids, to pick replacements for retired ones.
// {"agent_try":[{"provider":"ilmu","model":"…"}]} runs agent-llm's own code with only that model, streaming with tools,
// on two agent-style requests (a company brief, a hackathon question): did it stream, and did it call the right tool?
// {"raw":[{"provider":"groq","body":{…}}]} sends that body to the provider's chat endpoint and returns the reply as it came,
// with the rate-limit headers: how a provider's own tools (web search) answer, before code relies on them.
// {"embed_check":true} embeds the stored expert texts (public profiles) with Cloudflare bge-m3 and compares them with the
// stored ILMU vectors: may one stand in for the other? Reads only.
import { createLlm, LlmError } from "../_shared/llm/router.ts";
import { SupabaseStore } from "../_shared/llm/store.ts";
import { createImage, IMAGE_MODELS, toB64 } from "../_shared/llm/image.ts";
import { compareVectors } from "../_shared/llm/embed_check.ts";
import { handleAgentLlm } from "../_shared/agent_llm.ts";
import { CHAINS, EMBED_CHAIN, M, type ModelRef, PROVIDERS, type ProviderId } from "../_shared/llm/config.ts";

const TARGETS = [M.groqSmall, M.gemLite, M.cfSmall, M.orFree, M.ilmuMini];

Deno.serve(async (req) => {
  const secret = Deno.env.get("WORKER_SECRET");
  if (!secret || req.headers.get("x-worker-secret") !== secret) return new Response("forbidden", { status: 403 });
  const url = Deno.env.get("SUPABASE_URL")!, key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const env = (n: string) => Deno.env.get(n);
  const llm = createLlm({ store: new SupabaseStore(url, key), env });
  const out: Record<string, unknown>[] = [];
  const why = (e: unknown) => e instanceof LlmError ? e.attempts : String(e);
  const opts = await req.json().catch(() => ({})) as { all?: boolean; list?: boolean; try?: ModelRef[]; embed_check?: boolean; image?: boolean; agent_try?: ModelRef[]; raw?: { provider: ProviderId; body: Record<string, unknown> }[] };
  if (opts.raw?.length) return Response.json(await rawTry(opts.raw.filter((r) => r && r.provider in PROVIDERS).slice(0, 4), env));
  if (opts.agent_try?.length) return Response.json(await agentTry(opts.agent_try.filter((m) => m && m.provider in PROVIDERS), url, key, env));

  if (opts.embed_check) return Response.json([await embedCheck(llm.embed, url, key)]);

  const tryList = (opts.try ?? []).filter((m) => m && m.model && m.provider in PROVIDERS);
  for (const m of tryList.length ? tryList : opts.all ? Object.values(M) : TARGETS) {
    const t0 = Date.now();
    try {
      const r = await llm({ jobClass: "ib:fast", models: [m], prompt: "Reply with the word pong.", maxTokens: 10, ctx: { agent: "llm_ping" } });
      out.push({ provider: m.provider, model: m.model, ok: true, ms: Date.now() - t0, reply: r.text.slice(0, 40), tokens: (r.tokensIn ?? 0) + (r.tokensOut ?? 0) });
    } catch (e) { out.push({ provider: m.provider, model: m.model, ok: false, why: why(e) }); }
  }
  for (const m of EMBED_CHAIN) {
    try {
      const r = await llm.embed({ texts: ["flood sensors for Melaka"], models: [m], ctx: { agent: "llm_ping" } });
      out.push({ provider: m.provider, model: m.model, ok: true, dims: r.dims });
    } catch (e) { out.push({ provider: m.provider, model: m.model, ok: false, why: why(e) }); }
  }
  // Brevo: a read on transactional stats (works with a Restricted key), sends nothing.
  const bk = env("BREVO_API_KEY");
  if (bk) {
    const r = await fetch("https://api.brevo.com/v3/smtp/statistics/aggregatedReport?days=1", { headers: { "api-key": bk, accept: "application/json" } });
    // what became of the last two days' mails, per kind: numbers only, never an address (this lands in a public log)
    const ev = await fetch("https://api.brevo.com/v3/smtp/statistics/events?days=2&limit=300&sort=desc", { headers: { "api-key": bk, accept: "application/json" } })
      .then(async (x) => x.ok ? await x.json() : { error: `events: HTTP ${x.status}` }).catch((e) => ({ error: String(e).slice(0, 120) }));
    const n: Record<string, number> = {};
    for (const e of ev.events ?? []) { const k = `${e.tag || "no kind"} ${e.event}`; n[k] = (n[k] ?? 0) + 1; }
    out.push({ provider: "brevo", ok: r.ok, status: r.status, reply: ev.error ?? JSON.stringify(n) });
  } else out.push({ provider: "brevo", ok: false, why: "no key (BREVO_API_KEY)" });

  if (opts.image) {
    const store = new SupabaseStore(url, key);
    const image = createImage({ store, env });
    let sample: string | null = null;
    for (const m of Object.values(IMAGE_MODELS)) {
      const t0 = Date.now();
      try {
        const r = await image({ quality: "draft", models: [m], width: 512, height: 512, seed: 7, ctx: { agent: "llm_ping" }, prompt: "A bold poster headline that reads exactly \"HACK MELAKA\" in big clean letters, sunset over Melaka river" });
        out.push({ provider: "cloudflare", model: m.model, ok: true, ms: Date.now() - t0, mime: r.mime, bytes: r.bytes.length });
        if (!sample) sample = `data:${r.mime};base64,${toB64(r.bytes)}`;
      } catch (e) { out.push({ provider: "cloudflare", model: m.model, ok: false, why: String(e).slice(0, 300) }); }
    }
    if (sample) for (const m of CHAINS["ib:vision"]) {
      const t0 = Date.now();
      try {
        const r = await llm({ jobClass: "ib:vision", models: [m], prompt: "Write every word of text you can see in this image, nothing else.", images: [sample], maxTokens: 60, ctx: { agent: "llm_ping" } });
        out.push({ provider: m.provider, model: m.model, ok: true, ms: Date.now() - t0, reply: r.text.slice(0, 60), vision: true });
      } catch (e) { out.push({ provider: m.provider, model: m.model, ok: false, why: why(e), vision: true }); }
    }
  }

  if (opts.list) for (const p of Object.keys(PROVIDERS) as ProviderId[]) out.push({ provider: p, list: await listModels(p, env) });

  return Response.json(out);
});

/** Cloudflare's bge-m3 against the stored ILMU bge-m3 vectors, on the same expert texts. */
async function embedCheck(embed: ReturnType<typeof createLlm>["embed"], url: string, key: string) {
  const m = { provider: "cloudflare", model: "@cf/baai/bge-m3", dims: 1024, column: "embedding_bge" } as const;
  try {
    const res = await fetch(`${url}/rest/v1/expert_embeddings?select=fingerprint,embedding_bge&embedding_bge=not.is.null&order=expert_id&limit=40`,
      { headers: { apikey: key, authorization: `Bearer ${key}` } });
    if (!res.ok) throw new Error(`stored vectors: HTTP ${res.status}`);
    const rows = await res.json() as { fingerprint: string; embedding_bge: string }[];
    const r = await embed({ texts: rows.map((x) => x.fingerprint), models: [m], ctx: { agent: "llm_ping" } });
    const c = compareVectors(r.vectors, rows.map((x) => JSON.parse(x.embedding_bge)));
    return { provider: m.provider, model: m.model, ok: c.compatible, dims: r.dims, reply: JSON.stringify(c) };
  } catch (e) { return { provider: m.provider, model: m.model, ok: false, why: e instanceof LlmError ? e.attempts : String(e) }; }
}

/** One request as given; long replies are cut, keys never leave the function. */
async function rawTry(list: { provider: ProviderId; body: Record<string, unknown> }[], env: (n: string) => string | undefined) {
  const out: Record<string, unknown>[] = [];
  for (const { provider, body } of list) {
    const p = PROVIDERS[provider], key = env(p.keyEnv) ?? (provider === "cloudflare" ? env("CLOUDFLARE_API_TOKEN") : undefined), t0 = Date.now();
    if (!key) { out.push({ provider, ok: false, why: "no key" }); continue; }
    try {
      const r = await fetch(`${p.baseUrl.replace("{CF_ACCOUNT_ID}", env("CF_ACCOUNT_ID") ?? env("CLOUDFLARE_ACCOUNT_ID") ?? "")}/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
      const text = await r.text();
      out.push({ provider, status: r.status, ms: Date.now() - t0, chars: text.length, body: text.slice(0, 12_000),
        limits: Object.fromEntries([...r.headers].filter(([k]) => k.startsWith("x-ratelimit") || k === "retry-after")) });
    } catch (e) { out.push({ provider, ok: false, ms: Date.now() - t0, why: String(e).slice(0, 300) }); }
  }
  return out;
}

/** Current model ids a provider offers (chat models only where the API says so). */
async function listModels(p: ProviderId, env: (n: string) => string | undefined): Promise<string[] | string> {
  const cfAcc = env("CF_ACCOUNT_ID") ?? env("CLOUDFLARE_ACCOUNT_ID"), cfTok = env("CF_API_TOKEN") ?? env("CLOUDFLARE_API_TOKEN");
  const key = p === "cloudflare" ? cfTok : env(PROVIDERS[p].keyEnv);
  if (!key) return "no key";
  try {
    if (p === "cloudflare") {
      const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${cfAcc}/ai/models/search?task=Text%20Generation&per_page=100`, { headers: { authorization: `Bearer ${key}` } });
      const j = await r.json();
      return r.ok ? j.result.map((m: { name: string }) => m.name) : `HTTP ${r.status}`;
    }
    const r = await fetch(`${PROVIDERS[p].baseUrl}/models`, { headers: { authorization: `Bearer ${key}` } });
    if (!r.ok) return `HTTP ${r.status}`;
    const j = await r.json();
    let ids: string[] = (j.data ?? []).map((m: { id: string }) => m.id);
    if (p === "openrouter") ids = ids.filter((id) => id.endsWith(":free"));
    if (p === "gemini") ids = ids.map((id) => id.replace(/^models\//, "")).filter((id) => id.startsWith("gemini"));
    return ids;
  } catch (e) { return String(e).slice(0, 200); }
}


// ---------- agent_try: agent-llm's own handler with a fixed one-model chain ----------
const AGENT_CASES = [
  { name: "brief", expect: "scoper", user: "We are a Melaka factory. Our AOI machine flags too many good solder joints on SMT line 3. Turn this into a brief and find who could help." },
  { name: "hackathon", expect: "program_scout", user: "Find AI hackathons in Malaysia that a university student can join next month." },
];
const AGENT_TOOLS = [
  { type: "function", function: { name: "scoper", description: "Turn a company's problem into a short brief.", parameters: { type: "object", properties: { problem: { type: "string" } }, required: ["problem"] } } },
  { type: "function", function: { name: "matchmaker", description: "Shortlist experts and partner companies for a brief.", parameters: { type: "object", properties: { brief: { type: "string" } }, required: ["brief"] } } },
  { type: "function", function: { name: "program_scout", description: "Find Malaysian programs, hackathons and competitions.", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } } },
];
const AGENT_SYSTEM = "You are the IndustryBridge concierge. A company describes a problem: call scoper first. Someone asks about hackathons or programs: call program_scout. Only state facts a tool returned.";

async function agentTry(models: ModelRef[], url: string, key: string, env: (n: string) => string | undefined) {
  const out: Record<string, unknown>[] = [];
  const store = new SupabaseStore(url, key);
  for (const m of models) for (const c of AGENT_CASES) {
    const t0 = Date.now();
    const req = new Request("https://ping.local/functions/v1/agent-llm/chat/completions", {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "llm-ping" },
      body: JSON.stringify({ model: "ib-agent", stream: true, tools: AGENT_TOOLS, tool_choice: "auto", max_tokens: 400,
        messages: [{ role: "system", content: AGENT_SYSTEM }, { role: "user", content: c.user }] }),
    });
    try {
      const res = await handleAgentLlm(req, { env, store, chain: [m], countBrowserCalls: async () => 0 });
      const text = await res.text();
      const calls = new Set<string>(); let content = ""; let chunks = 0;
      for (const line of text.split("\n")) {
        if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
        try {
          const d = JSON.parse(line.slice(6)).choices?.[0]?.delta ?? {};
          chunks++;
          for (const tc of d.tool_calls ?? []) if (tc.function?.name) calls.add(tc.function.name);
          if (d.content) content += d.content;
        } catch { /* not JSON */ }
      }
      out.push({ provider: m.provider, model: m.model, case: c.name, status: res.status, ms: Date.now() - t0, stream_chunks: chunks,
        tool_calls: [...calls], right_tool: calls.has(c.expect), content: content.slice(0, 120),
        ...(res.status !== 200 ? { body: text.slice(0, 300) } : {}) });
    } catch (e) { out.push({ provider: m.provider, model: m.model, case: c.name, ok: false, why: String(e).slice(0, 300) }); }
  }
  return out;
}
