// Agent framework (PLAN.md 8): a job goes into `jobs`; the worker runs it;
// each step writes `agent_runs`; each model call writes `ai_calls` (via llm()).

import { EmbedRequest, EmbedResult, Llm, LlmError, LlmRequest, LlmResult } from "../llm/router.ts";
import type { Db } from "../db.ts";
import type { ImageFn, ImageRequest } from "../llm/image.ts";
import type { Email, SendResult } from "../email.ts";
import type { Web } from "../web/page.ts";

/** Sends one email through sendEmail() (Brevo, demo redirect, email_log, one send per ref). */
export type Mailer = (e: Email) => Promise<SendResult>;

/** Public file storage (Supabase Storage). Returns the public URL. */
export interface Storage {
  upload(bucket: string, path: string, bytes: Uint8Array, mime: string): Promise<string>;
  /** Reads back a file by its public URL. */
  read(url: string, mime?: string): Promise<{ bytes: Uint8Array; mime: string }>;
}

export interface Job {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
}

export interface AgentContext {
  job: Job;
  runId: string;
  /** llm() with this run's ids filled in, so every call is linked in ai_calls. `as`: the member of a crew that asks. */
  llm: (req: Omit<LlmRequest, "ctx"> & { as?: string }) => Promise<LlmResult>;
  embed: (req: Omit<EmbedRequest, "ctx">) => Promise<EmbedResult>;
  /** Service-role database access (worker only). */
  db: Db;
  /** Text-to-image (Cloudflare), linked to this run in ai_calls. */
  image: (req: Omit<ImageRequest, "ctx">) => ReturnType<ImageFn>;
  storage: Storage;
  mail: Mailer;
  /** Search the web for companies and read their own pages (partner hunt). */
  web: Web;
}

export interface AgentDef {
  /** agent_runs.agent */
  name: string;
  run: (input: Record<string, unknown>, ctx: AgentContext) => Promise<unknown>;
}

export interface JobsStore {
  claimJobs(max: number): Promise<Job[]>;
  requeueStuck(): Promise<number>;
  finishJob(id: string, patch: { status: "done" | "failed" | "queued"; error?: string | null; run_after?: string }): Promise<void>;
  startRun(row: { job_id: string; agent: string; input: unknown; challenge_id?: string | null; program_id?: string | null; is_demo?: boolean }): Promise<string>;
  finishRun(id: string, patch: { status: "done" | "failed" | "blocked"; output?: unknown; note?: string | null }): Promise<void>;
}

export const MAX_ATTEMPTS = 3;
const QUOTA_WAIT_MS = 2 * 60_000;
const backoffMs = (attempt: number) => [60_000, 4 * 60_000, 10 * 60_000][Math.min(attempt - 1, 2)];

export interface WorkerResult { id: string; kind: string; status: "done" | "failed" | "queued"; error?: string }

/** One worker tick: claim due jobs and run each one's agent. */
export async function runWorker(
  deps: { jobs: JobsStore; llm: Llm; agents: Record<string, AgentDef>; db?: Db; image?: ImageFn; storage?: Storage; mail?: Mailer; web?: Web; now?: () => number },
  max = 5,
): Promise<WorkerResult[]> {
  const now = deps.now ?? Date.now;
  await deps.jobs.requeueStuck();
  const claimed = await deps.jobs.claimJobs(max);
  const out: WorkerResult[] = [];

  for (const job of claimed) {
    const def = deps.agents[job.kind];
    if (!def) {
      await deps.jobs.finishJob(job.id, { status: "failed", error: `no agent for kind ${job.kind}` });
      out.push({ id: job.id, kind: job.kind, status: "failed", error: "unknown kind" });
      continue;
    }
    const p = job.payload ?? {};
    const runId = await deps.jobs.startRun({
      job_id: job.id, agent: def.name, input: p,
      challenge_id: (p.challenge_id as string) ?? null,
      program_id: (p.program_id as string) ?? null,
      is_demo: !!p.is_demo,
    });
    const runCtx = { agentRunId: runId, jobId: job.id, agent: def.name };
    const missing = (what: string) => () => { throw new Error(`${what} not available in this worker`); };
    const ctx: AgentContext = {
      job, runId,
      llm: ({ as, ...req }) => deps.llm({ ...req, ctx: as ? { ...runCtx, agent: as } : runCtx }),
      embed: (req) => deps.llm.embed({ ...req, ctx: runCtx }),
      db: deps.db ?? new Proxy({} as Db, { get: () => missing("db") }),
      image: (req) => deps.image ? deps.image({ ...req, ctx: runCtx }) : missing("image")(),
      storage: deps.storage ?? { upload: missing("storage"), read: missing("storage") },
      mail: deps.mail ?? missing("mail"),
      web: deps.web ?? { search: missing("web"), read: missing("web") },
    };
    try {
      const output = await def.run(p, ctx);
      await deps.jobs.finishRun(runId, { status: "done", output: output ?? null });
      await deps.jobs.finishJob(job.id, { status: "done", error: null });
      out.push({ id: job.id, kind: job.kind, status: "done" });
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      if (e instanceof LlmError && e.code === "quota_wait") {
        // Not the job's fault: wait for quota without using up an attempt.
        await deps.jobs.finishRun(runId, { status: "blocked", note: "waiting for quota" });
        await deps.jobs.finishJob(job.id, { status: "queued", error: msg, run_after: new Date(now() + QUOTA_WAIT_MS).toISOString() });
        out.push({ id: job.id, kind: job.kind, status: "queued", error: msg });
        continue;
      }
      await deps.jobs.finishRun(runId, { status: "failed", note: msg.slice(0, 500) });
      if (job.attempts < MAX_ATTEMPTS) {
        await deps.jobs.finishJob(job.id, { status: "queued", error: msg, run_after: new Date(now() + backoffMs(job.attempts)).toISOString() });
        out.push({ id: job.id, kind: job.kind, status: "queued", error: msg });
      } else {
        await deps.jobs.finishJob(job.id, { status: "failed", error: msg });
        out.push({ id: job.id, kind: job.kind, status: "failed", error: msg });
      }
    }
  }
  return out;
}

/** In-memory jobs store for tests. */
export class MemoryJobsStore implements JobsStore {
  jobs: (Job & { status: string; run_after: string; error?: string | null })[] = [];
  runs: Record<string, unknown>[] = [];
  constructor(private now: () => number = Date.now) {}
  enqueue(kind: string, payload: Record<string, unknown> = {}) {
    const id = crypto.randomUUID();
    this.jobs.push({ id, kind, payload, attempts: 0, status: "queued", run_after: new Date(this.now()).toISOString() });
    return id;
  }
  async claimJobs(max: number) {
    const t = new Date(this.now()).toISOString();
    const due = this.jobs.filter((j) => j.status === "queued" && j.run_after <= t).slice(0, max);
    for (const j of due) { j.status = "running"; j.attempts++; }
    return due.map(({ id, kind, payload, attempts }) => ({ id, kind, payload, attempts }));
  }
  async requeueStuck() { return 0; }
  async finishJob(id: string, patch: { status: string; error?: string | null; run_after?: string }) {
    Object.assign(this.jobs.find((j) => j.id === id)!, patch);
  }
  async startRun(row: Record<string, unknown>) {
    const id = crypto.randomUUID();
    this.runs.push({ id, status: "running", ...row });
    return id;
  }
  async finishRun(id: string, patch: Record<string, unknown>) {
    Object.assign(this.runs.find((r) => r.id === id)!, patch);
  }
}

/** PostgREST-backed jobs store used by the jobs-worker Edge Function. */
export class SupabaseJobsStore implements JobsStore {
  constructor(private url: string, private key: string, private f: typeof fetch = fetch) {}
  private async rest(path: string, init: RequestInit = {}) {
    const res = await this.f(`${this.url}/rest/v1/${path}`, {
      ...init,
      headers: { apikey: this.key, Authorization: `Bearer ${this.key}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
    if (!res.ok) throw new Error(`supabase ${path}: ${res.status} ${await res.text()}`);
    return res;
  }
  async claimJobs(max: number) {
    return await (await this.rest("rpc/claim_jobs", { method: "POST", body: JSON.stringify({ max_jobs: max }) })).json();
  }
  async requeueStuck() {
    return await (await this.rest("rpc/requeue_stuck_jobs", { method: "POST", body: "{}" })).json();
  }
  async finishJob(id: string, patch: Record<string, unknown>) {
    await this.rest(`jobs?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(patch), headers: { Prefer: "return=minimal" } });
  }
  async startRun(row: Record<string, unknown>) {
    const [r] = await (await this.rest("agent_runs?select=id", { method: "POST", body: JSON.stringify(row), headers: { Prefer: "return=representation" } })).json();
    return r.id;
  }
  async finishRun(id: string, patch: Record<string, unknown>) {
    await this.rest(`agent_runs?id=eq.${id}`, {
      method: "PATCH", body: JSON.stringify({ ...patch, finished_at: new Date().toISOString() }), headers: { Prefer: "return=minimal" },
    });
  }
}
