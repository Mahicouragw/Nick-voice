-- Nick — persistence for runs, the action audit trail, memory and publishes.
--
-- ISOLATION CONTRACT (this database already runs a live app):
--   * every object Nick owns is prefixed `nick_`   → no name can collide with
--     the existing rb_* / bsu_* tables
--   * nothing here ALTERs, DROPs or renames an object it did not create
--   * RLS is enabled with NO anon policies, so a browser holding the public key
--     can read nothing. Only the server's service key (which bypasses RLS)
--     touches these rows. Nick's data is therefore invisible to, and separate
--     from, the application that owns the rest of this project.
--   * no images, video or audio are ever stored — only text and screen hashes
--
-- Re-runnable: `if not exists` everywhere.

create extension if not exists pgcrypto;

-- A paired device / browser session.
create table if not exists public.nick_sessions (
  id            text primary key,
  label         text,
  device_mode   text not null default 'sim' check (device_mode in ('sim', 'bridge')),
  device_name   text,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now()
);
comment on table public.nick_sessions is 'Nick agent sessions. Owned by Nick only; see 0001 header for the isolation contract.';

-- One row per command. The pair (run + its actions) is the whole story.
create table if not exists public.nick_runs (
  id            bigserial primary key,
  session_id    text not null references public.nick_sessions(id) on delete cascade,
  goal          text not null,
  ok            boolean not null default false,
  steps         int not null default 0,
  stopped       text,
  planner       text,
  started_at    timestamptz not null default now(),
  finished_at   timestamptz
);
create index if not exists nick_runs_session_idx on public.nick_runs (session_id, started_at desc);

-- The audit trail: one row per action attempted, in order.
create table if not exists public.nick_actions (
  id            bigserial primary key,
  session_id    text not null references public.nick_sessions(id) on delete cascade,
  run_id        bigint references public.nick_runs(id) on delete cascade,
  verb          text not null,
  detail        text not null,
  ok            boolean not null default false,
  note          text,
  screen_hash   text,
  at            timestamptz not null default now()
);
create index if not exists nick_actions_session_idx on public.nick_actions (session_id, at desc);

-- Things the user told Nick to remember. Text only.
create table if not exists public.nick_memories (
  id            bigserial primary key,
  session_id    text not null references public.nick_sessions(id) on delete cascade,
  text          text not null,
  created_at    timestamptz not null default now()
);
create index if not exists nick_memories_session_idx on public.nick_memories (session_id, created_at desc);

-- What was published, and whether it was real. `live` is only true when an API
-- actually accepted it — never set optimistically.
create table if not exists public.nick_publishes (
  id            bigserial primary key,
  session_id    text not null references public.nick_sessions(id) on delete cascade,
  platform      text not null,
  title         text,
  live          boolean not null default false,
  detail        text,
  url           text,
  at            timestamptz not null default now()
);

-- Trajectories learned at runtime, keyed by app + screen shape. This is what
-- makes a repeated task free instead of slow.
create table if not exists public.nick_recipes (
  id            text primary key,
  title         text not null,
  app           text,
  screen_sig    text,
  steps         jsonb not null,
  successes     int not null default 0,
  failures      int not null default 0,
  updated_at    timestamptz not null default now()
);

-- Custom instructions per session (the Skydive settings idea, persisted).
create table if not exists public.nick_settings (
  session_id    text primary key references public.nick_sessions(id) on delete cascade,
  mode          text not null default 'do' check (mode in ('do', 'guide')),
  speed         text not null default 'balanced' check (speed in ('deliberate', 'balanced', 'fast')),
  instructions  text not null default '',
  confirm_commits boolean not null default true,
  updated_at    timestamptz not null default now()
);

-- RLS on, zero anon policies: server-only access. Deliberate.
alter table public.nick_sessions  enable row level security;
alter table public.nick_runs      enable row level security;
alter table public.nick_actions   enable row level security;
alter table public.nick_memories  enable row level security;
alter table public.nick_publishes enable row level security;
alter table public.nick_recipes   enable row level security;
alter table public.nick_settings  enable row level security;

drop policy if exists nick_sessions_no_anon  on public.nick_sessions;
drop policy if exists nick_runs_no_anon      on public.nick_runs;
drop policy if exists nick_actions_no_anon   on public.nick_actions;
drop policy if exists nick_memories_no_anon  on public.nick_memories;
drop policy if exists nick_publishes_no_anon on public.nick_publishes;
drop policy if exists nick_recipes_no_anon   on public.nick_recipes;
drop policy if exists nick_settings_no_anon  on public.nick_settings;

-- A convenience view for the dashboard: what did Nick do today?
create or replace view public.nick_today as
select a.session_id, a.at, a.verb, a.detail, a.ok, a.note
from public.nick_actions a
where a.at > now() - interval '1 day'
order by a.at desc;

comment on view public.nick_today is 'Nick: actions from the last 24 hours.';
