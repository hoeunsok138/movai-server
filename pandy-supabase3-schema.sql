-- PANDY Supabase x3. Run once in EACH project. Additive only: deletes nothing.
create extension if not exists pgcrypto;
create table if not exists public.pandy_directory(
 user_id text primary key, username text unique not null,
 display_name text not null default '', avatar_url text,
 home_shard smallint not null check(home_shard between 1 and 3),
 updated_at timestamptz not null default now());
create table if not exists public.pandy_records3(
 id uuid primary key default gen_random_uuid(), user_id text not null,
 kind text not null, payload jsonb not null default '{}'::jsonb,
 media_url text, created_at timestamptz not null default now(),
 updated_at timestamptz not null default now());
create index if not exists pandy_records3_user_kind_idx
 on public.pandy_records3(user_id,kind,created_at desc);
create table if not exists public.pandy_jobs3(
 id uuid primary key, user_id text not null,
 home_shard smallint not null check(home_shard between 1 and 3),
 run_shard smallint not null check(run_shard between 1 and 3),
 kind text not null, request jsonb not null default '{}'::jsonb,
 status text not null default 'pending' check(status in('pending','running','done','failed')),
 result jsonb, created_at timestamptz not null default now(),
 updated_at timestamptz not null default now());
create index if not exists pandy_jobs3_status_idx on public.pandy_jobs3(status,created_at);
alter table public.pandy_directory enable row level security;
alter table public.pandy_records3 enable row level security;
alter table public.pandy_jobs3 enable row level security;
revoke all on public.pandy_directory from anon,authenticated;
revoke all on public.pandy_records3 from anon,authenticated;
revoke all on public.pandy_jobs3 from anon,authenticated;
-- web324 fix: server secret key role needs table privileges (RLS on,
-- anon/authenticated still denied). Without this writes failed with
-- "permission denied for table pandy_jobs3" on all 3 shards.
grant select,insert,update,delete on public.pandy_directory to service_role;
grant select,insert,update,delete on public.pandy_records3 to service_role;
grant select,insert,update,delete on public.pandy_jobs3 to service_role;
