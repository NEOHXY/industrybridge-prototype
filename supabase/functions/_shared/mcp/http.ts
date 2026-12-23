// IndustryBridge · runtime context for the MCP Edge Functions (T1.4, #13).
// Every database read goes to PostgREST with the CALLER's key: a logged-in user's JWT, otherwise the anon key.
// So Row Level Security, not this code, decides what a tool returns.
import { createLlm } from '../llm/router.ts';
import { SupabaseStore } from '../llm/store.ts';
import { visitorLabel } from '../agent_llm.ts';
import { type Web, WebError } from '../web/page.ts';
import { serverWeb } from '../web/server.ts';
import { handleMcp, type McpServer, type ToolCtx, ToolError } from './server.ts';

/** The free searches are few and shared with the agents on the server, so visitors get a part of them. A search from the cache is free. */
export const WEB_LIMITS = { perVisitorDay: 16, allDay: 60, readsPerMinute: 30 };
const reads = new Map<string, number[]>();   // per instance: enough to stop somebody who keeps one site busy through us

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
    web: visitorWeb(req, env, store, url, service),
  };
}

function visitorWeb(req: Request, env: (n: string) => string | undefined, store: SupabaseStore, url: string, service: string): Web {
  const label = visitorLabel(req).then((l) => l.replace(/^browser:/, 'web:'));
  const since = () => new Date(Date.now() - 86_400_000).toISOString();
  const count = async (filter: string) => {
    const r = await fetch(`${url}/rest/v1/ai_calls?select=id&${filter}&created_at=gte.${encodeURIComponent(since())}`, { method: 'HEAD', headers: { apikey: service, authorization: `Bearer ${service}`, prefer: 'count=exact' } });
    return Number(r.headers.get('content-range')?.split('/')[1] ?? 0);
  };
  return {
    async search(a) {
      const who = await label;
      if (await count(`agent=eq.${encodeURIComponent(who)}`) >= WEB_LIMITS.perVisitorDay) throw new WebError('You have used today\'s free web searches. Try again tomorrow.');
      if (await count('agent=like.' + encodeURIComponent('web:*')) >= WEB_LIMITS.allDay) throw new WebError('Today\'s free web searches are used up. Try again tomorrow.');
      return await serverWeb({ env, store, agent: who }).search(a);
    },
    async read(a) {
      const who = await label, t = Date.now(), mine = (reads.get(who) ?? []).filter((x) => t - x < 60_000);
      if (mine.length >= WEB_LIMITS.readsPerMinute) throw new WebError('Too many pages at once. Wait a minute.');
      reads.set(who, [...mine, t]);
      return await serverWeb({ env, store }).read(a);
    },
  };
}
