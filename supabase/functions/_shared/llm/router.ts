// llm(): the one router every agent calls (PLAN.md 8 and 8.8).
// - agents name a job class, never a provider
// - confidential work never goes to a provider that trains on data
// - falls back on 429, 5xx, timeout, network error or invalid JSON (after one repair try)
// - skips models near their rpm/rpd limit, models on a 3-failure cooldown, and ILMU over budget
// - caches by prompt hash; logs every attempt to ai_calls

import {
  ALWAYS_CONFIDENTIAL, callExtra, chainFor, confidentialOk, EMBED_CHAIN, EmbedModel, JobClass, ModelRef, PROVIDERS, ROUTER, seatChain,
} from "./config.ts";
import type { RouterStore } from "./store.ts";
import { extractJson, Schema, validate } from "./validate.ts";

export type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
export type Msg = { role: "system" | "user" | "assistant"; content: string | Part[] };

export interface LlmRequest {
  jobClass: JobClass;
  prompt?: string;
  system?: string;
  messages?: Msg[];
  /** Image URLs or data: URLs sent with the prompt (vision models, job class ib:vision). */
  images?: string[];
  /** When set, the reply must be JSON matching it; `json` is returned parsed. */
  schema?: Schema;
  /** Forces the confidential rule on any job class. */
  confidential?: boolean;
  temperature?: number;
  maxTokens?: number;
  /** Replaces the class chain, e.g. one jury judge's model plus substitutes. */
  models?: ModelRef[];
  /** A seat on the jury: its own Nebius model goes in front of `models` while Nebius leads (JURY_NEBIUS). */
  seat?: string;
  /** Per-call timeout (ms); vision calls need longer than the 20 s default. */
  timeoutMs?: number;
  /** Cache the answer: true = keep forever (demo runs), or a TTL in ms. */
  cache?: boolean | number;
  ctx?: { agentRunId?: string | null; jobId?: string | null; agent?: string | null };
}

export interface Attempt {
  provider: string;
  model: string;
  outcome: "ok" | "error" | "skipped";
  reason?: string;
  status?: number | null;
}

export interface LlmResult {
  text: string;
  json?: unknown;
  provider: string;
  model: string;
  fallback: boolean;
  cached: boolean;
  attempts: Attempt[];
  tokensIn?: number;
  tokensOut?: number;
}

export class LlmError extends Error {
  constructor(
    message: string,
    public attempts: Attempt[],
    /** "quota_wait": every model was skipped for limits; the caller should retry later. */
    public code: "quota_wait" | "all_failed",
  ) { super(message); }
}

export interface EmbedRequest {
  texts: string[];
  /** Confidential text never goes to a provider that trains on data. */
  confidential?: boolean;
  models?: EmbedModel[];
  ctx?: LlmRequest["ctx"];
}

export interface EmbedResult {
  vectors: number[][];
  provider: string;
  model: string;
  dims: number;
  /** Which column the vectors belong in. */
  column: EmbedModel["column"];
  fallback: boolean;
  attempts: Attempt[];
}

export interface RouterDeps {
  store: RouterStore;
  env: (name: string) => string | undefined;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

/** Simple semaphore: at most `n` model calls in flight. */
class Gate {
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(private n: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.n) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try { return await fn(); } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

/** Other names the team uses for the same secret (Supabase secret names). */
const ALIASES: Record<string, string[]> = {
  CF_API_TOKEN: ["CLOUDFLARE_API_TOKEN"],
  CF_ACCOUNT_ID: ["CLOUDFLARE_ACCOUNT_ID"],
};

export function createLlm(rawDeps: RouterDeps) {
  const deps: RouterDeps = {
    ...rawDeps,
    env: (n) => rawDeps.env(n) || ALIASES[n]?.map((a) => rawDeps.env(a)).find(Boolean),
  };
  const f = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? ROUTER.timeoutMs;
  const gate = new Gate(ROUTER.maxConcurrent);
  const iso = (ms: number) => new Date(ms).toISOString();

  /** Returns a reason to skip this model, or null to try it. */
  async function skipReason(m: ModelRef, confidential: boolean): Promise<string | null> {
    const p = PROVIDERS[m.provider];
    if (confidential && p.trainsOnData) return "confidential: provider trains on data";
    if (confidential && !confidentialOk(p, deps.env)) return `confidential: ${p.confidentialEnv} is not on`;
    if (!deps.env(p.keyEnv)) return `no key (${p.keyEnv})`;
    if (p.id === "cloudflare" && !deps.env("CF_ACCOUNT_ID")) return "no key (CF_ACCOUNT_ID)";

    const t = now();
    const recent = await deps.store.recentResults(m.provider, m.model, ROUTER.failStreak);
    if (recent.length === ROUTER.failStreak && recent.every((r) => !r.ok) &&
        t - Date.parse(recent[0].at) < ROUTER.cooldownMs) return "cooldown after 3 failures";

    const rpm = m.rpm ?? p.rpm, rpd = m.rpd ?? p.rpd;
    if (await deps.store.countCalls(m.provider, m.model, iso(t - 60_000)) >= rpm * ROUTER.nearLimit) return "near minute limit";
    if (await deps.store.countCalls(m.provider, m.model, iso(t - 86_400_000)) >= rpd * ROUTER.nearLimit) return "near day limit";

    if (p.id === "ilmu") {
      const g = ROUTER.ilmu;
      if (await deps.store.tokensUsed("ilmu", null) >= g.totalCredit * g.stopAtShare) return "ILMU credit 80% used";
      if (await deps.store.tokensUsed("ilmu", iso(startOfDayMyt(t))) >= g.dailyTokens) return "ILMU daily budget used";
    }
    return null;
  }

  async function callModel(m: ModelRef, messages: Msg[], req: LlmRequest) {
    const p = PROVIDERS[m.provider];
    const base = p.baseUrl.replace("{CF_ACCOUNT_ID}", deps.env("CF_ACCOUNT_ID") ?? "");
    const body: Record<string, unknown> = {
      model: m.model,
      messages,
      temperature: req.temperature ?? (req.schema ? 0.2 : 0.7),
    };
    Object.assign(body, callExtra(p, req.maxTokens));
    if (req.schema && p.jsonMode) body.response_format = { type: "json_object" };

    const ctl = new AbortController();
    const limit = req.timeoutMs ?? timeoutMs;
    const timer = setTimeout(() => ctl.abort(), limit);
    const t0 = now();
    try {
      const res = await gate.run(() => f(`${base}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${deps.env(p.keyEnv)}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ctl.signal,
      }));
      const ms = now() - t0;
      if (!res.ok) {
        const detail = (await res.text().catch(() => "")).slice(0, 300);
        return { ok: false as const, status: res.status, ms, error: `HTTP ${res.status} ${detail}` };
      }
      const data = await res.json();
      const text: string = data?.choices?.[0]?.message?.content ?? "";
      return {
        ok: true as const, status: res.status, ms, text,
        tokensIn: data?.usage?.prompt_tokens ?? null,
        tokensOut: data?.usage?.completion_tokens ?? null,
      };
    } catch (e) {
      const aborted = (e as Error)?.name === "AbortError";
      return { ok: false as const, status: 0, ms: now() - t0, error: aborted ? `timeout ${limit}ms` : `network: ${(e as Error).message}` };
    } finally {
      clearTimeout(timer);
    }
  }

  function parse(text: string, schema: Schema): { json?: unknown; error?: string } {
    try {
      const json = extractJson(text);
      const err = validate(json, schema);
      return err ? { error: err } : { json };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }

  /** Logging never breaks a call: a failed log write is reported and dropped. */
  function makeLog(jobClass: string, ctx: LlmRequest["ctx"]) {
    return async (row: Omit<Parameters<RouterStore["logCall"]>[0], "job_class" | "agent_run_id" | "job_id" | "agent">) => {
      try {
        await deps.store.logCall({
          ...row, job_class: jobClass,
          agent_run_id: ctx?.agentRunId ?? null, job_id: ctx?.jobId ?? null, agent: ctx?.agent ?? null,
        });
      } catch (e) {
        console.error("ai_calls log failed:", (e as Error).message);
      }
    };
  }

  async function embed(req: EmbedRequest): Promise<EmbedResult> {
    const chain = req.models ?? EMBED_CHAIN;
    const log = makeLog("ib:embed", req.ctx);
    const attempts: Attempt[] = [];
    let tried = 0;
    for (let i = 0; i < chain.length; i++) {
      const m = chain[i];
      const skip = await skipReason(m, !!req.confidential);
      if (skip) { attempts.push({ provider: m.provider, model: m.model, outcome: "skipped", reason: skip }); continue; }
      tried++;
      const p = PROVIDERS[m.provider];
      const base = p.baseUrl.replace("{CF_ACCOUNT_ID}", deps.env("CF_ACCOUNT_ID") ?? "");
      const body: Record<string, unknown> = { model: m.model, input: req.texts };
      if (m.provider === "gemini") body.dimensions = m.dims;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      const t0 = now();
      let status = 0, error: string | null = null, vectors: number[][] = [], tokens: number | null = null;
      try {
        const res = await gate.run(() => f(`${base}/embeddings`, {
          method: "POST",
          headers: { Authorization: `Bearer ${deps.env(p.keyEnv)}`, "Content-Type": "application/json" },
          body: JSON.stringify(body), signal: ctl.signal,
        }));
        status = res.status;
        if (!res.ok) error = `HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 300)}`;
        else {
          const data = await res.json();
          vectors = [...(data?.data ?? [])].sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0)).map((d: any) => d.embedding);
          tokens = data?.usage?.prompt_tokens ?? data?.usage?.total_tokens ?? null;
          if (vectors.length !== req.texts.length) error = `got ${vectors.length} vectors for ${req.texts.length} texts`;
          else if (vectors.some((v) => !Array.isArray(v) || v.length !== m.dims)) error = `wrong dimensions (want ${m.dims})`;
        }
      } catch (e) {
        error = (e as Error)?.name === "AbortError" ? `timeout ${timeoutMs}ms` : `network: ${(e as Error).message}`;
      } finally { clearTimeout(timer); }
      await log({
        provider: m.provider, model: m.model, ms: now() - t0, cached: false, fallback: i > 0,
        attempt: tried, status, tokens_in: tokens, tokens_out: 0, ...(error ? { error } : {}),
      });
      if (error) { attempts.push({ provider: m.provider, model: m.model, outcome: "error", reason: error, status }); continue; }
      attempts.push({ provider: m.provider, model: m.model, outcome: "ok", status });
      return { vectors, provider: m.provider, model: m.model, dims: m.dims, column: m.column, fallback: i > 0, attempts };
    }
    const quota = tried === 0 && attempts.some((a) => /limit|cooldown|budget|credit/.test(a.reason ?? ""));
    throw new LlmError(quota ? "waiting for quota" : "all embedding models failed", attempts, quota ? "quota_wait" : "all_failed");
  }

  async function llm(req: LlmRequest): Promise<LlmResult> {
    const confidential = !!req.confidential || ALWAYS_CONFIDENTIAL.includes(req.jobClass);
    const base = req.models ?? chainFor(req.jobClass, deps.env);
    const chain = req.seat ? seatChain(req.seat, base, deps.env) : base;
    if (!chain?.length) throw new Error(`unknown job class ${req.jobClass}`);

    const messages: Msg[] = [
      ...(req.system ? [{ role: "system" as const, content: req.system }] : []),
      ...(req.messages ?? []),
      ...(req.prompt ? [{ role: "user" as const, content: req.prompt as Msg["content"] }] : []),
    ];
    if (req.images?.length) {
      const last = messages.findLastIndex((m) => m.role === "user");
      const text = last >= 0 && typeof messages[last].content === "string" ? messages[last].content as string : "";
      const parts: Part[] = [{ type: "text", text }, ...req.images.map((url) => ({ type: "image_url" as const, image_url: { url } }))];
      if (last >= 0) messages[last] = { role: "user", content: parts };
      else messages.push({ role: "user", content: parts });
    }
    if (req.schema) {
      messages.unshift({
        role: "system",
        content: `Reply with only JSON matching this schema, no prose:\n${JSON.stringify(req.schema)}`,
      });
    }

    const log = makeLog(req.jobClass, req.ctx);

    const hash = req.cache ? await sha256(JSON.stringify({ c: req.jobClass, messages, s: req.schema ?? null, m: chain })) : null;
    if (hash) {
      const hit = await deps.store.getCache(hash);
      if (hit) {
        await log({ provider: hit.provider, model: hit.model, ms: 0, cached: true, fallback: false, attempt: 0, status: null });
        return { text: hit.text, json: hit.json, provider: hit.provider, model: hit.model, fallback: false, cached: true, attempts: [] };
      }
    }

    const attempts: Attempt[] = [];
    let tried = 0;
    for (let i = 0; i < chain.length; i++) {
      const m = chain[i];
      const skip = await skipReason(m, confidential);
      if (skip) { attempts.push({ provider: m.provider, model: m.model, outcome: "skipped", reason: skip }); continue; }

      let msgs = messages;
      for (let repair = 0; repair < 2; repair++) {
        tried++;
        const r = await callModel(m, msgs, req);
        const base = {
          provider: m.provider, model: m.model, ms: r.ms, cached: false,
          fallback: i > 0, attempt: tried, status: r.status,
          tokens_in: r.ok ? r.tokensIn : null, tokens_out: r.ok ? r.tokensOut : null,
        };
        if (!r.ok) {
          await log({ ...base, error: r.error });
          attempts.push({ provider: m.provider, model: m.model, outcome: "error", reason: r.error, status: r.status });
          break; // next model
        }
        let json: unknown;
        if (req.schema) {
          const p = parse(r.text, req.schema);
          if (p.error) {
            const got = r.text ? ` | got: ${r.text.replace(/\s+/g, " ").slice(0, 120)}` : " | got: (empty reply)";
            await log({ ...base, error: `invalid JSON: ${p.error}${got}` });
            attempts.push({ provider: m.provider, model: m.model, outcome: "error", reason: `invalid JSON: ${p.error}`, status: r.status });
            if (repair === 0) {
              msgs = [...messages, { role: "assistant", content: r.text },
                { role: "user", content: `That reply was not valid: ${p.error}. Reply again with only the corrected JSON.` }];
              continue; // one repair try on the same model
            }
            break;
          }
          json = p.json;
        }
        await log(base);
        attempts.push({ provider: m.provider, model: m.model, outcome: "ok", status: r.status });
        const out: LlmResult = {
          text: r.text, json, provider: m.provider, model: m.model, fallback: i > 0, cached: false,
          attempts, tokensIn: r.tokensIn ?? undefined, tokensOut: r.tokensOut ?? undefined,
        };
        if (hash) {
          const ttl = req.cache === true ? null : (req.cache as number);
          await deps.store.putCache(hash, req.jobClass, { provider: m.provider, model: m.model, text: r.text, json }, ttl);
        }
        return out;
      }
    }
    const allSkippedForLimits = tried === 0 && attempts.some((a) => /limit|cooldown|budget|credit/.test(a.reason ?? ""));
    throw new LlmError(
      allSkippedForLimits ? "waiting for quota" : `all models failed for ${req.jobClass}`,
      attempts,
      allSkippedForLimits ? "quota_wait" : "all_failed",
    );
  }

  return Object.assign(llm, { embed });
}

export type Llm = ReturnType<typeof createLlm>;

/** Midnight in Malaysia (UTC+8) for the ILMU daily budget. */
export function startOfDayMyt(t: number): number {
  const off = 8 * 3_600_000;
  return Math.floor((t + off) / 86_400_000) * 86_400_000 - off;
}

async function sha256(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
