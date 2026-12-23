# Migration test (T0.3)

Runs every file in `supabase/migrations/` twice on an empty in-memory Postgres (PGlite, no Docker needed),
then checks the schema rules: one team per student per program, the `exclusive` rule, sign-up trigger,
receipt codes, score totals, RLS on every table.

```sh
cd supabase/tests
npm i --no-save @electric-sql/pglite@0.2.17
node migrations.test.mjs ../migrations
```

It prints PASS/FAIL per check and exits with 1 if anything fails.

# RLS test (T1.1)

Acts as each role the way the Supabase API does (anon, student, mentor, client, expert, partner, admin)
and checks what each one can read and write.

```sh
node rls.test.mjs ../migrations
```

# Seed test (T1.2)

Builds `supabase/seed/seed.sql`, loads it twice into a fresh database (the second run must change nothing),
then checks each act of the demo story in `seed/README.md`.

```sh
node seed.test.mjs
```

# Bid Room API test (T2.2)

Fresh database + demo seed, CH001 opened for bids with DX01, DX02, DP01, DP02, then every `bridge_*` function
is called the way the `bridge` Edge Function calls it: view, respond, bid, revise, sealed-bid check, question
and answer, counter / accept / revise / withdraw, live view without prices, select the winner, opt-out and undo,
deadline. `links.test.mjs` checks the signed links.

```sh
node bridge.test.mjs
node links.test.mjs
```

# MCP test (T1.4, #13)

An MCP client (JSON-RPC over the same handler the Edge Functions use) runs `initialize`, `tools/list` and
`tools/call` on ib-data, ib-match and ib-research against a fresh database + demo seed. Each call runs as the
caller's role (visitor, student, client, solver), so RLS decides the answer: drafts, other teams' submissions,
sealed bids, hidden experts and contact emails never leak. OpenAlex and Gemini are stubbed.

```sh
node mcp.test.mjs ../migrations
```

# Offers test (T2.4, #26: offers table + make_offer floor check)

Three expert agents (service role) offer on CH001 for team members who claimed DX01-DX03; the client's
procurement agent counters up to 3 rounds. Checks: an offer or counter under the owner's floor is refused with
`below_floor` and the number never comes back; only the owner reads their floor; the client never sees a solver's
refused offer; agents cannot accept, only a logged-in person on the other side can; no offers after an accept or
once the challenge is closed.

```sh
node offers.test.mjs
```

# Personal agents test (T2.4, #26: "My agent" card, public card, procurement limits)

`save_my_agent` (opt-in card, unique handle), `public_agent(handle)` readable by anyone with no email and no floor,
`start_negotiation(challenge, target, ceiling)` only for the client and only while the challenge is open for offers,
one queued `offers.negotiate` job per challenge, and the target/ceiling readable only by the client.
The agents themselves are tested in `functions/tests/negotiation.test.ts`.

```sh
node personal_agents_sql.test.mjs
```

# Trust card + red team test (T2.6, #28)

`agent_pins` (pinned on first sight, never re-pinned by a check; the team re-pins with `trust_pin_set`), `trust_checks`
log and red count, `redteam_runs`, and `redteam_secrets()` (the fake demo secrets the auditor looks for). Visitors and
logged-in users can read none of it or call none of it; only the service role (ib-trust, the jobs worker) can.
verify_agent itself and the auditor are tested in `functions/tests/trust.test.ts` and `functions/tests/auditor.test.ts`.

```sh
node trust_redteam_sql.test.mjs
```

# Funding test (PLAN.md 8.10)

The company's answers and the drafts: only the company reads them, wrong answers are refused, one draft at a time, six a day
for a problem and 30 for everybody, only bids of the own problem, one comment for a linked Jira work item. The page and the
database must accept the same answers. The rules of the schemes are tested in `supabase/functions/tests/funding.test.ts`.

```sh
node funding_sql.test.mjs
```

# Partner hunt tests (PLAN.md 8.9)

Who may start a hunt, read it and invite from it, the daily limits, and that a company found on the web can have no address
except its stand-in under `.test`.

```sh
node partner_hunt_sql.test.mjs
node hunt_contact_sql.test.mjs
```
