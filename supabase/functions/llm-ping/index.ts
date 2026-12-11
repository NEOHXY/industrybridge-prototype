// llm-ping (T0.4 / #4 "done when"): one tiny test call per provider, logged to ai_calls.
// Run once after the keys are stored: POST with header x-worker-secret.
import { createLlm, LlmError } from "../_shared/llm/router.ts";
import { SupabaseStore } from "../_shared/llm/store.ts";
import { M } from "../_shared/llm/config.ts";

const TARGETS = [M.groqSmall, M.gemLite, M.cfSmall, M.misSmall, M.orFree, M.ilmuMini];

Deno.serve(async (req) => {
  const secret = Deno.env.get("WORKER_SECRET");
  if (!secret || req.headers.get("x-worker-secret") !== secret) return new Response("forbidden", { status: 403 });
  const store = new SupabaseStore(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const llm = createLlm({ store, env: (n) => Deno.env.get(n) });
  const out = [];
  for (const m of TARGETS) {
    try {
      const r = await llm({ jobClass: "ib:fast", models: [m], prompt: "Reply with the word pong.", maxTokens: 10, ctx: { agent: "llm_ping" } });
      out.push({ provider: m.provider, model: m.model, ok: true, reply: r.text.slice(0, 40), tokens: (r.tokensIn ?? 0) + (r.tokensOut ?? 0) });
    } catch (e) {
      out.push({ provider: m.provider, model: m.model, ok: false, why: e instanceof LlmError ? e.attempts : String(e) });
    }
  }
  // Brevo: account check only, sends no email.
  const bk = Deno.env.get("BREVO_API_KEY");
  if (bk) {
    const r = await fetch("https://api.brevo.com/v3/account", { headers: { "api-key": bk, accept: "application/json" } });
    out.push({ provider: "brevo", ok: r.ok, status: r.status });
  } else out.push({ provider: "brevo", ok: false, why: "no key (BREVO_API_KEY)" });
  return Response.json(out);
});
