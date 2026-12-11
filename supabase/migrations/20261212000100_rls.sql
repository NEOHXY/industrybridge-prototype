-- IndustryBridge · M7 (T1.1): Row Level Security policies for anon, student, mentor, client, expert/partner, admin.
-- Safe to run more than once (every policy is dropped and recreated). Design: docs/supabase-schema.md §2.
-- Rules of thumb:
--   * anon reads only public catalogue data (published programs, library, sponsors, public expert/partner profiles).
--   * writes are always `to authenticated` and tied to auth.uid().
--   * Bid Room links for people who are not logged in go through the `bridge` Edge Function (service role), not RLS.
--   * Agents, jobs and logs are written by the service role; people only read what concerns them.
--   * Helper functions are SECURITY DEFINER so policies never query a table that has a policy calling back into it.

-- ======================================================================
-- helpers
-- ======================================================================
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin')
$$;

-- a program the caller may see in the catalogue
create or replace function public.program_visible(p uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.programs
    where id = p
      and ((status in ('open', 'closed', 'archived') and review_status = 'approved' and hidden_reason is null)
           or host_id = auth.uid()
           or public.is_admin()))
$$;

-- the caller runs this program (host client) or is admin
create or replace function public.manages_program(p uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or exists (select 1 from public.programs where id = p and host_id = auth.uid())
$$;

create or replace function public.in_team(t uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.team_members where team_id = t and user_id = auth.uid())
$$;

create or replace function public.leads_team(t uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.teams where id = t and leader_id = auth.uid())
$$;

-- an accepted mentor of this program
create or replace function public.mentors_program(p uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.mentor_invites
                 where program_id = p and mentor_id = auth.uid() and status = 'accepted')
$$;

-- may see a submission: its team, the program host, an accepted mentor, admin
create or replace function public.sees_submission(s uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.submissions x
    where x.id = s
      and (public.in_team(x.team_id) or public.manages_program(x.program_id) or public.mentors_program(x.program_id)))
$$;

create or replace function public.in_org(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.org_members where org_id = o and user_id = auth.uid())
$$;

create or replace function public.org_owner(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.org_members where org_id = o and user_id = auth.uid() and org_role in ('owner', 'admin'))
$$;

create or replace function public.org_has_members(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.org_members where org_id = o)
$$;

-- the client side of a challenge: its owner, a member of its organisation, admin
create or replace function public.owns_challenge(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or exists (
    select 1 from public.challenges
    where id = c and (owner_id = auth.uid() or (org_id is not null and public.in_org(org_id))))
$$;

-- the solver side of a candidate: the person who claimed that expert or partner profile
create or replace function public.is_candidate(k uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.candidates c
    left join public.experts e on e.id = c.expert_id
    left join public.partners p on p.id = c.partner_id
    where c.id = k and auth.uid() is not null and (e.claimed_by = auth.uid() or p.claimed_by = auth.uid()))
$$;

create or replace function public.in_engagement(g uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.engagements e where e.id = g
                 and (public.owns_challenge(e.challenge_id) or public.is_candidate(
                       (select candidate_id from public.proposals where id = e.proposal_id))))
$$;

grant execute on function public.is_admin(), public.program_visible(uuid), public.manages_program(uuid), public.in_team(uuid),
  public.leads_team(uuid), public.mentors_program(uuid), public.sees_submission(uuid), public.in_org(uuid),
  public.org_owner(uuid), public.org_has_members(uuid), public.owns_challenge(uuid), public.is_candidate(uuid), public.in_engagement(uuid),
  public.has_role(text) to anon, authenticated;

-- ======================================================================
-- column-level privileges (RLS picks rows, these pick columns)
-- ======================================================================
-- profiles: nobody but the owner and admin sees emails; people may not raise their own XP.
revoke select, insert, update on public.profiles from anon, authenticated;
grant select on public.profiles to authenticated;
grant update (full_name, university, title, bio, skills, looking_for, portfolio_url, github_url, linkedin_url,
              avatar_id, account_type) on public.profiles to authenticated;

-- public profile cards (no email) for teammates, the Meetup Hall and leaderboards
create or replace view public.profile_cards with (security_barrier) as
  select id, full_name, university, title, bio, skills, looking_for, portfolio_url, github_url, linkedin_url,
         avatar_id, xp_points, is_demo
  from public.profiles;
revoke all on public.profile_cards from anon, authenticated;
grant select on public.profile_cards to authenticated;

-- experts: the directory is public, contact emails are not. They move to expert_contacts, which has no
-- policy at all, so only the server (Guardian + Messenger) can read them. A plain `select *` on experts stays safe.
create table if not exists public.expert_contacts (
  expert_id   uuid primary key references public.experts (id) on delete cascade,
  email       text not null,
  updated_at  timestamptz not null default now()
);
alter table public.expert_contacts enable row level security;
do $$ begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'experts' and column_name = 'email') then
    insert into public.expert_contacts (expert_id, email)
      select id, email from public.experts where email is not null on conflict (expert_id) do nothing;
    alter table public.experts drop column email;
  end if;
end $$;
revoke update on public.experts from anon, authenticated;
grant update (title, fields, open_to_industry, hidden) on public.experts to authenticated;

-- mentors: a mentor edits their own card but cannot verify themselves
revoke update on public.mentors from anon, authenticated;
grant update (organization, expertise, company_website) on public.mentors to authenticated;

-- ======================================================================
-- people
-- ======================================================================
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_admin());
drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update to authenticated
  using (id = auth.uid() or public.is_admin()) with check (id = auth.uid() or public.is_admin());

drop policy if exists user_roles_select on public.user_roles;
create policy user_roles_select on public.user_roles for select to authenticated
  using (user_id = auth.uid() or public.is_admin());
drop policy if exists user_roles_admin on public.user_roles;
create policy user_roles_admin on public.user_roles for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists user_prefs_own on public.user_prefs;
create policy user_prefs_own on public.user_prefs for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists avatars_read on public.avatars;
create policy avatars_read on public.avatars for select to anon, authenticated using (true);
drop policy if exists avatars_admin on public.avatars;
create policy avatars_admin on public.avatars for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ======================================================================
-- programs and their content
-- ======================================================================
drop policy if exists programs_read on public.programs;
create policy programs_read on public.programs for select to anon, authenticated
  using (public.program_visible(id));
drop policy if exists programs_insert on public.programs;
create policy programs_insert on public.programs for insert to authenticated
  with check ((public.has_role('client') and host_id = auth.uid()) or public.is_admin());
drop policy if exists programs_update on public.programs;
create policy programs_update on public.programs for update to authenticated
  using (public.manages_program(id)) with check (public.manages_program(id));
drop policy if exists programs_delete on public.programs;
create policy programs_delete on public.programs for delete to authenticated
  using (public.manages_program(id) and status = 'draft');

drop policy if exists ai_plans_own on public.ai_plans;
create policy ai_plans_own on public.ai_plans for all to authenticated
  using (created_by = auth.uid() or public.is_admin())
  with check ((created_by = auth.uid() and public.has_role('client')) or public.is_admin());

drop policy if exists modules_read on public.modules;
create policy modules_read on public.modules for select to anon, authenticated using (public.program_visible(program_id));
drop policy if exists modules_write on public.modules;
create policy modules_write on public.modules for all to authenticated
  using (public.manages_program(program_id)) with check (public.manages_program(program_id));

drop policy if exists program_resources_read on public.program_resources;
create policy program_resources_read on public.program_resources for select to anon, authenticated
  using (public.program_visible(program_id));
drop policy if exists program_resources_write on public.program_resources;
create policy program_resources_write on public.program_resources for all to authenticated
  using (public.manages_program(program_id)) with check (public.manages_program(program_id));

drop policy if exists saved_programs_own on public.saved_programs;
create policy saved_programs_own on public.saved_programs for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid() and public.program_visible(program_id));

drop policy if exists reminders_own on public.reminders;
create policy reminders_own on public.reminders for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid() and public.program_visible(program_id));

drop policy if exists claim_requests_read on public.claim_requests;
create policy claim_requests_read on public.claim_requests for select to authenticated
  using (user_id = auth.uid() or public.is_admin());
drop policy if exists claim_requests_insert on public.claim_requests;
create policy claim_requests_insert on public.claim_requests for insert to authenticated
  with check (user_id = auth.uid() and status = 'pending');
drop policy if exists claim_requests_review on public.claim_requests;
create policy claim_requests_review on public.claim_requests for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ======================================================================
-- teams, tasks, submissions, scores
-- ======================================================================
drop policy if exists teams_read on public.teams;
create policy teams_read on public.teams for select to authenticated using (public.program_visible(program_id));
drop policy if exists teams_insert on public.teams;
create policy teams_insert on public.teams for insert to authenticated
  with check (leader_id = auth.uid() and public.program_visible(program_id));
drop policy if exists teams_update on public.teams;
create policy teams_update on public.teams for update to authenticated
  using (public.leads_team(id) or public.manages_program(program_id))
  with check (public.leads_team(id) or public.manages_program(program_id));

drop policy if exists team_members_read on public.team_members;
create policy team_members_read on public.team_members for select to authenticated using (public.program_visible(program_id));
drop policy if exists team_members_join on public.team_members;
create policy team_members_join on public.team_members for insert to authenticated
  with check (user_id = auth.uid() or public.leads_team(team_id));
drop policy if exists team_members_leave on public.team_members;
create policy team_members_leave on public.team_members for delete to authenticated
  using (user_id = auth.uid() or public.leads_team(team_id) or public.manages_program(program_id));

drop policy if exists tasks_team on public.tasks;
create policy tasks_team on public.tasks for all to authenticated
  using (public.in_team(team_id) or public.manages_program(program_id))
  with check (public.in_team(team_id));

drop policy if exists submissions_read on public.submissions;
create policy submissions_read on public.submissions for select to authenticated using (public.sees_submission(id));
drop policy if exists submissions_insert on public.submissions;
create policy submissions_insert on public.submissions for insert to authenticated
  with check (public.in_team(team_id) and submitted_by = auth.uid()
              and program_id = (select program_id from public.teams where id = team_id));
drop policy if exists submissions_update on public.submissions;
create policy submissions_update on public.submissions for update to authenticated
  using (public.in_team(team_id) or public.manages_program(program_id))
  with check (public.in_team(team_id) or public.manages_program(program_id));

drop policy if exists scores_read on public.scores;
create policy scores_read on public.scores for select to authenticated using (public.sees_submission(submission_id));
drop policy if exists scores_judge on public.scores;
create policy scores_judge on public.scores for all to authenticated
  using (public.manages_program((select program_id from public.submissions where id = submission_id)))
  with check (judge_id = auth.uid() and source = 'human'
              and public.manages_program((select program_id from public.submissions where id = submission_id)));

-- ======================================================================
-- mentors
-- ======================================================================
drop policy if exists mentors_read on public.mentors;
create policy mentors_read on public.mentors for select to authenticated using (true);
drop policy if exists mentors_insert on public.mentors;
create policy mentors_insert on public.mentors for insert to authenticated
  with check ((user_id = auth.uid() and not verified) or public.is_admin());
drop policy if exists mentors_update on public.mentors;
create policy mentors_update on public.mentors for update to authenticated
  using (user_id = auth.uid() or public.is_admin()) with check (user_id = auth.uid() or public.is_admin());

drop policy if exists mentor_applications_own on public.mentor_applications;
create policy mentor_applications_own on public.mentor_applications for select to authenticated
  using (user_id = auth.uid() or public.is_admin());
drop policy if exists mentor_applications_insert on public.mentor_applications;
create policy mentor_applications_insert on public.mentor_applications for insert to authenticated
  with check (user_id = auth.uid() and status = 'pending');
drop policy if exists mentor_applications_review on public.mentor_applications;
create policy mentor_applications_review on public.mentor_applications for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists mentor_invites_read on public.mentor_invites;
create policy mentor_invites_read on public.mentor_invites for select to authenticated
  using (mentor_id = auth.uid() or public.manages_program(program_id));
drop policy if exists mentor_invites_insert on public.mentor_invites;
create policy mentor_invites_insert on public.mentor_invites for insert to authenticated
  with check ((direction = 'invite' and status = 'invited' and public.manages_program(program_id))
           or (direction = 'request' and status = 'requested' and mentor_id = auth.uid()));
drop policy if exists mentor_invites_respond on public.mentor_invites;
create policy mentor_invites_respond on public.mentor_invites for update to authenticated
  using (mentor_id = auth.uid() or public.manages_program(program_id))
  with check (mentor_id = auth.uid() or public.manages_program(program_id));

drop policy if exists mentor_invite_links_manage on public.mentor_invite_links;
create policy mentor_invite_links_manage on public.mentor_invite_links for all to authenticated
  using (public.manages_program(program_id)) with check (public.manages_program(program_id));

drop policy if exists mentor_slots_read on public.mentor_slots;
create policy mentor_slots_read on public.mentor_slots for select to authenticated using (true);
drop policy if exists mentor_slots_own on public.mentor_slots;
create policy mentor_slots_own on public.mentor_slots for all to authenticated
  using (mentor_id = auth.uid() or public.is_admin())
  with check ((mentor_id = auth.uid() and public.has_role('mentor')) or public.is_admin());

drop policy if exists mentor_reviews_read on public.mentor_reviews;
create policy mentor_reviews_read on public.mentor_reviews for select to authenticated using (true);
drop policy if exists mentor_reviews_insert on public.mentor_reviews;
create policy mentor_reviews_insert on public.mentor_reviews for insert to authenticated
  with check (reviewer_id = auth.uid() and mentor_id <> auth.uid());

drop policy if exists mentor_comments_read on public.mentor_comments;
create policy mentor_comments_read on public.mentor_comments for select to authenticated
  using (public.sees_submission(submission_id));
drop policy if exists mentor_comments_insert on public.mentor_comments;
create policy mentor_comments_insert on public.mentor_comments for insert to authenticated
  with check (author_id = auth.uid() and exists (
    select 1 from public.submissions s where s.id = submission_id
      and (public.mentors_program(s.program_id) or public.manages_program(s.program_id))));
drop policy if exists mentor_comments_update on public.mentor_comments;
create policy mentor_comments_update on public.mentor_comments for update to authenticated
  using (author_id = auth.uid()) with check (author_id = auth.uid());

-- ======================================================================
-- media and certificates
-- ======================================================================
drop policy if exists event_media_read on public.event_media;
create policy event_media_read on public.event_media for select to anon, authenticated using (public.program_visible(program_id));
drop policy if exists event_media_write on public.event_media;
create policy event_media_write on public.event_media for all to authenticated
  using (public.manages_program(program_id)) with check (public.manages_program(program_id));

drop policy if exists certificates_read on public.certificates;
create policy certificates_read on public.certificates for select to authenticated
  using (user_id = auth.uid() or public.manages_program(program_id));
drop policy if exists certificates_write on public.certificates;
create policy certificates_write on public.certificates for all to authenticated
  using (public.manages_program(program_id)) with check (public.manages_program(program_id));

-- ======================================================================
-- Bridge Match
-- ======================================================================
drop policy if exists organisations_read on public.organisations;
create policy organisations_read on public.organisations for select to authenticated
  using (public.in_org(id) or created_by = auth.uid() or public.is_admin());
drop policy if exists organisations_insert on public.organisations;
create policy organisations_insert on public.organisations for insert to authenticated
  with check (created_by = auth.uid() and public.has_role('client') and not verified);
drop policy if exists organisations_update on public.organisations;
create policy organisations_update on public.organisations for update to authenticated
  using (public.org_owner(id) or public.is_admin()) with check (public.org_owner(id) or public.is_admin());

drop policy if exists org_members_read on public.org_members;
create policy org_members_read on public.org_members for select to authenticated
  using (public.in_org(org_id) or public.is_admin());
drop policy if exists org_members_manage on public.org_members;
create policy org_members_manage on public.org_members for all to authenticated
  using (public.org_owner(org_id) or public.is_admin())
  with check (public.org_owner(org_id) or public.is_admin()
              -- the creator becomes the first owner of a new organisation
              or (user_id = auth.uid() and org_role = 'owner'
                  and exists (select 1 from public.organisations o where o.id = org_id and o.created_by = auth.uid())
                  and not public.org_has_members(org_id)));

-- expert index: public unless hidden; the claimed owner edits their own card
drop policy if exists experts_read on public.experts;
create policy experts_read on public.experts for select to anon, authenticated
  using (not hidden or claimed_by = auth.uid() or public.is_admin());
drop policy if exists experts_update on public.experts;
create policy experts_update on public.experts for update to authenticated
  using (claimed_by = auth.uid() or public.is_admin()) with check (claimed_by = auth.uid() or public.is_admin());
drop policy if exists experts_admin on public.experts;
create policy experts_admin on public.experts for insert to authenticated with check (public.is_admin());

drop policy if exists publications_read on public.publications;
create policy publications_read on public.publications for select to anon, authenticated
  using (exists (select 1 from public.experts e where e.id = expert_id and not e.hidden));
drop policy if exists grants_read on public.grants;
create policy grants_read on public.grants for select to anon, authenticated
  using (exists (select 1 from public.experts e where e.id = expert_id and not e.hidden));
-- expert_embeddings: no policy on purpose; searched only through server-side functions.

drop policy if exists partners_read on public.partners;
create policy partners_read on public.partners for select to anon, authenticated
  using (not hidden or claimed_by = auth.uid() or public.is_admin());
drop policy if exists partners_update on public.partners;
create policy partners_update on public.partners for update to authenticated
  using (claimed_by = auth.uid() or public.is_admin()) with check (claimed_by = auth.uid() or public.is_admin());
drop policy if exists partner_projects_read on public.partner_projects;
create policy partner_projects_read on public.partner_projects for select to anon, authenticated
  using (exists (select 1 from public.partners p where p.id = partner_id and not p.hidden));

-- challenges: the client side sees everything; students see public challenges once briefed
drop policy if exists challenges_read on public.challenges;
create policy challenges_read on public.challenges for select to authenticated
  using (public.owns_challenge(id) or (confidentiality = 'public' and status not in ('draft', 'briefing')));
drop policy if exists challenges_insert on public.challenges;
create policy challenges_insert on public.challenges for insert to authenticated
  with check (owner_id = auth.uid() and public.has_role('client') and status = 'draft'
              and (org_id is null or public.in_org(org_id)));
drop policy if exists challenges_update on public.challenges;
create policy challenges_update on public.challenges for update to authenticated
  using (public.owns_challenge(id)) with check (public.owns_challenge(id));

drop policy if exists challenge_briefs_read on public.challenge_briefs;
create policy challenge_briefs_read on public.challenge_briefs for select to authenticated
  using (exists (select 1 from public.challenges c where c.id = challenge_id));   -- same rows as challenges_read

drop policy if exists candidates_read on public.candidates;
create policy candidates_read on public.candidates for select to authenticated
  using (public.owns_challenge(challenge_id) or public.is_candidate(id));

drop policy if exists invitations_read on public.invitations;
create policy invitations_read on public.invitations for select to authenticated
  using (public.is_candidate(candidate_id)
      or public.owns_challenge((select challenge_id from public.candidates where id = candidate_id)));
drop policy if exists invitations_pick on public.invitations;   -- the client ticks who to invite; sending is server-side
create policy invitations_pick on public.invitations for update to authenticated
  using (sent_at is null and public.owns_challenge((select challenge_id from public.candidates where id = candidate_id)))
  with check (sent_at is null and public.owns_challenge((select challenge_id from public.candidates where id = candidate_id)));

drop policy if exists proposals_read on public.proposals;
create policy proposals_read on public.proposals for select to authenticated
  using (public.owns_challenge(challenge_id) or public.is_candidate(candidate_id));
-- bids, counters and selection are written by the bridge Edge Function (T2.2), which checks signed links and roles.

drop policy if exists engagements_read on public.engagements;
create policy engagements_read on public.engagements for select to authenticated using (public.in_engagement(id));
drop policy if exists engagement_members_read on public.engagement_members;
create policy engagement_members_read on public.engagement_members for select to authenticated
  using (public.in_engagement(engagement_id));

drop policy if exists qna_read on public.qna;
create policy qna_read on public.qna for select to authenticated
  using (public.owns_challenge(challenge_id) or (candidate_id is not null and public.is_candidate(candidate_id)));
drop policy if exists qna_answer on public.qna;
create policy qna_answer on public.qna for update to authenticated
  using (public.owns_challenge(challenge_id)) with check (public.owns_challenge(challenge_id) and answered_by = auth.uid());

drop policy if exists optouts_admin on public.optouts;
create policy optouts_admin on public.optouts for select to authenticated using (public.is_admin());

-- ======================================================================
-- Meetup Hall
-- ======================================================================
drop policy if exists rooms_read on public.rooms;
create policy rooms_read on public.rooms for select to authenticated using (public.program_visible(program_id));
drop policy if exists rooms_insert on public.rooms;
create policy rooms_insert on public.rooms for insert to authenticated
  with check (host_id = auth.uid() and public.program_visible(program_id));
drop policy if exists rooms_update on public.rooms;
create policy rooms_update on public.rooms for update to authenticated
  using (host_id = auth.uid() or public.is_admin()) with check (host_id = auth.uid() or public.is_admin());

drop policy if exists room_members_read on public.room_members;
create policy room_members_read on public.room_members for select to authenticated using (true);
drop policy if exists room_members_insert on public.room_members;
create policy room_members_insert on public.room_members for insert to authenticated
  with check ((user_id = auth.uid() and state = 'requested' and role = 'member')
           or (state = 'invited' and exists (select 1 from public.rooms r where r.id = room_id and r.host_id = auth.uid()))
           or (user_id = auth.uid() and role = 'host' and exists (select 1 from public.rooms r where r.id = room_id and r.host_id = auth.uid())));
drop policy if exists room_members_update on public.room_members;
create policy room_members_update on public.room_members for update to authenticated
  using (user_id = auth.uid() or exists (select 1 from public.rooms r where r.id = room_id and r.host_id = auth.uid()))
  with check (user_id = auth.uid() or exists (select 1 from public.rooms r where r.id = room_id and r.host_id = auth.uid()));

drop policy if exists hall_records_read on public.hall_records;
create policy hall_records_read on public.hall_records for select to authenticated using (true);
drop policy if exists hall_records_write on public.hall_records;
create policy hall_records_write on public.hall_records for all to authenticated
  using (public.is_admin() or (program_id is not null and public.manages_program(program_id)))
  with check (public.is_admin() or (program_id is not null and public.manages_program(program_id)));

-- ======================================================================
-- library and sponsors (public catalogue)
-- ======================================================================
drop policy if exists sponsor_topics_read on public.sponsor_topics;
create policy sponsor_topics_read on public.sponsor_topics for select to anon, authenticated using (true);
drop policy if exists hackathon_library_read on public.hackathon_library;
create policy hackathon_library_read on public.hackathon_library for select to anon, authenticated using (true);
drop policy if exists sponsors_read on public.sponsors;
create policy sponsors_read on public.sponsors for select to anon, authenticated using (true);
drop policy if exists sponsor_events_read on public.sponsor_events;
create policy sponsor_events_read on public.sponsor_events for select to anon, authenticated using (true);

drop policy if exists sponsor_topics_admin on public.sponsor_topics;
create policy sponsor_topics_admin on public.sponsor_topics for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists hackathon_library_admin on public.hackathon_library;
create policy hackathon_library_admin on public.hackathon_library for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists sponsors_admin on public.sponsors;
create policy sponsors_admin on public.sponsors for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists sponsor_events_admin on public.sponsor_events;
create policy sponsor_events_admin on public.sponsor_events for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists sponsor_outreach_host on public.sponsor_outreach;
create policy sponsor_outreach_host on public.sponsor_outreach for all to authenticated
  using (public.manages_program(program_id)) with check (public.manages_program(program_id) and created_by = auth.uid());

-- ======================================================================
-- scraping, jobs, logs: admin reads; the service role writes
-- ======================================================================
drop policy if exists sources_admin on public.sources;
create policy sources_admin on public.sources for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists scrape_runs_admin on public.scrape_runs;
create policy scrape_runs_admin on public.scrape_runs for select to authenticated using (public.is_admin());
drop policy if exists scraped_items_admin on public.scraped_items;
create policy scraped_items_admin on public.scraped_items for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists jobs_admin on public.jobs;
create policy jobs_admin on public.jobs for select to authenticated using (public.is_admin());
drop policy if exists ai_calls_admin on public.ai_calls;
create policy ai_calls_admin on public.ai_calls for select to authenticated using (public.is_admin());
drop policy if exists email_log_admin on public.email_log;
create policy email_log_admin on public.email_log for select to authenticated using (public.is_admin());

drop policy if exists agent_runs_read on public.agent_runs;
create policy agent_runs_read on public.agent_runs for select to authenticated
  using (public.is_admin()
      or (challenge_id is not null and public.owns_challenge(challenge_id))
      or (program_id is not null and public.manages_program(program_id)));
