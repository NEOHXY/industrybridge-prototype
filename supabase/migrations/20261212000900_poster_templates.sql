-- IndustryBridge · T1.7 (#16) part 4: designed poster templates + AI text-free backgrounds. Safe to run more than once.
-- The agent drafts 3 text-free backgrounds and stops at step 'pick' (status 'ready'). The organiser picks one
-- background and one of the 5 templates in poster/preview.html; choose_poster queues the high-quality final.
-- Every word on the poster is HTML from poster/templates.js; facts stay in layers.facts, from the database.

alter table public.posters add column if not exists template text;   -- swiss | editorial | riso | block | songket
alter table public.posters add column if not exists chosen int;      -- index into drafts of the picked background
comment on column public.posters.step is 'brief | draw | check | pick (waiting for the organiser) | final | done';

create or replace function public.choose_poster(p_poster uuid, p_draft int, p_template text) returns void
language plpgsql security definer set search_path = public as $$
declare v posters%rowtype;
begin
  select * into v from public.posters where id = p_poster;
  if v.id is null or not public.manages_program(v.program_id) then raise exception 'poster not found'; end if;
  if v.status <> 'ready' then raise exception 'poster is not ready'; end if;
  if p_template not in ('swiss', 'editorial', 'riso', 'block', 'songket') then raise exception 'unknown template'; end if;
  if p_draft is null or p_draft < 0 or p_draft >= jsonb_array_length(v.drafts)
     or coalesce((v.drafts -> p_draft -> 'qa' ->> 'ok')::boolean, false) is not true then
    raise exception 'pick one of the checked backgrounds';
  end if;
  if v.chosen is not distinct from p_draft and v.image_url is not null then
    update public.posters set template = p_template where id = p_poster;   -- same background: only the layout changes
    return;
  end if;
  update public.posters set template = p_template, chosen = p_draft, image_url = null, image_model = null,
    status = 'generating', step = 'final', error = null where id = p_poster;
  insert into public.jobs (kind, payload)
  values ('poster.design', jsonb_build_object('poster_id', v.id, 'program_id', v.program_id, 'is_demo', v.is_demo));
end $$;
revoke all on function public.choose_poster(uuid, int, text) from public, anon;
grant execute on function public.choose_poster(uuid, int, text) to authenticated;

-- Approval now needs a picked background with its final image.
create or replace function public.approve_poster(p_poster uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v posters%rowtype;
begin
  select * into v from public.posters where id = p_poster;
  if v.id is null or not public.manages_program(v.program_id) then raise exception 'poster not found'; end if;
  if v.status <> 'ready' or v.chosen is null or v.image_url is null then raise exception 'pick a background and a template first'; end if;
  update public.posters set status = 'approved' where id = p_poster;
end $$;
revoke all on function public.approve_poster(uuid) from public, anon;
grant execute on function public.approve_poster(uuid) to authenticated;
