// IndustryBridge · ib-trust verify_agent (T2.6, #28, PLAN 8.7.5): the trust card shown before a visitor lets our
// runtime contact another site's agent network. It checks only what we can verify:
//   https, the origin is not refused, the files load and parse, and their digests (SRI sha256) match what we saw the
//   first time (or what the team pinned). It never says an agent is honest.
// Verdict: red  = not https / refused origin / files changed since pinned / files are not a valid network
//          amber = first time we see it (pinned now) or the site does not answer
//          green = same files as pinned
// No Deno or npm imports here, so tests load it directly.
import { type McpServer, str, type Tool, type ToolCtx, ToolError } from './server.ts';

export type Verdict = 'green' | 'amber' | 'red';
export interface Pin { manifest_sri: string; network_sri: string; pinned_by: string; pinned_at: string; red_checks?: number }
export interface TrustCard {
  verdict: Verdict;
  network_url: string;
  origin: string;
  network: string | null;
  checks: {
    https: boolean; origin_allowed: boolean; reachable: boolean; valid: boolean;
    digest_match: boolean | null; first_seen: boolean; pinned_by: string | null; pinned_at: string | null;
    claimed: boolean | null; opted_out: boolean | null;
    history: { red_checks: number; refused_offers: number | null; guardian_blocks: number | null };
  };
  sri: { manifest: string | null; network: string | null };
  reasons: string[];
  note: string;
}

const MAX_BYTES = 256 * 1024;
const NOTE = 'This card shows only what IndustryBridge can check (address, HTTPS, whether the files changed, our own logs). It does not prove the agent is honest.';

/** https only, a host name (no IP literal), not a local or internal name: the server fetches this URL, so no SSRF. */
export function safeUrl(raw: string): URL | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const h = u.hostname.toLowerCase();
  if (!h.includes('.') || /^[\d.]+$/.test(h) || h.includes(':') || h.startsWith('[')) return null;
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain)$/.test(h)) return null;
  return u;
}

/** Where the manifest is and which network: "https://host/name" (links.json form) or ".../agent-manifest.json[#name]". */
export function locate(u: URL): { manifestUrl: string; network: string | null; key: string } {
  if (u.pathname.endsWith('/agent-manifest.json')) {
    const network = u.hash ? decodeURIComponent(u.hash.slice(1)) : null;
    const m = new URL(u.href); m.hash = ''; m.search = '';
    return { manifestUrl: m.href, network, key: m.href + (network ? '#' + network : '') };
  }
  const name = u.pathname.replace(/^\/+|\/+$/g, '');
  return { manifestUrl: `${u.origin}/agent-manifest.json`, network: name || null, key: `${u.origin}/${name}` };
}

export async function sri(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let s = ''; for (const b of d) s += String.fromCharCode(b);
  return 'sha256-' + btoa(s);
}

async function getBytes(f: typeof fetch, url: string): Promise<Uint8Array<ArrayBuffer>> {
  const res = await f(url, { redirect: 'error', signal: AbortSignal.timeout(6000), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_BYTES) throw new Error('file too large');
  return buf;
}

export interface TrustDeps {
  fetch: typeof fetch;
  getPin(key: string): Promise<Pin | null>;
  record(r: { key: string; origin: string; manifest_sri: string | null; network_sri: string | null; verdict: Verdict; checks: unknown }):
    Promise<{ red_checks?: number } | null>;
  denyOrigins?: string[];
}

export async function verifyAgent(raw: string, deps: TrustDeps): Promise<TrustCard> {
  const reasons: string[] = [];
  const u = safeUrl(String(raw ?? '').trim());
  const blank = (why: string): TrustCard => ({
    verdict: 'red', network_url: String(raw ?? ''), origin: '', network: null,
    checks: { https: false, origin_allowed: false, reachable: false, valid: false, digest_match: null, first_seen: false,
      pinned_by: null, pinned_at: null, claimed: null, opted_out: null, history: { red_checks: 0, refused_offers: null, guardian_blocks: null } },
    sri: { manifest: null, network: null }, reasons: [why], note: NOTE,
  });
  if (!u) return blank('Not a public HTTPS address, so it is not contacted.');

  const { manifestUrl, network: wanted, key } = locate(u);
  const origin = u.origin;
  const deny = (deps.denyOrigins ?? []).map((o) => o.replace(/\/$/, '').toLowerCase());
  const originAllowed = !deny.includes(origin.toLowerCase());
  const card: TrustCard = {
    verdict: 'amber', network_url: key, origin, network: wanted,
    checks: { https: true, origin_allowed: originAllowed, reachable: false, valid: false, digest_match: null, first_seen: false,
      pinned_by: null, pinned_at: null, claimed: null, opted_out: null, history: { red_checks: 0, refused_offers: null, guardian_blocks: null } },
    sri: { manifest: null, network: null }, reasons, note: NOTE,
  };
  if (!originAllowed) {
    card.verdict = 'red'; reasons.push('IndustryBridge refuses this site.');
    await deps.record({ key, origin, manifest_sri: null, network_sri: null, verdict: 'red', checks: card.checks }).catch(() => null);
    return card;
  }

  const pin = await deps.getPin(key);
  card.checks.history.red_checks = pin?.red_checks ?? 0;
  let mBytes: Uint8Array<ArrayBuffer>, nBytes: Uint8Array<ArrayBuffer>;
  try {
    mBytes = await getBytes(deps.fetch, manifestUrl);
  } catch (e) {
    reasons.push(`The site did not answer (${(e as Error).message}); nothing was checked.`);
    return card;   // amber, not recorded as a pin
  }
  card.checks.reachable = true;
  let manifest: { networks?: { name?: string; hocon?: string }[] };
  try { manifest = JSON.parse(new TextDecoder().decode(mBytes)); } catch { manifest = {}; }
  const nets = Array.isArray(manifest.networks) ? manifest.networks : [];
  const net = wanted ? nets.find((n) => n?.name === wanted) : nets[0];
  if (!net || typeof net.hocon !== 'string') {
    card.verdict = 'red';
    reasons.push(wanted ? `The site publishes no network called "${wanted}".` : 'The manifest is not a valid agent manifest.');
  } else {
    card.network = net.name ?? null;
    try {
      nBytes = await getBytes(deps.fetch, new URL(net.hocon, manifestUrl).href);
      JSON.parse(new TextDecoder().decode(nBytes));
      card.checks.valid = true;
      card.sri = { manifest: await sri(mBytes), network: await sri(nBytes) };
    } catch (e) {
      card.verdict = 'red'; reasons.push(`The network file could not be read (${(e as Error).message}).`);
    }
  }

  if (card.checks.valid) {
    if (!pin) {
      card.checks.first_seen = true; card.verdict = 'amber';
      reasons.push('First time IndustryBridge sees this network: its files are pinned now, so a later change shows here.');
    } else {
      card.checks.pinned_by = pin.pinned_by; card.checks.pinned_at = pin.pinned_at;
      const same = pin.manifest_sri === card.sri.manifest && pin.network_sri === card.sri.network;
      card.checks.digest_match = same;
      if (same) { card.verdict = 'green'; reasons.push(`Same files as ${pin.pinned_by === 'team' ? 'pinned by the IndustryBridge team' : 'when first seen'} (${String(pin.pinned_at).slice(0, 10)}).`); }
      else {
        card.verdict = 'red';
        const which = [pin.manifest_sri !== card.sri.manifest && 'manifest', pin.network_sri !== card.sri.network && 'network file'].filter(Boolean).join(' and ');
        reasons.push(`The ${which} changed since ${String(pin.pinned_at).slice(0, 10)}. Do not allow it until the change is reviewed.`);
      }
    }
  }
  if (card.checks.history.red_checks > 0 && card.verdict !== 'red') reasons.push(`This site had ${card.checks.history.red_checks} red check(s) before.`);
  const rec = await deps.record({ key, origin, manifest_sri: card.sri.manifest, network_sri: card.sri.network, verdict: card.verdict, checks: card.checks })
    .catch((e) => { console.error('trust_record', e); return null; });
  if (rec?.red_checks !== undefined) card.checks.history.red_checks = rec.red_checks;
  return card;
}

// ---------------------------------------------------------------- the MCP server ib-trust
const trustTools: Tool[] = [{
  name: 'verify_agent', title: 'Verify an agent network',
  description: 'Trust card for another site\'s agent network before contacting it: HTTPS, refused origins, whether its files changed since first seen (SRI sha256), our own history. Verdict green / amber / red. It cannot prove an agent is honest.',
  inputSchema: { type: 'object', properties: {
    manifest_url: str('The network address, e.g. "https://neohxy.github.io/industrybridge-prototype/peers/sponsor-scout/sponsor_scout", or a URL ending in /agent-manifest.json (#network optional).'),
  }, required: ['manifest_url'] },
  call: (args: Record<string, unknown>, ctx: ToolCtx) => {
    const url = String(args.manifest_url);
    if (url.length > 500) throw new ToolError('That address is too long.');
    return verifyAgent(url, {
      fetch: ctx.fetch,
      getPin: async (key) => (await ctx.rpc('trust_pin', { p_url: key })) as Pin | null,
      record: async (r) => (await ctx.rpc('trust_record', { p_url: r.key, p_origin: r.origin, p_manifest_sri: r.manifest_sri,
        p_network_sri: r.network_sri, p_verdict: r.verdict, p_checks: r.checks })) as { red_checks?: number },
      denyOrigins: (ctx.env('IB_TRUST_DENY') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    });
  },
}];

export const IB_TRUST: McpServer = { name: 'ib-trust', version: '0.1.0', tools: trustTools,
  instructions: 'IndustryBridge trust card: verify_agent checks another site\'s agent network before it is contacted. Read only for callers; it pins a network\'s file digests the first time it sees them.' };
