-- The nightly cleanup now works like the old Power Automate flow: at midnight Phoenix time it deletes
-- every junk email from that same date a year ago, and anything older. So at midnight on Dec 2, 2026
-- it deletes everything received before Dec 3, 2025 (Phoenix time), not only what is a full year old.

create or replace function public.junk_purge_old(
  p_before timestamptz default (
    (date_trunc('day', now() at time zone 'America/Phoenix') + interval '1 day' - interval '1 year')
    at time zone 'America/Phoenix'
  )
)
returns table (user_id uuid, deleted bigint)
language sql security definer set search_path = '' as $$
  with gone as (
    delete from public.junk_emails e
    where e.status = 'junk' and coalesce(e.received_at, e.created_at) < p_before
    returning e.user_id
  )
  select g.user_id, count(*)::bigint from gone g group by g.user_id;
$$;
revoke all on function public.junk_purge_old(timestamptz) from public, anon, authenticated;
grant execute on function public.junk_purge_old(timestamptz) to service_role;
