// IndustryBridge · the way of a call a company asked for: write the brief, dial, talk (ask_call.ts), hang up, tell the company.
// Used by the voice function; every outside door is handed in, so the tests run it without Twilio, a database or a model.
import { AskRole, ASK_AGENTS, type AskFacts, type AskLlm, type AskResult, writeBrief, writeNote } from "./ask_call.ts";
import { callToken, type CallState, sayTwiml, twiml } from "./voice.ts";
import { Watch, type WatchSink } from "./watch.ts";

export interface PhoneDeps {
  env(name: string): string | undefined;
  /** Database functions as the server. */
  rpc<T = any>(fn: string, args: Record<string, unknown>): Promise<T>;
  fetch: typeof fetch;
  llm: AskLlm;
  /** The one mail door (_shared/email.ts): in demo mode every mail goes to our own inbox. */
  mail(m: { to: string; toName?: string; subject: string; text: string; html: string; kind: string; ref: string }): Promise<unknown>;
  /** A call's own notes (voice_calls). */
  call(sid: string): Promise<CallState | null>;
  /** The words of a call are deleted when it is over. */
  forget(sid: string): Promise<void>;
  /** Address of the voice function. */
  base: string;
  site(): Promise<string>;
}
type Facts = AskFacts & { status: string; phone?: string | null; may_call?: boolean; call_sid?: string | null; owner_email?: string | null; owner_name?: string | null; code?: string | null; result?: Partial<AskResult> };

const ENDED = ["done", "no_answer", "failed", "stopped"];
export const needsTwilio = (env: PhoneDeps["env"]) => ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_NUMBER"].filter((k) => !env(k));

export const sinkFor = (d: Pick<PhoneDeps, "rpc">, run: string): WatchSink => async (events) => (await d.rpc<string[]>("watch_add", { p_run: run, p_events: events })) ?? [];
export const watchAsk = (d: Pick<PhoneDeps, "rpc">, run: string) => new Watch(sinkFor(d, run), ASK_AGENTS);

/**
 * Whom the phone may really ring. The same lock as for mail: while DEMO_MODE is on (it is, unless it says "false"), a call
 * only goes to a phone of our own team (DEMO_PHONES, separated by commas), whoever is on the shortlist.
 */
export function numberToDial(env: PhoneDeps["env"], phone: string): string | null {
  if ((env("DEMO_MODE") ?? "true").toLowerCase() === "false") return phone;
  const ours = (env("DEMO_PHONES") ?? "").split(",").map((x) => x.replace(/[\s()-]/g, "")).filter((x) => /^\+\d{8,15}$/.test(x));
  return ours.includes(phone) ? phone : ours[0] ?? null;
}

async function twilio(d: PhoneDeps, path: string, form: [string, string][]) {
  const sid = d.env("TWILIO_ACCOUNT_SID")!;
  const r = await d.fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/${path}`, {
    method: "POST", headers: { authorization: "Basic " + btoa(`${sid}:${d.env("TWILIO_AUTH_TOKEN")}`), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Twilio ${r.status}: ${String(body?.message ?? "").slice(0, 160)}`);   // the message may name the number: it goes to the log, not to the panel
  return body as { sid: string };
}

/** After ask_by_phone: the brief first, then the phone rings. */
export async function startAsk(d: PhoneDeps, ask: string): Promise<string> {
  const f = await d.rpc<Facts>("phone_ask_facts", { p_ask: ask });
  if (!f || f.status !== "queued") return "skipped";
  const w = watchAsk(d, f.run), stop = async (status: "failed" | "stopped", why: string) => {
    w.note("caller", why, status === "failed" ? "failed" : "off"); w.agent("caller", status === "failed" ? "failed" : "off");
    await d.rpc("phone_ask_set", { p_ask: ask, p_status: status, p_patch: { result: { outcome: "nothing" } } });
    await w.flush(); await d.rpc("watch_end", { p_run: f.run });
    return status;
  };
  for (const a of Object.keys(ASK_AGENTS)) w.agent(a, "planned");
  w.agent("caller", "doing"); w.note("caller", "The company asked for this call");
  const to = f.may_call && f.phone ? numberToDial(d.env, f.phone) : null;
  if (!to) return await stop("failed", f.may_call ? "Test calls only go to the team's own phones, and none is set" : "This person does not take calls any more");
  const brief = await writeBrief({ facts: f, llm: d.llm, watch: w });
  await d.rpc("phone_ask_set", { p_ask: ask, p_status: "queued", p_patch: { brief } });
  if (await w.isOff("caller")) return await stop("stopped", "Turned off before the phone rang");
  try {
    const url = (p: string) => `${d.base}/${p}?ask=${ask}`;
    const call = await twilio(d, "Calls.json", [["To", to], ["From", d.env("TWILIO_NUMBER")!], ["Url", url("out")], ["Method", "POST"], ["Timeout", "25"], ["TimeLimit", "600"],
      ["StatusCallback", url("status")], ["StatusCallbackMethod", "POST"], ["StatusCallbackEvent", "ringing"], ["StatusCallbackEvent", "completed"],
      ["MachineDetection", "Enable"], ["AsyncAmd", "true"], ["AsyncAmdStatusCallback", url("machine")]]);
    await d.rpc("phone_ask_set", { p_ask: ask, p_status: "dialing", p_patch: { call_sid: call.sid } });
    w.note("caller", "Dialing");
    await w.flush();
    return "dialing";
  } catch (e) { console.error("dial", (e as Error).message); return await stop("failed", "The phone company did not take the call"); }
}

/** The phone was picked up: Twilio asks what to do. */
export async function answered(d: PhoneDeps, ask: string, sid: string, o: { wsUrl: string; after: string; language?: string }): Promise<string> {
  const f = await d.rpc<Facts>("phone_ask_facts", { p_ask: ask });
  if (!f || ENDED.includes(f.status) || !sid || f.call_sid && f.call_sid !== sid) return sayTwiml("Sorry, wrong number. Goodbye.");
  if (await watchAsk(d, f.run).isOff("caller")) return sayTwiml("Sorry, this call is not needed any more. Goodbye.");
  await d.rpc("phone_ask_set", { p_ask: ask, p_status: "dialing", p_patch: { call_sid: sid } });
  return twiml({ wsUrl: o.wsUrl, after: o.after, language: o.language, token: await callToken(d.env("TWILIO_AUTH_TOKEN")!, sid), greeting: new AskRole({ facts: f } as any).greeting, params: { ask } });
}

/** Who talks when the WebSocket opens: the Caller, for a call that we made. */
export async function askRole(d: PhoneDeps, ask: string, sid: string): Promise<AskRole | null> {
  const f = await d.rpc<Facts>("phone_ask_facts", { p_ask: ask });
  if (!f || f.call_sid !== sid || ENDED.includes(f.status)) return null;
  return new AskRole({
    facts: f, llm: d.llm, watch: watchAsk(d, f.run),
    offer: (price, weeks, terms) => d.rpc("make_offer", { p_candidate: f.candidate_id, p_side: "solver", p_price_rm: price, p_terms: terms, p_note: "Said on the phone and read back.", p_weeks: weeks, p_agent: "phone" }),
    respond: async (answer, reason) => { await d.rpc("bridge_respond", { p_cand: f.candidate_id, p_answer: answer, p_reason: reason ?? null }); },
    stopCalls: async () => { await d.rpc("phone_stop", { p_ask: ask }); },
    save: async (_s, result) => { await d.rpc("phone_ask_set", { p_ask: ask, p_status: "talking", p_patch: { result } }); },
  });
}

/** Twilio's news about the call. `completed`, `busy`, `no-answer`, `failed` and `canceled` end it. */
export async function callNews(d: PhoneDeps, ask: string, status: string): Promise<string | null> {
  const f = await d.rpc<Facts>("phone_ask_facts", { p_ask: ask });
  if (!f || ENDED.includes(f.status)) return null;
  const w = watchAsk(d, f.run);
  if (status === "ringing") { w.note("caller", "The phone is ringing"); await w.flush(); return "ringing"; }
  if (!["completed", "busy", "no-answer", "failed", "canceled"].includes(status)) return null;
  const s = f.call_sid ? await d.call(f.call_sid) : null, off = await w.isOff("caller"), talked = f.status === "talking";
  const note = talked && s ? await writeNote({ facts: f, llm: d.llm, watch: w }, s) : null;
  const result: Partial<AskResult> = { outcome: "nothing", ...f.result, ...(note ? { note } : {}) };
  const end = talked ? off && result.outcome === "nothing" ? "stopped" : "done" : off ? "stopped" : status === "failed" ? "failed" : "no_answer";
  if (!await d.rpc<boolean>("phone_ask_set", { p_ask: ask, p_status: end, p_patch: { result } })) return null;   // somebody else already ended it
  w.note("caller", { done: "Hung up", stopped: "The call was ended", failed: "The call did not go through", no_answer: "Nobody picked up" }[end]!, end === "done" ? "done" : end === "stopped" ? "off" : "failed");
  w.agent("caller", end === "done" ? "done" : end === "stopped" ? "off" : "failed");
  await w.flush(); await d.rpc("watch_end", { p_run: f.run });
  if (f.call_sid) await d.forget(f.call_sid);
  if (f.owner_email) await d.mail({ to: f.owner_email, toName: f.owner_name ?? undefined, kind: "phone_result", ref: `phone:${ask}`, ...resultMail(f, result, end, await d.site()) }).catch((e) => console.error("mail", (e as Error).message));
  return end;
}

/** A machine picked up: hang up without a word about the problem. */
export async function machine(d: PhoneDeps, sid: string, answeredBy: string) {
  if (/^(machine|fax)/.test(answeredBy)) await twilio(d, `Calls/${encodeURIComponent(sid)}.json`, [["Status", "completed"]]);
}

/** "Hang up now" on the website. */
export async function hangUp(d: PhoneDeps, sid: string, talking: boolean) {
  await twilio(d, `Calls/${encodeURIComponent(sid)}.json`, talking ? [["Twiml", sayTwiml("I have to end this call now. Thank you for your time, and goodbye.")]] : [["Status", "completed"]]);
}

const escape = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
/** What the call brought, in the words the website uses too (offers-room.js shows the same lines). */
export function resultLines(r: Partial<AskResult>, end: string): string[] {
  const what = end === "no_answer" ? "Nobody picked up." : end === "failed" ? "The call did not go through." : end === "stopped" ? "The call was ended before there was an answer." : ({
    offer: `Price: RM ${Number(r.price_rm).toLocaleString("en-US")} for the whole project${r.weeks ? `, about ${r.weeks} weeks` : ""}.`, interested: "Interested. No price yet.", declined: `Not interested${r.reason ? `: ${r.reason}` : "."}`,
    call_later: "It was not a good time. You can ask again another day.", wrong_person: "The AI did not reach the right person.", no_calls: "This person does not take calls any more.", nothing: "The call ended without an answer.",
  } as Record<string, string>)[r.outcome ?? "nothing"];
  return [what, ...(r.available ? [`Time: ${r.available}`] : []), ...(r.questions ?? []).map((q) => `Question for you: ${q}`), ...(r.note ? [r.note] : [])];
}
export function resultMail(f: Facts, r: Partial<AskResult>, end: string, site: string) {
  const lines = resultLines(r, end), link = `${site}bidroom.html?ch=${encodeURIComponent(f.code ?? f.challenge_id)}`;
  return {
    subject: `${f.solver} on the phone: ${lines[0].replace(/\.$/, "")}`.slice(0, 120),
    text: `The AI called ${f.solver} about "${f.title}".\n\n${lines.map((l) => "- " + l).join("\n")}\n\nNothing is binding until a person accepts it.\n${link}\n\nIndustryBridge`,
    html: `<div style="font-family:Arial,sans-serif;max-width:520px;color:#1b1f17"><p>The AI called <b>${escape(f.solver)}</b> about "${escape(f.title)}".</p><ul>${lines.map((l) => `<li style="margin:4px 0">${escape(l)}</li>`).join("")}</ul>` +
      `<p style="color:#5f6658">Nothing is binding until a person accepts it.</p><p><a href="${escape(link)}">Open the offers</a></p></div>`,
  };
}
