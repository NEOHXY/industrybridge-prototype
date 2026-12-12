// Providers, job classes and fallback chains for llm(). PLAN.md 8.8.
// Model ids and limits are config, not code: update them here after T0.4 (#4)
// measures the real free-tier limits. Agents name a job class, never a provider.

export type ProviderId =
  | "groq" | "gemini" | "cloudflare" | "ilmu" | "mistral" | "openrouter";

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
}

export const PROVIDERS: Record<ProviderId, Provider> = {
  groq:       { id: "groq",       baseUrl: "https://api.groq.com/openai/v1",                          keyEnv: "GROQ_API_KEY",       trainsOnData: false, rpm: 30, rpd: 1000, jsonMode: true },
  gemini:     { id: "gemini",     baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyEnv: "GEMINI_API_KEY",     trainsOnData: true,  rpm: 15, rpd: 1000, jsonMode: true },
  cloudflare: { id: "cloudflare", baseUrl: "https://api.cloudflare.com/client/v4/accounts/{CF_ACCOUNT_ID}/ai/v1", keyEnv: "CF_API_TOKEN", trainsOnData: false, rpm: 60, rpd: 2000, jsonMode: false },
  ilmu:       { id: "ilmu",       baseUrl: "https://api.ilmu.ai/v1",                                   keyEnv: "ILMU_API_KEY",       trainsOnData: false, rpm: 20, rpd: 2000, jsonMode: false },
  mistral:    { id: "mistral",    baseUrl: "https://api.mistral.ai/v1",                                keyEnv: "MISTRAL_API_KEY",    trainsOnData: true,  rpm: 60, rpd: 5000, jsonMode: true },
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
  | "ib:design" | "ib:redteam" | "ib:vision";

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
  "ib:vision":       [M.gemLite, M.cfGemma, M.gemFlash],
};

/** Job classes that are always confidential, whatever the caller says. */
export const ALWAYS_CONFIDENTIAL: JobClass[] = ["ib:confidential"];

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
 * ib:embed (8.8): Gemini first (768 dims, column `embedding`), then ILMU bge-m3
 * (1024 dims, separate column `embedding_bge`, own index). Vectors from the two
 * models are never mixed in one column. Last resort: the caller's keyword scoring.
 * Confidential text (challenge briefs) skips Gemini automatically.
 */
export interface EmbedModel extends ModelRef { dims: number; column: "embedding" | "embedding_bge" }
export const EMBED_CHAIN: EmbedModel[] = [
  { provider: "gemini", model: "gemini-embedding-001", dims: 768, column: "embedding", rpm: 100, rpd: 1000 },
  { provider: "ilmu", model: "bge-m3", dims: 1024, column: "embedding_bge" },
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
