// Trust card browser test (T2.6, #28). No network: the router, the trust service and the peer are faked.
//   red   -> the consent prompt shows a red card, has no Allow button, and the peer site is never contacted
//   green -> the card sits inside the normal prompt; the visitor still decides (here: Decline)
//   trust.html renders a card from the trust service
//   node agents/test/trust.e2e.mjs [http://127.0.0.1:8099/agents/]   (serve the repo root first)
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)("playwright");
const BASE = process.argv[2] || "http://127.0.0.1:8099/agents/";
const ROUTER = "https://iobdfmahakcpimtktvbv.supabase.co/functions/v1/agent-llm";
const TRUST = "https://iobdfmahakcpimtktvbv.supabase.co/functions/v1/ib-trust";
// the peer the page really links to
const PEER_URL = JSON.parse(readFileSync(new URL("../links.json", import.meta.url), "utf8")).networks.industrybridge.sponsors;
const PEER_HOST = new URL(PEER_URL).host;
const fails = [];
const ok = (c, what) => { console.log(`${c ? "PASS" : "FAIL"} ${what}`); if (!c) fails.push(what); };

const sse = (chunks) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
const text = (t) => sse([{ choices: [{ index: 0, delta: { role: "assistant", content: t } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]);
const call = (name, args) => sse([{ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "c_" + name, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }]);

function card(verdict) {
  return {
    verdict, network_url: PEER_URL, origin: `https://${PEER_HOST}`, network: "sponsor_scout",
    checks: { https: true, origin_allowed: true, reachable: true, valid: true, digest_match: verdict === "green", first_seen: false,
      pinned_by: "team", pinned_at: "2026-12-17T00:00:00Z", history: { red_checks: verdict === "red" ? 1 : 0 } },
    sri: { manifest: "sha256-AAAA", network: "sha256-BBBBBBBBBBBBBBBBBBBBBBBBBB" },
    reasons: [verdict === "red" ? "The network file changed since 2026-12-17. Do not allow it until the change is reviewed." : "Same files as pinned by the IndustryBridge team (2026-12-17)."],
    note: "This card shows only what IndustryBridge can check. It does not prove the agent is honest.",
  };
}

async function run(verdict) {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [], peerRequests = [], trustCalls = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("request", (r) => { if (new URL(r.url()).host === PEER_HOST) peerRequests.push(r.url()); });
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
  await page.route(ROUTER + "/**", async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const body = JSON.parse(req.postData() || "{}");
    const called = body.messages.some((m) => m.role === "assistant" && (m.tool_calls || []).some((c) => c.function.name === "sponsors"));
    const tools = body.messages.filter((m) => m.role === "tool").map((m) => String(m.content)).join(" ");
    route.fulfill({ status: 200, headers: { ...cors, "content-type": "text/event-stream" },
      body: called ? text("Sponsor Scout result: " + tools.slice(0, 300)) : call("sponsors", { request: "fintech hackathon, Penang, 150 students" }) });
  });
  await page.route(TRUST, async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const msg = JSON.parse(req.postData() || "{}");
    trustCalls.push(msg.params?.arguments?.manifest_url);
    const c = card(verdict);
    route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(c) }], structuredContent: { result: c }, isError: false } }) });
  });
  await page.route(`https://${PEER_HOST}/**`, (route) => route.fulfill({ status: 404, headers: cors, body: "not in this test" }));

  await page.goto(BASE);
  await page.waitForSelector("#ns-input", { timeout: 30000 });
  await page.fill("#ns-input", "Who could sponsor a fintech hackathon in Penang for 150 students?");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".ib-trust", { timeout: 20000 });
  const cardEl = page.locator(".ib-trust").last();
  const shown = await cardEl.getAttribute("data-verdict");
  const box = page.locator(".ns-consent").last();
  const hasAllow = await box.locator("button[data-d='allow']").count();
  if (verdict === "green") {
    ok(shown === "green" && hasAllow === 1, "green card inside the prompt; the visitor still decides");
    await box.locator("button[data-d='decline']").click();
  } else {
    ok(shown === "red", "red card shown");
    ok(hasAllow === 0, "a red card has no Allow button");
    ok(/Blocked by the trust check/.test(await box.innerText()), "the prompt says it was blocked");
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 15000 && await page.locator(".ns-inputbar[data-turn-active='true']").count()) await page.waitForTimeout(300);
  ok(trustCalls.length >= 1 && trustCalls[0] === PEER_URL, `trust service asked about the peer address (${trustCalls[0]})`);
  ok(peerRequests.length === 0, `the peer site was never contacted (${peerRequests.length} request(s))`);
  ok(/does not prove/.test(await cardEl.innerText()), "the card says it cannot prove honesty");
  ok(errors.length === 0, `no page errors ${errors.join(" | ")}`);
  if (verdict === "red") {
    await page.goto(new URL("trust.html?url=" + encodeURIComponent(PEER_URL), BASE).href);
    await page.waitForSelector("#out .ib-trust", { timeout: 10000 });
    ok((await page.locator("#out .ib-trust").getAttribute("data-verdict")) === "red", "trust.html shows the card");
    await page.screenshot({ path: process.env.SHOT || "/tmp/trust-e2e.png" }).catch(() => {});
  }
  await browser.close();
}

await run("red");
await run("green");
console.log(`\n${fails.length ? fails.length + " failed" : "all passed"}`);
process.exit(fails.length ? 1 : 0);
