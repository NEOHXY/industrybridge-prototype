// deno test supabase/functions/tests/  (no keys, no network)
import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  callerHash, callToken, type CallState, trimHistory, twilioSignature, twiml, validTwilio, VOICE, type VoiceStore, VoiceSession,
} from "../_shared/voice.ts";
import type { Tool } from "../_shared/mcp/server.ts";

const SECRET = "auth-token";

class MemStore implements VoiceStore {
  rows = new Map<string, CallState & { created_at: string }>();
  async get(sid: string) { const r = this.rows.get(sid); return r ? structuredClone(r) : null; }
  async save(s: CallState) { this.rows.set(s.call_sid, { ...structuredClone(s), created_at: this.rows.get(s.call_sid)?.created_at ?? new Date().toISOString() }); }
  async callsSince(c: string, since: string) { return [...this.rows.values()].filter((r) => r.caller_hash === c && r.created_at >= since).length; }
}

const tool: Tool = {
  name: "search_programs", description: "Find programs", inputSchema: { type: "object", properties: { query: { type: "string" } } },
  call: async () => [{ code: "P001", name: "Hack Melaka", email: "secret@x.my" }],
};
const writeTool: Tool = { name: "make_offer", description: "write", inputSchema: { type: "object", properties: {} }, call: async () => "WROTE" };

function session(replies: any[], store = new MemStore()) {
  const sent: any[] = [];
  const bodies: any[] = [];
  const s = new VoiceSession({
    secret: SECRET, store, tools: [tool, writeTool], toolCtx: () => ({ rpc: async () => null, fetch, env: () => undefined }),
    send: (m) => sent.push(m),
    chat: async (body) => { bodies.push(structuredClone(body)); const r = replies.shift(); return r ?? { ok: false, status: 503 }; },
  });
  return { s, sent, bodies, store };
}
const msg = (m: any) => ({ ok: true, status: 200, json: { choices: [{ message: m }] } });
const setup = async (sid = "CA1", from = "+60123456789") =>
  JSON.stringify({ type: "setup", callSid: sid, from, customParameters: { token: await callToken(SECRET, sid) } });

Deno.test("Twilio signature: round trip, and a changed param or URL fails", async () => {
  const url = "https://x.supabase.co/functions/v1/voice";
  const p = { CallSid: "CA1", From: "+60123456789", To: "+15550001111" };
  const sig = await twilioSignature(SECRET, url, p);
  assert(await validTwilio(SECRET, sig, url, p));
  assert(!await validTwilio(SECRET, sig, url, { ...p, From: "+60000000000" }));
  assert(!await validTwilio(SECRET, sig, url + "/ws", p));
  assert(!await validTwilio(SECRET, null, url, p));
});

Deno.test("TwiML connects to ConversationRelay with reconnect and the call token", async () => {
  const x = twiml({ wsUrl: "wss://x.supabase.co/functions/v1/voice/ws", token: "t&1" });
  assert(x.includes('<ConversationRelay url="wss://x.supabase.co/functions/v1/voice/ws"'));
  assert(x.includes('applicationReconnect="true"'));
  assert(x.includes('<Parameter name="token" value="t&amp;1"/>'));
});

Deno.test("a socket without the right token is ended", async () => {
  const { s, sent } = session([]);
  await s.onMessage(JSON.stringify({ type: "setup", callSid: "CA1", customParameters: { token: "nope" } }));
  assertEquals(sent[0].type, "end");
  assertEquals(s.state, null);
});

Deno.test("a turn with a tool call: hold phrase, tool result without emails, spoken answer", async () => {
  const { s, sent, bodies, store } = session([
    msg({ content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search_programs", arguments: '{"query":"Melaka"}' } }] }),
    msg({ content: "**Hack Melaka** is open. See https://example.com for more." }),
  ]);
  await s.onMessage(await setup());
  await s.onMessage(JSON.stringify({ type: "prompt", voicePrompt: "Any hackathons in Melaka?", last: true }));
  assertEquals(sent[0], { type: "text", token: "One moment, let me check. ", last: false });
  assertEquals(sent[1], { type: "text", token: "Hack Melaka is open. See the website for more.", last: true });
  const toolMsg = bodies[1].messages.find((m: any) => m.role === "tool");
  assert(toolMsg.content.includes("P001") && !toolMsg.content.includes("secret@x.my"));
  assertEquals(bodies[0].tools.map((t: any) => t.function.name), ["search_programs"]);   // read-only tools only
  assertEquals((await store.get("CA1"))!.turns, 1);
  assertEquals(store.rows.get("CA1")!.caller_hash.startsWith("voice:"), true);
  assert(!JSON.stringify([...store.rows.values()]).includes("+60123456789"));            // number never stored
});

Deno.test("a reconnect for the same CallSid keeps the conversation", async () => {
  const store = new MemStore();
  const a = session([msg({ content: "Hello there." })], store);
  await a.s.onMessage(await setup());
  await a.s.onMessage(JSON.stringify({ type: "prompt", voicePrompt: "hi", last: true }));
  const b = session([msg({ content: "Still here." })], store);
  await b.s.onMessage(await setup());
  await b.s.onMessage(JSON.stringify({ type: "prompt", voicePrompt: "you there?", last: true }));
  assertEquals(b.bodies[0].messages.filter((m: any) => m.role === "user").length, 2);
});

Deno.test("router busy (429) gives a short apology, not silence", async () => {
  const { s, sent } = session([{ ok: false, status: 429 }]);
  await s.onMessage(await setup());
  await s.onMessage(JSON.stringify({ type: "prompt", voicePrompt: "hi", last: true }));
  assert(sent[0].last && /free answers/.test(sent[0].token));
});

Deno.test("daily call limit per number", async () => {
  const store = new MemStore();
  const caller = await callerHash(SECRET, "+60123456789");
  for (let i = 0; i < VOICE.callsPerCallerDay; i++) await store.save({ call_sid: "old" + i, caller_hash: caller, history: [], turns: 0 });
  const { s, sent } = session([], store);
  await s.onMessage(await setup("CA9"));
  assertEquals(sent.at(-1).type, "end");
});

Deno.test("history trim never starts on an orphan tool result", () => {
  const h: any[] = [];
  for (let i = 0; i < VOICE.history; i++) h.push({ role: "user", content: String(i) });
  h.splice(1, 0, { role: "assistant", content: null, tool_calls: [{ id: "x" }] }, { role: "tool", tool_call_id: "x", content: "{}" });
  const t = trimHistory(h);
  assert(t[0].role !== "tool");
});
