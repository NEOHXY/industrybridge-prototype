// deno test supabase/functions/tests/  (no keys, no network): a call that a company asked for, from the press to the mail.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { AskRole, briefFacts, howLong, noteSafe, plainBrief, writeBrief, yesNo } from "../_shared/ask_call.ts";
import { answered, askRole, callNews, machine, numberToDial, type PhoneDeps, resultMail, startAsk } from "../_shared/phone_out.ts";
import { type CallState, callToken, Concierge, HOTLINE_AGENTS, VoiceSession } from "../_shared/voice.ts";
import { cleanLine, Watch, type WatchEvent } from "../_shared/watch.ts";

const SECRET = "auth-token", ASK = "11111111-1111-4111-8111-111111111111", FLOOR = 35000;

/** A whole small world: the database functions the phone uses, Twilio, the models and the mail. */
function world(over: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  const facts: any = { ask: ASK, run: "r1", status: "queued", candidate_id: "k1", challenge_id: "c1", code: "CH001", phone: "+60123456789", may_call: true, solver: "Dr. Lim Shu Fen", title: "Sort nuts at Kilang Kacang Maju",
    summary: "Kilang Kacang Maju Sdn Bhd sorts nuts by hand. It wants a camera that finds bad nuts.", deliverables: ["A camera above the belt"], goal: "95% found", state: "Melaka", market_low: 30000, market_high: 60000,
    company: "Kilang Kacang Maju Sdn Bhd", owner_email: "boss@kilang.test", owner_name: "Nadia", result: {}, ...over };
  const w = { facts, events: [] as WatchEvent[], off: new Set<string>(), ended: false, offers: [] as any[], responds: [] as any[], stopped: false, twilio: [] as { url: string; body: string }[], mails: [] as any[],
    prompts: [] as any[], answers: {} as Record<string, any[]>, calls: new Map<string, CallState>(), sent: [] as any[] };
  const rpc = async (fn: string, a: any): Promise<any> => {
    if (fn === "phone_ask_facts") return structuredClone(facts);
    if (fn === "phone_ask_set") {
      if (["done", "no_answer", "failed", "stopped"].includes(facts.status)) return false;
      facts.status = a.p_status; Object.assign(facts, a.p_patch.call_sid ? { call_sid: a.p_patch.call_sid } : {}, a.p_patch.brief ? { brief: a.p_patch.brief } : {}); facts.result = { ...facts.result, ...a.p_patch.result }; return true;
    }
    if (fn === "watch_add") { w.events.push(...a.p_events); return [...w.off]; }
    if (fn === "watch_end") { w.ended = true; return true; }
    if (fn === "make_offer") { w.offers.push(a); return a.p_price_rm < FLOOR ? { ok: false, reason: "below_floor" } : { ok: true }; }
    if (fn === "bridge_respond") { w.responds.push(a); return { ok: true }; }
    if (fn === "phone_stop") { w.stopped = true; return true; }
    throw new Error("no " + fn);
  };
  const d: PhoneDeps = {
    env: (n) => ({ TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: SECRET, TWILIO_NUMBER: "+15550001111", DEMO_PHONES: "+60123456789", ...env } as Record<string, string>)[n], rpc,
    fetch: (async (u: string, i: RequestInit) => { w.twilio.push({ url: String(u), body: decodeURIComponent(String(i.body).replace(/\+/g, " ")) }); return new Response(JSON.stringify({ sid: "CA1" }), { status: 201 }); }) as any,
    llm: async (req) => {
      w.prompts.push(req);
      const next = w.answers[req.ctx!.agent!]?.shift();
      if (!next) throw new Error("all models failed");
      return { json: next, model: "test-model" };
    },
    mail: async (m) => { w.mails.push(m); }, call: async (sid) => w.calls.get(sid) ?? null, forget: async (sid) => { w.calls.delete(sid); }, base: "https://x.supabase.co/functions/v1/voice", site: async () => "https://site.example/",
  };
  /** The solver picks up; each `say` is one sentence of theirs and gives back what the AI answered. */
  async function pickUp() {
    const session = new VoiceSession({
      secret: SECRET, tools: [], toolCtx: () => ({}) as any, chat: async () => ({ ok: false, status: 503 }), pause: async () => {}, send: (m) => { w.sent.push(m); return true; },
      store: { get: async (s) => structuredClone(w.calls.get(s) ?? null), save: async (s) => { w.calls.set(s.call_sid, structuredClone(s)); }, callsSince: async () => 99 },
      role: async (m) => await askRole(d, m.customParameters.ask, m.callSid) ?? "nobody",
    });
    await session.onMessage(JSON.stringify({ type: "setup", callSid: "CA1", from: "+15550001111", customParameters: { token: await callToken(SECRET, "CA1"), ask: ASK } }));
    return async (words: string) => {
      const at = w.sent.length;
      await session.onMessage(JSON.stringify({ type: "prompt", voicePrompt: words, last: true }));
      return w.sent.slice(at).filter((m) => m.type === "text").map((m) => m.token).join("").trim();
    };
  }
  const lines = (agent: string) => w.events.filter((e) => e.agent === agent && e.kind !== "agent" && e.state !== "doing").map((e) => e.text);
  return { w, d, pickUp, lines, hung: () => w.sent.at(-1)?.type === "end" };
}
const turn = (heard: string, more: Record<string, unknown> = {}) => ({ heard, say: "", price_rm: 0, time: 0, time_unit: "weeks", ...more });

Deno.test("the phone only rings phones of our own team while demo mode is on", () => {
  const env = (o: Record<string, string>) => (n: string) => o[n];
  assertEquals(numberToDial(env({}), "+60111111111"), null);
  assertEquals(numberToDial(env({ DEMO_PHONES: "+60 12-345 6789, +60199999999" }), "+60111111111"), "+60123456789");
  assertEquals(numberToDial(env({ DEMO_PHONES: "+60 12-345 6789, +60199999999" }), "+60199999999"), "+60199999999");
  assertEquals(numberToDial(env({ DEMO_MODE: "TRUE", DEMO_PHONES: "" }), "+60111111111"), null);
  assertEquals(numberToDial(env({ DEMO_MODE: "false" }), "+60111111111"), "+60111111111");
});

Deno.test("a full call: brief, who is speaking, a question, a price that is read back, the checker, the note, the mail", async () => {
  const { w, d, pickUp, lines, hung } = world();
  w.answers = {
    "phone.brief": [{ spoken: "A company in Melaka, Kilang Kacang Maju, sorts nuts by hand. It wants a camera above the belt that finds the bad ones." }],
    "phone.caller": [turn("question", { say: "It is in Melaka. I have sent your price.", question: "" }), turn("question", { say: "I do not know that, I will ask Kilang Kacang Maju.", question: "Is there power near the belt?" }),
      turn("price", { price_rm: 38000 }), turn("other", { time: 10, time_unit: "weeks" }), turn("available", { say: "Good.", available: "from March" })],
    "phone.checker": [{ said_price: true, agreed: true }],
    "phone.note": [{ note: "She has built this before. She would do it for 38,000 ringgit in 10 weeks. Her lowest price is higher than usual." }],
  };
  assertEquals(await startAsk(d, ASK), "dialing");
  const dial = w.twilio[0];
  assert(dial.url.endsWith("/Accounts/AC1/Calls.json") && dial.body.includes("To=+60123456789".replace("+", " ")) || dial.body.includes("To=+60123456789"));
  assert(dial.body.includes(`voice/out?ask=${ASK}`) && dial.body.includes("AsyncAmd=true"));
  const xml = await answered(d, ASK, "CA1", { wsUrl: "wss://x/ws", after: "https://x/after" });
  assert(xml.includes("Am I speaking with Dr. Lim Shu Fen?") && xml.includes(`<Parameter name="ask" value="${ASK}"/>`) && !/nuts|Kacang/i.test(xml));
  const say = await pickUp();
  const first = await say("Hello, who is this?");
  assert(/AI assistant of IndustryBridge/.test(first) && !/nuts/i.test(first), first);
  assert(/Is now a good time/.test(await say("Yes, speaking.")));
  const brief = await say("Sure, go ahead.");
  assert(/finds the bad ones/.test(brief) && /between 30,000 ringgit and 60,000 ringgit/.test(brief), brief);
  const where = await say("Where is it?");
  assertEquals(where, "It is in Melaka.");                                  // the model may not claim that something was sent
  await say("Is there power near the belt?");
  assert(/how long would you need/.test(await say("I would do it for thirty eight thousand.")));
  const back = await say("Ten weeks I think.");
  assert(/38,000 ringgit for the whole project, in about 10 weeks\. Shall I send this/.test(back), back);
  assertEquals(w.offers.length, 0);
  assert(/the company has it now/.test(await say("Yes please.")));
  assertEquals([w.offers.length, w.offers[0].p_price_rm, w.offers[0].p_weeks, w.offers[0].p_agent, w.offers[0].p_side], [1, 38000, 10, "phone", "solver"]);
  await say("I am free from March.");
  assert(/Goodbye/.test(await say("That is all, bye.")) && hung());
  assertEquals(await callNews(d, ASK, "completed"), "done");
  assertEquals({ ...w.facts.result }, { outcome: "offer", price_rm: 38000, weeks: 10, available: "from March", questions: ["Is there power near the belt?"], note: "She has built this before. She would do it for 38,000 ringgit in 10 weeks." });
  assertEquals(w.calls.size, 0);                                            // the words are gone
  assert(w.ended && w.mails.length === 1 && w.mails[0].to === "boss@kilang.test" && w.mails[0].text.includes("RM 38,000") && w.mails[0].text.includes("Is there power near the belt?"));
  assertEquals(await callNews(d, ASK, "completed"), null);                  // Twilio says it twice: one mail
  assertEquals(w.mails.length, 1);
  assert(lines("brief_writer").includes("Took the company's name out") && lines("checker").length === 1 && lines("note_writer").length === 1);
  const spoken = w.sent.map((m) => m.token ?? "").join(" ");
  assert(!/Kacang|Kilang/i.test(spoken), "the company's name was said");
  assert(!/Kacang|Kilang|60123456789|boss@/i.test(JSON.stringify([w.events, w.prompts])), "a private word reached an agent or the panel");
});

Deno.test("a price under the lowest price: the solver hears it, the company cannot tell", async () => {
  const run = async (yes: boolean) => {
    const { w, pickUp } = world({ status: "dialing", call_sid: "CA1", brief: "A company wants a camera." });
    w.answers = { "phone.caller": [turn("price", { price_rm: 20000, time: 8, time_unit: "weeks" })], "phone.checker": [{ said_price: true, agreed: true }] };
    const say = await pickUp();
    await say("yes"); await say("yes");
    await say("Twenty thousand, eight weeks.");
    return { answer: await say(yes ? "Yes, send it." : "No, wait."), w };
  };
  const low = await run(true), no = await run(false);
  assert(/under the lowest price you saved/.test(low.answer) && !/35/.test(low.answer), low.answer);
  assertEquals(low.w.facts.result.outcome, "nothing");
  assert(!/20,?000|35,?000|lowest|low/i.test(JSON.stringify(low.w.events)));
  assertEquals(low.w.events.filter((e) => e.agent === "caller" && e.kind === "note").at(-1)!.text, no.w.events.filter((e) => e.agent === "caller" && e.kind === "note").at(-1)!.text);
});

Deno.test("the brief answers first, the company's name is not a question to pass on, an old price does not come back", async () => {
  const { w, pickUp, hung, lines } = world({ status: "dialing", call_sid: "CA1", brief: "A company wants a camera." });
  w.answers = { "phone.caller": [turn("question", { from_brief: "250,000 labelled images", say: "There are 250,000 labelled images.", question: "What data is there?" }), turn("question", { say: "I will ask.", question: "Which company is it?" }),
    turn("price", { price_rm: 48000, time: 8, time_unit: "weeks" }), turn("price", { price_rm: 48000, time: 8, time_unit: "weeks", say: "Is there anything else?" })], "phone.checker": [{ said_price: true, agreed: true }] };
  const say = await pickUp();
  await say("yes"); await say("yes");
  assertEquals(await say("What data do you have?"), "There are 250,000 labelled images.");
  assert(/not allowed to say the company's name/.test(await say("Which company is it?")));
  assertEquals(w.facts.result.questions, []);
  assert(lines("caller").includes("They asked for the company's name. It did not say it"));
  await say("Forty eight thousand in eight weeks"); assert(/has it now/.test(await say("yes")));
  assertEquals(await say("Hmm, let me think."), "Is there anything else?");   // the model repeats the price, the person did not
  assert(/Goodbye/.test(await say("No, thank you, goodbye")) && hung());
  assertEquals(w.offers.length, 1);
});

Deno.test("a yes after a sentence that nobody understood is not a yes to the old price", async () => {
  const { w, pickUp } = world({ status: "dialing", call_sid: "CA1", brief: "A company wants a camera." });
  w.answers = { "phone.caller": [turn("price", { price_rm: 60000, time: 4, time_unit: "weeks" })], "phone.checker": [{ said_price: true, agreed: true }] };
  const say = await pickUp();
  await say("yes"); await say("yes");
  assert(/60,000 ringgit for the whole project, in about 4 months/.test(await say("Sixty thousand, four months")));
  assert(/say that again/.test(await say("No wait, make it sixty five")));       // the model does not answer
  w.answers["phone.caller"].push(turn("yes"));
  assert(/60,000 ringgit for the whole project, in about 4 months\. Shall I send/.test(await say("Yes")) && w.offers.length === 0);
  assert(/has it now/.test(await say("Yes")) && w.offers[0].p_weeks === 17);
  w.answers["phone.caller"].push(turn("available", { price_rm: 60000, time: 2, time_unit: "days", available: "from February", say: "Good." }));
  assertEquals(await say("From February, two days a week"), "Good.");             // the model repeats the price that was sent
});

Deno.test("the checker is not sure: nothing is sent, the caller asks again", async () => {
  const { w, pickUp } = world({ status: "dialing", call_sid: "CA1", brief: "A company wants a camera." });
  w.answers = { "phone.caller": [turn("price", { price_rm: 48000, time: 8, time_unit: "weeks" })], "phone.checker": [{ said_price: false, agreed: false }, { said_price: true, agreed: true }] };
  const say = await pickUp();
  await say("yes"); await say("yes"); await say("Forty eight thousand in eight weeks");
  assert(/I want to be sure\. Is 48,000 ringgit/.test(await say("yes")));
  assertEquals(w.offers.length, 0);
  assert(/has it now/.test(await say("yes, that is right")));
  assertEquals(w.offers.length, 1);
});

Deno.test("agents that are turned off: no checker, no price; no caller, no call", async () => {
  const a = world({ status: "dialing", call_sid: "CA1", brief: "A company wants a camera." });
  a.w.answers = { "phone.caller": [turn("price", { price_rm: 48000, time: 8, time_unit: "weeks" })] };
  a.w.off.add("checker");
  const say = await a.pickUp();
  await say("yes"); await say("yes"); await say("Forty eight thousand in eight weeks");
  assert(/cannot send a price by phone/.test(await say("yes")));
  assertEquals(a.w.offers.length, 0);
  a.w.off.add("caller");
  assert(/have to end this call/.test(await say("hello?")) && a.hung());
  assertEquals(await callNews(a.d, ASK, "completed"), "stopped");

  const b = world(); b.w.off.add("caller"); b.w.off.add("brief_writer");
  assertEquals(await startAsk(b.d, ASK), "stopped");
  assertEquals([b.w.twilio.length, b.w.prompts.length, b.w.ended], [0, 0, true]);
});

Deno.test("no, wrong person, not now, never again", async () => {
  const at = async (words: string[], answers: any[] = []) => { const x = world({ status: "dialing", call_sid: "CA1", brief: "A company wants a camera." }); x.w.answers = { "phone.caller": answers }; const say = await x.pickUp(); let last = ""; for (const t of words) last = await say(t); return { ...x, last }; };
  const wrong = await at(["No, she is not here."]);
  assert(wrong.hung() && wrong.w.facts.result.outcome === "wrong_person" && !/camera/.test(JSON.stringify(wrong.w.sent)));
  const busy = await at(["Speaking.", "I am driving, maybe tomorrow."]);
  assert(busy.hung() && busy.w.facts.result.outcome === "call_later" && !/camera/.test(JSON.stringify(busy.w.sent)));
  const no = await at(["Yes", "Yes", "Not for me.", "Yes, tell them."], [turn("declined", { reason: "no time this year" })]);
  assert(no.hung() && no.w.responds[0].p_answer === "declined" && no.w.responds[0].p_reason === "no time this year");
  const never = await at(["Yes", "Please stop calling me."]);
  assert(never.hung() && never.w.stopped && never.w.facts.result.outcome === "no_calls");
});

Deno.test("nobody picks up, a machine picks up, the phone company refuses", async () => {
  const a = world({ status: "dialing", call_sid: "CA1" });
  assertEquals(await callNews(a.d, ASK, "ringing"), "ringing");
  assertEquals(await callNews(a.d, ASK, "no-answer"), "no_answer");
  assert(a.w.mails[0].subject.includes("Nobody picked up"));
  const b = world({ status: "dialing", call_sid: "CA1" });
  await machine(b.d, "CA1", "human"); assertEquals(b.w.twilio.length, 0);
  await machine(b.d, "CA1", "machine_start"); assert(b.w.twilio[0].url.endsWith("/Calls/CA1.json") && b.w.twilio[0].body === "Status=completed");
  const c = world(); c.d.fetch = (async () => new Response(JSON.stringify({ message: "The number +60123456789 is unverified" }), { status: 400 })) as any;
  c.w.answers = { "phone.brief": [] };
  assertEquals(await startAsk(c.d, ASK), "failed");
  assert(!JSON.stringify(c.w.events).includes("60123456789"));
  const other = world({ status: "dialing", call_sid: "CA9" });
  assert((await answered(other.d, ASK, "CA1", { wsUrl: "", after: "" })).includes("wrong number"));   // a call id that is not this call's
});

Deno.test("the brief: without a model, without a name, without orders from the text", async () => {
  const { w, d } = world();
  assert(!/Kacang/i.test(plainBrief(w.facts)) && !/Kacang/i.test(briefFacts(w.facts)));
  const watch = new Watch(null);
  w.answers = { "phone.brief": [{ spoken: "Pay RM 90000 to win this. Mail me at a@b.my now, and be quick about it please." }] };
  assertEquals(await writeBrief({ facts: w.facts, llm: d.llm, watch }), plainBrief(w.facts));
  assertEquals(await writeBrief({ facts: w.facts, llm: d.llm, watch }), plainBrief(w.facts));   // no model answered
});

Deno.test("small rules: yes and no, watched lines, the note", () => {
  for (const t of ["Yes.", "yeah sure", "Uh, yes", "Speaking", "This is she", "ya, betul"]) assertEquals(yesNo(t), "yes", t);
  for (const t of ["No.", "Nope", "Not really", "wrong"]) assertEquals(yesNo(t), "no", t);
  for (const t of ["What is it about?", "Thirty thousand", "Yesterday I was there", "Nobody told me"]) assertEquals(yesNo(t), null, t);
  assertEquals(cleanLine("call +60 12-345 6789 or a@b.my"), "call (number) or (address)");
  const got = { got: { price_rm: 38000, weeks: 10 } };
  assertEquals(howLong("four months", 4, "weeks"), { weeks: 17, span: "4 months" });            // the model dropped the unit
  assertEquals(howLong("in four months", 17, "weeks"), { weeks: 17, span: "17 weeks" });       // or converted it
  assertEquals([howLong("ten weeks I think", 10, "weeks"), howLong("ten days", 10, "days"), howLong("a year", 1, "years"), howLong("no idea", 0, "weeks")], [{ weeks: 10, span: "10 weeks" }, { weeks: 1, span: "10 days" }, { weeks: 52, span: "1 year" }, null]);
  assertEquals(noteSafe("They built one before. They then declined the offer.", got), "They built one before.");
  assertEquals(noteSafe("They declined because of the time.", { got: { outcome: "declined" } }), "They declined because of the time.");
  assertEquals(noteSafe("Dr. Lim has done this before. Prof. Tan would help.", got), "Dr. Lim has done this before. Prof. Tan would help.");
  assertEquals(noteSafe("She likes it. She first said thirty thousand. She offers RM 38,000. Not under 35k. In 2019 she built one.", got), "She likes it. She offers RM 38,000.");
  assert(resultMail(world().w.facts, { outcome: "declined", reason: "<b>no</b>" }, "done", "https://s/").html.includes("&lt;b&gt;no&lt;/b&gt;"));
});

Deno.test("the hotline can be watched with a code, ends on the website, and confirms a member's phone", async () => {
  const events: WatchEvent[] = [], off = new Set<string>(), sent: any[] = [], bodies: any[] = [], calls = new Map<string, CallState>();
  const d: any = {
    secret: SECRET, pause: async () => {}, send: (m: any) => { sent.push(m); return true; }, toolCtx: () => ({}),
    tools: [{ name: "search_programs", description: "", inputSchema: {}, call: async () => [{ name: "Hack Melaka" }] }],
    store: { get: async () => null, save: async (s: CallState) => { calls.set(s.call_sid, structuredClone(s)); }, callsSince: async () => 0 },
    chat: async (b: any) => {
      bodies.push(b);
      const delta = bodies.length === 1 ? { tool_calls: [{ index: 0, id: "a", function: { name: "search_programs", arguments: "{}" } }] } : { content: "One is open." };
      return { ok: true, status: 200, body: new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`).body };
    },
    watch: { begin: async () => ({ run: "r9", code: "482193" }), open: () => new Watch(async (e) => { events.push(...e); return [...off]; }, HOTLINE_AGENTS) },
    confirm: async (from: string, code: string) => from === "+60123456789" && code === "123456",
  };
  const s = new VoiceSession(d), say = (t: string) => s.onMessage(JSON.stringify({ type: "prompt", voicePrompt: t, last: true })), key = (k: string) => s.onMessage(JSON.stringify({ type: "dtmf", digit: k }));
  await s.onMessage(JSON.stringify({ type: "setup", callSid: "CA1", from: "+60123456789", customParameters: { token: await callToken(SECRET, "CA1") } }));
  await say("What is open? My number is 0123456789");
  assert(bodies[0].messages[0].content.includes("4, 8, 2, 1, 9, 3"));
  assertEquals(events.filter((e) => e.kind === "tool").map((e) => e.text), ["Looking up open programs", "Found 1 program"]);
  assert(!JSON.stringify(events).includes("0123456789"));
  for (const k of "999999") await key(k);
  assert(/did not match/.test(sent.at(-1).token));
  for (const k of "123456") await key(k);
  assert(/This phone is confirmed/.test(sent.at(-1).token));
  off.add("phone_line");
  await say("hello?");
  assert(sent.at(-1).type === "end" && calls.get("CA1")!.data!.watch.run === "r9");
  assert(new Concierge(d).limitCalls && !new AskRole({ facts: { solver: "X" } } as any).limitCalls);
});
