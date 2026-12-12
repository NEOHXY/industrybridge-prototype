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
