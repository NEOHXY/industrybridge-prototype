// IndustryBridge · lets a person watch agents that work on the server, line by line, and turn one off
// (20261223400200_watch_runs.sql, shown by agents/agent-panel.js through run-watch.js).
// Lines are written by the program that runs the agents, never by an agent. No phone numbers, no email addresses and
// nothing a caller said. A line that cannot be saved is dropped: watching must never stop the work.
export type WatchState = "planned" | "doing" | "wait" | "done" | "failed" | "off";
export interface WatchEvent {
  step: string; agent: string; name?: string; parent?: string;
  /** agent: how that agent is now. tool, model, note: one line under it. */
  kind: "agent" | "tool" | "model" | "note";
  state: WatchState; tool?: string; text?: string; model?: string; ms?: number;
}
/** Saves lines and answers with the agents that somebody turned off. */
export type WatchSink = (events: WatchEvent[]) => Promise<string[]>;

export const cleanLine = (s: string) => String(s).replace(/[^\s@]+@[^\s@]+/g, "(address)").replace(/\+?\d(?:[\s-]?\d){7,}/g, "(number)").replace(/\s+/g, " ").trim().slice(0, 160);

export class Watch {
  private off = new Set<string>();
  private queue: WatchEvent[] = [];
  private sending: Promise<void> = Promise.resolve();
  private n = 0;
  constructor(private sink: WatchSink | null, private names: Record<string, { name: string; parent?: string }> = {}) {}

  private push(e: WatchEvent) {
    if (!this.sink) return;
    const who = this.names[e.agent];
    this.queue.push({ ...(who ? { name: who.name, ...(who.parent ? { parent: who.parent } : {}) } : {}), ...e, ...(e.text ? { text: cleanLine(e.text) } : {}) });
    this.sending = this.sending.then(() => this.send());
  }
  private async send() {
    const batch = this.queue.splice(0);
    if (!batch.length && !this.asking) return;
    this.asking = false;
    try { this.off = new Set(await this.sink!(batch)); } catch (e) { console.warn("watch", (e as Error).message); }
  }
  private asking = false;

  /** How an agent is now. */
  agent(agent: string, state: WatchState, text?: string) { this.push({ step: "agent", agent, kind: "agent", state, text }); }
  /** One line, already finished. */
  note(agent: string, text: string, state: WatchState = "done") { this.push({ step: `n${++this.n}-${Date.now() % 1e6}`, agent, kind: "note", state, text }); }
  /** Runs one piece of work as a line that is first "doing" and then done. `said` turns the result into the final text. */
  async work<T>(agent: string, o: { kind: "tool" | "model"; doing: string; done: string | ((r: T) => string); failed?: string; tool?: string; model?: (r: T) => string | undefined }, run: () => Promise<T>): Promise<T> {
    const step = `w${++this.n}-${Date.now() % 1e6}`, t0 = Date.now(), base = { step, agent, kind: o.kind, ...(o.tool ? { tool: o.tool } : {}) };
    this.push({ ...base, state: "doing", text: o.doing });
    try {
      const r = await run();
      const model = o.model?.(r);
      this.push({ ...base, state: "done", text: typeof o.done === "function" ? o.done(r) : o.done, ms: Date.now() - t0, ...(model ? { model } : {}) });
      return r;
    } catch (e) {
      this.push({ ...base, state: "failed", text: o.failed ?? "This step did not work", ms: Date.now() - t0 });
      throw e;
    }
  }
  /** Asks the server, so a switch that was pressed a second ago counts. */
  async whoIsOff(): Promise<Set<string>> {
    if (!this.sink) return this.off;
    this.asking = true;
    this.sending = this.sending.then(() => this.send());
    await this.sending;
    return this.off;
  }
  async isOff(agent: string): Promise<boolean> { return (await this.whoIsOff()).has(agent); }
  /** Everything said so far is saved. */
  flush() { return this.sending; }
}
