-- Every night at midnight (Phoenix time, which has no daylight saving: 07:00 UTC), junk emails a year
-- old or older are deleted for good, and the mail-accounts function sends each person a notification
-- with how many went. An email's age is its received date, or when Junk saved it if it has none.
-- Only emails still marked junk go: restored ones, and ones being restored or whose restore failed, stay.

create or replace function public.junk_purge_old(p_before timestamptz default now() - interval '1 year')
returns table (user_id uuid, deleted bigint)
language sql security definer set search_path = '' as $$
  with gone as (
    delete from public.junk_emails e
    where e.status = 'junk' and coalesce(e.received_at, e.created_at) <= p_before
    returning e.user_id
  )
  select g.user_id, count(*)::bigint from gone g group by g.user_id;
$$;
revoke all on function public.junk_purge_old(timestamptz) from public, anon, authenticated;
grant execute on function public.junk_purge_old(timestamptz) to service_role;

create or replace function public.junk_purge_tick()
returns bigint language plpgsql security definer set search_path = '' as $$
declare k text;
begin
  select decrypted_secret into k from vault.decrypted_secrets where name = 'junk_import_internal';
  return net.http_post(
    url := 'https://hpyjxwmfxjopbvojagqe.supabase.co/functions/v1/mail-accounts',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-junk-internal', k),
    body := '{"action":"purge"}'::jsonb,
    timeout_milliseconds := 30000
  );
end;
$$;
revoke all on function public.junk_purge_tick() from public, anon, authenticated;

select cron.schedule('junk-purge-old', '0 7 * * *', 'select public.junk_purge_tick()');
