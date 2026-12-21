-- Nick — schema for runs, the action audit trail, memory, and publishes.
--
-- Design notes:
--  * Every run is replayable: nick_runs + its nick_actions rows are the whole
--    story of what the agent did, in order, with the screen hash at each step.
--  * RLS is on everywhere. The server uses the service key (bypasses RLS); a
--    browser client using the anon key sees only rows for its own session.
--  * No screen images or audio are stored, ever. Only text: prompts, action
--    verbs, notes, and the screen hash. That matches how Skydive describes its
--    own data handling, and it is the right default for a phone.

create extension if not exists "pgcrypto";

create table if not exists nick_sessions (
  id            text primary key,
  label         text,
  device_mode   text not null default 'sim' check (device_mode in ('sim','bridge')),
  device_name   text,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now()
);

create table if not exists nick_runs (
  id            bigserial primary key,
  session_id    text not null references nick_sessions(id) on delete cascade,
  goal          text not null,
  ok            boolean not null default false,
  steps         int not null default 0,
  stopped       text,
  planner       text,
  started_at    timestamptz not null default now(),
  finished_at   timestamptz
);
create index if not exists nick_runs_session_idx on nick_runs (session_id, started_at desc);

-- The audit trail. One row per action the agent attempted.
create table if not exists nick_actions (
  id            bigserial primary key,
  session_id    text not null references nick_sessions(id) on delete cascade,
  run_id        bigint references nick_runs(id) on delete cascade,
  verb          text not null,
  detail        text not null,
  ok            boolean not null default false,
  note          text,
  screen_hash   text,
  at            timestamptz not null default now()
);
create index if not exists nick_actions_session_idx on nick_actions (session_id, at desc);

-- Things the user told Nick to remember. Small, text only, last N recalled.
create table if not exists nick_memories (
  id            bigserial primary key,
  session_id    text not null references nick_sessions(id) on delete cascade,
  text          text not null,
  created_at    timestamptz not null default now()
);
create index if not exists nick_memories_session_idx on nick_memories (session_id, created_at desc);

-- What was published, and whether it was real. `live` is only true when an API
-- actually accepted it — never set it optimistically.
create table if not exists nick_publishes (
  id            bigserial primary key,
  session_id    text not null references nick_sessions(id) on delete cascade,
  platform      text not null,
  title         text,
  live          boolean not null default false,
  detail        text,
  url           text,
  at            timestamptz not null default now()
);

-- Recipes that were learned/corrected at runtime, keyed by app + screen shape.
create table if not exists nick_recipes (
  id            text primary key,
  title         text not null,
  app           text,
  screen_sig    text,
  steps         jsonb not null,
  successes     int not null default 0,
  failures      int not null default 0,
  updated_at    timestamptz not null default now()
);

alter table nick_sessions   enable row level security;
alter table nick_runs       enable row level security;
alter table nick_actions    enable row level security;
alter table nick_memories   enable row level security;
alter table nick_publishes  enable row level security;
alter table nick_recipes    enable row level security;

-- A browser client may only read its own session's rows. Writes come from the
-- server (service key), which bypasses RLS.
do $$
declare t text;
begin
  foreach t in array array['nick_runs','nick_actions','nick_memories','nick_publishes']
  loop
    execute format('drop policy if exists %I_select_own on %I', t, t);
    execute format($f$
      create policy %I_select_own on %I for select to anon, authenticated
      using (session_id = current_setting('request.headers', true)::json ->> 'x-nick-session')
    $f$, t, t);
  end loop;
end $$;

drop policy if exists nick_sessions_select_own on nick_sessions;
create policy nick_sessions_select_own on nick_sessions for select to anon, authenticated
  using (id = current_setting('request.headers', true)::json ->> 'x-nick-session');

drop policy if exists nick_recipes_read on nick_recipes;
create policy nick_recipes_read on nick_recipes for select to anon, authenticated using (true);

-- Convenience view: what did Nick do today?
create or replace view nick_today as
select a.session_id, a.at, a.verb, a.detail, a.ok, a.note
from nick_actions a
where a.at > now() - interval '1 day'
order by a.at desc;
