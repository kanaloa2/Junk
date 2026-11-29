-- Dataverse import as a server job, so it keeps going with the app closed, and web push to say when it's done.

create table public.junk_import_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  status text not null default 'running' check (status in ('running', 'done', 'failed', 'cancelled')),
  phase text not null default 'start' check (phase in ('start', 'emails')),
  env_url text not null check (env_url ~ '^https://[a-z0-9.-]+\.dynamics\.com$'),
  tenant_id text not null check (tenant_id ~* '^[0-9a-f-]{36}$'),
  mapping jsonb not null,
  metas jsonb not null check (pg_column_size(metas) <= 2000000),
  since timestamptz,
  read_at timestamptz not null default now(),
  next_link text,
  read_count integer not null default 0,
  saved_count integer not null default 0,
  skipped_count integer not null default 0,
  keyword_count integer not null default 0,
  new_keywords integer not null default 0,
  whitelist_count integer not null default 0,
  cancel_requested boolean not null default false,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz
);
create index on public.junk_import_jobs (user_id, created_at desc);
create index on public.junk_import_jobs (status, updated_at) where status = 'running';
alter table public.junk_import_jobs enable row level security;
alter table public.junk_import_jobs force row level security;
revoke all on public.junk_import_jobs from anon;
-- The app reads its own jobs. Starting, working and cancelling go through the dataverse-import function.
grant select on public.junk_import_jobs to authenticated;
create policy "Junk jobs: owner reads" on public.junk_import_jobs for select to authenticated using (user_id = (select auth.uid()));

-- One row per device that asked to be told when an import finishes.
create table public.junk_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  endpoint text not null unique check (endpoint ~ '^https://' and char_length(endpoint) <= 2000),
  p256dh text not null check (char_length(p256dh) <= 200),
  auth text not null check (char_length(auth) <= 100),
  device text not null default '' check (char_length(device) <= 200),
  created_at timestamptz not null default now()
);
create index on public.junk_push_subscriptions (user_id);
alter table public.junk_push_subscriptions enable row level security;
alter table public.junk_push_subscriptions force row level security;
revoke all on public.junk_push_subscriptions from anon;
grant select, insert, update, delete on public.junk_push_subscriptions to authenticated;
create policy "Junk push: owner reads" on public.junk_push_subscriptions for select to authenticated using (user_id = (select auth.uid()));
create policy "Junk push: owner inserts" on public.junk_push_subscriptions for insert to authenticated with check (user_id = (select auth.uid()));
create policy "Junk push: owner updates" on public.junk_push_subscriptions for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "Junk push: owner deletes" on public.junk_push_subscriptions for delete to authenticated using (user_id = (select auth.uid()));

-- The function's own keys (web push signing key, and the key its runs use to start the next run),
-- kept in Vault and readable only by the function's service role.
create or replace function public.junk_server_secrets()
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(name, decrypted_secret), '{}'::jsonb)
  from vault.decrypted_secrets where name in ('junk_vapid_private', 'junk_import_internal');
$$;
revoke all on function public.junk_server_secrets() from public, anon, authenticated;
grant execute on function public.junk_server_secrets() to service_role;
