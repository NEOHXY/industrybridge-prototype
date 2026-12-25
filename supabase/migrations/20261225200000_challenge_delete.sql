-- IndustryBridge · an owner may delete a problem as long as nobody was invited to it and nobody has bid. Later it can only be
-- closed (challenges_update already allows that). Everything that belongs to the problem goes with it (on delete cascade).
-- Safe to run again. Needs 20261212000100_rls.

create or replace function public.challenge_untouched(p_ch uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select not exists (select 1 from public.candidates k join public.invitations i on i.candidate_id = k.id where k.challenge_id = p_ch and i.sent_at is not null)
     and not exists (select 1 from public.proposals p where p.challenge_id = p_ch)
     and not exists (select 1 from public.programs g where g.challenge_id = p_ch)
$$;
revoke all on function public.challenge_untouched(uuid) from public, anon;
grant execute on function public.challenge_untouched(uuid) to authenticated;

drop policy if exists challenges_delete on public.challenges;
create policy challenges_delete on public.challenges for delete to authenticated
  using (public.owns_challenge(id) and status in ('draft', 'briefed', 'shortlisted') and public.challenge_untouched(id));
grant delete on public.challenges to authenticated;

notify pgrst, 'reload schema';
