-- IndustryBridge · T1.7 (#16) part 3: poster pipeline (PLAN.md 8.7.4). Safe to run more than once.
-- Five agents: art_director -> title_artist -> decorator -> typesetter -> qa_reviewer.
-- The image model draws the background and the headline; every fact (dates, prize, link, sponsors)
-- is HTML text taken from the database, never drawn and never invented. The organiser approves the final.

create table if not exists public.posters (
  id                uuid primary key default gen_random_uuid(),
  program_id        uuid not null references public.programs (id) on delete cascade,
  requested_by      uuid references public.profiles (id) on delete set null,
  wishes            text,                      -- the organiser's notes for the art director
  status            text not null default 'generating' check (status in ('generating', 'ready', 'failed', 'approved')),
  step              text not null default 'brief',   -- brief | draw | final | typeset | done
  tries             int not null default 0,          -- headline drawing tries (max 3, then HTML headline)
  brief             jsonb not null default '{}',     -- art_director output
  drafts            jsonb not null default '[]',     -- [{url, model, seed, qa}]
  image_url         text,                            -- chosen background (public Storage URL)
  image_model       text,
  headline_in_html  boolean not null default false,
  layers            jsonb not null default '{}',     -- {formats: {square, story, a4}: [layer...], facts, icons, colors}
  qa                jsonb not null default '[]',     -- every check, in order
  error             text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  is_demo           boolean not null default false
);
create index if not exists posters_program_idx on public.posters (program_id, created_at desc);
drop trigger if exists posters_touch on public.posters;
create trigger posters_touch before update on public.posters
  for each row execute function public.touch_updated_at();
alter table public.posters enable row level security;

-- The host (and admin) sees drafts and QA; everyone sees an approved poster of a visible program.
drop policy if exists posters_read on public.posters;
create policy posters_read on public.posters for select to anon, authenticated
  using (public.manages_program(program_id) or (status = 'approved' and public.program_visible(program_id)));

-- Images live in a public bucket (posters are meant to be shared); only the worker (service role) writes.
do $$ begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public) values ('posters', 'posters', true) on conflict (id) do nothing;
  end if;
end $$;

-- Organiser asks for a poster: one pending poster per program.
create or replace function public.request_poster(p_program uuid, p_wishes text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_poster uuid;
  v_demo boolean;
begin
  if not public.manages_program(p_program) then raise exception 'only the program host can make a poster'; end if;
  select is_demo into v_demo from public.programs where id = p_program;
  select id into v_poster from public.posters where program_id = p_program and status = 'generating';
  if v_poster is not null then return v_poster; end if;
  insert into public.posters (program_id, requested_by, wishes, is_demo)
  values (p_program, auth.uid(), left(nullif(trim(p_wishes), ''), 500), coalesce(v_demo, false))
  returning id into v_poster;
  insert into public.jobs (kind, payload)
  values ('poster.design', jsonb_build_object('poster_id', v_poster, 'program_id', p_program, 'is_demo', coalesce(v_demo, false)));
  return v_poster;
end $$;
revoke all on function public.request_poster(uuid, text) from public, anon;
grant execute on function public.request_poster(uuid, text) to authenticated;

-- The organiser's approval: only a ready poster can be approved; nothing is published without it.
create or replace function public.approve_poster(p_poster uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v posters%rowtype;
begin
  select * into v from public.posters where id = p_poster;
  if v.id is null or not public.manages_program(v.program_id) then raise exception 'poster not found'; end if;
  if v.status <> 'ready' then raise exception 'poster is not ready'; end if;
  update public.posters set status = 'approved' where id = p_poster;
end $$;
revoke all on function public.approve_poster(uuid) from public, anon;
grant execute on function public.approve_poster(uuid) to authenticated;
