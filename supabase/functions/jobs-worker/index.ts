// jobs-worker: called every minute by pg_cron (see supabase/functions/README.md).
// Claims due jobs and runs their agents. Service-role only.
import { createLlm } from "../_shared/llm/router.ts";
import { SupabaseStore } from "../_shared/llm/store.ts";
import { runWorker, SupabaseJobsStore } from "../_shared/agents/framework.ts";
import { AGENTS } from "../_shared/agents/registry.ts";
import { restDb, restStorage } from "../_shared/db.ts";
import { createImage } from "../_shared/llm/image.ts";
import { admin, sendEmail } from "../_shared/email.ts";
import { serverWeb } from "../_shared/web/server.ts";

Deno.serve(async (req) => {
  const url = Deno.env.get("SUPABASE_URL")!;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const secret = Deno.env.get("WORKER_SECRET");
  if (!secret || req.headers.get("x-worker-secret") !== secret) {
    return new Response("forbidden", { status: 403 });
  }
  const store = new SupabaseStore(url, key);
  const env = (n: string) => Deno.env.get(n);
  const llm = createLlm({ store, env });
  const db = restDb(url, key);
  const image = createImage({ store, env });
  const results = await runWorker({ jobs: new SupabaseJobsStore(url, key), llm, agents: AGENTS, db, image, storage: restStorage(url, key),
    mail: (e) => sendEmail(e, admin()), web: serverWeb({ env, store, agent: "scout" }) });
  return Response.json({ ran: results.length, results });
});
