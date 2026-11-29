-- One mailbox can get mail for several addresses (an Outlook.com account with a live.com alias, say).
-- Each mail account keeps its other addresses, and a restore of an email sent to any of them goes
-- through that account. Outlook accounts fill this in from Microsoft once; it can also be edited.

alter table public.junk_mail_accounts
  add column if not exists aliases text[] not null default '{}',
  add column if not exists aliases_checked_at timestamptz;
grant select (aliases) on public.junk_mail_accounts to authenticated;

create or replace function public.junk_mail_link_restores(p_user uuid default null)
returns integer language plpgsql volatile security definer set search_path = '' as $$
declare n integer;
begin
  update public.junk_emails e
  set mail_account_id = a.id, updated_at = now()
  from public.junk_mail_accounts a
  where e.mail_account_id is null
    and e.status = 'restoring'
    and e.user_id = a.user_id
    and (lower(trim(e.account)) = a.address or lower(trim(e.account)) = any(a.aliases))
    and (p_user is null or e.user_id = p_user);
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function public.junk_mail_link_restores(uuid) from public, anon, authenticated;

create or replace function public.junk_request_restore(p_ids uuid[])
returns jsonb language plpgsql volatile security invoker set search_path = '' as $$
declare n integer; added text[];
begin
  update public.junk_emails
  set status = 'restoring', restore_requested_at = now(), restore_error = '', updated_at = now()
  where id = any(p_ids) and user_id = (select auth.uid()) and status <> 'restored';
  get diagnostics n = row_count;
  -- Only the caller's own emails and accounts are linked.
  update public.junk_emails e
  set mail_account_id = a.id
  from public.junk_mail_accounts a
  where e.id = any(p_ids) and e.user_id = (select auth.uid()) and e.status = 'restoring'
    and e.mail_account_id is null and a.user_id = e.user_id
    and (lower(trim(e.account)) = a.address or lower(trim(e.account)) = any(a.aliases));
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
