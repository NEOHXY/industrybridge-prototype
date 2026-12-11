// jobs-worker: called every minute by pg_cron (see supabase/functions/README.md).
// Claims due jobs and runs their agents. Service-role only.
import { createLlm } from "../_shared/llm/router.ts";
import { SupabaseStore } from "../_shared/llm/store.ts";
import { runWorker, SupabaseJobsStore } from "../_shared/agents/framework.ts";
import { AGENTS } from "../_shared/agents/registry.ts";
import { restDb } from "../_shared/db.ts";
import { createSendEmail } from "../_shared/email/send.ts";

Deno.serve(async (req) => {
  const url = Deno.env.get("SUPABASE_URL")!;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const secret = Deno.env.get("WORKER_SECRET");
  if (!secret || req.headers.get("x-worker-secret") !== secret) {
    return new Response("forbidden", { status: 403 });
  }
  const llm = createLlm({ store: new SupabaseStore(url, key), env: (n) => Deno.env.get(n) });
  const db = restDb(url, key);
  const sendEmail = createSendEmail({ db, env: (n) => Deno.env.get(n) });
  const results = await runWorker({ jobs: new SupabaseJobsStore(url, key), llm, agents: AGENTS, db, sendEmail });
  return Response.json({ ran: results.length, results });
});
