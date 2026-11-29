# Junk

Advanced junk email filter for Chris’s and Tamara’s Outlook.com mailboxes.

Junk checks your mailboxes itself (Settings, Mail accounts), or a Power Automate flow sends every email in each junk folder to Junk. Junk checks the whitelist and the keywords, saves the email if a keyword matches, and tells the flow to delete it or keep it. In the app you can search the saved emails, see which keywords catch the most mail, read an email, and restore it. Restoring puts it back in that mailbox's inbox and adds the sender to the whitelist so their mail is left alone next time.

- App: https://junk.cjbrowning7.workers.dev (also https://kanaloa2.github.io/Junk/, without the API)
- Database: the shared Supabase project, tables starting with `junk_` (see `supabase/migrations`)
- Sign in with the same account as Packlist, Pickup and CatLog

## API (for Power Automate)

Make a key in Settings, Power Automate, and send it as the `x-junk-key` header (or `?k=`). Only its SHA-256 hash is stored. Every answer is JSON.

| Method | Address | What it does |
| --- | --- | --- |
| POST | `/api/junk?account=MAILBOX` | Body: the Outlook trigger’s output (`triggerBody()`), or `{ account, from, fromName, subject, body, bodyType, receivedAt, messageId, keywords? }`. Answers `{ ok, action: "delete" \| "keep", reason: "matched" \| "duplicate" \| "whitelisted" \| "no_match", id, keywords, whitelisted }`. |
| GET | `/api/whitelist?email=ADDRESS` | `{ ok, address, whitelisted }` |
| GET | `/api/keywords` | `{ ok, keywords: [...] }` (active ones) |
| GET | `/api/ping` | Health check, no key |

### Restoring

Restoring no longer goes through Power Automate. Junk restores every email itself, through the connected mail account for its mailbox (see Mail accounts below).

## Dataverse

Settings, Dataverse imports the junk emails, keywords and whitelist the old flow saved to Dataverse, after a preview. Rows keep their Dataverse id, so importing again updates them. After the first import, Sync reads only rows created or changed since the last import or sync. Keyword counts aren’t copied: Junk counts the emails linked to each keyword.

Uses the Entra app `18c75187-3491-4b70-9a49-36d936b97b4a`. Its single-page application redirect URIs are `https://junk.cjbrowning7.workers.dev/auth-redirect.html` and `https://kanaloa2.github.io/Junk/auth-redirect.html`.

### Running the import on the server

Settings, Dataverse, Run on the server starts the import (or a sync) as a job in the `dataverse-import` Supabase edge function, so it keeps going with Junk closed or the phone locked. Each run works for about 90 seconds and saves after every page of emails, then starts the next run. A database schedule (`junk-import-restart`, every 2 minutes) restarts a job whose run was lost. When a job ends, every device that turned on notifications gets a web push (on iPhone, Junk has to be added to the Home Screen first).

The server reads Dataverse as Junk's Entra app, not as you, so it needs:

1. A client secret on Junk's Entra app, saved as the edge function secret `DATAVERSE_CLIENT_SECRET`.
2. Junk's app added to the Dataverse environment as an application user, with a security role that can read the junk email, keyword and whitelist tables.

The function bundles the shared import code: after changing `src/server/importJob.ts` or what it uses, run `npm run build:function` and redeploy the function.

## Mail accounts

Settings, Mail accounts lets Junk check mailboxes itself, in place of the Power Automate flow. Add an Outlook account by signing in with Microsoft, or a Gmail, iCloud or other IMAP account with an app password (Gmail: turn on 2-Step Verification and make an app password; iCloud: make an app-specific password at account.apple.com). Then pick the folders to watch. Junk starts each folder from now, so mail that was already there is left alone.

Every 5 minutes a database schedule (`junk-mail-check`) calls the `mail-accounts` edge function, which reads new mail in each watched folder. An email from a sender who isn't whitelisted, with a keyword in its sender, subject or body, is saved and linked to the keywords. **Delete matches** starts off for every account: while it's off the original stays where it is. Turned on, the original goes to that account's trash (Deleted Items in Outlook) and is then deleted from the trash too, so it's gone from the mailbox. If that last step fails, it stays in the trash.

**Scan now** on the Junk page runs the same check for every connected account right away, between the 5 minute checks. Adding a keyword also checks the mail already in each watched folder of every connected account (the newest 200 emails in each), with the same rules: whitelisted senders are left alone, emails Junk already saved aren't saved again, and with Delete matches on, matches are deleted. That scan runs in the background and doesn't add to the account's checked count.

Restoring a saved email from a mail account whitelists the sender and moves the original back to that account's inbox if it's still in the trash or the folder it came from. Once it's gone, Junk puts a new copy in the inbox from what it saved: the same sender, subject, date and body, unread, without attachments or the original recipients. Outlook copies are made with Graph (as received mail, not drafts); IMAP copies with APPEND. Emails imported from Dataverse restore the same way, through the connected account with their mailbox's address (on Outlook, Junk first looks for the original by its Outlook id). An email whose mailbox isn't connected waits until you add it in Settings, and goes back within 5 minutes after that. One mailbox can get mail for several addresses (an Outlook.com account with a live.com alias, say): each account lists its other addresses under **Also gets mail for**, filled in from Microsoft for Outlook accounts and editable by hand, and emails sent to any of them restore through that account. There's no Power Automate restore flow any more. Turn off the Power Automate flow for a mailbox once Junk checks it, so the same mail isn't handled twice.

Sign-ins (Outlook refresh tokens, app passwords) are kept in Supabase Vault as `junk_mail_<account id>` and never sent to the app.

Outlook sign-in uses Junk's Entra app (or `MS_MAIL_CLIENT_ID` and `MS_MAIL_CLIENT_SECRET`, if set), which needs:

1. Supported account types including personal Microsoft accounts.
2. A Web redirect URI `https://hpyjxwmfxjopbvojagqe.supabase.co/functions/v1/mail-accounts`.
3. Delegated Microsoft Graph permissions `offline_access`, `User.Read` and `Mail.ReadWrite`.
4. A client secret, saved as the edge function secret `DATAVERSE_CLIENT_SECRET` (shared with the Dataverse import) or `MS_MAIL_CLIENT_SECRET`.

After changing `src/server/mailCheck.ts`, `graph.ts` or `imap.ts`, run `npm run build:function` and redeploy `mail-accounts` (with JWT verification off: it checks the user itself, and Microsoft's sign-in comes back to it).

## Development

```
npm install
npm test
npm run build
npx wrangler deploy
```
