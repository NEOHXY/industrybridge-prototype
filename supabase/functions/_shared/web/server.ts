// The web for agents that run on the server: search and page reading with the server's keys.
import type { RouterStore } from "../llm/store.ts";
import { readPage, type Web } from "./page.ts";
import { searchWeb } from "./search.ts";

/** Signs the tickets. Any server secret does: a ticket only says "this site was in a search result". */
export const webSecret = (env: (n: string) => string | undefined) => env("WORKER_SECRET") || env("SUPABASE_SERVICE_ROLE_KEY") || "";

/** What a name points to, where the runtime can look it up (Edge Functions can). */
export async function lookUp(host: string): Promise<string[]> {
  // deno-lint-ignore no-explicit-any
  const D = (globalThis as any).Deno;
  if (!D?.resolveDns) return [];
  const got = await Promise.allSettled([D.resolveDns(host, "A"), D.resolveDns(host, "AAAA")]);
  return got.flatMap((r) => r.status === "fulfilled" ? r.value as string[] : []);
}

export function serverWeb(d: { env: (n: string) => string | undefined; store: RouterStore; agent?: string; fetch?: typeof fetch }): Web {
  const secret = webSecret(d.env);
  return {
    search: (a) => searchWeb(a, { env: d.env, store: d.store, secret, agent: d.agent, fetch: d.fetch }),
    read: (a) => readPage(a, { secret, fetch: d.fetch, resolve: lookUp }),
  };
}
