// Storage the router needs: call log, counters, cache, ILMU budget.
// MemoryStore is for tests; SupabaseStore writes ai_calls / ai_cache.

export interface CallLog {
  agent_run_id?: string | null;
  job_id?: string | null;
  agent?: string | null;
  job_class: string;
  provider: string;
  model: string;
  tokens_in?: number | null;
  tokens_out?: number | null;
  ms: number;
  cached: boolean;
  fallback: boolean;
  attempt: number;
  status: number | null;
  error?: string | null;
  created_at?: string;
}

export interface CachedResponse {
  provider: string;
  model: string;
  text: string;
  json?: unknown;
}

export interface RouterStore {
  logCall(row: CallLog): Promise<void>;
  /** Successful + failed calls to one model since `sinceIso`. */
  countCalls(provider: string, model: string, sinceIso: string): Promise<number>;
  /** Errors (HTTP status / timeout) of the model's latest calls, newest first. */
  recentResults(provider: string, model: string, n: number): Promise<{ ok: boolean; at: string }[]>;
  /** Tokens (in + out) used by a provider since `sinceIso` (null = all time). */
  tokensUsed(provider: string, sinceIso: string | null): Promise<number>;
  getCache(hash: string): Promise<CachedResponse | null>;
  putCache(hash: string, jobClass: string, value: CachedResponse, ttlMs: number | null): Promise<void>;
}

export class MemoryStore implements RouterStore {
  calls: CallLog[] = [];
  cache = new Map<string, { v: CachedResponse; exp: number | null }>();
  constructor(private now: () => number = Date.now) {}

  async logCall(row: CallLog) {
    this.calls.push({ ...row, created_at: row.created_at ?? new Date(this.now()).toISOString() });
  }
  private real(provider: string, model?: string) {
    return this.calls.filter((c) => !c.cached && c.provider === provider && (!model || c.model === model));
  }
  async countCalls(provider: string, model: string, sinceIso: string) {
    return this.real(provider, model).filter((c) => c.created_at! >= sinceIso).length;
  }
  async recentResults(provider: string, model: string, n: number) {
    return this.real(provider, model).slice(-n).reverse()
      .map((c) => ({ ok: !c.error, at: c.created_at! }));
  }
  async tokensUsed(provider: string, sinceIso: string | null) {
    return this.real(provider).filter((c) => !sinceIso || c.created_at! >= sinceIso)
      .reduce((s, c) => s + (c.tokens_in ?? 0) + (c.tokens_out ?? 0), 0);
  }
  async getCache(hash: string) {
    const e = this.cache.get(hash);
    if (!e || (e.exp !== null && e.exp < this.now())) return null;
    return e.v;
  }
  async putCache(hash: string, _jobClass: string, v: CachedResponse, ttlMs: number | null) {
    this.cache.set(hash, { v, exp: ttlMs === null ? null : this.now() + ttlMs });
  }
}

/** Minimal PostgREST client so the router has no npm dependency. */
export class SupabaseStore implements RouterStore {
  constructor(private url: string, private serviceKey: string, private f: typeof fetch = fetch) {}

  private async rest(path: string, init: RequestInit = {}) {
    const res = await this.f(`${this.url}/rest/v1/${path}`, {
      ...init,
      headers: {
        apikey: this.serviceKey,
        Authorization: `Bearer ${this.serviceKey}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok) throw new Error(`supabase ${path}: ${res.status} ${await res.text()}`);
    return res;
  }
  async logCall(row: CallLog) {
    await this.rest("ai_calls", { method: "POST", body: JSON.stringify(row), headers: { Prefer: "return=minimal" } });
  }
  async countCalls(provider: string, model: string, sinceIso: string) {
    const q = `ai_calls?select=id&cached=eq.false&provider=eq.${enc(provider)}&model=eq.${enc(model)}&created_at=gte.${enc(sinceIso)}`;
    const res = await this.rest(q, { method: "HEAD", headers: { Prefer: "count=exact" } });
    return Number(res.headers.get("content-range")?.split("/")[1] ?? 0);
  }
  async recentResults(provider: string, model: string, n: number) {
    const q = `ai_calls?select=error,created_at&cached=eq.false&provider=eq.${enc(provider)}&model=eq.${enc(model)}&order=created_at.desc&limit=${n}`;
    const rows = await (await this.rest(q)).json() as { error: string | null; created_at: string }[];
    return rows.map((r) => ({ ok: !r.error, at: r.created_at }));
  }
  async tokensUsed(provider: string, sinceIso: string | null) {
    let q = `ai_calls?select=tokens_in,tokens_out&cached=eq.false&provider=eq.${enc(provider)}`;
    if (sinceIso) q += `&created_at=gte.${enc(sinceIso)}`;
    const rows = await (await this.rest(q)).json() as { tokens_in: number | null; tokens_out: number | null }[];
    return rows.reduce((s, r) => s + (r.tokens_in ?? 0) + (r.tokens_out ?? 0), 0);
  }
  async getCache(hash: string) {
    const q = `ai_cache?select=provider,model,response,expires_at&hash=eq.${enc(hash)}`;
    const [row] = await (await this.rest(q)).json() as any[];
    if (!row || (row.expires_at && Date.parse(row.expires_at) < Date.now())) return null;
    return { provider: row.provider, model: row.model, ...row.response };
  }
  async putCache(hash: string, jobClass: string, v: CachedResponse, ttlMs: number | null) {
    const body = {
      hash, job_class: jobClass, provider: v.provider, model: v.model,
      response: { text: v.text, json: v.json ?? null },
      expires_at: ttlMs === null ? null : new Date(Date.now() + ttlMs).toISOString(),
    };
    await this.rest("ai_cache?on_conflict=hash", {
      method: "POST", body: JSON.stringify(body),
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    });
  }
}

const enc = encodeURIComponent;
