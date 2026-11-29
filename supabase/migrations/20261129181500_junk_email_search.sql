-- Fast email search. Searching the raw HTML bodies of thousands of emails timed out, so each
-- email keeps a plain-text copy of its subject, sender and body (lowercased, capped at 20,000
-- characters) with a trigram index that makes "contains" searches fast.

create extension if not exists pg_trgm with schema extensions;

create or replace function public.junk_search_text(p_subject text, p_sender text, p_sender_name text, p_body text)
returns text language sql immutable parallel safe set search_path = '' as $$
  select left(lower(regexp_replace(
    coalesce(p_subject, '') || ' ' || coalesce(p_sender, '') || ' ' || coalesce(p_sender_name, '') || ' ' ||
    regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(
      left(coalesce(p_body, ''), 400000),
      '<(style|script|head).*?</\1\s*>', ' ', 'gi'),
      '<[^>]*>', ' ', 'g'),
      '&nbsp;|&#160;', ' ', 'gi'),
      '&amp;', '&', 'gi'),
      '&lt;', '<', 'gi'),
      '&gt;', '>', 'gi'),
      '&quot;', '"', 'gi'),
      '&#39;|&apos;', '''', 'gi'),
      '&#?[a-z0-9]+;', ' ', 'gi'),
    '\s+', ' ', 'g')), 20000)
$$;

alter table public.junk_emails add column if not exists search_text text;

create or replace function public.junk_emails_search_text()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.search_text := public.junk_search_text(new.subject, new.sender, new.sender_name, new.body);
  return new;
end;
$$;

drop trigger if exists junk_emails_search_text on public.junk_emails;
create trigger junk_emails_search_text before insert or update of subject, sender, sender_name, body
  on public.junk_emails for each row execute function public.junk_emails_search_text();

update public.junk_emails set search_text = public.junk_search_text(subject, sender, sender_name, body) where search_text is null;

create index if not exists junk_emails_search_trgm on public.junk_emails using gin (search_text extensions.gin_trgm_ops);
