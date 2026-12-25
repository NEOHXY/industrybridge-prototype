// IndustryBridge · phone concierge (Twilio Voice AI Hackathon, track 1: voice AI agent / hotline).
// A caller phones the IndustryBridge number. Twilio asks the voice Edge Function for TwiML, which connects the call to
// ConversationRelay: Twilio does speech-to-text and text-to-speech, and sends us the caller's words over a WebSocket.
// We answer with the same agent router the website uses (agent-llm: Nebius first when on, then the free non-training
// providers) and the same read-only MCP tools (programs, past hackathons, experts, partners).
//   * read-only: the phone line never writes; sign-ups and briefs go through the website (login + confirm)
//   * the conversation is kept in voice_calls by CallSid, so a dropped socket (applicationReconnect) carries on
//   * the caller's number is only ever stored as a one-way hash; contact emails are never read out
//   * a caller may watch the call on the website with a six-digit code (watch.ts); what was said is not shown there
// VoiceSession is the line itself: reconnects, cutting in, limits. Who talks on it is a Role: the Concierge below for
// people who call us, and ask_call.ts for the calls a company asked for.
import type { Tool, ToolCtx } from "./mcp/server.ts";
import { Watch } from "./watch.ts";

export const VOICE = {
  /** Turns (caller utterances) one call may have, and calls one number may make per day. */
  turnsPerCall: 40,
  callsPerCallerDay: 10,
  /** Model rounds per turn (tool call, answer, ...), and lookups the model may start at once. */
  rounds: 4,
  toolsAtOnce: 3,
  maxTokens: 300,
  /** History kept per call (messages); older ones drop off the front. */
  history: 30,
  tools: ["search_programs", "get_program", "search_library", "search_experts", "search_partners"],
  greeting: "Hi, this is IndustryBridge, an AI assistant for Malaysian hackathons and industry challenges. " +
    "You can ask me about open programs, past hackathons, or experts and partner companies. What would you like to know?",
};

export const SYSTEM_PROMPT = `You are the IndustryBridge phone concierge, an AI voice assistant. IndustryBridge connects Malaysian
students, universities and companies through hackathons, industry challenges and expert matching.
You are speaking on a phone call. Your words are turned into speech, so:
- answer in one to three short spoken sentences; no lists, markdown, emoji, URLs or code
- say numbers and dates the way people say them ("the twelfth of January")
- the line understands and speaks English only; if the caller uses another language, say so kindly in simple English
Use the tools to look things up; never invent programs, dates, prizes, experts or companies. Give at most three
options at a time and offer to tell more. Never read out email addresses or phone numbers.
You can only read information. To sign up, form a team or post a confidential challenge brief, tell the caller to use
the IndustryBridge website and log in. If someone starts giving confidential company details, politely stop them
and say the website keeps briefs confidential.
Say you are an AI if asked. If you cannot help, say so briefly.`;

/** The rows of a call to the hotline on the website's agent panel. */
export const HOTLINE_AGENTS = { phone_line: { name: "Phone line" } };
const LOOKUPS: Record<string, [string, string]> = {
  search_programs: ["open programs", "program"], get_program: ["one program", "program"], search_library: ["past hackathons", "past hackathon"],
  search_experts: ["experts", "expert"], search_partners: ["partner companies", "company"],
};

// ------------------------------------------------------------ Twilio request checks

/** X-Twilio-Signature: base64(HMAC-SHA1(auth token, full URL + every POST param name+value, sorted by name)). */
export async function twilioSignature(authToken: string, url: string, params: Record<string, string> = {}): Promise<string> {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(authToken), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

export async function validTwilio(authToken: string, signature: string | null, url: string, params: Record<string, string> = {}) {
  if (!signature) return false;
  const want = await twilioSignature(authToken, url, params);
  if (want.length !== signature.length) return false;
  let d = 0;
  for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ signature.charCodeAt(i);
  return d === 0;
}

async function hmacHex(secret: string, text: string, n = 16): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
  return [...sig].slice(0, n).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Token we hand to ConversationRelay as a <Parameter>; the socket only starts a session when it matches the CallSid. */
export const callToken = (secret: string, callSid: string) => hmacHex(secret, "ib-voice-call:" + callSid);
/** One-way label for a phone number (never stored raw). */
export const callerHash = async (secret: string, from: string) => "voice:" + await hmacHex(secret, "ib-voice-from:" + from, 6);

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** TwiML for a call: connect it to our WebSocket with ConversationRelay. */
export function twiml(o: { wsUrl: string; token: string; language?: string; greeting?: string; after?: string; params?: Record<string, string> }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect${o.after ? ` action="${xml(o.after)}"` : ""}>
    <ConversationRelay url="${xml(o.wsUrl)}" welcomeGreeting="${xml(o.greeting ?? VOICE.greeting)}" language="${xml(o.language ?? "en-US")}" interruptible="any" applicationReconnect="true" dtmfDetection="true">
${Object.entries({ token: o.token, ...o.params }).map(([k, v]) => `      <Parameter name="${xml(k)}" value="${xml(v)}"/>`).join("\n")}
    </ConversationRelay>
  </Connect>
</Response>`;
}

export const sayTwiml = (text: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Say>${xml(text)}</Say><Hangup/></Response>`;

/** What the caller hears after ConversationRelay ends: nothing when all went well, one sentence when the line broke. */
export const afterTwiml = (sessionStatus: string | undefined) => sessionStatus === "failed"
  ? sayTwiml("Sorry, the assistant lost the connection. Please call again in a moment.")
  : `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Hangup/></Response>`;

// ------------------------------------------------------------ the conversation

export type ChatMsg = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
};

export interface CallState {
  call_sid: string; caller_hash: string; history: ChatMsg[]; turns: number;
  /** What the role keeps between two sentences: the watched run, a price that waits for a yes. */
  data?: Record<string, any>;
}

/** Who talks on a line. The session feeds it one sentence of the caller at a time. */
export interface Role {
  /** Said by Twilio when the call starts; the first line of the conversation. */
  greeting: string;
  /** Limits how often one number may call us. Calls we make have their own limits in the database. */
  limitCalls: boolean;
  /** Once, when the call starts (not after a reconnect). May fill s.data. */
  begin?(s: CallState): Promise<void>;
  /** Answers the last sentence in s.history. Words go to `voice` as they are ready; "end" hangs up after they were said. */
  answer(s: CallState, voice: Sentences, signal: AbortSignal, current: () => boolean): Promise<void | "end">;
  /** A key on the phone, other than 0. What it gives back is said. */
  key?(digit: string, s: CallState, from: string): Promise<string | null>;
}

export interface VoiceStore {
  get(callSid: string): Promise<CallState | null>;
  save(s: CallState): Promise<void>;
  /** Calls this caller started since a time. */
  callsSince(callerHash: string, sinceIso: string): Promise<number>;
}

export interface VoiceDeps {
  secret: string;
  store: VoiceStore;
  /** OpenAI-style streamed chat completion through agent-llm, labelled with the caller. `body` is the event stream. */
  chat(body: Record<string, unknown>, caller: string, signal: AbortSignal): Promise<{ ok: boolean; status: number; body?: ReadableStream<Uint8Array> | null; model?: string | null }>;
  tools: Tool[];
  toolCtx: () => ToolCtx;
  /** Sends one message to Twilio. False when the socket is already closed. */
  send(msg: Record<string, unknown>): boolean;
  /** Who talks on this line, from the setup message. Null: the concierge. "nobody": a call that is not on any more. */
  role?(setup: any): Promise<Role | null | "nobody">;
  /** The lines the caller may watch on the website; `begin` opens them and gives the code for it. */
  watch?: { begin(): Promise<{ run: string; code: string | null }>; open(run: string): Watch };
  /** A code that a member types to prove that this phone is theirs (my-agent.html). */
  confirm?(from: string, code: string): Promise<boolean>;
  now?: () => number;
  /** Waits until a goodbye was spoken. */
  pause?: (ms: number) => Promise<void>;
}

export function openAiTools(tools: Tool[]) {
  return tools.filter((t) => VOICE.tools.includes(t.name)).map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));
}

/** Short spoken text: no markdown or links, capped length. */
export function speakable(s: string): string {
  return s.replace(/```[\s\S]*?```/g, "").replace(/https?:\/\/\S+/g, "the website").replace(/[*_#`>|]/g, "")
    .replace(/^\s*[-•]\s+/gm, "").replace(/\s+/g, " ").trim().slice(0, 700);
}

/** Tool results get trimmed before going back to the model (phone answers stay short anyway). */
function compact(v: unknown): string {
  const s = JSON.stringify(v ?? null, (k, val) => (k === "email" || k === "contact_email" || k === "phone") ? undefined : val);
  return s.length > 4000 ? s.slice(0, 4000) + "…" : s;
}

/** How many things a lookup found; null when it was not a list. */
function count(r: any): number | null {
  if (Array.isArray(r)) return r.length;
  const list = r && typeof r === "object" ? Object.values(r).find(Array.isArray) : null;
  return list ? (list as unknown[]).length : null;
}

type ToolCall = NonNullable<ChatMsg["tool_calls"]>[number];

/** Reads an OpenAI-style event stream: words are handed over as they arrive, tool calls are put back together. */
export async function readStream(body: ReadableStream<Uint8Array>, onText: (t: string) => void): Promise<{ content: string; calls: ToolCall[] }> {
  let content = "", rest = "";
  const calls: ToolCall[] = [];
  const line = (raw: string) => {
    if (!raw.startsWith("data:")) return;
    const data = raw.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let d: any;
    try { d = JSON.parse(data)?.choices?.[0]?.delta; } catch { return; }
    if (typeof d?.content === "string" && d.content) { content += d.content; onText(d.content); }
    for (const c of d?.tool_calls ?? []) {
      const i = Number.isInteger(c.index) ? c.index : calls.length;
      const t = calls[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
      if (c.id) t.id = c.id;
      if (c.function?.name) t.function.name += c.function.name;
      if (c.function?.arguments) t.function.arguments += c.function.arguments;
    }
  };
  for await (const chunk of body.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>)) {
    const lines = (rest + chunk).split(/\r?\n/);
    rest = lines.pop()!;
    lines.forEach(line);
  }
  line(rest);
  return { content, calls: calls.filter((c) => c?.function.name).map((c, i) => ({ ...c, id: c.id || `call_${i}` })) };
}

/** Cuts words that arrive one by one into sentences, so speech starts with the first sentence and not with the last. */
export class Sentences {
  private buf = "";
  said = "";
  constructor(private say: (sentence: string) => void) {}
  add(t: string) {
    this.buf += t;
    for (let m; (m = /^[\s\S]{12,}?[.!?](?=\s)/.exec(this.buf));) { this.out(m[0]); this.buf = this.buf.slice(m[0].length); }
  }
  end() { this.out(this.buf); this.buf = ""; }
  /** After "let me check": what comes next is the answer itself. */
  restart() { this.end(); this.said = ""; }
  get empty() { return !this.said && !this.buf.trim(); }
  private out(raw: string) {
    const text = speakable(raw).slice(0, Math.max(0, 700 - this.said.length));
    if (!text) return;
    this.said += (this.said ? " " : "") + text;
    this.say(text + " ");
  }
}

/** One WebSocket session (a call; a reconnect is a new session for the same CallSid). */
export class VoiceSession {
  state: CallState | null = null;
  private ready: Promise<void> | null = null;
  private busy: Promise<void> = Promise.resolve();
  private gen = 0;
  /** What the caller had heard when they cut in, and how to stop the answer still being written. */
  private heard: string | null = null;
  private stop: AbortController | null = null;
  private closed = false;
  private role!: Role;
  private from = "";
  constructor(private d: VoiceDeps) {}

  /** The socket closed. The next connection owns the conversation now, so this one must not write to it any more. */
  close() { this.closed = true; this.cut(); }

  /** Handle one message from ConversationRelay. Words that arrive while the call is still being looked up wait for it. */
  onMessage(raw: string): Promise<void> {
    let m: any;
    try { m = JSON.parse(raw); } catch { return Promise.resolve(); }
    if (m?.type === "setup") return this.ready = this.setup(m);
    return this.ready ? this.ready.then(() => this.handle(m)) : Promise.resolve();
  }

  private handle(m: any): Promise<void> {
    if (!this.state) return Promise.resolve();
    if (m.type === "prompt" && m.last !== false && typeof m.voicePrompt === "string") return this.queue(m.voicePrompt);
    if (m.type === "interrupt") {
      const heard = typeof m.utteranceUntilInterrupt === "string" ? m.utteranceUntilInterrupt : "";
      if (this.stop) { this.heard = heard; this.cut(); return Promise.resolve(); }   // the answer was still being written
      const last = this.state.history.at(-1);
      if (last?.role !== "assistant" || last.tool_calls) return Promise.resolve();
      last.content = heard + " …(interrupted)";
      return this.d.store.save(this.state);
    }
    if (m.type === "dtmf" && m.digit === "0") { this.cut(); return this.goodbye("Thank you for your time. Goodbye!", "pressed 0"); }
    if (m.type === "dtmf" && /^[1-9]$/.test(m.digit ?? "") && this.role.key) {
      return this.role.key(m.digit, this.state, this.from).then((t) => { if (t) this.d.send({ type: "text", token: t, last: true }); });
    }
    if (m.type === "error") console.warn("conversationrelay error", m.description);
    return Promise.resolve();
  }

  /** Says the last words and hangs up after them: `end` may cut off what is still being spoken, so it waits about as long as they take. */
  private async goodbye(words: string, reason: string, length = words.length) {
    if (words) this.d.send({ type: "text", token: words, last: true });
    await (this.d.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(Math.min(9000, 700 + length * 65));
    this.d.send({ type: "end", handoffData: JSON.stringify({ reason }) });
  }

  /** A newer turn replaces an answer still being prepared. */
  private cut() { this.gen++; this.stop?.abort(); }

  /** Answers one question after the other. No words = go on with the question a dropped connection left open. */
  private queue(said: string | null): Promise<void> {
    this.cut();
    const gen = this.gen;
    return this.busy = this.busy.then(() => this.turn(said, gen)).catch((e) => console.warn("voice turn", e));
  }

  private async setup(m: any) {
    const sid = String(m.callSid ?? "");
    const token = String(m.customParameters?.token ?? "");
    if (!sid || token !== await callToken(this.d.secret, sid)) {
      this.d.send({ type: "end", handoffData: JSON.stringify({ reason: "unverified session" }) });
      return;
    }
    this.from = String(m.from ?? "");
    const role = await this.d.role?.(m) ?? new Concierge(this.d);
    if (role === "nobody") { this.d.send({ type: "end", handoffData: JSON.stringify({ reason: "call is over" }) }); return; }
    this.role = role;
    const existing = await this.d.store.get(sid);
    if (existing) {   // reconnect: carry on with the same history, and answer the question that was cut off
      this.state = existing;
      const last = existing.history.at(-1);
      if (last?.role === "user" || last?.role === "tool") void this.queue(null);
      return;
    }
    const caller = await callerHash(this.d.secret, String(m.from ?? "unknown"));
    const t = (this.d.now ?? Date.now)();
    if (this.role.limitCalls && await this.d.store.callsSince(caller, new Date(t - 86_400_000).toISOString()) >= VOICE.callsPerCallerDay) {
      return this.goodbye("Sorry, this number has used today's free calls. Please try again tomorrow, or use the IndustryBridge website.", "daily limit");
    }
    const s: CallState = { call_sid: sid, caller_hash: caller, history: [{ role: "assistant", content: this.role.greeting }], turns: 0, data: {} };
    await this.role.begin?.(s).catch((e) => console.warn("voice begin", e));
    this.state = s;
    await this.d.store.save(s);
  }

  private async turn(said: string | null, gen: number) {
    const s = this.state!;
    if (said !== null) {
      if (s.turns >= VOICE.turnsPerCall) return this.goodbye("We have reached the end of this call's free time. Thank you, and goodbye!", "turn limit");
      s.turns++;
      s.history.push({ role: "user", content: said.slice(0, 1000) });
      await this.d.store.save(s);   // before the answer: if the line drops now, the next connection still has the question
    }
    if (gen !== this.gen) return;
    const stop = this.stop = new AbortController();
    let open = true, end: void | "end";
    const voice = new Sentences((t) => { if (gen === this.gen) open = this.d.send({ type: "text", token: t, last: false }) && open; });
    try {
      end = await this.role.answer(s, voice, stop.signal, () => gen === this.gen);
      if (gen !== this.gen) {
        // the caller cut in: keep what they heard, so "what was the second one?" still makes sense
        if (voice.said) s.history.push({ role: "assistant", content: (this.heard ?? voice.said) + " …(interrupted)" });
        return;
      }
      if (voice.empty) voice.add("Sorry, I did not catch that. Could you say it again?");
      voice.end();
      if (!open) return;   // the socket is gone: the reconnect answers this question again
      this.d.send({ type: "text", token: "", last: true });
      s.history.push({ role: "assistant", content: voice.said });
      s.history = trimHistory(s.history);
    } finally {
      this.stop = null; this.heard = null;
      if (open && !this.closed) await this.d.store.save(s);
    }
    if (end === "end" && gen === this.gen) await this.goodbye("", "done", voice.said.length);
  }
}

/** Answers people who call the hotline. It reads public data with the website's tools and never writes. */
export class Concierge implements Role {
  greeting = VOICE.greeting;
  limitCalls = true;
  private digits = "";
  private seen: Watch | null = null;
  constructor(private d: VoiceDeps) {}

  async begin(s: CallState) {
    if (this.d.watch) s.data = { ...s.data, watch: await this.d.watch.begin() };
    const w = this.lines(s);
    w.agent("phone_line", "doing"); w.note("phone_line", "Picked up the phone");
  }
  private lines(s: CallState): Watch {
    return this.seen ??= s.data?.watch?.run && this.d.watch ? this.d.watch.open(s.data.watch.run) : new Watch(null);
  }

  /** Six digits in a row are the code of a member who proves that this phone is theirs. */
  async key(digit: string, s: CallState, from: string) {
    this.digits += digit;
    if (this.digits.length < 6 || !this.d.confirm) return null;
    const code = this.digits; this.digits = "";
    const ok = await this.d.confirm(from, code);
    if (ok) this.lines(s).note("phone_line", "A member confirmed this phone with a code");
    const said = ok ? "Thank you. This phone is confirmed. Companies can now ask the assistant to call you, at the hours you chose. You can switch it off on the website at any time."
      : "That code did not match this phone. Please check the six digits on the website, and type them again.";
    s.history.push({ role: "assistant", content: said });
    return said;
  }

  private prompt(s: CallState) {
    const code = s.data?.watch?.code;
    return SYSTEM_PROMPT + (code ? `\nThe caller can watch on a screen what you look up during this call: on the IndustryBridge website, page Phone, with the code ` +
      `${String(code).split("").join(", ")}. Say this only when the caller wants to see or watch what you do, and read the digits one by one.` : "");
  }

  /** Model and lookups until there is an answer. Words are spoken as they arrive. */
  async answer(s: CallState, voice: Sentences, signal: AbortSignal, current: () => boolean): Promise<void | "end"> {
    const w = this.lines(s);
    if (await w.isOff("phone_line")) { voice.add("This call was ended on the website. Goodbye!"); return "end"; }
    w.agent("phone_line", "doing"); w.note("phone_line", "Heard the caller");
    await this.talk(s, voice, signal, current, w);
    w.agent("phone_line", "wait");
  }

  private async talk(s: CallState, voice: Sentences, signal: AbortSignal, current: () => boolean, w: Watch): Promise<void> {
    const tools = openAiTools(this.d.tools);
    let held = false;
    for (let round = 0; round < VOICE.rounds; round++) {
      const lastRound = round === VOICE.rounds - 1;
      const r = await this.d.chat({
        model: "ib-agent",
        messages: [{ role: "system", content: this.prompt(s) }, ...trimHistory(s.history)],
        ...(lastRound ? {} : { tools, tool_choice: "auto" }),
        stream: true, temperature: 0.3, max_tokens: VOICE.maxTokens,
      }, s.caller_hash, signal);
      if (!current()) return;
      if (!r.ok || !r.body) {
        return voice.add(r.status === 429
          ? "Sorry, the assistant has used up its free answers for now. Please try again later or use the website."
          : "Sorry, I am having trouble looking that up right now. Could you try again in a moment?");
      }
      let got: Awaited<ReturnType<typeof readStream>>;
      try { got = await readStream(r.body, (t) => { if (current()) voice.add(t); }); } catch (e) {
        if (!current()) return;
        console.warn("voice stream", e);
        return voice.add(" Sorry, I lost my train of thought. Could you ask that again?");
      }
      if (!current()) return;
      const calls = got.calls.slice(0, VOICE.toolsAtOnce);   // only the calls that get a result go into the history
      if (!calls.length) { w.note("phone_line", "Answered"); return; }
      if (voice.empty && !held) voice.add("One moment, let me check. ");
      held = true;
      voice.restart();
      const results = await Promise.all(calls.map((c) => this.lookUp(c, w)));
      if (!current()) return;
      s.history.push({ role: "assistant", content: got.content || null, tool_calls: calls });
      calls.forEach((c, i) => s.history.push({ role: "tool", tool_call_id: c.id, content: results[i] }));
      await this.d.store.save(s);
    }
  }

  private async lookUp(c: ToolCall, w: Watch): Promise<string> {
    const tool = this.d.tools.find((t) => t.name === c.function.name && VOICE.tools.includes(t.name));
    if (!tool) return JSON.stringify({ error: "unknown tool" });
    const [many, one] = LOOKUPS[tool.name] ?? ["the list", "result"];
    try {
      return compact(await w.work("phone_line", { kind: "tool", tool: tool.name, doing: `Looking up ${many}`, failed: `Could not look up ${many}`,
        done: (r: unknown) => { const n = count(r); return n === null ? `Read ${many}` : n === 0 ? `Found no ${one} that fits` : `Found ${n} ${n === 1 ? one : one === "company" ? "companies" : one + "s"}`; } },
        () => tool.call(JSON.parse(c.function.arguments || "{}"), this.d.toolCtx())));
    } catch (e) {
      return JSON.stringify({ error: String((e as Error).message ?? e).slice(0, 200) });
    }
  }
}

/** Keep the last messages, never starting on a tool result whose call was cut off. */
export function trimHistory(h: ChatMsg[]): ChatMsg[] {
  if (h.length <= VOICE.history) return h;
  let cut = h.length - VOICE.history;
  while (cut < h.length && (h[cut].role === "tool" || (h[cut].role === "assistant" && h[cut].tool_calls))) cut++;
  return h.slice(cut);
}
