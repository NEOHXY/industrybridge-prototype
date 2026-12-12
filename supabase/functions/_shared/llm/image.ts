// image(): text-to-image through Cloudflare Workers AI (PLAN.md 8.7.4 poster pipeline, 8.8 ib:image).
// - "draft": FLUX.2 klein 4B (cheap, ~104 neurons a 1024² image), fallback FLUX.1 schnell
// - "final": Leonardo Phoenix 1.0 (best drawn text, ~2,300 neurons), capped per day; fallback FLUX.2 klein
// Cloudflare does not train on our data. Every attempt is logged to ai_calls (job_class ib:image).
import type { RouterStore } from "./store.ts";
import type { Attempt } from "./router.ts";

export interface ImageModel { model: string; kind: "multipart" | "json" }

export const IMAGE_MODELS = {
  flux2klein: { model: "@cf/black-forest-labs/flux-2-klein-4b", kind: "multipart" },
  flux1schnell: { model: "@cf/black-forest-labs/flux-1-schnell", kind: "json" },
  phoenix: { model: "@cf/leonardo/phoenix-1.0", kind: "json" },
} satisfies Record<string, ImageModel>;

export const IMAGE_CHAINS: Record<"draft" | "final", ImageModel[]> = {
  draft: [IMAGE_MODELS.flux2klein, IMAGE_MODELS.flux1schnell],
  final: [IMAGE_MODELS.phoenix, IMAGE_MODELS.flux2klein],
};

/** Phoenix finals a day (shared 10K neurons; keep the rest for drafts and demo day). */
export const PHOENIX_PER_DAY = 3;

export interface ImageRequest {
  quality: "draft" | "final";
  prompt: string;
  negativePrompt?: string;
  width?: number;
  height?: number;
  seed?: number;
  /** Replaces the quality's chain (tests, llm-ping). */
  models?: ImageModel[];
  ctx?: { agentRunId?: string | null; jobId?: string | null; agent?: string | null };
}

export interface ImageResult {
  bytes: Uint8Array;
  mime: string;
  model: string;
  fallback: boolean;
  attempts: Attempt[];
}

export function createImage(deps: {
  store: RouterStore;
  env: (n: string) => string | undefined;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}) {
  const f = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const env = (n: string) => deps.env(n) ?? deps.env(n === "CF_API_TOKEN" ? "CLOUDFLARE_API_TOKEN" : "CLOUDFLARE_ACCOUNT_ID");
  const timeoutMs = deps.timeoutMs ?? 60_000;

  async function call(m: ImageModel, req: ImageRequest): Promise<{ bytes?: Uint8Array; mime?: string; status: number; error?: string }> {
    const url = `https://api.cloudflare.com/client/v4/accounts/${env("CF_ACCOUNT_ID")}/ai/run/${m.model}`;
    const w = req.width ?? 1024, h = req.height ?? 1024;
    let body: BodyInit;
    const headers: Record<string, string> = { Authorization: `Bearer ${env("CF_API_TOKEN")}` };
    if (m.kind === "multipart") {
      const form = new FormData();
      form.append("prompt", req.prompt);
      form.append("width", String(w));
      form.append("height", String(h));
      if (req.seed != null) form.append("seed", String(req.seed));
      body = form;
    } else {
      const j: Record<string, unknown> = { prompt: req.prompt };
      if (m === IMAGE_MODELS.phoenix) {
        Object.assign(j, { width: w, height: h, num_steps: 25, guidance: 4 });
        if (req.negativePrompt) j.negative_prompt = req.negativePrompt;
      } else j.steps = 6;   // FLUX.1 schnell takes no seed
      if (req.seed != null && m === IMAGE_MODELS.phoenix) j.seed = req.seed;
      body = JSON.stringify(j);
      headers["Content-Type"] = "application/json";
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await f(url, { method: "POST", headers, body, signal: ctl.signal });
      if (!res.ok) return { status: res.status, error: `HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 300)}` };
      const type = res.headers.get("content-type") ?? "";
      if (type.includes("json")) {
        const data = await res.json();
        const b64: string | undefined = data?.result?.image ?? data?.image;
        if (!b64) return { status: res.status, error: "no image in response" };
        return { status: res.status, bytes: fromB64(b64), mime: sniff(fromB64(b64.slice(0, 16))) };
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length < 100) return { status: res.status, error: "empty image" };
      return { status: res.status, bytes, mime: type.startsWith("image/") ? type : sniff(bytes) };
    } catch (e) {
      return { status: 0, error: (e as Error)?.name === "AbortError" ? `timeout ${timeoutMs}ms` : `network: ${(e as Error).message}` };
    } finally { clearTimeout(timer); }
  }

  return async function image(req: ImageRequest): Promise<ImageResult> {
    const attempts: Attempt[] = [];
    const chain = req.models ?? IMAGE_CHAINS[req.quality];
    let tried = 0;
    for (let i = 0; i < chain.length; i++) {
      const m = chain[i];
      if (!env("CF_API_TOKEN") || !env("CF_ACCOUNT_ID")) {
        attempts.push({ provider: "cloudflare", model: m.model, outcome: "skipped", reason: "no key (CF_API_TOKEN / CF_ACCOUNT_ID)" });
        continue;
      }
      if (m === IMAGE_MODELS.phoenix) {
        const used = await deps.store.countCalls("cloudflare", m.model, new Date(now() - 86_400_000).toISOString());
        if (used >= PHOENIX_PER_DAY) { attempts.push({ provider: "cloudflare", model: m.model, outcome: "skipped", reason: "Phoenix daily cap" }); continue; }
      }
      tried++;
      const t0 = now();
      const r = await call(m, req);
      try {
        await deps.store.logCall({
          job_class: "ib:image", provider: "cloudflare", model: m.model, ms: now() - t0, cached: false,
          fallback: i > 0, attempt: tried, status: r.status, tokens_in: null, tokens_out: null,
          agent_run_id: req.ctx?.agentRunId ?? null, job_id: req.ctx?.jobId ?? null, agent: req.ctx?.agent ?? null,
          ...(r.error ? { error: r.error } : {}),
        });
      } catch (e) { console.error("ai_calls log failed:", (e as Error).message); }
      if (r.error || !r.bytes) { attempts.push({ provider: "cloudflare", model: m.model, outcome: "error", reason: r.error, status: r.status }); continue; }
      attempts.push({ provider: "cloudflare", model: m.model, outcome: "ok", status: r.status });
      return { bytes: r.bytes, mime: r.mime ?? "image/png", model: m.model, fallback: i > 0, attempts };
    }
    throw new Error(`no image model worked: ${attempts.map((a) => `${a.model} ${a.reason ?? a.outcome}`).join("; ")}`);
  };
}
export type ImageFn = ReturnType<typeof createImage>;

function fromB64(s: string): Uint8Array {
  const bin = atob(s.replace(/^data:[^,]+,/, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function toB64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
function sniff(b: Uint8Array): string {
  if (b[0] === 0x89 && b[1] === 0x50) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x52 && b[1] === 0x49) return "image/webp";
  return "image/jpeg";
}
