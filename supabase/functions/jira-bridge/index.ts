// `jira-bridge` Edge Function: Jira work item → IndustryBridge challenge, and the shortlist page for people who come from Jira.
// See _shared/jira_bridge.ts. verify_jwt = false in config.toml: Jira sends its own token and the page a signed link.
import { admin } from "../_shared/email.ts";
import { linkSecret } from "../_shared/links.ts";
import { handleJiraBridge } from "../_shared/jira_bridge.ts";

Deno.serve((req) => {
  const db = admin();
  return handleJiraBridge(req, {
    rpc: (fn, args) => db.rpc(fn, args),
    secret: linkSecret(),
    siteUrl: async () => {
      const { data } = await db.from("app_settings").select("value").eq("key", "jira_site_url").maybeSingle();
      return String(data?.value ?? "https://moyu0717.github.io/industrybridge-platform/").replace(/\/?$/, "/");
    },
  });
});
