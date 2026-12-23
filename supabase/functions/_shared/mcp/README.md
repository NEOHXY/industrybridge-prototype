# MCP servers (T1.4, #13, PLAN.md 8.7)

Three read-only MCP servers, each an Edge Function speaking **Streamable HTTP** (POST JSON-RPC, plain JSON replies, no session):

| Server | URL | Tools |
| --- | --- | --- |
| ib-data | `https://iobdfmahakcpimtktvbv.supabase.co/functions/v1/ib-data` | search_programs, get_program, get_profile, find_teammates, list_rooms, get_team, get_submission, search_library |
| ib-match | `…/functions/v1/ib-match` | search_experts (pgvector, keyword fallback), search_partners, get_challenge, list_proposals, get_offers |
| ib-research | `…/functions/v1/ib-research` | search_papers (OpenAlex), search_companies_web (Groq browser search → ILMU → Gemini), read_company_page (only sites a search returned) |

- **Who is calling:** send the publishable key as `apikey` (visitor), or the user's access token as `Authorization: Bearer <jwt>`.
  ib-data / ib-match call the `public.mcp_*` SQL functions with that key, so **RLS decides** what comes back
  (migration `20261212200100_mcp_tools.sql`). Ids can be uuids or codes (P001, T-P005-1, CH001, IB-…).
- **Reads only.** Writes are registered actions (RPCs / the `bridge` function), never MCP.
- `search_experts` embeds the query through `llm().embed` (ib:embed); `confidential: true` keeps it away from models that train on data.
  Contact emails are never returned. `search_companies_web` is logged in `ai_calls` as `ib:search`; public queries only; 16 a day per visitor, 60 for all visitors, repeats come from the cache.
- `read_company_page` needs the `ticket` of a search result and gives the text without email addresses and phone numbers.
- `get_offers` reads the counter-offers on bids until the personal-agent `offers` table (8.7.1, Phase 2) exists.
- Deployed without the gateway JWT check (`supabase/config.toml`). Optional secret: `OPENALEX_API_KEY`.

Try it:

```sh
curl -s https://iobdfmahakcpimtktvbv.supabase.co/functions/v1/ib-data \
  -H "apikey: <publishable key>" -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_programs","arguments":{"query":"AI"}}}'
```

Code: `server.ts` (protocol), `tools.ts` (the tools), `http.ts` (Deno context). Test: `supabase/tests/mcp.test.mjs`.
