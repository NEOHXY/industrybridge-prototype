// llm-ping (T0.4 / #4 "done when"): one tiny test call per provider, logged to ai_calls.
// POST with header x-worker-secret.
import { createLlm, LlmError } from "../_shared/llm/router.ts";
import { SupabaseStore } from "../_shared/llm/store.ts";
import { EMBED_CHAIN, M } from "../_shared/llm/config.ts";

const TARGETS = [M.groqSmall, M.gemLite, M.cfSmall, M.misSmall, M.orFree, M.ilmuMini];

Deno.serve(async (req) => {
  const secret = Deno.env.get("WORKER_SECRET");
  if (!secret || req.headers.get("x-worker-secret") !== secret) return new Response("forbidden", { status: 403 });
  const url = Deno.env.get("SUPABASE_URL")!, key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const env = (n: string) => Deno.env.get(n);
  const llm = createLlm({ store: new SupabaseStore(url, key), env });
  const out: Record<string, unknown>[] = [];
  const why = (e: unknown) => e instanceof LlmError ? e.attempts : String(e);

  for (const m of TARGETS) {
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

  return Response.json(out);
});
