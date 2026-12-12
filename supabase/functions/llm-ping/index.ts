// llm-ping (T0.4 / #4 "done when"): one tiny test call per provider, logged to ai_calls.
// POST with header x-worker-secret. Body {"all":true} pings every model in M (not one per provider);
// {"try":[{"provider":"groq","model":"…"}]} pings just those (to test a replacement before it goes in config.ts);
// {"image":true} draws one small test image with each image model and has each vision model read its text;
// {"list":true} also returns each provider's current model ids, to pick replacements for retired ones.
import { createLlm, LlmError } from "../_shared/llm/router.ts";
import { SupabaseStore } from "../_shared/llm/store.ts";
import { createImage, IMAGE_MODELS, toB64 } from "../_shared/llm/image.ts";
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
  const opts = await req.json().catch(() => ({})) as { all?: boolean; list?: boolean; try?: ModelRef[]; image?: boolean };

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
    out.push({ provider: "brevo", ok: r.ok, status: r.status });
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

