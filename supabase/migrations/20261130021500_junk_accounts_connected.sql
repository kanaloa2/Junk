-- Every connected mail account gets a mailbox chip on the Junk page, even before Junk has caught anything in it.
create or replace function public.junk_accounts()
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
    union all
    -- Connected accounts with nothing saved yet.
    select a.address, 0, a.address
    from public.junk_mail_accounts a
    where a.user_id = (select auth.uid())
      and not exists (select 1 from e where lower(trim(e.raw)) = a.address or lower(trim(e.raw)) = any(a.aliases))
  )
  select box, sum(n)::bigint, array_agg(raw order by raw)
  from m
  group by box
  order by box;
$$;
