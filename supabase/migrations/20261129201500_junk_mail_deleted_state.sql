-- Delete matches now also deletes the email from the account's trash, so an email can be gone from the
-- mailbox ('deleted'). Restore then puts a new copy in the inbox from what Junk saved.
alter table public.junk_emails drop constraint if exists junk_emails_mail_state_check;
alter table public.junk_emails
  add constraint junk_emails_mail_state_check check (mail_state in ('left', 'trashed', 'deleted', 'inbox'));
