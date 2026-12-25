-- IndustryBridge · progress and closing of a project (engagements). Today both sides can only read it.
-- Safe to run again. Needs 20261212000100_rls. milestones is [{ n, title, week, deliverable, payment_pct, due, status }].

-- The solver reports a milestone as delivered; the company accepts it as done, or sends it back.
create or replace function public.engagement_milestone(p_id uuid, p_n int, p_status text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare e public.engagements; v_old text; v_owner boolean; v_solver boolean;
begin
  select * into e from public.engagements where id = p_id for update;
  if auth.uid() is null or e.id is null or not public.in_engagement(p_id) then raise exception 'not found' using errcode = 'P0002'; end if;
  if e.status <> 'active' then raise exception 'This project is closed.' using errcode = 'P0001'; end if;
  if jsonb_typeof(e.milestones) <> 'array' then raise exception 'This project has no plan yet.' using errcode = 'P0001'; end if;
  v_owner := public.owns_challenge(e.challenge_id);
  v_solver := public.is_candidate((select candidate_id from public.proposals where id = e.proposal_id));
  select m ->> 'status' into v_old from jsonb_array_elements(e.milestones) m where (m ->> 'n')::int = p_n;
  if v_old is null then raise exception 'There is no milestone %.', p_n using errcode = 'P0001'; end if;
  if not ((v_solver and v_old = 'pending' and p_status = 'delivered') or (v_owner and v_old = 'delivered' and p_status in ('done', 'pending'))) then
    raise exception 'This step is not possible.' using errcode = 'P0001';
  end if;
  update public.engagements set milestones = (select jsonb_agg(case when (m ->> 'n')::int = p_n then m || jsonb_build_object('status', p_status) else m end order by i)
    from jsonb_array_elements(e.milestones) with ordinality x(m, i)) where id = p_id returning milestones into e.milestones;
  return e.milestones;
end $$;

-- The company ends the project: 'done' when every milestone is accepted, or 'cancelled'. Each side may rate once it has ended.
create or replace function public.engagement_close(p_id uuid, p_status text) returns void
language plpgsql security definer set search_path = public as $$
declare e public.engagements;
begin
  select * into e from public.engagements where id = p_id for update;
  if auth.uid() is null or e.id is null or not public.owns_challenge(e.challenge_id) then raise exception 'not found' using errcode = 'P0002'; end if;
  if e.status <> 'active' then raise exception 'This project is closed.' using errcode = 'P0001'; end if;
  if p_status is null or p_status not in ('done', 'cancelled') then raise exception 'Unknown status.' using errcode = 'P0001'; end if;
  if p_status = 'done' and exists (select 1 from jsonb_array_elements(case when jsonb_typeof(e.milestones) = 'array' then e.milestones else '[]' end) m where m ->> 'status' is distinct from 'done') then
    raise exception 'Accept every milestone first.' using errcode = 'P0001';
  end if;
  update public.engagements set status = p_status, end_date = (now() at time zone 'Asia/Kuala_Lumpur')::date where id = p_id;
end $$;

create or replace function public.engagement_rate(p_id uuid, p_stars int) returns void
language plpgsql security definer set search_path = public as $$
declare e public.engagements;
begin
  select * into e from public.engagements where id = p_id for update;
  if auth.uid() is null or e.id is null or not public.in_engagement(p_id) then raise exception 'not found' using errcode = 'P0002'; end if;
  if e.status = 'active' then raise exception 'You can rate the project after it has ended.' using errcode = 'P0001'; end if;
  if p_stars is null or p_stars not between 1 and 5 then raise exception 'Give 1 to 5 stars.' using errcode = 'P0001'; end if;
  if public.owns_challenge(e.challenge_id) then update public.engagements set client_rating = p_stars where id = p_id;
  else update public.engagements set solver_rating = p_stars where id = p_id; end if;
end $$;

revoke all on function public.engagement_milestone(uuid, int, text), public.engagement_close(uuid, text), public.engagement_rate(uuid, int) from public, anon;
grant execute on function public.engagement_milestone(uuid, int, text), public.engagement_close(uuid, text), public.engagement_rate(uuid, int) to authenticated;

notify pgrst, 'reload schema';
