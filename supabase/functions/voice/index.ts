// voice (Twilio Voice AI Hackathon): IndustryBridge phone concierge. Logic: _shared/voice.ts.
//   POST https://<project>.supabase.co/functions/v1/voice      Twilio "A call comes in" webhook -> TwiML (ConversationRelay)
//   GET  wss://<project>.supabase.co/functions/v1/voice/ws     ConversationRelay WebSocket
// Secrets: TWILIO_AUTH_TOKEN (checks X-Twilio-Signature), optional VOICE_LANGUAGE (default en-US).
// Deployed without the gateway JWT check (supabase/config.toml): Twilio signs its requests instead.
import { handleAgentLlm } from "../_shared/agent_llm.ts";
import { SupabaseStore } from "../_shared/llm/store.ts";
import { IB_DATA, IB_MATCH } from "../_shared/mcp/tools.ts";
import { type ToolCtx, ToolError } from "../_shared/mcp/server.ts";
import { createLlm } from "../_shared/llm/router.ts";
import { callToken, type CallState, sayTwiml, twiml, validTwilio, type VoiceStore, VoiceSession } from "../_shared/voice.ts";

const env = (n: string) => Deno.env.get(n);
const url = env("SUPABASE_URL")!;
const anon = env("SUPABASE_ANON_KEY")!;
const service = env("SUPABASE_SERVICE_ROLE_KEY")!;
const store = new SupabaseStore(url, service);
const publicBase = `${url}/functions/v1/voice`;

const rest = (path: string, init: RequestInit = {}) => fetch(`${url}/rest/v1/${path}`, {
  ...init, headers: { apikey: service, authorization: `Bearer ${service}`, "content-type": "application/json", ...(init.headers ?? {}) },
});

const voiceStore: VoiceStore = {
  async get(sid) {
    const r = await rest(`voice_calls?select=call_sid,caller_hash,history,turns&call_sid=eq.${encodeURIComponent(sid)}`);
    const rows = await r.json().catch(() => []);
    return (rows?.[0] ?? null) as CallState | null;
  },
  async save(s) {
    await rest("voice_calls?on_conflict=call_sid", {
      method: "POST", headers: { prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ ...s, updated_at: new Date().toISOString() }),
    });
  },
  async callsSince(caller, since) {
    const r = await rest(`voice_calls?select=call_sid&caller_hash=eq.${encodeURIComponent(caller)}&created_at=gte.${encodeURIComponent(since)}`, {
      method: "HEAD", headers: { prefer: "count=exact" },
    });
    return Number(r.headers.get("content-range")?.split("/")[1] ?? 0);
  },
};

async function countBrowserCalls(agent: string, sinceIso: string, prefix: boolean): Promise<number> {
  const who = prefix ? `agent=like.${encodeURIComponent(agent + "*")}` : `agent=eq.${encodeURIComponent(agent)}`;
  const res = await rest(`ai_calls?select=id&${who}&created_at=gte.${encodeURIComponent(sinceIso)}`, { method: "HEAD", headers: { prefer: "count=exact" } });
  return Number(res.headers.get("content-range")?.split("/")[1] ?? 0);
}

/** The website's agent router, in process. The caller label stands in for the visitor's address (hashed again there). */
async function chat(body: Record<string, unknown>, caller: string) {
  const res = await handleAgentLlm(new Request(`${publicBase}/agent-llm/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": caller }, body: JSON.stringify(body),
  }), { env, store, countBrowserCalls });
  const json = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, json, model: res.headers.get("x-ib-model") };
}

/** Tools read as a visitor (anon key), so Row Level Security shows only public data. */
function toolCtx(): ToolCtx {
  let llm: ReturnType<typeof createLlm> | null = null;
  return {
    env, fetch,
    async rpc(fn, args) {
      const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
        method: "POST", headers: { apikey: anon, "content-type": "application/json" }, body: JSON.stringify(args),
      });
      const b = await res.json().catch(() => null);
      if (res.ok) return b;
      if (b?.code === "P0001") throw new ToolError(b.message);
      throw new Error(`${fn}: ${res.status}`);
    },
    async embed(text, confidential) {
      llm ??= createLlm({ store, env });
      const r = await llm.embed({ texts: [text], confidential, ctx: { agent: "voice.search_experts" } });
      return { column: r.column, vector: r.vectors[0] };
    },
  };
}

const TOOLS = [...IB_DATA.tools, ...IB_MATCH.tools];

Deno.serve(async (req) => {
  const token = env("TWILIO_AUTH_TOKEN");
  const path = new URL(req.url).pathname;
  if (!token) return new Response("voice line not set up (TWILIO_AUTH_TOKEN)", { status: 503 });

  if (path.endsWith("/ws")) {
    if ((req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") return new Response("WebSocket only", { status: 426 });
    const { socket, response } = Deno.upgradeWebSocket(req);
    const session = new VoiceSession({
      secret: token, store: voiceStore, chat, tools: TOOLS, toolCtx,
      send: (m) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(m)); },
    });
    socket.onmessage = (e) => { session.onMessage(String(e.data)).catch((err) => console.warn("voice", err)); };
    return response;
  }

  if (req.method !== "POST") return new Response("POST from Twilio only", { status: 405 });
  const form = new URLSearchParams(await req.text());
  const params = Object.fromEntries(form.entries());
  const signedUrl = publicBase + (path.match(/\/voice(\/.*)?$/)?.[1] ?? "") + new URL(req.url).search;
  if (!await validTwilio(token, req.headers.get("x-twilio-signature"), signedUrl, params)) {
    return new Response("bad signature", { status: 403 });
  }
  const sid = params.CallSid ?? "";
  if (!sid) return new Response(sayTwiml("Sorry, something went wrong."), { headers: { "content-type": "text/xml" } });
  const wsUrl = publicBase.replace(/^http/, "ws") + "/ws";
  return new Response(twiml({ wsUrl, token: await callToken(token, sid), language: env("VOICE_LANGUAGE") || "en-US" }), {
    headers: { "content-type": "text/xml" },
  });
});
