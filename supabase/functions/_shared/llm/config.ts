// Providers, job classes and fallback chains for llm(). PLAN.md 8.8.
// Model ids and limits are config, not code: update them here after T0.4 (#4)
// measures the real free-tier limits. Agents name a job class, never a provider.

export type ProviderId =
  | "groq" | "gemini" | "cloudflare" | "ilmu" | "mistral" | "openrouter" | "nebius";

export interface Provider {
  id: ProviderId;
  /** OpenAI-compatible base URL; `{CF_ACCOUNT_ID}` is filled from env. */
  baseUrl: string;
  keyEnv: string;
  /** Free tier may train on our data: never gets confidential work (8.8). */
  trainsOnData: boolean;
  /** Per-model limits; the router skips a model at 90% of either. */
  rpm: number;
  rpd: number;
  /** Accepts response_format: { type: "json_object" }. Others get JSON asked in the prompt only. */
  jsonMode: boolean;
  /** Gets confidential work only while this env var is "on" (Nebius keeps prompts unless Zero Data Retention is on). */
  confidentialEnv?: string;
  /** Sent with every call to this provider. */
  extra?: Record<string, unknown>;
  /** Added to max_tokens: a model that thinks first spends its answer's tokens on thinking. */
  thinkRoom?: number;
}

/** The part of a call that depends on the provider: its own fields, and room to think. */
export function callExtra(p: Provider, maxTokens?: number, cap = Infinity): Record<string, unknown> {
  return { ...p.extra, ...(maxTokens ? { max_tokens: Math.min(maxTokens, cap) + (p.thinkRoom ?? 0) } : {}) };
}

export const PROVIDERS: Record<ProviderId, Provider> = {
  groq:       { id: "groq",       baseUrl: "https://api.groq.com/openai/v1",                          keyEnv: "GROQ_API_KEY",       trainsOnData: false, rpm: 30, rpd: 1000, jsonMode: true },
  gemini:     { id: "gemini",     baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyEnv: "GEMINI_API_KEY",     trainsOnData: true,  rpm: 15, rpd: 1000, jsonMode: true },
  cloudflare: { id: "cloudflare", baseUrl: "https://api.cloudflare.com/client/v4/accounts/{CF_ACCOUNT_ID}/ai/v1", keyEnv: "CF_API_TOKEN", trainsOnData: false, rpm: 60, rpd: 2000, jsonMode: false },
  ilmu:       { id: "ilmu",       baseUrl: "https://api.ilmu.ai/v1",                                   keyEnv: "ILMU_API_KEY",       trainsOnData: false, rpm: 20, rpd: 2000, jsonMode: false },
  mistral:    { id: "mistral",    baseUrl: "https://api.mistral.ai/v1",                                keyEnv: "MISTRAL_API_KEY",    trainsOnData: true,  rpm: 60, rpd: 5000, jsonMode: true },
  // Nebius Token Factory (Nebius AI Builder Hackathon): called directly, never through a third-party router.
  // Does not train on prompts, but stores them unless Zero Data Retention is on: set NEBIUS_ZDR=on only after turning ZDR on.
  nebius:     { id: "nebius",     baseUrl: "https://api.tokenfactory.nebius.com/v1",                   keyEnv: "NEBIUS_API_KEY",     trainsOnData: false, rpm: 60, rpd: 20000, jsonMode: true, confidentialEnv: "NEBIUS_ZDR",
    // Our questions are short and need an answer in seconds. "none" is in the API's list of values; a model that thinks anyway still has room to answer.
    extra: { reasoning_effort: "none" }, thinkRoom: 2000 },
  openrouter: { id: "openrouter", baseUrl: "https://openrouter.ai/api/v1",                             keyEnv: "OPENROUTER_API_KEY", trainsOnData: true,  rpm: 20, rpd: 50, jsonMode: true },
};

export interface ModelRef {
  provider: ProviderId;
  model: string;
  /** Per-model override of the provider's limits. */
  rpm?: number;
  rpd?: number;
}

export type JobClass =
  | "ib:confidential" | "ib:fast" | "ib:public-bulk" | "ib:malaysia"
  | "ib:design" | "ib:redteam" | "ib:vision"
  /** The browser agent network's default router (agent-llm, 8.6): tool calling, non-training providers only. */
  | "ib:agent";

/** Model ids, also used by the jury map below. */
export const M = {
  // Ids checked against each provider's model list by llm-ping on 2026-12-12 (#4).
  groqBig:   { provider: "groq", model: "openai/gpt-oss-120b" },
  groqSmall: { provider: "groq", model: "openai/gpt-oss-20b" },
  groqQwen:  { provider: "groq", model: "qwen/qwen3.8-27b" },
  cfBig:     { provider: "cloudflare", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  cfSmall:   { provider: "cloudflare", model: "@cf/zai-org/glm-4.7-flash" },
  /** SEA-LION (AI Singapore): Southeast Asian languages incl. Malay; non-training backup for ILMU. */
  cfSea:     { provider: "cloudflare", model: "@cf/aisingapore/gemma-sea-lion-v4-27b-it" },
  /** Vision readers for poster QA (public content only). */
  cfVision:  { provider: "cloudflare", model: "@cf/meta/llama-3.2-11b-vision-instruct" },
  cfGemma:   { provider: "cloudflare", model: "@cf/google/gemma-4-26b-a4b-it" },
  ilmuBig:   { provider: "ilmu", model: "ilmu-v3.1" },
  ilmuMini:  { provider: "ilmu", model: "ilmu-mini-v3.3" },
  gemLite:   { provider: "gemini", model: "gemini-3.5-flash-lite" },  // 2.5 models are closed to new users
  gemFlash:  { provider: "gemini", model: "gemini-3.5-flash", rpm: 5, rpd: 250 },
  orFree:    { provider: "openrouter", model: "google/gemma-4-31b-it:free" },
  /** Nebius Token Factory. Ids from its public model list (12-25); llm-ping {"list":true} confirms them once the key is set. */
  nbSuper:   { provider: "nebius", model: "nvidia/Nemotron-3.5-Super-VL" },     // NVIDIA bonus prize model; reads images too
  nbLight:   { provider: "nebius", model: "nvidia/Nemotron-3_5-Lightning" },
  nbUltra:   { provider: "nebius", model: "nvidia/Nemotron-3-Ultra-550b-a55b" },
  nbDeep:    { provider: "nebius", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017" },
  nbQwen:    { provider: "nebius", model: "Qwen/Qwen3.8-27B" },
  nbGlm:     { provider: "nebius", model: "zai-org/GLM-5.3-Flash" },
  // Mistral: the account has no free API plan (402), so no chain uses it (celine, 12-12).
} satisfies Record<string, ModelRef>;

/** Fallback chains, tried in order (8.8 table). */
export const CHAINS: Record<JobClass, ModelRef[]> = {
  "ib:confidential": [M.groqBig, M.cfBig, M.ilmuBig],
  "ib:fast":         [M.groqSmall, M.groqQwen, M.cfSmall],
  "ib:public-bulk":  [M.gemLite, M.groqSmall, M.orFree, M.cfSmall],
  "ib:malaysia":     [M.ilmuMini, M.cfSea, M.gemFlash, M.groqBig],
  "ib:design":       [M.gemFlash, M.groqBig, M.gemLite, M.cfBig],
  "ib:redteam":      [M.orFree, M.groqQwen, M.cfBig],
  // Llama 3.2 vision needs a licence "agree" on the account first: not used (llm-ping 12-12).
  "ib:vision":       [M.gemLite, M.cfGemma, M.gemFlash, M.groqQwen],   // qwen3.8 on Groq reads pictures too (tried 12-25); 7,000 tokens a minute
  // Visitors' chats can hold a company's brief, so only providers that do not train on data (agent-llm checks again).
  // Each Groq model has its own per-minute token budget (8K on gpt-oss-120b), and agent calls carry tool schemas and
  // history, so a busy minute moves down the chain instead of failing (live test 12-13).
  "ib:agent":        [M.groqBig, M.groqSmall, M.groqQwen, M.cfBig, M.cfSmall],
};

/**
 * Nebius first (Nebius AI Builder Hackathon, celine 12-23). Off until NEBIUS_PRIMARY=on, so nothing changes before the
 * key is in. Only the website's calls lead with Nebius: the Jira app (agent-llm with x-ib-client: jira-forge) keeps
 * CHAINS as they are while Codegeist is judged. The free providers stay behind Nebius as fallbacks.
 */
export const NEBIUS_LEAD: Partial<Record<JobClass, ModelRef[]>> = {
  "ib:confidential": [M.nbSuper],
  "ib:fast":         [M.nbLight],
  "ib:public-bulk":  [M.nbLight],
  "ib:design":       [M.nbSuper],
  "ib:redteam":      [M.nbLight],
  "ib:vision":       [M.nbSuper],
  "ib:agent":        [M.nbSuper, M.nbLight],
  // ib:malaysia keeps ILMU first (Malaysian model, its own credit).
};

/** The chain for a job class: NEBIUS_LEAD in front when NEBIUS_PRIMARY=on and the caller is the website. */
export function chainFor(jobClass: JobClass, env: (n: string) => string | undefined, opts: { jira?: boolean } = {}): ModelRef[] {
  const base = CHAINS[jobClass] ?? [];
  if (opts.jira || env("NEBIUS_PRIMARY") !== "on") return base;
  const lead = NEBIUS_LEAD[jobClass] ?? [];
  return [...lead, ...base.filter((m) => !lead.some((l) => l.provider === m.provider && l.model === m.model))];
}

/** Whether a provider may get confidential work right now. */
export function confidentialOk(p: Provider, env: (n: string) => string | undefined): boolean {
  return !p.trainsOnData && (!p.confidentialEnv || env(p.confidentialEnv) === "on");
}

/** Job classes that are always confidential, whatever the caller says. */
export const ALWAYS_CONFIDENTIAL: JobClass[] = ["ib:confidential", "ib:agent"];

/**
 * Jury panel (8.7.3): 5 judges + chair, one provider per judge so disagreement is real.
 * Each judge has its own model first, then substitutes. Call llm() with
 * `models: JURY[judge], confidential: !submission.is_public`: for a private
 * submission the router drops Gemini and OpenRouter (they train on data), so the
 * sponsor and social-impact judges move to a non-training substitute and the
 * score card marks them "substitute model" (result.fallback). celine, 12-11.
 */
export const JURY: Record<string, ModelRef[]> = {
  sponsor:         [M.gemFlash, M.cfBig, M.groqBig],
  technical:       [M.groqQwen, M.groqBig, M.cfBig],
  ux:              [M.cfBig, M.groqSmall, M.groqBig],
  social_impact:   [M.orFree, M.cfSea, M.groqSmall],
  local_relevance: [M.ilmuBig, M.cfBig, M.groqBig],
  chair:           [M.groqBig, M.cfBig, M.ilmuBig],
};

/**
 * The same jury on Nebius Token Factory (NEBIUS_PRIMARY=on): five makers' models, so that the judges do not share one
 * model's habits, and the largest one in the chair. The models above stay behind them as substitutes. A private entry
 * goes to Nebius only with NEBIUS_ZDR=on. The Malaysian judge stays on ILMU, a Malaysian model.
 */
export const JURY_NEBIUS: Partial<Record<string, ModelRef>> = {
  sponsor: M.nbDeep, technical: M.nbQwen, ux: M.nbSuper, social_impact: M.nbGlm, chair: M.nbUltra,
};
/** A seat's models: its Nebius model in front when Nebius leads. */
export function seatChain(seat: string, base: ModelRef[], env: (n: string) => string | undefined): ModelRef[] {
  const lead = env("NEBIUS_PRIMARY") === "on" ? JURY_NEBIUS[seat] : undefined;
  return lead ? [lead, ...base.filter((m) => m.model !== lead.model)] : base;
}

/**
 * ib:embed (8.8): Gemini first (768 dims, column `embedding`), then ILMU bge-m3
 * (1024 dims, separate column `embedding_bge`, own index), then the same bge-m3 at
 * Cloudflare, for when the ILMU credit is stopped. Vectors of different models are
 * never mixed in one column; llm-ping {"embed_check":true} compares the two hosts.
 * Last resort: the caller's keyword scoring.
 * Confidential text (challenge briefs) skips Gemini automatically.
 */
export interface EmbedModel extends ModelRef { dims: number; column: "embedding" | "embedding_bge" }
export const EMBED_CHAIN: EmbedModel[] = [
  { provider: "gemini", model: "gemini-embedding-001", dims: 768, column: "embedding", rpm: 100, rpd: 1000 },
  { provider: "ilmu", model: "bge-m3", dims: 1024, column: "embedding_bge" },
  { provider: "cloudflare", model: "@cf/baai/bge-m3", dims: 1024, column: "embedding_bge" },
];

export const ROUTER = {
  timeoutMs: 20_000,
  /** Near-limit skip threshold, as a share of rpm / rpd. */
  nearLimit: 0.9,
  /** A model that fails this many times in a row is skipped for cooldownMs. */
  failStreak: 3,
  cooldownMs: 10 * 60_000,
  /** At most this many model calls in flight per Edge Function instance (8.7.4). */
  maxConcurrent: 3,
  ilmu: {
    totalCredit: 1_000_000,
    /** Class drops to its fallback once this share of the credit is used. */
    stopAtShare: 0.8,
    dailyTokens: 30_000,
  },
};
