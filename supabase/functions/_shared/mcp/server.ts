// IndustryBridge · a small MCP server over Streamable HTTP (T1.4, #13, PLAN.md 8.7).
// Stateless JSON-RPC 2.0: initialize, ping, tools/list, tools/call. Replies are plain JSON (no SSE stream, no
// session id), which the MCP spec allows. Tools are read only; "MCP reads, registered actions write".
// No Deno or npm imports here, so the Node tests load this file directly.

import type { Web } from '../web/page.ts';

export interface ToolCtx {
  /** Calls a public.mcp_* function with the CALLER's key, so RLS applies. */
  rpc(fn: string, args: Record<string, unknown>): Promise<unknown>;
  /** Embeds a search text; null when no model is free (the caller falls back to keywords). */
  embed?(text: string, confidential: boolean): Promise<{ column: 'embedding' | 'embedding_bge'; vector: number[] } | null>;
  fetch: typeof fetch;
  env(name: string): string | undefined;
  /** Web search and page reading, already limited for this caller. */
  web?: Web;
}

export interface Tool {
  name: string;
  title?: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
  call(args: Record<string, unknown>, ctx: ToolCtx): Promise<unknown>;
}

export interface McpServer { name: string; version: string; instructions?: string; tools: Tool[] }

/** An error meant for the person or agent calling the tool (shown as a tool result with isError). */
export class ToolError extends Error {}

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const ALLOWED_ORIGINS = [
  /^https:\/\/neohxy\.github\.io$/, /^https:\/\/moyu0717\.github\.io$/, /^https:\/\/[a-z0-9-]+\.netlify\.app$/,
  /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/,
];

type Msg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

function cors(req: Request): Record<string, string> {
  const o = req.headers.get('origin') ?? '';
  return {
    ...(ALLOWED_ORIGINS.some((r) => r.test(o)) ? { 'access-control-allow-origin': o, vary: 'origin' } : {}),
    'access-control-allow-methods': 'POST, GET, OPTIONS',
    'access-control-allow-headers': 'authorization, apikey, content-type, accept, x-client-info, mcp-protocol-version, mcp-session-id',
  };
}

/** Checks the arguments against the tool's schema (types and required fields only). */
export function checkArgs(tool: Tool, args: Record<string, unknown>): string | null {
  for (const r of tool.inputSchema.required ?? []) {
    if (args[r] === undefined || args[r] === null || args[r] === '') return `"${r}" is required.`;
  }
  for (const [k, v] of Object.entries(args)) {
    const s = tool.inputSchema.properties[k] as { type?: string; items?: { type?: string } } | undefined;
    if (!s) return `Unknown argument "${k}".`;
    if (v === null || v === undefined) continue;
    const ok = s.type === 'array' ? Array.isArray(v) && v.every((x) => typeof x === (s.items?.type ?? 'string'))
      : s.type === 'integer' ? Number.isInteger(v)
      : s.type ? typeof v === s.type : true;
    if (!ok) return `"${k}" must be ${s.type === 'array' ? 'a list of ' + (s.items?.type ?? 'string') + 's' : 'a ' + s.type}.`;
  }
  return null;
}

async function answer(server: McpServer, m: Msg, ctx: () => ToolCtx): Promise<unknown> {
  const p = m.params ?? {};
  switch (m.method) {
    case 'initialize': {
      const asked = String(p.protocolVersion ?? '');
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: server.name, version: server.version },
        ...(server.instructions ? { instructions: server.instructions } : {}),
      };
    }
    case 'ping': return {};
    case 'tools/list':
      return {
        tools: server.tools.map((t) => ({
          name: t.name, ...(t.title ? { title: t.title } : {}), description: t.description, inputSchema: t.inputSchema,
          annotations: { readOnlyHint: true, openWorldHint: server.name === 'ib-research' },
        })),
      };
    case 'tools/call': {
      const tool = server.tools.find((t) => t.name === p.name);
      if (!tool) throw { code: -32602, message: `Unknown tool "${p.name}".` };
      const args = (p.arguments ?? {}) as Record<string, unknown>;
      if (typeof args !== 'object' || Array.isArray(args)) throw { code: -32602, message: 'arguments must be an object.' };
      const bad = checkArgs(tool, args);
      if (bad) return { content: [{ type: 'text', text: bad }], isError: true };
      try {
        const data = await tool.call(args, ctx());
        return { content: [{ type: 'text', text: JSON.stringify(data ?? null) }], structuredContent: { result: data ?? null }, isError: false };
      } catch (e) {
        if (e instanceof ToolError) return { content: [{ type: 'text', text: e.message }], isError: true };
        console.error(`${server.name}/${tool.name}`, e);
        return { content: [{ type: 'text', text: 'The tool failed. Please try again.' }], isError: true };
      }
    }
    default: throw { code: -32601, message: `Method not found: ${m.method}` };
  }
}

/** Handles one HTTP request. `ctx` is built lazily (only tools/call needs it). */
export async function handleMcp(server: McpServer, req: Request, ctx: () => ToolCtx): Promise<Response> {
  const h = { ...cors(req), 'content-type': 'application/json' };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (req.method === 'DELETE') return new Response(null, { status: 405, headers: { ...h, allow: 'POST' } });
  if (req.method === 'GET') {
    // No server-to-client stream. A browser gets a short description instead of a bare 405.
    const info = { name: server.name, version: server.version, transport: 'streamable-http (POST JSON-RPC)',
      tools: server.tools.map((t) => t.name) };
    return new Response(JSON.stringify(info), { status: 405, headers: { ...h, allow: 'POST' } });
  }
  let body: unknown;
  try { body = await req.json(); } catch {
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }), { status: 400, headers: h });
  }
  const batch = Array.isArray(body);
  const msgs = (batch ? body : [body]) as Msg[];
  const out: unknown[] = [];
  for (const m of msgs) {
    if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
      // a response or junk; only answer if it has an id
      if (m && typeof m === 'object' && 'id' in m && !('result' in m) && !('error' in m)) {
        out.push({ jsonrpc: '2.0', id: m.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
      }
      continue;
    }
    const isNote = !('id' in m) || m.id === undefined;
    try {
      const result = await answer(server, m, ctx);
      if (!isNote) out.push({ jsonrpc: '2.0', id: m.id, result });
    } catch (e) {
      const err = e as { code?: number; message?: string };
      if (!isNote) out.push({ jsonrpc: '2.0', id: m.id, error: { code: err.code ?? -32603, message: err.code ? err.message : 'Internal error' } });
      if (!err.code) console.error(e);
    }
  }
  if (!out.length) return new Response(null, { status: 202, headers: h });
  return new Response(JSON.stringify(batch ? out : out[0]), { status: 200, headers: h });
}

// ---------- helpers for tool definitions ----------
export const str = (description: string) => ({ type: 'string', description });
export const int = (description: string, minimum = 1, maximum = 50) => ({ type: 'integer', description, minimum, maximum });
export const strList = (description: string) => ({ type: 'array', items: { type: 'string' }, description });

/** Passes the tool's arguments to public.<fn> as p_<name>, leaving out what the caller did not send. */
export function viaRpc(fn: string, map: Record<string, string> = {}) {
  return (args: Record<string, unknown>, ctx: ToolCtx) => {
    const a: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) if (v !== undefined && v !== null) a[map[k] ?? 'p_' + k] = v;
    return ctx.rpc(fn, a);
  };
}
