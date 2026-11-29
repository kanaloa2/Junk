-- Imported emails (from Dataverse) restore through a connected mail account with the same address.
-- An email waiting to be restored is linked to the account whose address matches its mailbox, both
-- when the restore is asked for and every 5 minutes (so adding the account later picks it up).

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
    and lower(trim(e.account)) = a.address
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
    and e.mail_account_id is null and a.user_id = e.user_id and lower(trim(e.account)) = a.address;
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
