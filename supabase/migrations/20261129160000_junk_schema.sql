-- Junk schema. Lives in the same Supabase project as Packlist, Pickup and CatLog (so one account
-- signs in to all of them), with its own junk_ tables. Every row belongs to one user and RLS
-- restricts every table to its owner. Power Automate reaches it through the worker's /api routes,
-- which call the security definer functions below with an API key (stored hashed).

create table public.junk_emails (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  -- The mailbox it landed in, lowercased (chris.browning@live.com, tamara.kirkland@live.com).
  account text not null default '' check (char_length(account) <= 320),
  -- Sender's address (lowercased) and display name.
  sender text not null default '' check (char_length(sender) <= 320),
  sender_name text not null default '' check (char_length(sender_name) <= 500),
  subject text not null default '' check (char_length(subject) <= 2000),
  body text not null default '' check (char_length(body) <= 2000000),
  body_type text not null default 'html' check (body_type in ('html', 'text')),
  received_at timestamptz not null default now(),
  -- Outlook's message id, when the flow sends it. Stops a retried flow run adding the same mail twice.
  message_id text check (char_length(message_id) <= 1000),
  -- junk: filtered. restoring: waiting for the restore flow. restored: back in the mailbox. failed: the flow couldn't.
  status text not null default 'junk' check (status in ('junk', 'restoring', 'restored', 'failed')),
  restore_requested_at timestamptz,
  restored_at timestamptz,
  restore_error text not null default '' check (char_length(restore_error) <= 2000),
  -- flow, import
  source text not null default 'flow' check (char_length(source) <= 40),
  -- The Dataverse row id, for imported mail (re-importing updates the same row).
  dataverse_id text check (char_length(dataverse_id) <= 100),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  unique (user_id, dataverse_id),
  unique (user_id, account, message_id)
);
create index on public.junk_emails (user_id, received_at desc);
create index on public.junk_emails (user_id, status);
create index on public.junk_emails (user_id, account);

create table public.junk_keywords (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  keyword text not null check (length(trim(keyword)) > 0 and char_length(keyword) <= 200),
  -- Inactive keywords stay on old mail but no longer filter new mail.
  active boolean not null default true,
  dataverse_id text check (char_length(dataverse_id) <= 100),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  unique (user_id, dataverse_id)
);
create unique index junk_keywords_user_keyword on public.junk_keywords (user_id, lower(trim(keyword)));

-- Which keywords each junk email triggered.
create table public.junk_email_keywords (
  email_id uuid not null,
  keyword_id uuid not null,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  primary key (email_id, keyword_id),
  foreign key (email_id, user_id) references public.junk_emails (id, user_id) on delete cascade,
  foreign key (keyword_id, user_id) references public.junk_keywords (id, user_id) on delete cascade
);
create index on public.junk_email_keywords (keyword_id);
create index on public.junk_email_keywords (user_id);

-- Senders the flow should leave alone. An entry is an address (sam@example.com) or a whole
-- domain (@example.com).
create table public.junk_whitelist (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  address text not null check (address = lower(trim(address)) and address ~ '^[^@\s]*@[^@\s]+$' and char_length(address) <= 320),
  note text not null default '' check (char_length(note) <= 500),
  -- restore, manual, import
  source text not null default 'manual' check (char_length(source) <= 40),
  dataverse_id text check (char_length(dataverse_id) <= 100),
  created_at timestamptz not null default now(),
  unique (user_id, address)
);

do $$
declare t text;
begin
  foreach t in array array['junk_emails','junk_keywords','junk_email_keywords','junk_whitelist'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format($p$create policy "Owner can read" on public.%I for select to authenticated using (user_id = (select auth.uid()))$p$, t);
    execute format($p$create policy "Owner can insert" on public.%I for insert to authenticated with check (user_id = (select auth.uid()))$p$, t);
    execute format($p$create policy "Owner can update" on public.%I for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()))$p$, t);
    execute format($p$create policy "Owner can delete" on public.%I for delete to authenticated using (user_id = (select auth.uid()))$p$, t);
  end loop;
end $$;

-- Each keyword with how many emails it triggered (and how many of those turned out not to be junk).
create view public.junk_keyword_stats with (security_invoker = true) as
select k.id, k.user_id, k.keyword, k.active, k.created_at, k.updated_at,
  count(e.id)::integer as email_count,
  (count(e.id) filter (where e.status in ('restoring', 'restored')))::integer as restored_count,
  max(e.received_at) as last_hit_at
from public.junk_keywords k
left join public.junk_email_keywords ek on ek.keyword_id = k.id
left join public.junk_emails e on e.id = ek.email_id
group by k.id;
revoke all on public.junk_keyword_stats from anon;
grant select on public.junk_keyword_stats to authenticated;

alter publication supabase_realtime add table public.junk_emails;

-- Import troubleshooting reports (structure and errors only, never row data). Owner-only.
create table public.junk_import_reports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  step text not null default '' check (char_length(step) <= 200),
  error text not null default '' check (char_length(error) <= 4000),
  details jsonb not null default '{}'::jsonb check (pg_column_size(details) <= 500000)
);
create index on public.junk_import_reports (user_id, created_at desc);
alter table public.junk_import_reports enable row level security;
alter table public.junk_import_reports force row level security;
revoke all on public.junk_import_reports from anon;
grant select, insert, delete on public.junk_import_reports to authenticated;
create policy "Junk reports: owner reads" on public.junk_import_reports for select to authenticated using (user_id = (select auth.uid()));
create policy "Junk reports: owner inserts" on public.junk_import_reports for insert to authenticated with check (user_id = (select auth.uid()));
create policy "Junk reports: owner deletes" on public.junk_import_reports for delete to authenticated using (user_id = (select auth.uid()));

-- API keys: let Power Automate add junk mail and run restores without signing in.
-- Only a SHA-256 hash of each key is stored; the key itself is shown once.
create table public.junk_api_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  label text not null default '' check (char_length(label) <= 100),
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index on public.junk_api_keys (user_id);
alter table public.junk_api_keys enable row level security;
alter table public.junk_api_keys force row level security;
revoke all on public.junk_api_keys from anon;
grant select, insert, delete on public.junk_api_keys to authenticated;
create policy "Junk keys: owner reads" on public.junk_api_keys for select to authenticated using (user_id = (select auth.uid()));
create policy "Junk keys: owner inserts" on public.junk_api_keys for insert to authenticated with check (user_id = (select auth.uid()));
create policy "Junk keys: owner deletes" on public.junk_api_keys for delete to authenticated using (user_id = (select auth.uid()));

-- ---------- helpers (not callable from outside) ----------

-- The user an API key belongs to, or null.
create or replace function public.junk_key_user(p_key text)
returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare uid uuid;
begin
  if p_key is null or length(p_key) < 20 then return null; end if;
  update public.junk_api_keys set last_used_at = now()
  where key_hash = encode(extensions.digest(p_key, 'sha256'), 'hex')
  returning user_id into uid;
  return uid;
end;
$$;
revoke all on function public.junk_key_user(text) from public, anon, authenticated;

-- The bare, lowercased address in "Name <a@b.com>" or "a@b.com".
create or replace function public.junk_address(p text)
returns text language sql immutable set search_path = '' as $$
  select lower(coalesce((regexp_match(coalesce(p, ''), '<([^<>\s]+@[^<>\s]+)>'))[1], (regexp_match(coalesce(p, ''), '([^\s<>"'',;]+@[^\s<>"'',;]+)'))[1], trim(coalesce(p, ''))));
$$;

-- Whether an address is on a user's whitelist, by address or by domain (@example.com).
create or replace function public.junk_whitelisted(p_user uuid, p_address text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.junk_whitelist w
    where w.user_id = p_user and p_address <> '' and (
      w.address = p_address
      or (left(w.address, 1) = '@' and (p_address like '%' || w.address or p_address like '%.' || substr(w.address, 2)))
    )
  );
$$;
revoke all on function public.junk_whitelisted(uuid, text) from public, anon, authenticated;

-- Readable text of an HTML body, for keyword matching.
create or replace function public.junk_plain(p text)
returns text language sql immutable set search_path = '' as $$
  select regexp_replace(regexp_replace(regexp_replace(coalesce(p, ''), '<(style|script|head)[^>]*>.*?</\1>', ' ', 'gis'), '<[^>]+>', ' ', 'g'), '&nbsp;|&#160;', ' ', 'gi');
$$;

-- ---------- for Power Automate (through the worker, with an API key) ----------

-- Checks one incoming junk-folder email. Whitelisted senders are left alone. Otherwise every active
-- keyword found in the sender, subject or body (case doesn't matter) counts, plus any keywords the
-- flow names itself; if any matched, the email is saved and the flow is told to delete it.
--   p_email: { account, from, fromName, subject, body, bodyType, receivedAt, messageId, keywords: [] }
create or replace function public.junk_add_email(p_key text, p_email jsonb)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  uid uuid := public.junk_key_user(p_key);
  v_account text := lower(trim(coalesce(p_email->>'account', '')));
  v_from text := public.junk_address(coalesce(p_email->>'from', p_email->>'sender', ''));
  v_name text := left(trim(coalesce(p_email->>'fromName', p_email->>'senderName', '')), 500);
  v_subject text := left(coalesce(p_email->>'subject', ''), 2000);
  v_body text := left(coalesce(p_email->>'body', ''), 2000000);
  v_type text := case when lower(coalesce(p_email->>'bodyType', '')) = 'text' then 'text' else 'html' end;
  v_msg text := nullif(left(trim(coalesce(p_email->>'messageId', '')), 1000), '');
  v_at timestamptz;
  hay text;
  ids uuid[] := '{}';
  words text[] := '{}';
  w text;
  kid uuid;
  new_id uuid;
  existing uuid;
begin
  if uid is null then
    return jsonb_build_object('ok', false, 'action', 'keep', 'error', 'Unknown or missing API key. Make one in Junk, Settings, Power Automate.');
  end if;
  begin
    v_at := coalesce(nullif(p_email->>'receivedAt', '')::timestamptz, now());
  exception when others then
    v_at := now();
  end;
  if v_name = '' and coalesce(p_email->>'from', '') ~ '<' then
    v_name := trim(both ' "' from split_part(p_email->>'from', '<', 1));
  end if;

  if public.junk_whitelisted(uid, v_from) then
    return jsonb_build_object('ok', true, 'action', 'keep', 'reason', 'whitelisted', 'whitelisted', true, 'message', format('%s is on your whitelist.', v_from));
  end if;

  if v_msg is not null then
    select id into existing from public.junk_emails where user_id = uid and account = v_account and message_id = v_msg;
    if existing is not null then
      return jsonb_build_object('ok', true, 'action', 'delete', 'reason', 'duplicate', 'id', existing, 'whitelisted', false, 'message', 'Already saved.');
    end if;
  end if;

  hay := lower(v_from || ' ' || v_name || ' ' || v_subject || ' ' || public.junk_plain(v_body));
  for kid, w in
    select k.id, k.keyword from public.junk_keywords k
    where k.user_id = uid and k.active and position(lower(trim(k.keyword)) in hay) > 0
    order by length(k.keyword) desc
  loop
    ids := ids || kid;
    words := words || w;
  end loop;

  -- Keywords the flow matched itself: add any that are new, so they show in the keyword list.
  if jsonb_typeof(p_email->'keywords') = 'array' then
    for w in select trim(x) from jsonb_array_elements_text(p_email->'keywords') x where trim(x) <> '' and char_length(trim(x)) <= 200 loop
      kid := null;
      select id into kid from public.junk_keywords where user_id = uid and lower(trim(keyword)) = lower(w);
      if kid is null then
        insert into public.junk_keywords (user_id, keyword) values (uid, w) returning id into kid;
      end if;
      if not kid = any(ids) then
        ids := ids || kid;
        words := words || w;
      end if;
    end loop;
  end if;

  if cardinality(ids) = 0 then
    return jsonb_build_object('ok', true, 'action', 'keep', 'reason', 'no_match', 'whitelisted', false, 'message', 'No keyword matched, so nothing was saved.');
  end if;

  insert into public.junk_emails (user_id, account, sender, sender_name, subject, body, body_type, received_at, message_id, source)
  values (uid, v_account, v_from, v_name, v_subject, v_body, v_type, v_at, v_msg, 'flow')
  returning id into new_id;
  insert into public.junk_email_keywords (email_id, keyword_id, user_id)
  select new_id, k, uid from unnest(ids) k on conflict do nothing;

  return jsonb_build_object('ok', true, 'action', 'delete', 'reason', 'matched', 'id', new_id, 'whitelisted', false,
    'keywords', to_jsonb(words), 'message', format('Saved. Matched %s.', array_to_string(words, ', ')));
end;
$$;
revoke all on function public.junk_add_email(text, jsonb) from public;
grant execute on function public.junk_add_email(text, jsonb) to anon, authenticated;

create or replace function public.junk_check_whitelist(p_key text, p_address text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare uid uuid := public.junk_key_user(p_key); a text := public.junk_address(p_address);
begin
  if uid is null then return jsonb_build_object('ok', false, 'error', 'Unknown or missing API key.'); end if;
  return jsonb_build_object('ok', true, 'address', a, 'whitelisted', public.junk_whitelisted(uid, a));
end;
$$;
revoke all on function public.junk_check_whitelist(text, text) from public;
grant execute on function public.junk_check_whitelist(text, text) to anon, authenticated;

create or replace function public.junk_list_keywords(p_key text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare uid uuid := public.junk_key_user(p_key);
begin
  if uid is null then return jsonb_build_object('ok', false, 'error', 'Unknown or missing API key.'); end if;
  return jsonb_build_object('ok', true, 'keywords',
    coalesce((select jsonb_agg(keyword order by lower(keyword)) from public.junk_keywords where user_id = uid and active), '[]'::jsonb));
end;
$$;
revoke all on function public.junk_list_keywords(text) from public;
grant execute on function public.junk_list_keywords(text) to anon, authenticated;

-- Emails waiting to be restored, oldest request first, with a ready-made subject and body for an
-- Outlook "Send an email" step.
create or replace function public.junk_restore_queue(p_key text, p_account text default '', p_limit integer default 25)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare uid uuid := public.junk_key_user(p_key);
begin
  if uid is null then return jsonb_build_object('ok', false, 'error', 'Unknown or missing API key.'); end if;
  return jsonb_build_object('ok', true, 'emails', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', e.id, 'account', e.account, 'from', e.sender, 'fromName', e.sender_name, 'subject', e.subject,
      'body', e.body, 'bodyType', e.body_type, 'receivedAt', e.received_at, 'messageId', e.message_id,
      'restoreSubject', e.subject,
      'restoreBody',
        '<div style="font:13px sans-serif;color:#555;border-bottom:1px solid #ddd;padding:6px 0;margin-bottom:12px">Restored from Junk. Originally from '
        || replace(replace(case when e.sender_name <> '' then e.sender_name || ' <' || e.sender || '>' else e.sender end, '<', '&lt;'), '>', '&gt;')
        || ', received ' || to_char(e.received_at at time zone 'America/Phoenix', 'Mon DD, YYYY HH12:MI AM') || '.</div>'
        || case when e.body_type = 'text' then '<pre style="white-space:pre-wrap;font:inherit">' || replace(replace(replace(e.body, '&', '&amp;'), '<', '&lt;'), '>', '&gt;') || '</pre>' else e.body end
    ) order by e.restore_requested_at)
    from (
      select * from public.junk_emails
      where user_id = uid and status = 'restoring' and (coalesce(p_account, '') = '' or account = lower(trim(p_account)))
      order by restore_requested_at
      limit greatest(1, least(coalesce(p_limit, 25), 100))
    ) e
  ), '[]'::jsonb));
end;
$$;
revoke all on function public.junk_restore_queue(text, text, integer) from public;
grant execute on function public.junk_restore_queue(text, text, integer) to anon, authenticated;

-- The restore flow reports back: restored, or failed with a reason.
create or replace function public.junk_restore_done(p_key text, p_id uuid, p_ok boolean default true, p_error text default '')
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare uid uuid := public.junk_key_user(p_key); n integer;
begin
  if uid is null then return jsonb_build_object('ok', false, 'error', 'Unknown or missing API key.'); end if;
  update public.junk_emails
  set status = case when coalesce(p_ok, true) then 'restored' else 'failed' end,
      restored_at = case when coalesce(p_ok, true) then now() else restored_at end,
      restore_error = case when coalesce(p_ok, true) then '' else left(coalesce(p_error, ''), 2000) end,
      updated_at = now()
  where id = p_id and user_id = uid;
  get diagnostics n = row_count;
  if n = 0 then return jsonb_build_object('ok', false, 'error', 'No such email.'); end if;
  return jsonb_build_object('ok', true, 'id', p_id, 'status', case when coalesce(p_ok, true) then 'restored' else 'failed' end);
end;
$$;
revoke all on function public.junk_restore_done(text, uuid, boolean, text) from public;
grant execute on function public.junk_restore_done(text, uuid, boolean, text) to anon, authenticated;

-- ---------- for the app (signed in; row level security applies) ----------

-- Queues emails for the restore flow and whitelists their senders.
create or replace function public.junk_request_restore(p_ids uuid[])
returns jsonb language plpgsql volatile security invoker set search_path = '' as $$
declare n integer; added text[];
begin
  update public.junk_emails
  set status = 'restoring', restore_requested_at = now(), restore_error = '', updated_at = now()
  where id = any(p_ids) and user_id = (select auth.uid()) and status <> 'restored';
  get diagnostics n = row_count;
  with s as (
    select distinct sender from public.junk_emails
    where id = any(p_ids) and user_id = (select auth.uid()) and sender ~ '^[^@\s]+@[^@\s]+$'
  ), ins as (
    insert into public.junk_whitelist (user_id, address, source, note)
    select (select auth.uid()), sender, 'restore', 'Added when an email was restored' from s
    on conflict (user_id, address) do nothing
    returning address
  )
  select coalesce(array_agg(address), '{}') into added from ins;
  return jsonb_build_object('ok', true, 'queued', n, 'whitelisted', to_jsonb(added));
end;
$$;
revoke all on function public.junk_request_restore(uuid[]) from public, anon;
grant execute on function public.junk_request_restore(uuid[]) to authenticated;

-- Distinct mailboxes, for the account filter.
create or replace function public.junk_accounts()
returns table (account text, emails bigint) language sql stable security invoker set search_path = '' as $$
  select account, count(*) from public.junk_emails where user_id = (select auth.uid()) group by account order by account;
$$;
revoke all on function public.junk_accounts() from public, anon;
grant execute on function public.junk_accounts() to authenticated;
