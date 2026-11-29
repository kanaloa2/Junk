-- Keep each save fast: build the search copy from at most the first 100,000 characters of a body
-- (was 400,000). Very large HTML emails made the import's saves hit the database's 8 second limit.

create or replace function public.junk_search_text(p_subject text, p_sender text, p_sender_name text, p_body text)
returns text language sql immutable parallel safe set search_path = '' as $$
  select left(lower(regexp_replace(
    coalesce(p_subject, '') || ' ' || coalesce(p_sender, '') || ' ' || coalesce(p_sender_name, '') || ' ' ||
    regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(
      left(coalesce(p_body, ''), 100000),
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
