-- The Junk page's mailbox chips: an address a connected account also gets mail for (one of its aliases)
-- is shown as part of that account's mailbox, with the addresses it covers so the list can filter by all of them.
drop function if exists public.junk_accounts();

create function public.junk_accounts()
returns table (account text, emails bigint, addresses text[]) language sql stable security invoker set search_path = '' as $$
  with e as (
    select e.account as raw, count(*) as n
    from public.junk_emails e
    where e.user_id = (select auth.uid())
    group by e.account
  ), m as (
    select e.raw, e.n, coalesce((
      select a.address
      from public.junk_mail_accounts a
      where a.user_id = (select auth.uid())
        and (lower(trim(e.raw)) = a.address or lower(trim(e.raw)) = any(a.aliases))
      order by (lower(trim(e.raw)) = a.address) desc, a.created_at
      limit 1
    ), e.raw) as box
    from e
  )
  select box, sum(n)::bigint, array_agg(raw order by raw)
  from m
  group by box
  order by box;
$$;

revoke all on function public.junk_accounts() from public, anon;
grant execute on function public.junk_accounts() to authenticated;
