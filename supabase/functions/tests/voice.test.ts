// deno test supabase/functions/tests/  (no keys, no network)
import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  afterTwiml, callerHash, callToken, readStream, Sentences, type CallState, trimHistory, twilioSignature, twiml, validTwilio, VOICE, type VoiceStore, VoiceSession,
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
    send: (m) => { if (line.down) return false; sent.push(m); return true; },
    chat: async (body) => { bodies.push(structuredClone(body)); const r = replies.shift(); return typeof r === "function" ? await r() : r ?? { ok: false, status: 503 }; },
  });
  const line = { down: false };
  return { s, sent, bodies, store, line, said: () => sent.filter((m) => m.type === "text").map((m) => m.token).join("").trim() };
}
/** A model's answer as the providers stream it: words and tool-call arguments in small pieces, cut anywhere. */
function stream(m: any, gate?: Promise<unknown>): ReadableStream<Uint8Array> {
  const deltas: any[] = [];
  for (const piece of String(m.content ?? "").match(/[\s\S]{1,7}/g) ?? []) deltas.push({ content: piece });
  (m.tool_calls ?? []).forEach((c: any, index: number) => {
    deltas.push({ tool_calls: [{ index, id: c.id, type: "function", function: { name: c.function.name, arguments: "" } }] });
    for (const piece of c.function.arguments.match(/[\s\S]{1,5}/g) ?? []) deltas.push({ tool_calls: [{ index, function: { arguments: piece } }] });
  });
  const bytes = new TextEncoder().encode(deltas.map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`).join("") + "data: [DONE]\n\n");
  let at = 0;
  return new ReadableStream({ async pull(c) {
    if (at >= bytes.length / 2) await gate;
    if (at >= bytes.length) return c.close();
    c.enqueue(bytes.slice(at, at += 37));
  } });
}
const msg = (m: any, gate?: Promise<unknown>) => () => ({ ok: true, status: 200, body: stream(m, gate) });
const say = (voicePrompt: string) => JSON.stringify({ type: "prompt", voicePrompt, last: true });
const call = (id: string, args = '{"query":"Melaka"}') => ({ id, type: "function", function: { name: "search_programs", arguments: args } });
/** Every tool call in a request has its result right behind it, as the model providers demand. */
const paired = (body: any) => body.messages.every((m: any, i: number) => !m.tool_calls ||
  m.tool_calls.every((c: any, k: number) => body.messages[i + 1 + k]?.tool_call_id === c.id));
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
  assertEquals(sent.slice(1), [
    { type: "text", token: "Hack Melaka is open. ", last: false },
    { type: "text", token: "See the website for more. ", last: false },
    { type: "text", token: "", last: true },
  ]);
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
  assert(/free answers/.test(sent[0].token) && sent.at(-1).last);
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

Deno.test("more lookups at once than allowed: the history keeps only calls that got a result", async () => {
  const { s, bodies, said } = session([msg({ tool_calls: ["a", "b", "c", "d", "e"].map((id) => call(id)) }), msg({ content: "Hack Melaka is open." })]);
  await s.onMessage(await setup());
  await s.onMessage(say("everything please"));
  assertEquals(bodies[1].messages.filter((m: any) => m.role === "tool").length, VOICE.toolsAtOnce);
  assert(paired(bodies[1]));
  assert(said().endsWith("Hack Melaka is open."));
});

Deno.test("words that arrive while the call is still being looked up are answered", async () => {
  const store = new MemStore();
  const slow = store.get.bind(store);
  store.get = async (sid) => { await new Promise((r) => setTimeout(r, 20)); return slow(sid); };
  const { s, said } = session([msg({ content: "Yes, I am here." })], store);
  const first = s.onMessage(await setup());
  await s.onMessage(say("hello?"));
  await first;
  assertEquals(said(), "Yes, I am here.");
});

Deno.test("the line drops while an answer is written: the next connection answers that question", async () => {
  const store = new MemStore();
  let go = () => {};
  const a = session([msg({ content: "This one is never heard by the caller." }, new Promise<void>((r) => go = r))], store);
  await a.s.onMessage(await setup());
  const answering = a.s.onMessage(say("Any hackathons in Penang?"));
  await new Promise((r) => setTimeout(r, 10));
  a.line.down = true; a.s.close(); go();
  await answering;
  assertEquals(store.rows.get("CA1")!.history.at(-1), { role: "user", content: "Any hackathons in Penang?" });
  const b = session([msg({ content: "Yes, one in Penang." })], store);
  await b.s.onMessage(await setup());
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(b.said(), "Yes, one in Penang.");
  assertEquals(b.bodies[0].messages.filter((m: any) => m.role === "user").length, 1);
  assertEquals(store.rows.get("CA1")!.history.at(-1)!.content, "Yes, one in Penang.");
});

Deno.test("the caller cuts in: the old answer stops, and the history has what was heard", async () => {
  let go = () => {};
  const { s, bodies, sent, said } = session([
    msg({ content: "The first one is Hack Melaka. The second one is Penang Fin Hack, and there is a lot more to say about it." }, new Promise<void>((r) => go = r)),
    msg({ content: "It is in March." }),
  ]);
  await s.onMessage(await setup());
  const first = s.onMessage(say("What is open?"));
  await new Promise((r) => setTimeout(r, 10));
  await s.onMessage(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "The first one is" }));
  const second = s.onMessage(say("When is it?")); go();
  await first; await second;
  assertEquals(bodies[1].messages.slice(-2), [{ role: "assistant", content: "The first one is …(interrupted)" }, { role: "user", content: "When is it?" }]);
  assert(!said().includes("a lot more"));
  assertEquals(sent.filter((m) => m.last).length, 1);
});

Deno.test("a stream is put back together: words, and tool calls sent in pieces", async () => {
  let heard = "";
  const r = await readStream(stream({ content: "Satu, dua.", tool_calls: [call("x"), call("y", '{"query":"Pulau Pinang é"}')] }), (t) => heard += t);
  assertEquals(heard, "Satu, dua.");
  assertEquals(r.calls.map((c) => [c.id, JSON.parse(c.function.arguments).query]), [["x", "Melaka"], ["y", "Pulau Pinang é"]]);
});

Deno.test("speech starts with the first full sentence", () => {
  const out: string[] = [];
  const v = new Sentences((t) => out.push(t));
  for (const t of ["Hack Mel", "aka is open. ", "It costs RM 2", ".50 to join."]) v.add(t);
  assertEquals(out, ["Hack Melaka is open. "]);
  v.end();
  assertEquals(out[1], "It costs RM 2.50 to join. ");
});

Deno.test("the end of a session: silence when all went well, one sentence when the line broke", () => {
  assert(!afterTwiml("ended").includes("<Say>"));
  assert(afterTwiml("failed").includes("Please call again"));
  assert(twiml({ wsUrl: "wss://x/ws", token: "t", after: "https://x/voice/after" }).includes('<Connect action="https://x/voice/after">'));
});
