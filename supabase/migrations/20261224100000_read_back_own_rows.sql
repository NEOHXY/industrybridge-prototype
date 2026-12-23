-- IndustryBridge · posting a problem, making a program and handing in an entry failed for signed-in people with "new row violates
-- row-level security policy". Safe to run more than once. Who may read what does not change.
--
-- The pages insert a row and read it back in one request. The read policies looked the row up by its id through a function, and
-- such a function cannot see a row that the same request is only just adding. They now look at the row's own columns first.

drop policy if exists submissions_read on public.submissions;
create policy submissions_read on public.submissions for select to authenticated
  using (public.in_team(team_id) or public.manages_program(program_id) or public.mentors_program(program_id));

drop policy if exists programs_read_own on public.programs;
create policy programs_read_own on public.programs for select to authenticated using (host_id = auth.uid());

drop policy if exists challenges_read_own on public.challenges;
create policy challenges_read_own on public.challenges for select to authenticated using (owner_id = auth.uid());
