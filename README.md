# Junk

Advanced junk email filter for Chris’s and Tamara’s Outlook.com mailboxes.

A Power Automate flow sends every email in each junk folder to Junk. Junk checks the whitelist and the keywords, saves the email if a keyword matches, and tells the flow to delete it or keep it. In the app you can search the saved emails, see which keywords catch the most mail, read an email, and restore it. Restoring adds the sender to the whitelist so the flow leaves their mail alone next time.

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
| GET | `/api/restore/pending?account=&limit=25` | `{ ok, emails: [{ id, account, from, fromName, subject, body, bodyType, receivedAt, messageId, restoreSubject, restoreBody }] }` |
| POST | `/api/restore/done` | Body `{ id, ok: true }` or `{ id, ok: false, error }` |
| GET | `/api/ping` | Health check, no key |

### Restoring

The original email is deleted from Outlook, so it can’t be moved back. Instead, a second flow (Recurrence, every 15 minutes) reads `/api/restore/pending` for a mailbox, sends each email to that mailbox with Outlook.com “Send an email (V2)” using `restoreSubject` and `restoreBody` (optionally with Reply To set to `from`), then posts `/api/restore/done`. The restored copy arrives from the mailbox itself, with a line at the top saying who originally sent it and when.

## Dataverse

Settings, Dataverse imports the junk emails, keywords and whitelist the old flow saved to Dataverse, after a preview. Rows keep their Dataverse id, so importing again updates them. After the first import, Sync reads only rows created or changed since the last import or sync. Keyword counts aren’t copied: Junk counts the emails linked to each keyword.

Uses the Entra app `18c75187-3491-4b70-9a49-36d936b97b4a`. Its single-page application redirect URIs are `https://junk.cjbrowning7.workers.dev/auth-redirect.html` and `https://kanaloa2.github.io/Junk/auth-redirect.html`.

### Running the import on the server

Settings, Dataverse, Run on the server starts the import (or a sync) as a job in the `dataverse-import` Supabase edge function, so it keeps going with Junk closed or the phone locked. Each run works for about 90 seconds and saves after every page of emails, then starts the next run. A database schedule (`junk-import-restart`, every 2 minutes) restarts a job whose run was lost. When a job ends, every device that turned on notifications gets a web push (on iPhone, Junk has to be added to the Home Screen first).

The server reads Dataverse as Junk's Entra app, not as you, so it needs:

1. A client secret on Junk's Entra app, saved as the edge function secret `DATAVERSE_CLIENT_SECRET`.
2. Junk's app added to the Dataverse environment as an application user, with a security role that can read the junk email, keyword and whitelist tables.

The function bundles the shared import code: after changing `src/server/importJob.ts` or what it uses, run `npm run build:function` and redeploy the function.

## Development

```
npm install
npm test
npm run build
npx wrangler deploy
```
