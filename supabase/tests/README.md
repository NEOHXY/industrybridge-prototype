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
