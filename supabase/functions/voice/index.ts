// voice (Twilio Voice AI Hackathon): the IndustryBridge phone line. Logic: _shared/voice.ts (people call us),
// _shared/ask_call.ts and _shared/phone_out.ts (we call a solver because a company asked), _shared/watch.ts (watched live).
//   From Twilio, signed (X-Twilio-Signature):
//     POST /voice            "A call comes in" webhook -> TwiML (ConversationRelay)
//     GET  /voice/ws         ConversationRelay WebSocket (wss)
//     POST /voice/after      what the caller hears when the session ends
//     POST /voice/out        a phone we rang was picked up      POST /voice/status, /voice/machine  news about that call
//   From the website:
//     POST /voice/ask  {candidate}                a logged-in company asks by phone: {ask, run, token}. The database decides (ask_by_phone).
//     POST /voice/off  {run, token, agent, off}   turns an agent of a watched run off; the one that talks also hangs up
// Secrets: TWILIO_AUTH_TOKEN, and for calls that we make TWILIO_ACCOUNT_SID, TWILIO_NUMBER and, while DEMO_MODE is on, DEMO_PHONES
// (our own phones: nobody else is ever called). Optional VOICE_LANGUAGE (default en-US).
// Deployed without the gateway JWT check (supabase/config.toml): Twilio signs its requests, /ask needs a login, /off needs the run's token.
import { handleAgentLlm } from "../_shared/agent_llm.ts";
import { SupabaseStore } from "../_shared/llm/store.ts";
import { IB_DATA, IB_MATCH } from "../_shared/mcp/tools.ts";
import { type ToolCtx, ToolError } from "../_shared/mcp/server.ts";
import { createLlm } from "../_shared/llm/router.ts";
import { sendEmail } from "../_shared/email.ts";
import { afterTwiml, callToken, type CallState, HOTLINE_AGENTS, sayTwiml, twiml, validTwilio, type VoiceStore, VoiceSession } from "../_shared/voice.ts";
import { answered, askRole, callNews, hangUp, machine, needsTwilio, type PhoneDeps, sinkFor, startAsk } from "../_shared/phone_out.ts";
import { Watch } from "../_shared/watch.ts";

const env = (n: string) => Deno.env.get(n);
const url = env("SUPABASE_URL")!;
const anon = env("SUPABASE_ANON_KEY")!;
const service = env("SUPABASE_SERVICE_ROLE_KEY")!;
const store = new SupabaseStore(url, service);
const publicBase = `${url}/functions/v1/voice`;
const wsUrl = publicBase.replace(/^http/, "ws") + "/ws";

const rest = (path: string, init: RequestInit = {}) => fetch(`${url}/rest/v1/${path}`, {
  ...init, headers: { apikey: service, authorization: `Bearer ${service}`, "content-type": "application/json", ...(init.headers ?? {}) },
});
/** Work that goes on after the answer was sent. */
const later = (p: Promise<unknown>) => {
  const safe = p.catch((e) => console.error("voice", (e as Error).message));
  (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime?.waitUntil(safe);
};
/** A database function as whoever holds this token; its own refusals (P0001) come back as ToolError. */
async function call<T>(fn: string, args: Record<string, unknown>, key: string, bearer = key): Promise<T> {
  const res = await fetch(`${url}/rest/v1/rpc/${fn}`, { method: "POST", headers: { apikey: key, authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify(args) });
  const text = await res.text(), b = text ? JSON.parse(text) : null;
  if (res.ok) return b as T;
  if (b?.code === "P0001") throw new ToolError(b.message);
  throw new Error(`${fn}: ${res.status}`);
}
const rpc = <T>(fn: string, args: Record<string, unknown>) => call<T>(fn, args, service);

const voiceStore: VoiceStore = {
  async get(sid) {
    const r = await rest(`voice_calls?select=call_sid,caller_hash,history,turns,data&call_sid=eq.${encodeURIComponent(sid)}`);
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
/** The words of a call are deleted when it is over; the row stays for the daily limit. */
const forget = async (sid: string) => { await rest(`voice_calls?call_sid=eq.${encodeURIComponent(sid)}`, { method: "PATCH", headers: { prefer: "return=minimal" }, body: JSON.stringify({ history: [], data: {} }) }); };

async function countBrowserCalls(agent: string, sinceIso: string, prefix: boolean): Promise<number> {
  const who = prefix ? `agent=like.${encodeURIComponent(agent + "*")}` : `agent=eq.${encodeURIComponent(agent)}`;
  const res = await rest(`ai_calls?select=id&${who}&created_at=gte.${encodeURIComponent(sinceIso)}`, { method: "HEAD", headers: { prefer: "count=exact" } });
  return Number(res.headers.get("content-range")?.split("/")[1] ?? 0);
}

/** The website's agent router, in process. The caller label stands in for the visitor's address (hashed again there). */
async function chat(body: Record<string, unknown>, caller: string, signal: AbortSignal) {
  const res = await handleAgentLlm(new Request(`${publicBase}/agent-llm/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": caller }, body: JSON.stringify(body),
  }), { env, store, countBrowserCalls });
  const stream = res.body && signal ? res.body.pipeThrough(new TransformStream(), { signal }) : res.body;   // stops with the answer
  return { ok: res.ok, status: res.status, body: stream, model: res.headers.get("x-ib-model") };
}

/** Tools read as a visitor (anon key), so Row Level Security shows only public data. */
function toolCtx(): ToolCtx {
  let llm: ReturnType<typeof createLlm> | null = null;
  return {
    env, fetch,
    rpc: (fn, args) => call(fn, args as Record<string, unknown>, anon),
    async embed(text, confidential) {
      llm ??= createLlm({ store, env });
      const r = await llm.embed({ texts: [text], confidential, ctx: { agent: "voice.search_experts" } });
      return { column: r.column, vector: r.vectors[0] };
    },
  };
}

const TOOLS = [...IB_DATA.tools, ...IB_MATCH.tools];
const phone: PhoneDeps = {
  env, rpc, fetch, llm: createLlm({ store, env }), mail: (m) => sendEmail(m), call: (sid) => voiceStore.get(sid), forget, base: publicBase,
  async site() {
    const rows = await (await rest("app_settings?select=value&key=eq.site_url")).json().catch(() => []);
    return String(rows?.[0]?.value ?? "https://moyu0717.github.io/industrybridge-platform/").replace(/\/?$/, "/");
  },
};

const ALLOWED = [/^https:\/\/neohxy\.github\.io$/, /^https:\/\/moyu0717\.github\.io$/, /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/];
const cors = (req: Request): Record<string, string> => {
  const o = req.headers.get("origin") ?? "";
  return { ...(ALLOWED.some((r) => r.test(o)) ? { "access-control-allow-origin": o, vary: "origin" } : {}), "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "authorization, apikey, content-type, x-client-info" };
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The two doors for the website. */
async function website(req: Request, door: string): Promise<Response> {
  const h = { ...cors(req), "content-type": "application/json" }, json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: h });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const b = await req.json().catch(() => ({}));
    if (door === "/ask") {
      const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      if (!bearer || bearer === anon) return json({ error: "Log in first." }, 401);
      if (!UUID.test(String(b.candidate ?? ""))) return json({ error: "Which solver?" }, 400);
      if (needsTwilio(env).length) return json({ error: "The phone line is not set up yet." }, 503);
      const got = await call<{ ask: string; run: string; token: string }>("ask_by_phone", { p_candidate: b.candidate }, anon, bearer);
      later(startAsk(phone, got.ask));
      return json(got);
    }
    const run = String(b.run ?? ""), agent = String(b.agent ?? ""), off = b.off !== false;
    const r = await rpc<{ off: string[]; ended: boolean; kind: string }>("watch_off", { p_run: run, p_token: String(b.token ?? ""), p_agent: agent, p_off: off });
    if (off && !r.ended && ["caller", "phone_line"].includes(agent)) later(endCall(run, r.kind));
    return json(r);
  } catch (e) {
    if (e instanceof ToolError) return json({ error: e.message }, 400);
    console.error("voice", (e as Error).message);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
}
/** Hangs up the call of a watched run, now. */
async function endCall(run: string, kind: string) {
  const q = kind === "phone_out" ? `phone_asks?select=call_sid,status&run=eq.${encodeURIComponent(run)}` : `voice_calls?select=call_sid&data->watch->>run=eq.${encodeURIComponent(run)}`;
  const [c] = await (await rest(q)).json();
  if (c?.call_sid && !needsTwilio(env).filter((k) => k !== "TWILIO_NUMBER").length) await hangUp(phone, c.call_sid, kind !== "phone_out" || c.status === "talking");
}

Deno.serve(async (req) => {
  const token = env("TWILIO_AUTH_TOKEN");
  const at = new URL(req.url), path = at.pathname, door = path.match(/\/voice(\/.*)?$/)?.[1] ?? "";
  if (door === "/ask" || door === "/off") return website(req, door);
  if (!token) return new Response("voice line not set up (TWILIO_AUTH_TOKEN)", { status: 503 });

  if (door === "/ws") {
    if ((req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") return new Response("WebSocket only", { status: 426 });
    const { socket, response } = Deno.upgradeWebSocket(req);
    // Without waitUntil the worker may be retired as soon as the upgrade is answered. The time limit of a worker still ends it
    // (150 s on the free plan); Twilio then connects again and the call goes on from voice_calls.
    const session = new VoiceSession({
      secret: token, store: voiceStore, chat, tools: TOOLS, toolCtx,
      role: async (m) => { const ask = String(m.customParameters?.ask ?? ""); return ask ? await askRole(phone, ask, String(m.callSid)) ?? "nobody" : null; },
      watch: { begin: () => rpc("watch_start", { p_kind: "phone_in", p_with_code: true }), open: (run) => new Watch(sinkFor(phone, run), HOTLINE_AGENTS) },
      confirm: (from, code) => rpc<boolean>("phone_confirm", { p_phone: from, p_code: code }),
      send: (m) => { if (socket.readyState !== WebSocket.OPEN) return false; socket.send(JSON.stringify(m)); return true; },
    });
    later(new Promise<void>((done) => { socket.onclose = () => { session.close(); done(); }; }));
    socket.onmessage = (e) => { session.onMessage(String(e.data)).catch((err) => console.warn("voice", err)); };
    return response;
  }

  if (req.method !== "POST") return new Response("POST from Twilio only", { status: 405 });
  const form = new URLSearchParams(await req.text());
  const params = Object.fromEntries(form.entries());
  if (!await validTwilio(token, req.headers.get("x-twilio-signature"), publicBase + door + at.search, params)) {
    return new Response("bad signature", { status: 403 });
  }
  const xml = (t: string) => new Response(t, { headers: { "content-type": "text/xml" } });
  const sid = params.CallSid ?? "", ask = at.searchParams.get("ask") ?? "";
  if (door === "/after") {
    // a call that somebody made to us is over, unless the line broke; a call that we made ends with /status
    if (!UUID.test(ask) && params.SessionStatus !== "failed") later(endInbound(sid));
    return xml(afterTwiml(params.SessionStatus));
  }
  if (UUID.test(ask)) {
    if (door === "/out") return xml(await answered(phone, ask, sid, { wsUrl, after: `${publicBase}/after?ask=${ask}`, language: env("VOICE_LANGUAGE") || "en-US" }));
    if (door === "/status") later(callNews(phone, ask, params.CallStatus ?? ""));
    if (door === "/machine") later(machine(phone, sid, params.AnsweredBy ?? ""));
    return new Response(null, { status: 204 });
  }
  if (!sid) return xml(sayTwiml("Sorry, something went wrong."));
  return xml(twiml({ wsUrl, after: `${publicBase}/after`, token: await callToken(token, sid), language: env("VOICE_LANGUAGE") || "en-US" }));
});

async function endInbound(sid: string) {
  const s = await voiceStore.get(sid), run = s?.data?.watch?.run;
  if (run) {
    const w = new Watch(sinkFor(phone, run), HOTLINE_AGENTS);
    w.note("phone_line", "Hung up"); w.agent("phone_line", "done"); await w.flush();
    await rpc("watch_end", { p_run: run });
  }
  await forget(sid);
}
