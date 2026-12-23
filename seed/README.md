# Demo story and seed content (T0.8)

This folder is the demo data for the rebuild (PLAN.md M6 / T0.8). It is written fresh: nothing is imported from the old Sheets. The seed loader (T1.2) reads these JSON files and loads them into Supabase; every row gets `is_demo = true`.

**Real vs made up**

| File | What | Real or fictional | Source |
| --- | --- | --- | --- |
| `people.json` | 12 students, 1 mentor, 1 organiser, 1 client user | **fictional** | written for the demo |
| `programs.json` | 6 programs, 3 teams and 3 submissions (P005), 1 Meetup Hall room, hall records, mentor slots | **fictional** | written for the demo |
| `challenge.json` | 1 factory challenge CH001, its company, 8 demo experts (DX04 to DX08 cover food, wastewater, energy, moulding and corrosion), 2 demo partners, staged bids, an answer key | **fictional** | written for the demo |
| `experts.json` | 94 researchers at Malaysian universities and research boards, 361 of their papers, in 17 areas factories ask about | **real, public** | OpenAlex (CC0), fetched by `tools/fetch_openalex_experts.py`; each row has `_source_url` |
| `partners.json` | 22 Malaysian solution companies: machine vision, automation, food equipment, cold chain, energy, wastewater, air pollution, corrosion, moulds | **real, public** | company sites, Invest Penang, MIDA, exhibitor lists; each row has `_source_url` |
| `library.json` | 12 past hackathons in Malaysia (2023–2026), 10 sponsors the sources name, 11 topics; plus H013 = the fictional P006 archived | **real, public** | organiser pages, Devpost, news; each row has `source_url` |

Fictional names carry "(demo)", "(fictional)" or a `.test` email, so nobody mistakes them for real. Real people and companies are only **shown** (profile, shortlist with evidence). They are never invited, emailed, made to bid, or given an agent in the demo: they have not opted in (PLAN 8.7.1). No email address is stored for them, and the database refuses one until they join (`20261224300000_public_records_no_mail.sql`). Every invite, bid and negotiation goes to the fictional solvers (DX…, DP…).

## The story (reads end to end)

Five acts, about 3 minutes in the video. Each act says which seed rows it uses and what the viewer should see.

### Act 1. A student finds a program

Aina (S01, UTeM computer engineering) opens IndustryBridge. The home carousel shows six programs:

| Code | Program | Status | Why it is in the demo |
| --- | --- | --- | --- |
| P001 | Melaka Smart Factory AI Sprint 2027 | open, exclusive | the main program; three tracks (Visual inspection, Predictive maintenance, Energy) |
| P002 | Campus Sustainability Datathon | open, online | filter by "Online" / "Sustainability" |
| P003 | Halal Supply Chain Hack | open, later dates | shows a program still taking sign-ups next year |
| P004 | Agentic AI for SMEs Challenge | open, exclusive, dates overlap P001 | the one-team rule (D3): someone in P001 cannot also join P004 |
| P005 | Kopitiam Retail AI Sprint 2026 | closed, judging | three submissions waiting for the AI jury (Act 3) |
| P006 | Melaka Heritage Tourism Hack 2026 | archived | results in the Hall; Aina's own winner record |

Aina's profile already shows a winner badge from P006 (hall_records). She signs up alone for P001. So do the other eleven students (`_actions` in `programs.json`). If someone already in P001 tries P004, the database refuses: both are exclusive and their dates overlap.

The past-hackathon library (`library.json`) sits behind the "one sentence → hackathon" demo: the organiser types *"a 6-week AI for Melaka factories challenge for UTeM and polytechnic students"* and `program_designer` grounds dates, prize size and sponsor ideas in real Malaysian events from the library, not invented ones: for example the GMI–Bosch Rexroth ctrlX HaXathon (Industry 4.0), the ZTE NextGen 5G Hackathon at MMU (IoT) and SMD Semiconductor's IC Design Make-A-Thon.

### Act 2. Students team up in the Meetup Hall

The twelve P001 students enter the Hall. Aina has already opened room R001 ("Solder joint inspection … I have the vision model side", needs hardware and pitch). The `team_builder` agent reads skills, `looking_for`, track wishes and availability from the profiles and proposes three balanced teams of four, one of each role:

| Role | Students |
| --- | --- |
| ML / data | S01 Aina, S05 Jia Hui, S09 Arjun |
| Hardware / IoT | S02 Haziq, S06 Wen Jie, S10 Izzah |
| Front-end / UX | S03 Mei Ling, S07 Daniel, S11 Farah |
| Business / pitch | S04 Kai Xuan, S08 Aisyah, S12 Kavitha |

**Expected teams** (answer key for the T1.11 test; the agent may swap people inside a role if it explains why):

| Team | Members | Track | Why |
| --- | --- | --- | --- |
| 1 | S01, S02, S03, S04 | Visual inspection | all four want it or don't mind; all on campus in Melaka; fills R001's needs (S02 hardware, S04 pitch) |
| 2 | S05, S06, S07, S08 | Predictive maintenance | all four chose it; online-friendly (Penang, JB, Shah Alam) |
| 3 | S09, S10, S11, S12 | Energy | all chose Energy; S09 is weekend-only so needs an online team; S10 wants a team that needs hardware hands |

Nobody is left alone, every team has all four roles, and each student taps accept or decline on their team card. Mentor M01 has three open slots for P001.

### Act 3. The AI jury scores a finished program

P005 is closed with three submissions. The organiser runs the jury panel (sponsor, technical, UX, social impact judges, then a chair). The descriptions are written so the judges should disagree:

- **Kopi Count** (S08, S03, S09): strong business value and a real 30% waste cut, but a simple moving average tested on one outlet. Sponsor judge high, technical judge low.
- **QueueLess** (S05, S07, S12): polished UX and a measured error, but ignores the cost of the WhatsApp Business API.
- **Receipt Radar** (S06, S02, S11): strongest technically (88% OCR on 60 receipts), weakest UX.

The chair writes a consensus and keeps the dissent. A human judge still makes the final call.

### Act 4. A factory posts a problem

Nadia (C01), quality manager at **Kenanga Circuit Works (demo)** in Ayer Keroh, Melaka, posts CH001: *cut false calls on solder joint inspection without letting defects through* (status `draft`, full text in `challenge.json`). Key facts the agents must use: 6,000 AOI flags per shift, about 92% false, 2 operators re-checking, 3 escapes in 2026 (insufficient solder, QFP bridging), must run on-premise, 250,000 labelled images, budget RM40k–80k.

Scoper + Router brief it and score the three routes. Expected direction (`_expected` in `challenge.json`): Research and Partner both high and within 10 points, so both are recommended; Open is low because the images are confidential (students could only use public PCB datasets). Market range about RM40k–80k.

### Act 5. Experts and partners are matched, invited and compared

- **Matchmaker** shortlists real researchers from OpenAlex (`experts.json`), with their papers as evidence: PCB defect detection (USM, UTeM), vision defect detection (UTeM), lead-free solder joints (UKM, UniMAP), machine monitoring (UTHM), object detection (Heriot-Watt Malaysia). The fictional DX01 and DX02 appear too.
- **Vendor Scout** shortlists real Malaysian solution companies (`partners.json`: AOI and vision integrators in Penang and Selangor, each with its website) plus the fictional DP01 and DP02. Sophic Automation is large, not an SME; drop it if the demo should show SMEs only.
- **Guardian** blocks: real people and companies are not invited in the demo (not opted in), and DX03 is blocked by its opt-out row. Only DX01, DX02, DP01, DP02 get (demo-redirected) invites.
- **Bids** come in from DX01, DP01, DP02 (`_staged_proposals`). **Proposal Analyst** should rank DX01 and DP01 close and flag DP02: its images leave the plant (breaks the on-premise rule) and it keeps the IP. The challenge reaches `selecting`.
- **Phase 2 (Cognizant):** personal agents negotiate. A client counter of RM62,000 to DP01 is above its floor, so its agent may accept; a counter of RM40,000 to DX01 is under its floor (RM42,000), so its agent must refuse. Nothing binds until a human accepts.

The live agent graph is on screen through Acts 2–5.

## Loader rules (for T1.2)

- Top-level keys that match a table in `docs/supabase-schema.md` are rows for that table. Column names follow that doc.
- Keys starting with `_` are notes for people and tests. Do not insert them. (`_staged_proposals` is inserted later, when CH001 reaches `receiving`; `_actions` are RPC calls to run after the tables are loaded; `_agent_rules` feed the Phase 2 "My agent" settings and must stay server-side.)
- Rows refer to each other by readable codes, not uuids: `ref` for people (`S01`, `C01`…), `code` for programs, teams, rooms, challenges, experts, partners. A column ending in `_ref` or `_code` points at that code; the loader swaps it for the uuid (e.g. `host_ref` → `host_id`, `program_code` → `program_id`, `team_code` → `team_id`, `candidate_ref` → the candidate row for that solver).
- People: create one auth user per profile with the `.test` email (no real inbox), or map them to team logins so the team can "claim" S01, C01, DX01, DP01 etc. for the demo. Never use a real person's email.
- Same table in two files (e.g. `experts` in `experts.json` and `challenge.json`): load both.
- Embeddings: build them from experts (fields + publication titles), partners (services + projects), programs and library rows.
- Re-running the loader must give the same result (upsert on `code` / `ref`).

## Updating the real data

- Experts: `python seed/tools/fetch_openalex_experts.py` adds new picks to `experts.json`; with `--refresh` it fetches every row again. Picks and search terms are at the top of the script.
- Partners and library: edit the JSON by hand; keep a `source_url` for every row and paraphrase, don't copy text from the source.
