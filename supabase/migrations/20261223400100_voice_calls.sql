-- IndustryBridge · phone line (Twilio Voice AI Hackathon): one row per phone call answered by the voice concierge.
--   Twilio ConversationRelay reconnects the WebSocket when it drops (Edge Functions have a wall-clock limit), so the
--   conversation lives here, not in the function's memory. caller_hash is a one-way label; the phone number is never stored.
--   Only the service role reads or writes (the voice Edge Function). Safe to run again.
create table if not exists public.voice_calls (
  call_sid     text primary key,
  caller_hash  text not null,
  history      jsonb not null default '[]',
  turns        int not null default 0,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
alter table public.voice_calls enable row level security;
revoke all on public.voice_calls from anon, authenticated;
create index if not exists voice_calls_caller_idx on public.voice_calls (caller_hash, created_at desc);
