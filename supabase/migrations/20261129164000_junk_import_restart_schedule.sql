create extension if not exists pg_net;
create extension if not exists pg_cron;

-- Every 2 minutes, ask the import function to restart any job whose run stopped without starting the next.
create or replace function public.junk_import_tick()
returns bigint language plpgsql security definer set search_path = '' as $$
declare k text;
begin
  if not exists (select 1 from public.junk_import_jobs where status = 'running' and updated_at < now() - interval '4 minutes') then
    return null;
  end if;
  select decrypted_secret into k from vault.decrypted_secrets where name = 'junk_import_internal';
  return net.http_post(
    url := 'https://hpyjxwmfxjopbvojagqe.supabase.co/functions/v1/dataverse-import',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-junk-internal', k),
    body := '{"action":"tick"}'::jsonb
  );
end;
$$;
revoke all on function public.junk_import_tick() from public, anon, authenticated;

select cron.schedule('junk-import-restart', '*/2 * * * *', 'select public.junk_import_tick()');
