-- Mail accounts that Junk checks itself (Outlook through Microsoft Graph, Gmail, iCloud and other
-- IMAP mailboxes with an app password), in place of the Power Automate flow.
--
-- The mail-accounts edge function does all the work as the service role: it adds accounts, checks the
-- watched folders every 5 minutes, saves matching mail as junk, moves the original to that account's
-- trash when the account's "delete matches" switch is on (it starts off), and moves restored mail
-- back to the inbox. The app only reads accounts here; every change goes through the function.
--
-- Each account's sign-in (an Outlook refresh token or an app password) is kept in Vault, readable
-- only by the service role, never in a table the app can read.

create table public.junk_mail_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('outlook', 'gmail', 'icloud', 'imap')),
  address text not null check (address = lower(trim(address)) and char_length(address) between 3 and 320),
  imap_host text check (char_length(imap_host) <= 255),
  imap_port integer check (imap_port between 1 and 65535),
  -- The folders Junk watches: [{ "id": "…", "name": "Junk Email" }]. Graph folder ids, or IMAP paths.
  folders jsonb not null default '[]'::jsonb check (jsonb_typeof(folders) = 'array' and pg_column_size(folders) <= 100000),
  -- Where each watched folder was last read up to, by folder id.
  cursors jsonb not null default '{}'::jsonb check (jsonb_typeof(cursors) = 'object' and pg_column_size(cursors) <= 200000),
  -- Off: matches are saved and the original stays where it is. On: the original goes to the trash.
  delete_matches boolean not null default false,
  enabled boolean not null default true,
  -- ok, error (the last check failed), signin (the account needs signing in again or a new app password)
  status text not null default 'ok' check (status in ('ok', 'error', 'signin')),
  last_error text check (char_length(last_error) <= 2000),
  last_checked_at timestamptz,
  checked_count integer not null default 0,
  caught_count integer not null default 0,
  -- Set while a check runs, so two runs never work on the same account at once.
  checking_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, address)
);
create index on public.junk_mail_accounts (enabled, last_checked_at);
alter table public.junk_mail_accounts enable row level security;
alter table public.junk_mail_accounts force row level security;
revoke all on public.junk_mail_accounts from anon, authenticated;
grant select (id, user_id, kind, address, imap_host, imap_port, folders, delete_matches, enabled, status, last_error,
  last_checked_at, checked_count, caught_count, created_at, updated_at) on public.junk_mail_accounts to authenticated;
create policy "Junk mail accounts: owner reads" on public.junk_mail_accounts for select to authenticated using (user_id = (select auth.uid()));

-- Outlook sign-ins in progress (the state Microsoft sends back), for the function only.
create table public.junk_mail_oauth_states (
  state text primary key check (char_length(state) between 20 and 200),
  user_id uuid not null references auth.users (id) on delete cascade,
  account_id uuid references public.junk_mail_accounts (id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.junk_mail_oauth_states enable row level security;
alter table public.junk_mail_oauth_states force row level security;
revoke all on public.junk_mail_oauth_states from anon, authenticated;

-- Which account a junk email came from, and where its original is now.
alter table public.junk_emails
  add column mail_account_id uuid references public.junk_mail_accounts (id) on delete set null,
  -- left: still where it arrived. trashed: in the account's trash. inbox: moved back to the inbox.
  add column mail_state text check (mail_state in ('left', 'trashed', 'inbox')),
  -- How to find the original: { "folder": "…", "id": "…" } (Graph) or { "folder", "uid", "uidValidity", "messageId" } (IMAP).
  add column mail_ref jsonb check (mail_ref is null or pg_column_size(mail_ref) <= 4000);
create index on public.junk_emails (mail_account_id) where mail_account_id is not null;
create index junk_emails_mail_restoring on public.junk_emails (restore_requested_at) where status = 'restoring' and mail_account_id is not null;

-- ---------- sign-ins in Vault (service role only) ----------

create or replace function public.junk_mail_secret(p_account uuid)
returns text language sql stable security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'junk_mail_' || p_account::text;
$$;

create or replace function public.junk_mail_set_secret(p_account uuid, p_secret text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare sid uuid;
begin
  if p_secret is null or p_secret = '' then raise exception 'Empty sign-in'; end if;
  select id into sid from vault.secrets where name = 'junk_mail_' || p_account::text;
  if sid is null then
    perform vault.create_secret(p_secret, 'junk_mail_' || p_account::text, 'Junk mail account sign-in');
  else
    perform vault.update_secret(sid, p_secret);
  end if;
end;
$$;

create or replace function public.junk_mail_delete_secret(p_account uuid)
returns void language sql volatile security definer set search_path = '' as $$
  delete from vault.secrets where name = 'junk_mail_' || p_account::text;
$$;

revoke all on function public.junk_mail_secret(uuid) from public, anon, authenticated;
revoke all on function public.junk_mail_set_secret(uuid, text) from public, anon, authenticated;
revoke all on function public.junk_mail_delete_secret(uuid) from public, anon, authenticated;
grant execute on function public.junk_mail_secret(uuid) to service_role;
grant execute on function public.junk_mail_set_secret(uuid, text) to service_role;
grant execute on function public.junk_mail_delete_secret(uuid) to service_role;

-- ---------- checking one email (service role only) ----------

-- The same rules as junk_add_email (the flow's): a whitelisted sender is left alone; otherwise every
-- active keyword found in the sender, subject or body counts, and a match is saved as junk.
--   p_email: { from, fromName, subject, body, bodyType, receivedAt, messageId }
-- Answers { action: "delete" | "keep", reason, id, keywords, mailState } where mailState is the saved
-- email's mail_state (for a duplicate, so the caller knows whether the original was already moved).
create or replace function public.junk_mail_save(p_account uuid, p_email jsonb, p_ref jsonb)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  acc public.junk_mail_accounts;
  v_from text := public.junk_address(coalesce(p_email->>'from', ''));
  v_name text := left(trim(coalesce(p_email->>'fromName', '')), 500);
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
  dup public.junk_emails;
begin
  select * into acc from public.junk_mail_accounts where id = p_account;
  if acc.id is null then raise exception 'No such mail account'; end if;
  begin
    v_at := coalesce(nullif(p_email->>'receivedAt', '')::timestamptz, now());
  exception when others then
    v_at := now();
  end;

  if public.junk_whitelisted(acc.user_id, v_from) then
    return jsonb_build_object('action', 'keep', 'reason', 'whitelisted');
  end if;

  if v_msg is not null then
    select * into dup from public.junk_emails where user_id = acc.user_id and account = acc.address and message_id = v_msg;
    if dup.id is not null then
      -- Already saved. Leave it alone if it was restored (it may be back in a watched folder).
      if dup.status in ('restoring', 'restored') then
        return jsonb_build_object('action', 'keep', 'reason', 'restored', 'id', dup.id);
      end if;
      return jsonb_build_object('action', 'delete', 'reason', 'duplicate', 'id', dup.id, 'mailState', dup.mail_state);
    end if;
  end if;

  hay := lower(v_from || ' ' || v_name || ' ' || v_subject || ' ' || public.junk_plain(v_body));
  for kid, w in
    select k.id, k.keyword from public.junk_keywords k
    where k.user_id = acc.user_id and k.active and position(lower(trim(k.keyword)) in hay) > 0
    order by length(k.keyword) desc
  loop
    ids := ids || kid;
    words := words || w;
  end loop;

  if cardinality(ids) = 0 then
    return jsonb_build_object('action', 'keep', 'reason', 'no_match');
  end if;

  insert into public.junk_emails (user_id, account, sender, sender_name, subject, body, body_type, received_at, message_id, source, mail_account_id, mail_state, mail_ref)
  values (acc.user_id, acc.address, v_from, v_name, v_subject, v_body, v_type, v_at, v_msg, 'mailbox', acc.id, 'left', p_ref)
  returning id into new_id;
  insert into public.junk_email_keywords (email_id, keyword_id, user_id)
  select new_id, k, acc.user_id from unnest(ids) k on conflict do nothing;

  return jsonb_build_object('action', 'delete', 'reason', 'matched', 'id', new_id, 'keywords', to_jsonb(words), 'mailState', 'left');
end;
$$;
revoke all on function public.junk_mail_save(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.junk_mail_save(uuid, jsonb, jsonb) to service_role;

-- ---------- the restore flow leaves mailbox mail to the function ----------

-- Same as before, except emails from a mail account Junk checks itself: the function moves those back.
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
      where user_id = uid and status = 'restoring' and mail_account_id is null
        and (coalesce(p_account, '') = '' or account = lower(trim(p_account)))
      order by restore_requested_at
      limit greatest(1, least(coalesce(p_limit, 25), 100))
    ) e
  ), '[]'::jsonb));
end;
$$;
revoke all on function public.junk_restore_queue(text, text, integer) from public;
grant execute on function public.junk_restore_queue(text, text, integer) to anon, authenticated;

-- ---------- every 5 minutes ----------

create or replace function public.junk_mail_tick()
returns bigint language plpgsql security definer set search_path = '' as $$
declare k text;
begin
  if not exists (select 1 from public.junk_mail_accounts where enabled and jsonb_array_length(folders) > 0)
     and not exists (select 1 from public.junk_emails where status = 'restoring' and mail_account_id is not null) then
    return null;
  end if;
  select decrypted_secret into k from vault.decrypted_secrets where name = 'junk_import_internal';
  return net.http_post(
    url := 'https://hpyjxwmfxjopbvojagqe.supabase.co/functions/v1/mail-accounts',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-junk-internal', k),
    body := '{"action":"tick"}'::jsonb,
    timeout_milliseconds := 10000
  );
end;
$$;
revoke all on function public.junk_mail_tick() from public, anon, authenticated;

select cron.schedule('junk-mail-check', '*/5 * * * *', 'select public.junk_mail_tick()');
