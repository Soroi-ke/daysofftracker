-- Run this once in Supabase: SQL Editor -> New query -> paste -> Run.
-- One small key/value table. Row Level Security is ON with no policies, so the
-- public (anon) key can't read it; only the server's service key can.
create table if not exists public.kv (
  hash  text not null,
  field text not null,
  value text not null,
  primary key (hash, field)
);
alter table public.kv enable row level security;

-- Newer Supabase projects don't auto-grant access to tables you create yourself.
-- The app's server key (service_role) needs these permissions:
grant usage on schema public to service_role;
grant select, insert, update, delete on public.kv to service_role;
