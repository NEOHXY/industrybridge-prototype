// IndustryBridge · runtime context for the MCP Edge Functions (T1.4, #13).
// Every database read goes to PostgREST with the CALLER's key: a logged-in user's JWT, otherwise the anon key.
// So Row Level Security, not this code, decides what a tool returns.
import { createLlm } from '../llm/router.ts';
import { SupabaseStore } from '../llm/store.ts';
import { handleMcp, type McpServer, type ToolCtx, ToolError } from './server.ts';

export function serveMcp(server: McpServer) {
  Deno.serve((req) => handleMcp(server, req, () => contextFor(req)));
}

function contextFor(req: Request): ToolCtx {
  const env = (n: string) => Deno.env.get(n);
  const url = env('SUPABASE_URL')!;
  const anon = env('SUPABASE_ANON_KEY')!;
  const service = env('SUPABASE_SERVICE_ROLE_KEY')!;
  const auth = req.headers.get('authorization') ?? '';
  // A user JWT ("Bearer ey…") is passed on; a publishable key or nothing means a visitor (anon).
  const user = /^bearer\s+ey/i.test(auth) ? auth : null;
  const store = new SupabaseStore(url, service);
  let llm: ReturnType<typeof createLlm> | null = null;

  return {
    env, fetch,
    async rpc(fn, args) {
      const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
        method: 'POST',
        headers: { apikey: anon, ...(user ? { authorization: user } : {}), 'content-type': 'application/json' },
        body: JSON.stringify(args),
      });
      const body = await res.json().catch(() => null);
      if (res.ok) return body;
      if (res.status === 401) throw new ToolError('Your login has expired. Log in again.');
      if (body?.code === 'P0001') throw new ToolError(body.message);
      if (body?.code === '22P02') throw new ToolError('One of the ids is not in the right format.');
      throw new Error(`${fn}: ${res.status} ${body?.code ?? ''} ${body?.message ?? ''}`);
    },
    // Query embedding through celine's router (ib:embed: Gemini 768, then ILMU bge-m3 1024). Logged to ai_calls.
    async embed(text, confidential) {
      llm ??= createLlm({ store, env });
      const r = await llm.embed({ texts: [text], confidential, ctx: { agent: 'mcp.search_experts' } });
      return { column: r.column, vector: r.vectors[0] };
    },
    // deno-lint-ignore no-explicit-any
    logAi: (row) => store.logCall(row as any),
  };
}
