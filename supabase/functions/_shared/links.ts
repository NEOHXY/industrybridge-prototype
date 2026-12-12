// IndustryBridge · signed Bid Room links (T2.2, M8). Solvers and clients open the Bid Room without logging in;
// the link carries an HMAC of the id, so it cannot be guessed or changed to someone else's id.
//
//   solver: <site>challenge.html?inv=<candidate id>&k=<sig("solver:" + candidate id)>
//   client: <site>challenge.html?ch=<challenge id>&ck=<sig("client:" + challenge id)>
//
// The key is the LINK_SECRET secret; if it is not set, a key derived from the service role key is used
// (also server-only). Changing the key invalidates every link already sent.
// The Messenger agent (T1.6) builds invite links with solverUrl().

export type LinkKind = 'solver' | 'client';

const enc = new TextEncoder();

async function hmac(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const raw = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
  let b64 = '';
  for (const b of raw) b64 += String.fromCharCode(b);
  return btoa(b64).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, 32);
}

export function sign(secret: string, kind: LinkKind, id: string): Promise<string> {
  if (!secret) throw new Error('link secret missing');
  return hmac(secret, `${kind}:${id}`);
}

export async function verify(secret: string, kind: LinkKind, id: string, sig: string | null | undefined): Promise<boolean> {
  if (!secret || !id || !sig) return false;
  const want = await sign(secret, kind, id);
  if (want.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);   // constant time
  return diff === 0;
}

export async function solverUrl(secret: string, site: string, candidateId: string): Promise<string> {
  return `${site}challenge.html?inv=${encodeURIComponent(candidateId)}&k=${await sign(secret, 'solver', candidateId)}`;
}

export async function clientUrl(secret: string, site: string, challengeId: string): Promise<string> {
  return `${site}challenge.html?ch=${encodeURIComponent(challengeId)}&ck=${await sign(secret, 'client', challengeId)}`;
}

/** Server only: LINK_SECRET, or a key derived from the service role key. */
export function linkSecret(): string {
  // deno-lint-ignore no-explicit-any
  const env = (globalThis as any).Deno?.env;
  const s = env?.get('LINK_SECRET');
  if (s) return s;
  const sr = env?.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!sr) throw new Error('LINK_SECRET is not set');
  return 'ib-links:' + sr;
}
