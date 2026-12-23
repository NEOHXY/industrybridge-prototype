# Demo seed loader (T1.2)

`build-seed.mjs` turns the T0.8 demo content in `seed/*.json` into `seed.sql`.

```sh
node supabase/seed/build-seed.mjs     # rewrites supabase/seed/seed.sql
```

Then run `seed.sql` as the database owner: paste it into the Supabase SQL Editor, or `psql -f`.
No secret key is needed.

- **Same result every run.** Row ids come from the readable codes (S01, P001, CH001…), and every insert is an upsert.
  Receipt codes are kept from the first run.
- **What it loads:** 15 fictional people (auth users without passwords, `.test` emails), 6 programs with
  modules, teams, submissions, room R001, hall records and mentor slots; the 12 students sign up for P001
  through `register_solo`; CH001 and its company; 102 experts with papers (94 real, 8 fictional); 24 partners (22 real, 2 fictional); 13 past hackathons, sponsors, topics.
- **Only the experts and companies:** `solvers/*.sql` add or refresh those rows in a database that is already in use, and touch
  nothing else. Run them with the "Supabase setup" workflow: `../seed/solvers/01.sql,../seed/solvers/02.sql,…`.
- **Embeddings:** the seed queues one `embed.experts` job (never two at once); celine's jobs worker (T1.3, #38)
  embeds the experts through `llm.embed()` and only re-embeds experts whose text changed.
- **Not loaded yet:** `_staged_proposals` (bids go in when CH001 reaches `receiving`).
- **Value mapping** (seed → schema): `published` → `approved`; `Hybrid (Melaka + online)` → `hybrid` + `venue = Melaka`;
  team roles like `Lead / data` → `role = leader`, kept in `position`; alert `daily`/`weekly` → `alert_frequency`;
  library `type` → `kind`; slot `on site` → `in_person`; expert emails → `expert_contacts`.

Test: `supabase/tests/seed.test.mjs` (loads it twice into a fresh database and checks each act of the demo story).
