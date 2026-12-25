// photo-brief (Nebius AI Builder Hackathon, N1): a photo of a problem -> the first draft of the problem text.
// Logic: _shared/photo_brief.ts. No login: the trial uses it too. The photo is never saved.
import { createLlm } from "../_shared/llm/router.ts";
import { SupabaseStore } from "../_shared/llm/store.ts";
import { handlePhoto } from "../_shared/photo_brief.ts";

const env = (n: string) => Deno.env.get(n);
const url = env("SUPABASE_URL")!, service = env("SUPABASE_SERVICE_ROLE_KEY")!;
/** The log says which model answered and how fast. The words of an answer that was no valid JSON would say what is in the photo. */
class QuietStore extends SupabaseStore {
  override logCall(row: Parameters<SupabaseStore["logCall"]>[0]) { return super.logCall({ ...row, error: row.error?.replace(/ \| got:.*$/s, "") ?? null }); }
}

async function count(label: string, sinceIso: string, prefix: boolean): Promise<number> {
  const who = prefix ? `agent=like.${encodeURIComponent(label + "*")}` : `agent=eq.${encodeURIComponent(label)}`;
  const res = await fetch(`${url}/rest/v1/ai_calls?select=id&${who}&created_at=gte.${encodeURIComponent(sinceIso)}`, {
    method: "HEAD", headers: { apikey: service, authorization: `Bearer ${service}`, prefer: "count=exact" },
  });
  return Number(res.headers.get("content-range")?.split("/")[1] ?? 0);
}

Deno.serve((req) => handlePhoto(req, { env, llm: createLlm({ store: new QuietStore(url, service), env }), count }));
