// Jira bridge, the way in. Two callers:
//   Jira Automation (header x-ib-jira-token): { issue, title, description, url, deadline } of one work item
//     → an invite-only challenge; the Scoper starts. The answer's `message` is what the rule writes back as a comment.
//     with { challenge } as well: the work item was made from a challenge on the website → the two are linked
//   the signed client page (ch + ck): action "shortlist" (read) and "invite" { track, candidates }
// All rules are in the jira_* database functions; this file only checks who is calling.
import { clientUrl, verify } from "./links.ts";

export interface JiraBridgeDeps {
  // deno-lint-ignore no-explicit-any
  rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: any; error: { code?: string; message: string } | null }>;
  secret: string;
  siteUrl: () => Promise<string>;
}
const ALLOWED_ORIGINS = [
  /^https:\/\/neohxy\.github\.io$/, /^https:\/\/moyu0717\.github\.io$/, /^https:\/\/[a-z0-9-]+\.netlify\.app$/,
  /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/,
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY = 60_000;
const sha256 = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function handleJiraBridge(req: Request, deps: JiraBridgeDeps): Promise<Response> {
  const o = req.headers.get("origin") ?? "";
  const h: Record<string, string> = {
    ...(ALLOWED_ORIGINS.some((r) => r.test(o)) ? { "access-control-allow-origin": o, vary: "origin" } : {}),
    "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
    "content-type": "application/json",
  };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: h });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (req.method !== "POST") return reply(405, { ok: false, message: "Send a POST request." });

  const raw = await req.text();
  if (raw.length > MAX_BODY) return reply(413, { ok: false, message: "That is too long. Send up to 60,000 characters." });
  let p: Record<string, unknown> | null = null;
  try { p = JSON.parse(raw); } catch { /* answered below */ }
  if (!p || typeof p !== "object" || Array.isArray(p)) p = null;

  const token = req.headers.get("x-ib-jira-token");
  try {
    if (token !== null) {
      // 200 with ok:false for what a person can fix in Jira: a failed web request stops the rule, and then nobody would see why.
      if (!/^ibj_[0-9a-f]{64}$/.test(token.trim())) return reply(401, { ok: false, message: "This Jira connection is not valid. Make a new one on IndustryBridge." });
      if (!p) return reply(200, { ok: false, message: "IndustryBridge could not read the web request. Copy its body again from the IndustryBridge setup page." });
      const p_token_hash = await sha256(token.trim());
      if (p.challenge !== undefined && !UUID.test(String(p.challenge))) return reply(200, { ok: false, message: "IndustryBridge: this rule did not send a challenge id." });
      const { data, error } = p.challenge === undefined ? await deps.rpc("jira_intake", { p_token_hash, p_item: p })
        : await deps.rpc("jira_link", { p_token_hash, p_ch: String(p.challenge), p_item: p });
      if (error?.code === "P0002") return reply(401, { ok: false, message: error.message });
      if (error?.code === "P0001") return reply(200, { ok: false, message: `IndustryBridge: ${error.message}` });
      if (error) throw new Error(error.message);
      const link = await clientUrl(deps.secret, await deps.siteUrl(), data.challenge_id);
      const message = data.linked ? `This work item came from IndustryBridge. Updates will appear here. Open it there: ${link}`
        : data.created ? `Sent to IndustryBridge. The brief comes here in a few minutes. Follow it: ${link}`
        : data.updated ? `IndustryBridge has the new text and is writing the brief again. Follow it: ${link}`
        : `IndustryBridge already has this work item (${String(data.status).replace(/_/g, " ")}). Follow it: ${link}`;
      return reply(200, { ok: true, message, status: data.status, created: data.created, client_link: link });
    }

    const ch = String(p?.ch ?? "");
    if (!UUID.test(ch) || !(await verify(deps.secret, "client", ch, String(p?.ck ?? "")))) return reply(403, { ok: false, error: "This client link is not valid." });
    const call = p!.action === "shortlist" ? await deps.rpc("jira_shortlist", { p_ch: ch })
      : p!.action === "invite" ? await deps.rpc("jira_invite", { p_ch: ch, p_track: String(p!.track ?? ""),
          p_candidates: (Array.isArray(p!.candidates) ? p!.candidates : []).map(String).filter((x) => UUID.test(x)) })
      : null;
    if (!call) return reply(400, { ok: false, error: "Unknown action." });
    if (call.error?.code === "P0001" || call.error?.code === "P0002") return reply(call.error.code === "P0002" ? 404 : 400, { ok: false, error: call.error.message });
    if (call.error) throw new Error(call.error.message);
    return reply(200, call.data);
  } catch (e) {
    console.error("jira-bridge", (e as Error).message);
    return reply(500, { ok: false, message: "Something went wrong at IndustryBridge. Please try again.", error: "Something went wrong. Please try again." });
  }
}
