// Reading a company's own website (PLAN.md 8.9, "Page Reader"). Code only, no model.
// - opens only https addresses with a ticket: a signature that this server gave out with a search result
// - never a private network, also not after a redirect; at most 400 KB, 9 seconds
// - gives back plain text without email addresses and phone numbers: nobody on these pages is ever contacted

export class WebError extends Error {}

/** What the partner hunt may do on the web. On the server these are the functions below, in the trial the ib-research tools. */
export interface WebHit { title: string; url: string; site: string; ticket: string; text?: string }
export interface FoundCompany { name: string; website: string; state?: string; what?: string }
export interface WebSearchResult { provider: string; model: string; cached?: boolean; companies: FoundCompany[]; results: WebHit[] }
export interface PageText { url: string; site: string; title: string; text: string }
export interface Web {
  search(a: { query: string; state?: string; limit?: number }): Promise<WebSearchResult>;
  read(a: { url: string; ticket: string }): Promise<PageText>;
}

const MAX_BYTES = 400_000, MAX_TEXT = 12_000, TIMEOUT_MS = 9_000;

/** "https://www.Example.com.my/a" -> "example.com.my"; null when it is not a public https address. */
export function siteOf(url: string): string | null {
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(url) ? url : "https://" + url); } catch { return null; }
  const h = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || (u.port && !["80", "443"].includes(u.port))) return null;
  if (!isPublicHost(h)) return null;
  return h.replace(/^www\./, "");
}

const DIRECTORIES = /(^|\.)(linkedin|facebook|instagram|youtube|tiktok|twitter|x|wikipedia|google|bing|alibaba|aliexpress|made-in-china|globalsources|indiamart|tradeindia|exporthub|ec21|kompass|dnb|zoominfo|crunchbase|bloomberg|reuters|marketscreener|exa|yellowpages|businesslist|newpages|exabytes|jobstreet|hiredly|indeed|glassdoor|ricebowl|maukerja|shopee|lazada|carousell|mudah|lelong|amazon|ebay|medium|blogspot|slideshare|scribd|issuu|interzoo|thomasnet|europages|sourceready|cphi-online|packaging-labelling|pharmaceutical-tech|potatopro|thestar|nst|theedgemalaysia|theedgemarkets|bernama)\.[a-z.]{2,8}$/;
/** Lists, shops, news, public offices: they speak about companies, they are none. */
export const isDirectory = (site: string) => DIRECTORIES.test(site) || /directory|yellowpage|(^|\.)gov\.my$|(^|\.)edu(\.my)?$/.test(site);

/** A name on the public internet: no addresses in numbers, no local names. */
export function isPublicHost(h: string): boolean {
  if (h.length > 253 || !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(h)) return false;   // needs a dot and a real ending: 10.0.0.1, [::1] and localhost fail
  return !/(^|\.)(localhost|local|internal|intranet|lan|home|corp|test|invalid|example|onion|arpa|nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me)$/.test(h);
}

/** Whether an address that a name points to is outside our own networks. */
export function isPublicIp(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/i, "").match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19)));
  }
  return /^[23][0-9a-f]{3}:/i.test(ip);   // global IPv6 only
}

/** Email addresses and phone numbers go before anybody, model or person, sees the text. */
export function scrub(text: string): string {
  return text
    .replace(/[\w.+-]+\s*(?:@|\(at\)|\[at\])\s*[\w-]+(?:\s*(?:\.|\(dot\)|\[dot\])\s*[\w-]+)+/gi, "[email removed]")
    .replace(/(?:\+|\b00)?6?0?\d{1,2}[-\s.]?\d{3,4}[-\s.]?\d{4}\b(?!\s*(?:mm|µm|um|kg|units|pcs))/g, (m) => m.replace(/\D/g, "").length >= 9 ? "[phone removed]" : m)
    .replace(/\+\d[\d\s().-]{7,}\d/g, "[phone removed]")
    .replace(/\b1[38]00[-\s.]?\d{2}[-\s.]?\d{4}\b/g, "[phone removed]");
}

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "–", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", hellip: "…", bull: "•", middot: "·", raquo: "»", laquo: "«" };
const decode = (s: string) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] !== "#") return ENTITY[e.toLowerCase()] ?? m;
  const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return n > 31 && n < 0x10ffff ? String.fromCodePoint(n) : " ";
});

/** HTML to readable lines: title and description first, then the text a visitor sees. */
export function htmlToText(html: string): { title: string; text: string } {
  const attr = (re: RegExp) => decode((html.match(re)?.[1] ?? "").replace(/\s+/g, " ").trim());
  const title = attr(/<title[^>]*>([\s\S]*?)<\/title>/i).slice(0, 200);
  const about = attr(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) || attr(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i);
  const body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe|title|head)\b[\s\S]*?<\/\1\s*>/gi, " ")
    // text a visitor cannot see is where orders to an AI are usually hidden
    .replace(/<([a-z0-9]+)\b[^>]*(?:\shidden\b|aria-hidden=["']true["']|style=["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0))[^>]*>[^<]*<\/\1\s*>/gi, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/td|\/article|\/header|\/footer)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const seen = new Set<string>();
  const lines = decode(body).split("\n").map((l) => l.replace(/[ \t\r\f\v\u00a0]+/g, " ").trim()).filter((l) => l.length > 1 && !seen.has(l) && !!seen.add(l));
  return { title, text: [title, about, ...lines].filter(Boolean).join("\n") };
}

/* ---- tickets: only pages that a search of ours returned can be opened ---- */
async function sign(secret: string, what: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const d = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode("ib-web:" + what));
  return [...new Uint8Array(d)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}
const DAY = 86_400_000;
/** Good for every page of this site, today and tomorrow. */
export async function ticketFor(secret: string, site: string, t = Date.now()): Promise<string> {
  const day = Math.floor(t / DAY);
  return `${day}.${await sign(secret, `${day}:${site}`)}`;
}
export async function ticketOk(secret: string, site: string, ticket: string, t = Date.now()): Promise<boolean> {
  const day = Number(String(ticket).split(".")[0]), today = Math.floor(t / DAY);
  if (!Number.isInteger(day) || day > today || day < today - 1) return false;
  const want = await sign(secret, `${day}:${site}`), got = String(ticket).split(".")[1] ?? "";
  let diff = want.length ^ got.length;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ (got.charCodeAt(i) || 0);
  return diff === 0;
}

export interface ReadDeps { secret: string; fetch?: typeof fetch; now?: () => number; resolve?: (host: string) => Promise<string[]> }

/** One page as text. Every hop of a redirect is checked like the first address and must stay on the same site. */
export async function readPage(a: { url: string; ticket: string }, deps: ReadDeps): Promise<PageText> {
  const f = deps.fetch ?? fetch, site = siteOf(a.url);
  if (!site) throw new WebError("Only public https addresses can be opened.");
  if (!await ticketOk(deps.secret, site, a.ticket, (deps.now ?? Date.now)())) throw new WebError("Only pages from a search result can be opened.");
  let url = new URL(a.url.replace(/^http:/i, "https:"));
  const ctl = AbortSignal.timeout(TIMEOUT_MS);
  for (let hop = 0; hop < 4; hop++) {
    if (siteOf(url.href) !== site) throw new WebError("The page leads to another site.");
    const ips = deps.resolve ? await deps.resolve(url.hostname).catch(() => []) : [];
    if (ips.some((ip) => !isPublicIp(ip))) throw new WebError("Only public https addresses can be opened.");
    let res: Response;
    try {
      res = await f(url.href, { redirect: "manual", signal: ctl, headers: { "user-agent": "Mozilla/5.0 (compatible; CompanyPageReader/1.0)", accept: "text/html,application/xhtml+xml", "accept-language": "en,ms;q=0.8" } });
    } catch (e) { throw new WebError((e as Error).name === "TimeoutError" ? "The site took too long to answer." : "The site could not be reached."); }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel().catch(() => {});
      url = new URL(res.headers.get("location")!, url);
      if (url.protocol === "http:") url.protocol = "https:";
      continue;
    }
    if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new WebError(`The site answered with ${res.status}.`); }
    if (!/html|text\/plain/i.test(res.headers.get("content-type") ?? "text/html")) { await res.body?.cancel().catch(() => {}); throw new WebError("The address is not a web page."); }
    const { title, text } = htmlToText(await firstBytes(res, MAX_BYTES));
    return { url: url.href, site, title: scrub(title), text: scrub(text).slice(0, MAX_TEXT) };
  }
  throw new WebError("The page sends visitors in a circle.");
}

async function firstBytes(res: Response, max: number): Promise<string> {
  if (!res.body) return await res.text();
  const reader = res.body.getReader(), parts: Uint8Array[] = [];
  let n = 0;
  while (n < max) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); n += value.length;
  }
  await reader.cancel().catch(() => {});
  const all = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return new TextDecoder().decode(all.subarray(0, max));
}
