// IndustryBridge · agent-llm: the site's default LLM router for the browser agent network (T2.1, #23, PLAN.md 8.6).
// The browser runtime (nsDeploy) speaks OpenAI chat completions with tools and streaming. This proxy lets a visitor
// with no key run our agents: it forwards the request to non-training providers only (Groq, Cloudflare) with our keys,
// tries the next model when one fails before answering, and caps how much one visitor and everyone together can use.
// The visitor's own key (BYOK) never comes here: the runtime sends it straight to the router the visitor picked.
import { callExtra, chainFor, confidentialOk, type ModelRef, PROVIDERS, seatChain } from "./llm/config.ts";
import type { RouterStore } from "./llm/store.ts";

export const AGENT_LIMITS = {
  /** Model calls one visitor (hashed IP) may make per 24 h. One agent turn is about 3 to 8 calls. */
  perVisitorDay: 150,
  /** Model calls all visitors together may make per minute (the free tiers' per-minute limits come first). */
  allPerMinute: 40,
  /** The Jira (Atlassian Forge) app: its calls come from Atlassian's shared addresses, so they get their own bucket,
   *  keyed by the Jira site (x-ib-client: jira-forge + x-ib-site: <cloudId>). The headers can be faked, so the whole
   *  bucket has its own daily and per-minute caps: a faker can only use up the Jira bucket, never the website's. */
  jira: { perSiteDay: 200, allDay: 1000, allPerMinute: 20 },
  messages: 80,
  chars: 120_000,
  tools: 40,
  maxTokens: 4096,
  /** Wait for the first byte of a model's answer before trying the next one. */
  headerTimeoutMs: 30_000,
};

const ALLOWED_ORIGINS = [
  /^https:\/\/neohxy\.github\.io$/, /^https:\/\/moyu0717\.github\.io$/,
  /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/,
];

export interface AgentLlmDeps {
  env: (name: string) => string | undefined;
  store: RouterStore;
  fetch?: typeof fetch;
  now?: () => number;
  /** Counts this visitor's (or, with prefix true, all visitors') model calls since a time. */
  countBrowserCalls: (agent: string, sinceIso: string, prefix: boolean) => Promise<number>;
  /** Test only (llm-ping agent_try): run this chain instead of the live one. agent-llm never sets it. */
  chain?: ModelRef[];
}

export function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") ?? "";
  return {
    ...(ALLOWED_ORIGINS.some((r) => r.test(o)) ? { "access-control-allow-origin": o, vary: "origin" } : {}),
    "access-control-allow-methods": "POST, GET, OPTIONS",
    "access-control-allow-headers": "authorization, apikey, content-type, accept, x-client-info, x-ib-client, x-ib-site",
    "access-control-expose-headers": "x-ib-model",
  };
}

function err(req: Request, status: number, message: string, type = "invalid_request_error") {
  return new Response(JSON.stringify({ error: { message, type } }), {
    status, headers: { ...cors(req), "content-type": "application/json" },
  });
}

/** The Jira app's bucket label, or null for a normal visitor. The site id is hashed, never stored raw. */
export async function jiraLabel(req: Request): Promise<string | null> {
  if ((req.headers.get("x-ib-client") ?? "").toLowerCase() !== "jira-forge") return null;
  const site = (req.headers.get("x-ib-site") ?? "").trim();
  if (!/^[A-Za-z0-9-]{8,64}$/.test(site)) return "jira:invalid";
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ib-jira:" + site.toLowerCase()));
  return "jira:" + [...new Uint8Array(d)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A short, one-way label for the caller's IP (the raw IP is never stored). */
export async function visitorLabel(req: Request): Promise<string> {
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || req.headers.get("cf-connecting-ip") || "unknown";
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ib-agent:" + ip));
  return "browser:" + [...new Uint8Array(d)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
}

type Body = {
  model?: string; messages?: unknown[]; tools?: unknown[]; tool_choice?: unknown;
  stream?: boolean; temperature?: number; max_tokens?: number; response_format?: { type?: string };
};

/** Checks the request shape. Returns an error message or null. */
export function checkBody(b: Body): string | null {
  if (!b || !Array.isArray(b.messages) || !b.messages.length) return "messages is required.";
  if (b.messages.length > AGENT_LIMITS.messages) return `At most ${AGENT_LIMITS.messages} messages.`;
  if (JSON.stringify(b.messages).length > AGENT_LIMITS.chars) return "The conversation is too long. Start a new chat.";
  if (b.tools !== undefined && (!Array.isArray(b.tools) || b.tools.length > AGENT_LIMITS.tools)) return `At most ${AGENT_LIMITS.tools} tools.`;
  for (const m of b.messages as { role?: string }[]) {
    if (!m || !["system", "user", "assistant", "tool"].includes(m.role ?? "")) return "Each message needs a role of system, user, assistant or tool.";
  }
  return null;
}

/** The agent chain: non-training providers only, whatever config says (confidential briefs pass through here).
 *  Website calls lead with Nebius when NEBIUS_PRIMARY=on and NEBIUS_ZDR=on; the Jira app keeps the old chain. */
export function agentChain(env: (n: string) => string | undefined = () => undefined, jira = false, seat = "", picture = false): ModelRef[] {
  const chain = chainFor(picture ? "ib:vision" : "ib:agent", env, { jira });   // a question with a picture only goes to models that can see
  return (seat && !jira ? seatChain(seat, chain, env) : chain).filter((m) => confidentialOk(PROVIDERS[m.provider], env));
}
/** The trial's jury asks as "ib-jury/technical", so that each judge answers with its own model there too. */
const hasPicture = (messages: unknown[]) => messages.some((m) => { const c = (m as { content?: unknown }).content; return Array.isArray(c) && c.some((p) => p?.type === "image_url"); });
const seatOf = (model: unknown) => /^ib-jury\/([a-z_]{2,20})$/.exec(String(model ?? ""))?.[1] ?? "";

export async function handleAgentLlm(req: Request, deps: AgentLlmDeps): Promise<Response> {
  const f = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const path = new URL(req.url).pathname;
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  if (req.method === "GET" && path.endsWith("/models")) {
    return new Response(JSON.stringify({ object: "list", data: [{ id: "ib-agent", object: "model", owned_by: "industrybridge" }] }), {
      headers: { ...cors(req), "content-type": "application/json" },
    });
  }
  if (req.method !== "POST" || !path.endsWith("/chat/completions")) return err(req, 404, "Use POST …/agent-llm/chat/completions.");

  const body = await req.json().catch(() => null) as Body | null;
  const bad = checkBody(body as Body);
  if (bad) return err(req, 400, bad);

  const jira = await jiraLabel(req);
  const who = jira ?? await visitorLabel(req);
  const t = now();
  if (jira === "jira:invalid") return err(req, 400, "x-ib-site must be the Jira site's cloudId.");
  if (jira) {
    const J = AGENT_LIMITS.jira;
    if (await deps.countBrowserCalls(who, new Date(t - 86_400_000).toISOString(), false) >= J.perSiteDay) {
      return err(req, 429, "This Jira site has used today's free agent calls. Try again tomorrow.", "rate_limit");
    }
    if (await deps.countBrowserCalls("jira:", new Date(t - 86_400_000).toISOString(), true) >= J.allDay) {
      return err(req, 429, "The Jira app has used today's free agent calls. Try again tomorrow.", "rate_limit");
    }
    if (await deps.countBrowserCalls("jira:", new Date(t - 60_000).toISOString(), true) >= J.allPerMinute) {
      return err(req, 429, "Many people are using the agents right now. Wait a minute and try again.", "rate_limit");
    }
  } else if (await deps.countBrowserCalls(who, new Date(t - 86_400_000).toISOString(), false) >= AGENT_LIMITS.perVisitorDay) {
    return err(req, 429, "You have used today's free agent calls. Try again tomorrow, or add your own key in AI model settings.", "rate_limit");
  }
  if (!jira && await deps.countBrowserCalls("browser:", new Date(t - 60_000).toISOString(), true) >= AGENT_LIMITS.allPerMinute) {
    return err(req, 429, "Many people are using the agents right now. Wait a minute and try again.", "rate_limit");
  }

  const tried: string[] = [];
  const chain = deps.chain ?? agentChain(deps.env, !!jira, seatOf(body!.model), hasPicture(body!.messages!));
  for (let i = 0; i < chain.length; i++) {
    const m = chain[i];
    const p = PROVIDERS[m.provider];
    const key = deps.env(p.keyEnv);
    if (!key || (p.id === "cloudflare" && !deps.env("CF_ACCOUNT_ID"))) { tried.push(`${m.model}: no key`); continue; }
    const rpm = m.rpm ?? p.rpm;
    if (await deps.store.countCalls(m.provider, m.model, new Date(t - 60_000).toISOString()) >= rpm * 0.9) {
      tried.push(`${m.model}: near minute limit`); continue;
    }
    const upstream = {
      model: m.model,
      messages: body!.messages,
      ...(body!.tools?.length ? { tools: body!.tools, tool_choice: body!.tool_choice ?? "auto" } : {}),
      stream: body!.stream === true,
      ...(typeof body!.temperature === "number" ? { temperature: body!.temperature } : {}),
      ...callExtra(p, body!.max_tokens ?? AGENT_LIMITS.maxTokens, AGENT_LIMITS.maxTokens),
      ...(p.jsonMode && body!.response_format?.type === "json_object" ? { response_format: { type: "json_object" } } : {}),   // the trial and the call on the screen need JSON
    };
    const base = p.baseUrl.replace("{CF_ACCOUNT_ID}", deps.env("CF_ACCOUNT_ID") ?? "");
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), AGENT_LIMITS.headerTimeoutMs);
    const t0 = now();
    let res: Response | null = null;
    let why = "";
    try {
      res = await f(`${base}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(upstream),
        signal: ac.signal,
      });
      if (!res.ok) why = `HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`;
    } catch (e) {
      why = ac.signal.aborted ? "timeout" : String((e as Error).message ?? e);
    } finally {
      clearTimeout(timer);
    }
    await deps.store.logCall({
      agent: who, job_class: "ib:agent", provider: m.provider, model: m.model, ms: now() - t0,
      cached: false, fallback: i > 0, attempt: i + 1, status: res ? res.status : 0, error: why || null,
    }).catch(() => {});
    if (why || !res) { tried.push(`${m.model}: ${why}`); continue; }
    return new Response(res.body, {
      status: 200,
      headers: {
        ...cors(req),
        "content-type": res.headers.get("content-type") ?? (upstream.stream ? "text/event-stream" : "application/json"),
        "cache-control": "no-store",
        "x-ib-model": `${m.provider}/${m.model}`,
      },
    });
  }
  console.warn("agent-llm: no model answered", tried);
  // The reasons are upstream status lines (no keys, no account ids), shown so the developer view can tell quota from a bad request.
  const why = tried.join("; ").replace(/\borg[_-][A-Za-z0-9]{6,}/g, "org").slice(0, 600);
  return err(req, 503, `The agent models are busy right now. Try again in a minute, or add your own key in AI model settings. (${why})`, "unavailable");
}
