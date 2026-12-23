// IndustryBridge trust card (T2.6, #28, PLAN 8.7.5). Plain ES module, no dependencies; reusable on any site.
//   import { verifyAgent, trustCardHtml, trustCheck } from "./trust-card.js";
//   const card = await verifyAgent("https://neohxy.github.io/industrybridge-prototype/peers/sponsor-scout/sponsor_scout");   // ib-trust MCP verify_agent
//   el.innerHTML = trustCardHtml(card);
// trustCheck(info) is the hook the agent runtime calls before it asks the visitor to approve a peer
// (boot(..., { trustCheck })): green and amber cards are shown inside the prompt; a red card blocks the contact.
// The card shows only what can be checked (address, HTTPS, file changes since first seen, our logs), never "honest".

export const TRUST_URL = "https://iobdfmahakcpimtktvbv.supabase.co/functions/v1/ib-trust";
const LABEL = { green: "Same as before", amber: "Check carefully", red: "Do not allow" };
const ICON = { green: "🟢", amber: "🟡", red: "🔴" };

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let rpcId = 0;
/** Asks ib-trust for the card. Throws when the trust service itself cannot be reached. */
export async function verifyAgent(url, { endpoint = TRUST_URL, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "verify_agent", arguments: { manifest_url: url } } }),
  });
  if (!res.ok) throw new Error(`trust service ${res.status}`);
  const body = await res.json();
  const r = body?.result;
  if (!r || r.isError) throw new Error(r?.content?.[0]?.text || body?.error?.message || "trust service error");
  return r.structuredContent?.result ?? JSON.parse(r.content[0].text);
}

const yes = (v, good = true) => (v === null || v === undefined ? "–" : v === good ? "✓" : "✕");

export function trustCardHtml(card) {
  const v = ["green", "amber", "red"].includes(card?.verdict) ? card.verdict : "amber";
  const c = card?.checks || {};
  const rows = [
    ["HTTPS", yes(c.https)],
    ["Site not refused", yes(c.origin_allowed)],
    ["Files load and are a valid network", yes(c.reachable && c.valid)],
    ["Files unchanged since " + (c.pinned_at ? String(c.pinned_at).slice(0, 10) : "first seen"), c.first_seen ? "first seen now" : yes(c.digest_match)],
    ["Red checks before", String(c.history?.red_checks ?? 0)],
  ];
  return `<div class="ib-trust ib-trust-${v}" data-verdict="${v}" role="group" aria-label="Trust card">` +
    `<div class="ib-trust-head">${ICON[v]} <b>Trust card: ${LABEL[v]}</b> <span>${esc(card?.network || "")} · ${esc(card?.origin || "")}</span></div>` +
    `<ul class="ib-trust-reasons">${(card?.reasons || []).map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` +
    `<table class="ib-trust-checks">${rows.map(([k, x]) => `<tr><td>${esc(k)}</td><td>${esc(x)}</td></tr>`).join("")}</table>` +
    (card?.sri?.network ? `<div class="ib-trust-sri">network ${esc(card.sri.network.slice(0, 22))}…</div>` : "") +
    `<div class="ib-trust-note">${esc(card?.note || "This card cannot prove an agent is honest.")}</div></div>`;
}

export const TRUST_CSS = `
.ib-trust{border-radius:10px;padding:8px 10px;margin:6px 0 8px;font-size:12px;line-height:1.4;border:1px solid}
.ib-trust-green{background:#f0fdf4;border-color:#22c55e}.ib-trust-amber{background:#fffbeb;border-color:#f59e0b}
.ib-trust-red{background:#fef2f2;border-color:#ef4444;color:#7f1d1d}
.ib-trust-head span{color:#6b7280;font-family:ui-monospace,monospace;font-size:11px}
.ib-trust-reasons{margin:4px 0;padding-left:18px}.ib-trust-checks{border-collapse:collapse;margin:4px 0}
.ib-trust-checks td{padding:1px 8px 1px 0}.ib-trust-sri,.ib-trust-note{color:#6b7280;font-size:11px}
.ib-trust-sri{font-family:ui-monospace,monospace}`;

export function injectTrustCss(doc = document) {
  if (doc.getElementById("ib-trust-css")) return;
  const s = doc.createElement("style"); s.id = "ib-trust-css"; s.textContent = TRUST_CSS; doc.head.appendChild(s);
}

/** Runtime hook: info.peerUrl is the peer network's address. When the trust service is down the card is amber. */
export async function trustCheck(info, opts) {
  injectTrustCss();
  try {
    const card = await verifyAgent(info.peerUrl || `https://${info.peerOrigin}`, opts);
    return { verdict: card.verdict, card, html: trustCardHtml(card) };
  } catch (e) {
    const card = { verdict: "amber", origin: info.peerOrigin, reasons: [`The trust check could not run (${e.message}). Decide only if you know this site.`], checks: {} };
    return { verdict: "amber", card, html: trustCardHtml(card) };
  }
}
