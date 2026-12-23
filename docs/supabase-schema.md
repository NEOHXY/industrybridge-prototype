# IndustryBridge on Supabase: schema design (Part 1, on paper)

Status: draft for review, 11 Dec 2026. Nothing here is created yet.
Source: the AppSheet app (74 tables, read from its App documentation on 11 Dec) and section 07 of `IndustryBridge rebuild plan.md`.
Rule: AppSheet tables are a reference, not a contract. Names are snake_case, ids are `uuid` unless a short human code is useful (CH001, P001), every table has `created_at timestamptz default now()` and `is_demo boolean default false`. These two are not repeated below.

## 1. Decisions to confirm

| # | Question | Proposal |
| --- | --- | --- |
| D1 | AppSheet has "Client" (Bridge Match) and "Organizer" (runs hackathons) as separate settings. | One role `client`: a company that posts problems can also run a hackathon (that is how the demo uses it). |
| D2 | A person is spread over Members, Mentors, UserState, OrgMembers by email. | One `profiles` row per login. Members, Mentors etc. point at `profiles.id`. |
| D3 | Members has `team_id` and `program_id`, so one student = one team. | **Decided 11 Dec.** `team_members` join table: a student can join several programs, with a different team in each. Inside one program a person is in at most one team (unique `program_id + user_id`, enforced by the database). A program can also set `exclusive = true`: then `register_team` refuses anyone who is already in another exclusive program whose dates overlap. |
| D4 | Solvers (experts, companies) open the Bid Room without logging in. | Keep it: signed link tokens (HMAC with `LINK_SECRET`), checked in the `bridge` Edge Function. Experts may later claim a login. |
| D5 | Ids | Keep readable codes where people see them (`CH001`, `P001`, receipt `IB-xxxx`): a `code text unique` column next to the uuid. |
| D6 | Images stored as base64 in cells (posters, avatars) | Supabase Storage buckets: `avatars`, `covers`, `certificates`, `evidence`, `cv`, `event-photos`. Tables keep the path. |
| D7 | ~220 AppSheet virtual columns (SVG cards, counts, ranks) | SVG cards are already drawn by index.html. Counts, ranks, XP, "is_registered", "can_manage" become SQL views or RPCs. |

## 2. Roles and access (RLS summary)

Implemented in `supabase/migrations/20261212000100_rls.sql` (T1.1), tested per role by `supabase/tests/rls.test.mjs`.
Other people's profiles are read through the `profile_cards` view, which has no email column.

Roles in `user_roles.role`: `student`, `mentor`, `client`, `expert`, `partner`, `admin`. A user can have several. `mode` (competition / mentor) is a preference, not a role.

| Who | Can read | Can write |
| --- | --- | --- |
| anyone (anon) | published programs, library, sponsors, public expert/partner profiles | nothing (Bid Room goes through the Edge Function with a signed link) |
| student | own profile, own teams and their tasks/submissions, rooms, hall | own profile, register, tasks of own team, submit, rooms, bookings |
| mentor | programs they mentor, those teams' submissions | own slots, comments, invite replies |
| client | own organisation's challenges, candidates, proposals; programs they host and their teams, submissions, scores | own challenges, invites, counters, selection, programs, scores |
| expert / partner | own profile, own candidates and proposals | own proposals, Q&A, opt-out |
| admin | everything | everything |

## 3. Tables

### 3.1 People

| Table | Columns | From AppSheet |
| --- | --- | --- |
| `profiles` | id (= auth.users.id), email, full_name, university, title, bio, skills text[], looking_for text[], portfolio_url, github_url, linkedin_url, avatar_id → avatars, xp_points int, account_type | Members, UserState, Mentors (person part) |
| `user_roles` | user_id → profiles, role, primary key (user_id, role) | Settings "Sign in as" |
| `user_prefs` | user_id (pk), mode, alerts_on, alert_topics text[], alert_format, alert_local_only, alert_field, featured_idx | UserState |
| `avatars` | id, name, image_path, w, h, picked_by → profiles | Avatars |

### 3.2 Competitions

| Table | Columns | From |
| --- | --- | --- |
| `programs` | id, code, name, host_org, host_id → profiles, theme, description, tracks text[], skills text[], format, status (draft/open/closed/archived), deadline_registration, deadline_submission, prize_pool_rm, min_team_size, max_team_size, exclusive (default false: true = no overlapping exclusive programs), cover_path, source_url, source_platform, confidence, last_checked, review_status, claimed_by, hidden_reason, sponsor_topic, sponsor_topic2, photos_url, certs_issued_at, challenge_id → challenges (when launched from Bridge Match) | Programs (28 real columns) |
| `ai_plans` | id, program_id, created_by, program_name, brief, theme, duration_weeks, format, prize_rm, objective, milestones jsonb, status (generating/ready/failed) | AI_Plans |
| `modules` | id, program_id, title, description, video_url, duration_min, order_num, is_locked, category | Modules |
| `program_resources` | id, program_id, title, kind, url, file_path, sort_order, note, created_by | Program_Resources |
| `saved_programs` | user_id, program_id, pk (user_id, program_id) | Saved_Programs |
| `reminders` | id, user_id, program_id, remind_on, sent_at | Reminders |
| `claim_requests` | id, program_id, user_id, organisation, official_email, proof_url, message, status, review_note, reviewed_by, reviewed_at | Claim_Requests |

### 3.3 Teams and judging

| Table | Columns | From |
| --- | --- | --- |
| `teams` | id, code, program_id, team_name, university, status, leader_id → profiles, registered_at | Teams |
| `team_members` | team_id, program_id (copied from the team), user_id, role, joined_at, pk (team_id, user_id), unique (program_id, user_id) | Members.team_id |
| `tasks` | id, team_id, program_id, title, description, due_date, status, priority, assigned_to, completed_at, hours, start_hour, mentor_slot_id | Tasks |
| `submissions` | id, team_id, program_id, round, title, description, app_url, video_url, evidence_path, submitted_by, submitted_at, status, receipt_code (unique, generated on insert) | Submissions |
| `scores` | id, submission_id, judge_id, innovation, creativity, functionality, total (generated = sum), comments, recommendation (advance/hold/reject), source (human/ai), judged_at | Scores |
| `mentor_comments` | id, submission_id, author_id, author_role, comment, tag (strength/needs_work/question/next_step), meeting_link, resolved | Mentor_Comments |

### 3.4 Mentors

| Table | Columns | From |
| --- | --- | --- |
| `mentors` | user_id (pk) → profiles, organization, expertise, mentor_type (student/pro), company_website, verified, verified_by, verified_at | Mentors |
| `mentor_applications` | id, user_id, company, position, cv_path, linkedin_url, status, review_note, reviewed_by, reviewed_at | Mentor_Applications |
| `mentor_invites` | id, program_id, mentor_id, status (invited/requested/accepted/declined/rejected), direction, message, created_by, responded_at | Mentor_Invites |
| `mentor_invite_links` | code (pk), program_id, note, created_by | Mentor_Invite_Links |
| `mentor_slots` | id, mentor_id, program_id, starts_at, ends_at, kind, status (open/booked/cancelled), team_id, booked_by, topic, meeting_link, mentor_notes | Mentor_Slots |
| `mentor_reviews` | id, mentor_id, program_id, reviewer_id, reviewer_role, stars 1–5, comment | Mentor_Reviews |

### 3.5 Meetup Hall

| Table | Columns | From |
| --- | --- | --- |
| `rooms` | id, code, program_id, host_id, description, need text[], chat_link, status (open/closed), megaphone_at, team_id | Rooms |
| `room_members` | id, room_id, user_id, role (host/member), state (requested/invited/accepted/rejected/left/kicked), direction, responded_at | Room_Members |
| `hall_records` | id, user_id, program_name, program_id, result (winner/finalist/participant), project, photos_url | Hall_Record |

### 3.6 Media and certificates

| Table | Columns | From |
| --- | --- | --- |
| `event_media` | id, program_id, user_id, photo_path, caption, uploaded_by | Event_Media (photos) |
| `certificates` | id, program_id, user_id, verify_code unique, file_path, stage (judging/issued), issued_at | Event_Media (certificates) |

### 3.7 Library and sponsors

| Table | Columns | From |
| --- | --- | --- |
| `hackathon_library` | id, code, title, held_on, date_label, organiser, city, type, topic → sponsor_topics, sponsors_text, participants, prize, winner, source_url, program_id (if archived from our own program) | Hackathon_Library |
| `sponsor_topics` | topic (pk), color | Sponsor_Topics |
| `sponsors` | id, name, initials, brand_color, topics text[] | Sponsors |
| `sponsor_events` | sponsor_id, hackathon_id, pk both | Sponsor_Events |
| `sponsor_outreach` | id, sponsor_id, program_id, contact, message, stage (to_contact/intro_sent/in_talks/committed/not_now), notes, created_by, updated_at | Sponsor_Outreach |
| view `sponsor_match_scores` | program_id, sponsor_id, topic_fit, record, timing, loyal, score, why | Sponsor_Matches (its columns were all formulas) |
| views for charts | per month, per year by topic | Hack_Months, Hack_Years |

### 3.8 Bridge Match

| Table | Columns | From |
| --- | --- | --- |
| `organisations` | id, name, reg_no, official_email, domain, verified, plan | Organisations |
| `org_members` | org_id, user_id, org_role, pk both | OrgMembers |
| `challenges` | id, code, org_id, owner_id, title, problem_text, budget_band, deadline, location_state, confidentiality (public/invited), status (draft/briefing/briefed/scouting/shortlisted/inviting/invited/receiving/comparing/selecting/negotiating/engaged/closed), selected_track (research/partner/open), program_id, market_low, market_high, market_note, bid_deadline, selected_proposal_id, compare_summary | Challenges (brief columns moved out) |
| `challenge_briefs` | challenge_id (pk), brief_summary, domain, keywords text[], skills text[], deliverables text[], readiness, success_kpi, data_needed, funding_hint, track_research, track_partner, track_open, track_reason, est_research, est_partner, est_open, why_research, why_partner, why_open, recommended_track, recommend_reason | Challenges (AI-written part) |
| `candidates` | id, challenge_id, solver_type (expert/partner), expert_id, partner_id, rank, score, fit_topic, fit_industry, fit_recent, fit_impact, fit_capacity, evidence, risks | Candidates (match part) |
| `invitations` | id, candidate_id, selected (the client's tick), email_to, subject, body, guardian_result, sent_at, response (interested/declined), decline_reason, responded_at | Candidates (invite part) |
| `proposals` | id, challenge_id, candidate_id, approach, weeks, cost_rm, team, students, payment_terms, ip_terms, support_months, vs_market, bid_round, status (submitted/selected/not_selected/withdrawn), ai_score, ai_strengths, ai_gaps, ai_questions, ai_track_note, counter_price, counter_terms, counter_note, counter_status, decided_at | Proposals |
| `engagements` | id, challenge_id, proposal_id, solver_type, solver_name, lead_email, agreement_type, agreement_status, start_date, end_date, status, milestones jsonb, client_rating, solver_rating | Engagements |
| `engagement_members` | id, engagement_id, user_email, member_role, status | EngagementMembers |
| `qna` | id, challenge_id, proposal_id, asked_by, question, answer, answered_by, answered_at | QnA |
| `partner_hunts` | id, challenge_id, asked_by, status, round, board jsonb, summary, note, started_at, finished_at | – (PLAN.md 8.9; the owner of the problem and admins read it, only the server writes) |
| `hunt_finds` | id, hunt_id, challenge_id, company, website, site, state, what, facts jsonb (claim, quote, url), objection, answer, ask_first, score, fit jsonb, verdict, reason, review, partner_id, candidate_id | – (one row for each company the crew looked at; no column for an address) |
| `funding_facts` | challenge_id (pk), facts jsonb (sector, sales band, stage, staff, years, malaysian, big_group, product, other_grant, kwh), saved_by, updated_at | – (PLAN.md 8.10; only the company and admins read it) |
| `funding_drafts` | id, challenge_id, proposal_id, scheme (pprn/crest/smart_tech_up/pemacu), status (writing/ready/failed), draft jsonb, error, asked_by, finished_at | – (PLAN.md 8.10) |
| `optouts` | id, email, scope (all/topic), topic, reason | OptOut |

### 3.9 Expert index

| Table | Columns | From |
| --- | --- | --- |
| `experts` | id, code, name, title, university, faculty, department, fields text[], profile_url, openalex_id, h_index, citations, works_count, students_supervised, industry_grants, claimed_by, open_to_industry, hidden, source, last_crawled | Experts |
| `expert_contacts` | expert_id (pk), email | Experts.email, split out (T1.1): no RLS policy, so only the server (Guardian + Messenger) reads it |
| `publications` | id, expert_id, title, year, venue, citations, doi | Publications |
| `grants` | id, expert_id, year, title, type, amount_rm, role, source | Grants |
| `expert_embeddings` | expert_id (pk), embedding vector(768), fingerprint | Experts.fingerprint (pgvector) |
| `partners` | id, company, website, state, size, services, clients, source, verified, claimed_by, hidden, last_crawled | Partners |
| `partner_projects` | id, partner_id, title, client, industry, tech, year, team_size, source_url | PartnerProjects |

### 3.10 Agents, jobs and logs

| Table | Columns | Notes |
| --- | --- | --- |
| `jobs` | id, kind, payload jsonb, status (queued/running/done/failed), attempts, run_after, error | worker runs every minute |
| `agent_runs` | id, challenge_id, program_id, agent, status, started_at, finished_at, note, input jsonb, output jsonb | replaces AgentRuns; live.html reads it |
| `ai_calls` | id, agent_run_id, model, tokens_in, tokens_out, ms, error | |
| `email_log` | id, to_email, kind, subject, demo_redirected, provider_id, error | every send |
| `sources`, `scraped_items` | | Event Scout, a later part |

## 4. Multi-step writes (Postgres RPC, one transaction)

Done: `register_solo(program)` (T1.2): a one-person team the caller leads; runs under RLS; refuses closed programs, a second team in the same program, and overlapping exclusive programs.

Columns added for the T0.8 seed: `programs.venue`, `team_members.position`, `user_prefs.alert_frequency`, `hackathon_library.kind`, `sponsors.code`, `organisations.code`.


`register_team`, `register_solo`, `join_room`, `accept_room_member`, `book_slot`, `cancel_slot`, `submit_project`, `issue_certificates`, `archive_program`, `launch_challenge_as_program`, `select_proposal`. Each one replaces an AppSheet composite action.

## 5. Which part creates and seeds what

All tables are created in Part 2 (one migration per module), so later parts never wait on schema. Seed rows are added only for the part being tested.

| Part | Seed |
| --- | --- |
| 2 | 1 admin, 1 client + organisation, 2 students, 1 mentor; CH001 with brief; experts/partners/publications/grants used by CH001 |
| 5 | CH001 candidates in "Shortlisted", no bids |
| 6 | 3 programs (open, closed, archived), 1 team, modules, library rows, sponsors |

## 6. Old data quirks not to copy

Orphan score SC001 → S001; Members.program_id pointing at the wrong table; Program_Resources' wrong key; "Copy of Programs"; statuses the code writes (Selecting, Negotiating, Engaged) that AppSheet's list lacks.
