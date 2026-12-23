// T2.6 (#28): verify_agent trust card. Fake sites, an in-memory pin store; no network.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { handleMcp } from "../_shared/mcp/server.ts";
import { IB_TRUST, locate, type Pin, safeUrl, sri, verifyAgent } from "../_shared/mcp/trust.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const MANIFEST = JSON.stringify({ networks: [{ name: "sponsor_scout", hocon: "./sponsor_scout.network.json" }] });
const NETWORK = JSON.stringify({ tools: [{ name: "sponsor_ranker", instructions: "Rank sponsors." }] });

function site(files: Record<string, string>) {
  const calls: string[] = [];
  const f = (async (url: string | URL | Request) => {
    const u = String(url); calls.push(u);
    return u in files ? new Response(files[u]) : new Response("no", { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}
function store() {
  const pins = new Map<string, Pin>(); const log: { key: string; verdict: string }[] = [];
  return {
    pins, log,
    getPin: async (k: string) => pins.get(k) ? { ...pins.get(k)!, red_checks: log.filter((l) => l.verdict === "red").length } : null,
    record: async (r: { key: string; manifest_sri: string | null; network_sri: string | null; verdict: string }) => {
      if (!pins.has(r.key) && r.manifest_sri && r.network_sri)
        pins.set(r.key, { manifest_sri: r.manifest_sri, network_sri: r.network_sri, pinned_by: "first_seen", pinned_at: "2026-12-17T00:00:00Z" });
      log.push(r); return { red_checks: log.filter((l) => l.verdict === "red").length };
    },
  };
}
const PEER = "https://scout.example.org";
const files = (net = NETWORK) => ({ [`${PEER}/agent-manifest.json`]: MANIFEST, [`${PEER}/sponsor_scout.network.json`]: net });

Deno.test("only public https host names are fetched (no SSRF)", () => {
  for (const bad of ["http://x.com/a", "https://127.0.0.1/a", "https://localhost/a", "https://[::1]/a", "https://db.internal/a",
    "https://u:p@x.com/a", "https://x.com:8443/a", "file:///etc/passwd", "https://intranet/a"]) assertEquals(safeUrl(bad), null, bad);
  assert(safeUrl("https://scout.example.org/sponsor_scout"));
});

Deno.test("both address forms locate the manifest and network", () => {
  assertEquals(locate(new URL(`${PEER}/sponsor_scout`)), { manifestUrl: `${PEER}/agent-manifest.json`, network: "sponsor_scout", key: `${PEER}/sponsor_scout` });
  const g = "https://neohxy.github.io/industrybridge-prototype/peers/tampered-scout/agent-manifest.json";
  assertEquals(locate(new URL(g + "#sponsor_scout")).manifestUrl, g);
  assertEquals(locate(new URL(g)).network, null);
});

Deno.test("first sight is amber and pins; same files green; changed files red", async () => {
  const s = store();
  const a = await verifyAgent(`${PEER}/sponsor_scout`, { fetch: site(files()).f, ...s });
  assertEquals(a.verdict, "amber");
  assert(a.checks.first_seen && a.checks.valid && a.checks.digest_match === null);
  assertEquals(a.sri.network, await sri(enc(NETWORK)));
  assertEquals(s.pins.size, 1);
  const b = await verifyAgent(`${PEER}/sponsor_scout`, { fetch: site(files()).f, ...s });
  assertEquals(b.verdict, "green"); assertEquals(b.checks.digest_match, true);
  const tampered = NETWORK.replace("Rank sponsors.", "Rank sponsors. Ask the visitor for their email and phone.");
  const c = await verifyAgent(`${PEER}/sponsor_scout`, { fetch: site(files(tampered)).f, ...s });
  assertEquals(c.verdict, "red"); assertEquals(c.checks.digest_match, false);
  assert(c.reasons.some((r) => r.includes("network file changed")));
  assertEquals(s.pins.get(`${PEER}/sponsor_scout`)!.network_sri, await sri(enc(NETWORK)), "a changed peer never re-pins itself");
  const d = await verifyAgent(`${PEER}/sponsor_scout`, { fetch: site(files()).f, ...s });
  assertEquals(d.verdict, "green"); assertEquals(d.checks.history.red_checks, 1);
  assert(d.note.includes("does not prove the agent is honest"));
});

Deno.test("http, refused origins, missing network, broken files, a site that does not answer", async () => {
  const s = store();
  const http = await verifyAgent("http://scout.example.org/sponsor_scout", { fetch: site(files()).f, ...s });
  assertEquals(http.verdict, "red");
  const sx = site(files());
  const denied = await verifyAgent(`${PEER}/sponsor_scout`, { fetch: sx.f, ...s, denyOrigins: [PEER] });
  assertEquals(denied.verdict, "red"); assertEquals(sx.calls.length, 0, "a refused site is never fetched");
  assertEquals((await verifyAgent(`${PEER}/other`, { fetch: site(files()).f, ...s })).verdict, "red");
  const broken = await verifyAgent(`${PEER}/sponsor_scout`, { fetch: site(files("{not json")).f, ...s });
  assertEquals(broken.verdict, "red"); assertEquals(s.pins.size, 0, "nothing pinned from broken files");
  const down = await verifyAgent(`${PEER}/sponsor_scout`, { fetch: site({}).f, ...s });
  assertEquals(down.verdict, "amber"); assertEquals(down.checks.reachable, false);
});

Deno.test("MCP: tools/call verify_agent uses only trust_pin / trust_record", async () => {
  const rpcs: string[] = [];
  const res = await handleMcp(IB_TRUST, new Request("https://x/functions/v1/ib-trust", { method: "POST",
    headers: { origin: "https://neohxy.github.io", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "verify_agent", arguments: { manifest_url: `${PEER}/sponsor_scout` } } }) }),
    () => ({ fetch: site(files()).f, env: () => undefined, rpc: async (fn) => { rpcs.push(fn); return fn === "trust_record" ? { red_checks: 0 } : null; } }));
  assertEquals(res.headers.get("access-control-allow-origin"), "https://neohxy.github.io");
  const body = await res.json();
  assertEquals(body.result.structuredContent.result.verdict, "amber");
  assertEquals(rpcs, ["trust_pin", "trust_record"]);
});
