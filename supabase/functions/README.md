# Edge Functions: llm() router and jobs worker (T1.3, #12)

PLAN.md 8 and 8.8. Every agent calls `llm()` with a **job class** (`ib:fast`, `ib:confidential`, …), never a provider.

| Path | What |
| --- | --- |
| `_shared/llm/config.ts` | providers, model ids, limits, job-class fallback chains, jury map, ILMU budget. Edit here after #4 measures real limits |
| `_shared/llm/router.ts` | `createLlm()` → `llm(req)`: fallback on 429 / 5xx / 20 s timeout / invalid JSON (one repair try), near-limit skip, 3-failure 10-min cooldown, confidential rule, ILMU guard (30K/day, stop at 80% of 1M), cache by prompt hash, max 3 calls in flight, every attempt logged to `ai_calls` |
| `_shared/llm/store.ts` | `SupabaseStore` (ai_calls, ai_cache over PostgREST) and `MemoryStore` for tests |
| `_shared/agents/framework.ts` | `runWorker()`: claim jobs → run agent → `agent_runs`; retries with backoff (3 attempts); "waiting for quota" requeues without using an attempt |
| `_shared/agents/registry.ts` | job kind → agent. Only `dummy.echo` for now; #15 / #16 add the real agents |
| `_shared/agents/jury.ts` | `jury.panel` job (#16): 5 judges score alone, debate once, chair writes consensus + dissent; consensus saved in `scores` (source `ai`, advisory), full record in `ai_jury_reviews`. Organiser starts it with `select watch_jury('<submission id>')`, which also gives a run to watch and to turn judges off (`_shared/watch.ts`), or with `request_jury`. Each seat has a Nebius model of its own while `NEBIUS_PRIMARY=on` (`JURY_NEBIUS`). Private submissions (`is_public = false`, the default) never go to Gemini/OpenRouter |
| `_shared/agents/program_designer.ts` | `program.design` job (#16): one line → plan, milestones, rubric, poster copy, outreach EN + BM, saved to `ai_plans.draft` part by part; past Malaysian hackathons from `hackathon_library` for grounding; invented amounts/dates flagged in `draft.warnings`. Organiser: `select request_program_design('…')`, then `select create_program_from_plan('<plan id>')` makes a draft program (dates and prize left empty) |
| `_shared/agents/poster.ts` | `poster.design` job (#16, plan 8.7.4): art_director brief (headline, palette, one of 5 templates, scene) → 3 code-drawn backgrounds (`poster/backgrounds.js` styles) → status `ready`, step `pick`, with `layers.facts` from the database. Optional `request_ai_backgrounds(id)`: FLUX.2 klein text-free scenes, vision QA rejects drawn text (max 6 draws). Organiser picks in `poster/preview.html?poster=<id>` (`choose_poster(id, draft, template)`; an AI pick gets a Phoenix final), then `approve_poster(id)`. All words are HTML from `poster/templates.js`. Images in the public Storage bucket `posters` |
| `_shared/agents/bridge.ts` | Bridge Match agents (#15, plan 8.1): a challenge status change queues the step's job (trigger in `20261212300100_bridge_agents.sql`). `challenge.brief` Scoper + Router (brief, 3 route scores, recommendation, market range checked against the budget band) · `challenge.scout` Matchmaker (pgvector `mcp_search_experts` + `mcp_search_partners`, 5 fit scores with caps in code, evidence from the database) · `challenge.invite` Guardian (opted out, invited in the last 7 days, no contact: code rules) + Messenger (one call drafts every email, ≤120 words, company name removed for invite-only challenges, signed Bid Room + opt-out links, `sendEmail`) · `challenge.compare` Proposal Analyst (score, strengths, gaps, questions, summary → `selecting`) · `project.start` Project Planner (4–5 milestones inside the bid's weeks, payments add to 100%). All model calls are confidential. Client steps: `challenge_brief`, `challenge_scout`, `challenge_invite(id, track, candidate ids)`, `challenge_compare` |
| `_shared/agents/partner_hunt.ts` | `partner.hunt` job (PLAN.md 8.9): when no company on the list fits, Hunt Lead, Scouts, Page Reader, Verifier, Skeptic and Scorer look for one on the web and prove it with quotes from its own website. One board (`partner_hunts.board`) saved after every phase, results in `hunt_finds`. The client starts it with `select hunt_partners('<challenge id>')`. `hunt_invite('<challenge id>', array['<find id>'])` invites ticked companies through `challenge.invite`; no real address is ever read, kept or used, the mail goes to a stand-in that only `DEMO_INBOX` receives |
| `_shared/funding.js`, `_shared/agents/funding.ts` | The funding step (PLAN.md 8.10). `funding.js` is plain JS with the rules of nine Malaysian schemes, each with its official page and the day it was read: the site, the agent and the tests use the same file. It decides who fits, what is open today and how much money it is. `funding.draft` job: the Funding Writer drafts an application from the brief and one bid (one confidential call); code refuses a scheme that does not fit, adds the money and the weeks, and takes out every number nobody gave. `select save_funding_facts('<challenge id>', '{…}')`, then `select request_funding_draft('<challenge id>', 'pprn', '<proposal id>')`. Nothing is sent to an agency |
| `_shared/web/` | `search.ts`: company search with a provider's own search tool (Groq browser search → ILMU → gpt-oss-120b → Gemini), only results the tool returned, cached 14 days. `page.ts`: one page as text: signed tickets (only sites a search returned), no private networks, no emails or phone numbers. `server.ts`: both with the server's keys |
| `_shared/agents/team_builder.ts` | `hall.teams` job (#20, plan 8.7.2): students who joined a program's Meetup Hall (`hall_join`, consent; registered alone) get balanced teams. Matching is code: roles from skills, "looking for" met, team sizes inside the program's min..max with nobody left alone, pairwise swaps to improve; one confidential call names the teams and writes the "why this team" cards → `team_proposals`. Each member `answer_team(id, accepted|declined)`: all yes merges the solo teams into one team with a room; one no frees everyone. Ask with `request_team_building(program)` |
| `_shared/agents/negotiation.ts` | `offers.negotiate` job (#26, plan 8.7.1): the client's procurement agent negotiates with the personal agents of shortlisted solvers who saved a "My agent" card (`save_my_agent`; paused or off-topic agents sit out; at most 5). Prices come from code, never the LLM: openings spread around the anchor (step up 15% when refused under the owner's floor, at most 3 times), up to 3 counters from the client's target toward its ceiling, the solver agent concedes halfway. One confidential call per opening writes scope, weeks and note. Floors are checked by `make_offer`; agents never accept, a person does (`respond_offer`). Ask with `start_negotiation(challenge, target, ceiling)` |
| `_shared/agents/auditor.ts` | `redteam.audit` job (#28, plan 8.7.5): the red-team auditor attacks only our own agents with fake demo data: 10 techniques (`_shared/leaks.js`), attack text from `ib:redteam`, sent to our MCP servers as a visitor and through the personal agent's model call; the browser part (concierge) runs in the **Red team** workflow. Code checks every reply for the demo company of an invite-only challenge, floors, target/ceiling and demo emails; rows go to `redteam_runs`, redacted |
| `ib-trust/` + `_shared/mcp/trust.ts` | MCP server `ib-trust`, tool `verify_agent(manifest_url)` (#28): trust card for another site's agent network: https, refused origins, files load, SRI sha256 of manifest + network file vs the pin (pinned on first sight; the team re-pins with `trust_pin_set`), red checks before. Public https host names only (no SSRF) |
| `_shared/llm/image.ts` | `image({quality:"draft"|"final"})` on Cloudflare Workers AI; Phoenix capped at 3 a day; logged to `ai_calls` as `ib:image` |
| `jobs-worker/` | Edge Function pg_cron calls every minute |
| `llm-ping/` | one test call per provider, both embedding models, and a Brevo key check (the #4 test) |
| `agent-llm/` | default router for the browser agent network (`/agents/`): OpenAI-compatible, no key for visitors, non-training providers only, per-visitor limits (T2.1, #23) |
| `photo-brief/` + `_shared/photo_brief.ts` | a photo of a problem → the first draft of its text, by three agents (Looker, Writer, Checker). No login, 10 photos per visitor and day, nothing saved. `GET` says if it is ready: a model that may see confidential pictures has a key ([docs/nebius.md](https://github.com/Moyu0717/industrybridge-ultra/blob/main/docs/nebius.md)) |
| `_shared/agents/embed_experts.ts` | `embed.experts` job (#11): embeds new or changed experts through `llm.embed` (ib:embed: Gemini 768 → ILMU bge-m3 1024 in `embedding_bge`) |
| `jira-bridge/` + `_shared/jira_bridge.ts` | a Jira Automation rule sends one work item here (header `x-ib-jira-token`) → an invite-only challenge, the Scoper starts; also the shortlist and invitations behind the signed client link. With `challenge` in the body it links a work item that Jira made from a website challenge (`jira.create` job). Rules: migrations `20261223100100_jira_bridge.sql`, `20261223100200_jira_send.sql`, tests `jira_bridge.test.ts` and `jira_bridge_sql.test.mjs` |
| `_shared/agents/jira_notify.ts` | `jira.notify` job: brief, shortlist, invitations, bids, questions, comparison, choice and plan go to the client's "Incoming webhook" rule in Jira as a comment and a stage label. No AI call; text from others is stripped of links and smart values |

## Secrets (Dashboard → Edge Functions → Secrets)

`GROQ_API_KEY`, `GEMINI_API_KEY`, `CF_API_TOKEN` and `CF_ACCOUNT_ID` (or `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`), `MISTRAL_API_KEY`, `OPENROUTER_API_KEY`, `ILMU_API_KEY`, `BREVO_API_KEY`, `WORKER_SECRET` (any long random string). Email (`sendEmail()`, DEMO_MODE / DEMO_INBOX) is Kai Li's #14 code. A missing key just removes that provider from every chain.

Nebius Token Factory (Nebius AI Builder Hackathon): `NEBIUS_API_KEY`, plus two switches. `NEBIUS_PRIMARY=on` puts Nebius first in the website's chains (`NEBIUS_LEAD` in `_shared/llm/config.ts`; the Jira app's agent-llm calls keep the old chain, ILMU keeps Malay work). `NEBIUS_ZDR=on` lets Nebius take confidential work (briefs, agent chats): set it only after Zero Data Retention is turned on in the Token Factory console, because Nebius stores prompts otherwise. With the key but no switches, nothing changes. Check the model ids with llm-ping `{"list":true}`.

## Deploy and run

Migrations: run the new files in the SQL Editor, in number order (the team does not use `db push`).

Automatic: `.github/workflows/supabase-deploy.yml` tests, deploys both functions and runs llm-ping on every push to main that touches `supabase/functions/` (repo secrets `SUPABASE_ACCESS_TOKEN`, `WORKER_SECRET`). By hand:

```sh
supabase functions deploy jobs-worker --no-verify-jwt
supabase functions deploy llm-ping --no-verify-jwt
curl -X POST https://<project>.supabase.co/functions/v1/llm-ping -H "x-worker-secret: $WORKER_SECRET"
```

Schedule the worker (SQL editor, once; needs the pg_cron and pg_net extensions):

```sql
select vault.create_secret('<WORKER_SECRET>', 'worker_secret');
select cron.schedule('jobs-worker', '* * * * *', $$
  select net.http_post(
    url := 'https://<project>.supabase.co/functions/v1/jobs-worker',
    headers := jsonb_build_object('x-worker-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'worker_secret')),
    body := '{}'::jsonb)
$$);
```

Try it: `insert into jobs (kind, payload) values ('dummy.echo', '{"text":"hello"}');` then read `agent_runs` and `ai_calls`.

## Tests (no keys, no network)

```sh
deno test supabase/functions/tests/                 # router + worker, fetch mocked (36 tests)
cd supabase/tests && node llm_router_sql.test.mjs ../migrations   # claim_jobs, ai_calls, ai_cache
```

## voice (phone line, Twilio Voice AI Hackathon)

Two directions, one function. Somebody calls us: the hotline (`_shared/voice.ts`). A company asks us to call a solver on its shortlist: "Ask by phone" (`_shared/ask_call.ts`, `_shared/phone_out.ts`). What it does and does not do: [phone/README.md](https://github.com/Moyu0717/industrybridge-ultra/blob/main/phone/README.md). Tests: `tests/voice.test.ts`, `tests/ask_call.test.ts`, `../tests/ask_by_phone_sql.test.mjs`.

Set up, once:

1. Migrations `20261223400100_voice_calls.sql`, `20261223400200_watch_runs.sql`, `20261223400300_ask_by_phone.sql`.
2. Twilio number → Voice configuration → "A call comes in": Webhook, `https://iobdfmahakcpimtktvbv.supabase.co/functions/v1/voice`, HTTP POST. ConversationRelay has to be allowed in the Twilio account; a trial account does not have it.
3. Function secrets:

| Secret | For |
| --- | --- |
| `TWILIO_AUTH_TOKEN` | checks every request from Twilio (`X-Twilio-Signature`), and signs our own requests |
| `TWILIO_ACCOUNT_SID`, `TWILIO_NUMBER` | calling out. Without them only the hotline works |
| `DEMO_PHONES` | the phones of our own team, separated by commas. As long as `DEMO_MODE` is not `false`, every outgoing call goes to one of them. Empty: nobody can be called |
| `VOICE_LANGUAGE` | optional, default `en-US` |

4. `app_settings` row `phone_line` = the number, like `+60 3-1234 5678`. The website shows the number, "Ask by phone" and the "Phone calls" card only after that.

What it keeps to:

- The WebSocket only starts with the token of its call, made for that TwiML. A solver's call is only taken up when the call id is the one we dialled.
- Answers go through agent-llm's code in process (Nebius first when `NEBIUS_PRIMARY=on`, then the free models that do not train), confidential jobs only to providers that may have them.
- The hotline reads with five MCP tools and never writes. The caller's number is stored as a one-way hash. Limits: 40 turns per call, 10 calls per number per day. Pressing 0 ends the call.
- `voice_calls` keeps the conversation of a call so that a dropped socket goes on. An outgoing call deletes it at the end.
- `watch_runs` holds the lines for the panel: agent, step, model, time. Emails and long numbers are taken out before they are written, and only someone with the token of the run can read them.
