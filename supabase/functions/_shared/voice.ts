// IndustryBridge · phone concierge (Twilio Voice AI Hackathon, track 1: voice AI agent / hotline).
// A caller phones the IndustryBridge number. Twilio asks the voice Edge Function for TwiML, which connects the call to
// ConversationRelay: Twilio does speech-to-text and text-to-speech, and sends us the caller's words over a WebSocket.
// We answer with the same agent router the website uses (agent-llm: Nebius first when on, then the free non-training
// providers) and the same read-only MCP tools (programs, past hackathons, experts, partners).
//   * read-only: the phone line never writes; sign-ups and briefs go through the website (login + confirm)
//   * the conversation is kept in voice_calls by CallSid, so a dropped socket (applicationReconnect) carries on
//   * the caller's number is only ever stored as a one-way hash; contact emails are never read out
import type { Tool, ToolCtx } from "./mcp/server.ts";

export const VOICE = {
  /** Turns (caller utterances) one call may have, and calls one number may make per day. */
  turnsPerCall: 40,
  callsPerCallerDay: 10,
  /** Model rounds per turn (tool call, answer, ...). */
  rounds: 4,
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
- if the caller speaks Malay or Chinese, answer in that language
Use the tools to look things up; never invent programs, dates, prizes, experts or companies. Give at most three
options at a time and offer to tell more. Never read out email addresses or phone numbers.
You can only read information. To sign up, form a team or post a confidential challenge brief, tell the caller to use
the IndustryBridge website and log in. If someone starts giving confidential company details, politely stop them
and say the website keeps briefs confidential.
Say you are an AI if asked. If you cannot help, say so briefly.`;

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

/** TwiML for an incoming call: connect it to our WebSocket with ConversationRelay. */
export function twiml(o: { wsUrl: string; token: string; language?: string; greeting?: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="${xml(o.wsUrl)}" welcomeGreeting="${xml(o.greeting ?? VOICE.greeting)}" language="${xml(o.language ?? "en-US")}" interruptible="any" applicationReconnect="true" dtmfDetection="true">
      <Parameter name="token" value="${xml(o.token)}"/>
    </ConversationRelay>
  </Connect>
</Response>`;
}

export const sayTwiml = (text: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Say>${xml(text)}</Say><Hangup/></Response>`;

// ------------------------------------------------------------ the conversation

export type ChatMsg = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
};

export interface CallState { call_sid: string; caller_hash: string; history: ChatMsg[]; turns: number }

export interface VoiceStore {
  get(callSid: string): Promise<CallState | null>;
  save(s: CallState): Promise<void>;
  /** Calls this caller started since a time. */
  callsSince(callerHash: string, sinceIso: string): Promise<number>;
}

export interface VoiceDeps {
  secret: string;
  store: VoiceStore;
  /** OpenAI-style chat completion (non-streaming) through agent-llm, labelled with the caller. */
  chat(body: Record<string, unknown>, caller: string): Promise<{ ok: boolean; status: number; json?: any; model?: string | null }>;
  tools: Tool[];
  toolCtx: () => ToolCtx;
  send(msg: Record<string, unknown>): void;
  now?: () => number;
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

/** One WebSocket session (a call; a reconnect is a new session for the same CallSid). */
export class VoiceSession {
  state: CallState | null = null;
  private busy: Promise<void> = Promise.resolve();
  private gen = 0;
  constructor(private d: VoiceDeps) {}

  /** Handle one message from ConversationRelay. */
  onMessage(raw: string): Promise<void> {
    let m: any;
    try { m = JSON.parse(raw); } catch { return Promise.resolve(); }
    if (m?.type === "setup") return this.setup(m);
    if (!this.state) return Promise.resolve();
    if (m.type === "prompt" && m.last !== false && typeof m.voicePrompt === "string") {
      const gen = ++this.gen;
      this.busy = this.busy.then(() => this.turn(m.voicePrompt, gen)).catch((e) => console.warn("voice turn", e));
      return this.busy;
    }
    if (m.type === "interrupt") {
      this.gen++;   // a newer turn replaces an answer still being prepared
      const h = this.state.history;
      const last = h[h.length - 1];
      if (last?.role === "assistant" && typeof m.utteranceUntilInterrupt === "string") {
        last.content = m.utteranceUntilInterrupt + " …(interrupted)";
      }
      return this.d.store.save(this.state);
    }
    if (m.type === "dtmf" && m.digit === "0") {
      this.d.send({ type: "text", token: "Thanks for calling IndustryBridge. Goodbye!", last: true });
      this.d.send({ type: "end", handoffData: JSON.stringify({ reason: "caller pressed 0" }) });
    }
    if (m.type === "error") console.warn("conversationrelay error", m.description);
    return Promise.resolve();
  }

  private async setup(m: any) {
    const sid = String(m.callSid ?? "");
    const token = String(m.customParameters?.token ?? "");
    if (!sid || token !== await callToken(this.d.secret, sid)) {
      this.d.send({ type: "end", handoffData: JSON.stringify({ reason: "unverified session" }) });
      return;
    }
    const existing = await this.d.store.get(sid);
    if (existing) { this.state = existing; return; }   // reconnect: carry on with the same history
    const caller = await callerHash(this.d.secret, String(m.from ?? "unknown"));
    const t = (this.d.now ?? Date.now)();
    if (await this.d.store.callsSince(caller, new Date(t - 86_400_000).toISOString()) >= VOICE.callsPerCallerDay) {
      this.d.send({ type: "text", token: "Sorry, this number has used today's free calls. Please try again tomorrow, or use the IndustryBridge website.", last: true });
      this.d.send({ type: "end", handoffData: JSON.stringify({ reason: "daily limit" }) });
      return;
    }
    this.state = { call_sid: sid, caller_hash: caller, history: [{ role: "assistant", content: VOICE.greeting }], turns: 0 };
    await this.d.store.save(this.state);
  }

  private async turn(said: string, gen: number) {
    const s = this.state!;
    if (s.turns >= VOICE.turnsPerCall) {
      this.d.send({ type: "text", token: "We have reached the end of this call's free time. Thanks for calling IndustryBridge!", last: true });
      this.d.send({ type: "end", handoffData: JSON.stringify({ reason: "turn limit" }) });
      return;
    }
    s.turns++;
    s.history.push({ role: "user", content: said.slice(0, 1000) });
    const tools = openAiTools(this.d.tools);
    let reply = "";
    let saidHold = false;
    for (let round = 0; round < VOICE.rounds; round++) {
      const lastRound = round === VOICE.rounds - 1;
      const r = await this.d.chat({
        model: "ib-agent",
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...s.history.slice(-VOICE.history)],
        ...(lastRound ? {} : { tools, tool_choice: "auto" }),
        stream: false, temperature: 0.3, max_tokens: VOICE.maxTokens,
      }, s.caller_hash);
      if (gen !== this.gen) return;   // the caller spoke again: drop this answer
      if (!r.ok) {
        reply = r.status === 429
          ? "Sorry, the assistant has used up its free answers for now. Please try again later or use the website."
          : "Sorry, I am having trouble looking that up right now. Could you try again in a moment?";
        break;
      }
      const msg = r.json?.choices?.[0]?.message ?? {};
      const calls = (msg.tool_calls ?? []) as NonNullable<ChatMsg["tool_calls"]>;
      if (!calls.length) { reply = String(msg.content ?? ""); break; }
      if (!saidHold) { this.d.send({ type: "text", token: "One moment, let me check. ", last: false }); saidHold = true; }
      s.history.push({ role: "assistant", content: msg.content ?? null, tool_calls: calls });
      for (const c of calls.slice(0, 3)) {
        const tool = this.d.tools.find((t) => t.name === c.function?.name && VOICE.tools.includes(t.name));
        let out: string;
        try {
          const args = JSON.parse(c.function?.arguments || "{}");
          out = tool ? compact(await tool.call(args, this.d.toolCtx())) : JSON.stringify({ error: "unknown tool" });
        } catch (e) {
          out = JSON.stringify({ error: String((e as Error).message ?? e).slice(0, 200) });
        }
        s.history.push({ role: "tool", tool_call_id: c.id, content: out });
      }
    }
    if (gen !== this.gen) return;
    const text = speakable(reply) || "Sorry, I did not catch that. Could you say it again?";
    s.history.push({ role: "assistant", content: text });
    s.history = trimHistory(s.history);
    await this.d.store.save(s);
    this.d.send({ type: "text", token: text, last: true });
  }
}

/** Keep the last messages, never starting on a tool result whose call was cut off. */
export function trimHistory(h: ChatMsg[]): ChatMsg[] {
  if (h.length <= VOICE.history) return h;
  let cut = h.length - VOICE.history;
  while (cut < h.length && (h[cut].role === "tool" || (h[cut].role === "assistant" && h[cut].tool_calls))) cut++;
  return h.slice(cut);
}
