-- IndustryBridge · T1.7 (#16) part 4: designed poster templates + code-drawn backgrounds. Safe to run more than once.
-- The agent writes the brief, adds 3 code-drawn backgrounds (poster/backgrounds.js) and stops at step 'pick'
-- (status 'ready'). On request, request_ai_backgrounds adds AI scene backgrounds (checked for stray text).
-- The organiser picks one background and one of the 5 templates in poster/preview.html (choose_poster);
-- an AI pick gets a high-quality Phoenix final. Every word is HTML from poster/templates.js; facts are in layers.facts.

alter table public.posters add column if not exists template text;   -- swiss | editorial | riso | block | songket
alter table public.posters add column if not exists chosen int;      -- index into drafts of the picked background
comment on column public.posters.step is 'brief | pick (waiting for the organiser) | draw | check (AI backgrounds) | final | done';
comment on column public.posters.drafts is '[{kind:"code", style, seed} | {url, model, seed, prompt, mime}] each with qa {ok, why}';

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
  if v.drafts -> p_draft ->> 'kind' = 'code' then   -- drawn in the browser: nothing to render
    update public.posters set template = p_template, chosen = p_draft, image_url = null,
      image_model = 'code:' || (v.drafts -> p_draft ->> 'style'), step = 'done', error = null where id = p_poster;
    return;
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

-- Organiser asks for AI scene backgrounds as well (once per poster; uses image quota).
create or replace function public.request_ai_backgrounds(p_poster uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v posters%rowtype;
begin
  select * into v from public.posters where id = p_poster;
  if v.id is null or not public.manages_program(v.program_id) then raise exception 'poster not found'; end if;
  if v.status <> 'ready' then raise exception 'poster is not ready'; end if;
  if exists (select 1 from jsonb_array_elements(v.drafts) d where coalesce(d ->> 'kind', 'ai') <> 'code') then
    raise exception 'AI backgrounds were already drawn for this poster';
  end if;
  update public.posters set status = 'generating', step = 'draw', error = null where id = p_poster;
  insert into public.jobs (kind, payload)
  values ('poster.design', jsonb_build_object('poster_id', v.id, 'program_id', v.program_id, 'is_demo', v.is_demo));
end $$;
revoke all on function public.request_ai_backgrounds(uuid) from public, anon;
grant execute on function public.request_ai_backgrounds(uuid) to authenticated;

-- Approval now needs a picked background (a code one, or an AI one with its final image).
create or replace function public.approve_poster(p_poster uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v posters%rowtype;
begin
  select * into v from public.posters where id = p_poster;
  if v.id is null or not public.manages_program(v.program_id) then raise exception 'poster not found'; end if;
  if v.status <> 'ready' or v.chosen is null
     or (v.image_url is null and coalesce(v.drafts -> v.chosen ->> 'kind', '') <> 'code') then
    raise exception 'pick a background and a template first';
  end if;
  update public.posters set status = 'approved' where id = p_poster;
end $$;
revoke all on function public.approve_poster(uuid) from public, anon;
grant execute on function public.approve_poster(uuid) to authenticated;
