// Junk's own mail checking, in place of the Power Automate flow.
//
// Settings adds mail accounts here: Outlook by signing in with Microsoft (Graph, delegated, with a
// refresh token), Gmail, iCloud and other IMAP mailboxes with an app password. Each sign-in is kept
// in Vault. Every 5 minutes the database's junk-mail-check schedule calls the tick action, which
// checks each account's watched folders: a keyword match from a sender who isn't whitelisted is saved
// as junk, and with the account's "delete matches" switch on, the original goes to that account's
// trash and is then deleted from the trash. Restoring moves the original back to the account's inbox,
// or puts a copy back from what Junk saved once it's gone (the app also whitelists the sender).
// Emails imported from Dataverse restore through the connected account with their mailbox's address.
//
// Microsoft sends the sign-in back to this function (GET with ?code=&state=), so it runs without JWT
// verification and checks the user's token itself. The shared code is bundled into mail.js by
// scripts/build-function.mjs.
import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { ImapFlow } from 'npm:imapflow@1.7.8';
import PostalMime from 'npm:postal-mime@2.7.6';
import tls from 'node:tls';
import webpush from 'npm:web-push@3.6.7';
import {
  GraphMailbox,
  IMAP_HOSTS,
  ImapMailbox,
  MailError,
  authorizeUrl,
  checkAccount,
  cleanAliases,
  defaultFolder,
  errorMessage,
  friendlyImapError,
  purgeMessage,
  redeemCode,
  rescanAccount,
  restoreToInbox,
  scanMessage,
  type Account,
  type Cursor,
  type Folder,
  type ImapClient,
  type Mailbox,
  type MailStore,
  type Ref,
  type RestoreRow,
  type ScanLine,
} from './mail.js';

type Json = Record<string, unknown>;

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SELF = `${SUPABASE_URL}/functions/v1/mail-accounts`;
const APP = 'https://junk.cjbrowning7.workers.dev/#/settings';
const EMAILS_PAGE = 'https://junk.cjbrowning7.workers.dev/#/';
/** The public half of the key the server signs notifications with (the same as the Dataverse import's). */
const VAPID_PUBLIC = 'BNpdBguhwEBLDA7i7w6Z24AqtQhHJKCb8tjXjw2XgX6T6J39kYFggJ8JE6RjknZEdJJoKPsCzUMnh-4Wf0WOUH8';
const MS = {
  clientId: Deno.env.get('MS_MAIL_CLIENT_ID') || Deno.env.get('DATAVERSE_CLIENT_ID') || '18c75187-3491-4b70-9a49-36d936b97b4a',
  clientSecret: Deno.env.get('MS_MAIL_CLIENT_SECRET') || Deno.env.get('DATAVERSE_CLIENT_SECRET') || '',
  redirectUri: SELF,
};
/** How long one run may work, inside the platform's limit. */
const RUN_MS = 110_000;
const ACCOUNT_COLUMNS = 'id,user_id,kind,address,aliases,aliases_checked_at,imap_host,imap_port,folders,cursors,delete_matches,enabled,status,checked_count,caught_count';

function serviceKey(): string {
  const legacy = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (legacy) return legacy;
  try {
    const keys = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}') as Record<string, string>;
    return keys.default ?? Object.values(keys)[0] ?? '';
  } catch {
    return '';
  }
}

const db = createClient(SUPABASE_URL, serviceKey(), { auth: { persistSession: false, autoRefreshToken: false } });

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-junk-internal',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const reply = (body: Json, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

let secrets: { junk_import_internal?: string; junk_vapid_private?: string } | null = null;
async function serverSecrets() {
  if (!secrets) {
    const { data, error } = await db.rpc('junk_server_secrets');
    if (error) throw error;
    secrets = (data ?? {}) as typeof secrets;
  }
  return secrets!;
}
async function internal(): Promise<string> {
  return String((await serverSecrets()).junk_import_internal ?? '');
}

/** Sends a notification to every device that turned them on in Junk. Answers how many got it. */
async function notify(userId: string, message: { title: string; body: string; url?: string; tag?: string }): Promise<number> {
  const { data: subs } = await db.from('junk_push_subscriptions').select('id,endpoint,p256dh,auth').eq('user_id', userId);
  if (!subs?.length) return 0;
  const { junk_vapid_private } = await serverSecrets();
  if (!junk_vapid_private) return 0;
  webpush.setVapidDetails('https://junk.cjbrowning7.workers.dev', VAPID_PUBLIC, junk_vapid_private);
  let sent = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(message), { TTL: 86400, urgency: 'high' });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      // The device turned notifications off or the subscription expired.
      if (code === 404 || code === 410) await db.from('junk_push_subscriptions').delete().eq('id', s.id);
      else console.error('push failed', code, (e as Error).message);
    }
  }
  return sent;
}

interface AccountRow extends Account {
  user_id: string;
  kind: 'outlook' | 'gmail' | 'icloud' | 'imap';
  imap_host: string | null;
  imap_port: number | null;
  enabled: boolean;
  status: string;
  checked_count: number;
  caught_count: number;
  aliases: string[];
  aliases_checked_at: string | null;
}

// ---------- mailboxes ----------

async function secretOf(accountId: string): Promise<string> {
  const { data, error } = await db.rpc('junk_mail_secret', { p_account: accountId });
  if (error) throw error;
  return (data as string | null) ?? '';
}

async function setSecret(accountId: string, secret: string) {
  const { error } = await db.rpc('junk_mail_set_secret', { p_account: accountId, p_secret: secret });
  if (error) throw error;
}

async function parse(source: Uint8Array | string) {
  const p = await PostalMime.parse(source);
  return { from: p.from as { address?: string; name?: string } | undefined, subject: p.subject, messageId: p.messageId, html: p.html, text: p.text, date: p.date };
}

function imapMailbox(host: string, port: number, user: string, pass: string): ImapMailbox {
  const client = new ImapFlow({
    host,
    port,
    secure: true,
    auth: { user, pass },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    socketTimeout: 90_000,
  });
  return new ImapMailbox(client as unknown as ImapClient, parse);
}

function graphMailbox(accountId: string | null, refresh: string): GraphMailbox {
  return new GraphMailbox(MS, refresh, async (r) => {
    if (accountId) await setSecret(accountId, r);
  });
}

async function mailboxFor(a: AccountRow): Promise<Mailbox> {
  const secret = await secretOf(a.id);
  if (!secret) throw new MailError(a.kind === 'outlook' ? 'Sign in to this Outlook account again.' : 'Enter this account’s app password again.', true);
  if (a.kind === 'outlook') {
    if (!MS.clientSecret) throw new MailError('Outlook sign-in isn’t set up on the server yet.');
    return graphMailbox(a.id, secret);
  }
  const host = a.imap_host || IMAP_HOSTS[a.kind]?.host;
  if (!host) throw new MailError('This account has no mail server set.');
  return imapMailbox(host, a.imap_port || IMAP_HOSTS[a.kind]?.port || 993, a.address, secret);
}

// ---------- checking ----------

async function loadAccount(id: string, userId?: string): Promise<AccountRow | null> {
  let q = db.from('junk_mail_accounts').select(ACCOUNT_COLUMNS).eq('id', id);
  if (userId) q = q.eq('user_id', userId);
  const { data, error } = await q.maybeSingle();
  if (error) throw error;
  return (data as AccountRow | null) ?? null;
}

/** Claims an account so only one run works on it at a time. */
async function claim(id: string): Promise<AccountRow | null> {
  const now = new Date();
  const { data, error } = await db
    .from('junk_mail_accounts')
    .update({ checking_until: new Date(now.getTime() + 3 * 60_000).toISOString() })
    .eq('id', id)
    .or(`checking_until.is.null,checking_until.lt.${now.toISOString()}`)
    .select(ACCOUNT_COLUMNS);
  if (error) throw error;
  return (data?.[0] as AccountRow | undefined) ?? null;
}

async function patchAccount(id: string, patch: Json) {
  const { error } = await db.from('junk_mail_accounts').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id);
  if (error) throw error;
}

interface WaitingRow {
  id: string;
  mail_ref: Ref | null;
  mail_state: string | null;
  sender: string | null;
  sender_name: string | null;
  subject: string | null;
  body: string | null;
  body_type: string | null;
  received_at: string | null;
  message_id: string | null;
}

/**
 * An email imported from Dataverse came from the old flow, which read it with Outlook's own id. On an
 * Outlook account that id still finds the original if it's still in the mailbox (in Junk Email or
 * Deleted Items, say), so restore moves it back rather than adding a copy beside it.
 */
function importedRef(a: AccountRow, r: WaitingRow): Ref | null {
  const id = r.message_id ?? '';
  if (a.kind !== 'outlook' || !id || /[<>@\s]/.test(id) || id.length < 40) return null;
  return { folder: '', id };
}

async function restoreRows(a: AccountRow, ids?: string[]): Promise<RestoreRow[]> {
  let q = db
    .from('junk_emails')
    .select('id,mail_ref,mail_state,sender,sender_name,subject,body,body_type,received_at,message_id')
    .eq('mail_account_id', a.id)
    .eq('status', 'restoring')
    .order('restore_requested_at')
    .limit(50);
  if (ids?.length) q = q.in('id', ids);
  const { data, error } = await q;
  if (error) throw error;
  return ((data ?? []) as WaitingRow[]).map((r) => ({
    id: r.id,
    mail_ref: r.mail_ref ?? importedRef(a, r),
    mail_state: r.mail_state,
    email: {
      to: a.address,
      from: r.sender ?? '',
      fromName: r.sender_name ?? '',
      subject: r.subject ?? '',
      body: r.body ?? '',
      bodyType: r.body_type === 'text' ? 'text' : 'html',
      receivedAt: r.received_at ?? new Date().toISOString(),
      messageId: r.message_id ?? '',
    },
  }));
}

async function restoreDone(id: string, ok: boolean, ref: Ref | null, error: string) {
  const now = new Date().toISOString();
  const patch = ok
    ? { status: 'restored', restored_at: now, restore_error: '', mail_state: 'inbox', mail_ref: ref, updated_at: now }
    : { status: 'failed', restore_error: error.slice(0, 2000), updated_at: now };
  const { error: e } = await db.from('junk_emails').update(patch).eq('id', id).eq('status', 'restoring');
  if (e) throw e;
}

interface RunResult {
  busy?: boolean;
  checked?: number;
  caught?: number;
  trashed?: number;
  deleted?: number;
  restored?: number;
  restoreFailed?: number;
  more?: boolean;
  error?: string;
}

/**
 * One account's run: restores waiting for it first, then (unless only restoring) its watched folders.
 */
async function runAccount(id: string, opts: { deadline: number; restoreOnly?: boolean; restoreIds?: string[]; rescan?: boolean }): Promise<RunResult> {
  const a = await claim(id);
  if (!a) return { busy: true };
  const out: RunResult = {};
  let mailbox: Mailbox | null = null;
  try {
    if (a.kind === 'outlook' && !a.aliases_checked_at) {
      // Once per account: ask Microsoft which other addresses this mailbox gets mail for.
      mailbox = await mailboxFor(a);
      await learnAliases(a, mailbox as GraphMailbox);
    }
    const waiting = await restoreRows(a, opts.restoreIds);
    const checking = !opts.restoreOnly && a.enabled && a.folders.length > 0;
    if (!waiting.length && !checking) return out;
    mailbox = mailbox ?? (await mailboxFor(a));
    if (waiting.length) {
      const r = await restoreToInbox(waiting, mailbox, restoreDone);
      out.restored = r.restored;
      out.restoreFailed = r.failed;
    }
    if (checking) {
      a.cursors = a.cursors ?? {};
      const store: MailStore = {
        async save(email, ref) {
          const { data, error } = await db.rpc('junk_mail_save', { p_account: a.id, p_email: email, p_ref: ref });
          if (error) throw error;
          return data as { action: 'delete' | 'keep'; reason: string; id?: string; mailState?: string };
        },
        async moved(emailId, ref, state) {
          const { error } = await db.from('junk_emails').update({ mail_ref: ref, mail_state: state, updated_at: new Date().toISOString() }).eq('id', emailId);
          if (error) throw error;
        },
        async saveCursor() {
          await patchAccount(a.id, { cursors: a.cursors });
        },
      };
      const timeUp = () => Date.now() > opts.deadline;
      // A full scan looks at mail already in the folders (as for a new keyword); otherwise only new mail.
      const r = opts.rescan ? await rescanAccount(a, mailbox, store, { timeUp }) : await checkAccount(a, mailbox, store, { timeUp });
      Object.assign(out, r);
      await patchAccount(a.id, {
        last_checked_at: new Date().toISOString(),
        // A full scan looks at mail that was already counted, so it doesn't add to the checked count.
        checked_count: a.checked_count + (opts.rescan ? 0 : r.checked),
        caught_count: a.caught_count + r.caught,
        status: 'ok',
        last_error: null,
      });
    }
    return out;
  } catch (e) {
    const err = e instanceof MailError ? e : a.kind === 'outlook' ? new MailError(errorMessage(e)) : friendlyImapError(e);
    console.error('mail run', a.id, err.message);
    await patchAccount(a.id, { status: err.signin ? 'signin' : 'error', last_error: err.message.slice(0, 2000), last_checked_at: new Date().toISOString() }).catch(() => {});
    out.error = err.message;
    return out;
  } finally {
    await mailbox?.close().catch(() => {});
    await db.from('junk_mail_accounts').update({ checking_until: null }).eq('id', a.id);
  }
}

/** Adds the addresses Microsoft reports for this mailbox to its aliases, and links restores waiting for them. */
async function learnAliases(a: AccountRow, mb: GraphMailbox) {
  let found: string[] = [];
  try {
    found = await mb.addresses();
  } catch (e) {
    if (e instanceof MailError && e.signin) throw e;
    console.error('aliases', a.id, errorMessage(e));
  }
  const aliases = cleanAliases([...(a.aliases ?? []), ...found], a.address);
  await patchAccount(a.id, { aliases, aliases_checked_at: new Date().toISOString() });
  a.aliases = aliases;
  a.aliases_checked_at = new Date().toISOString();
  if (aliases.length) await db.rpc('junk_mail_link_restores', { p_user: a.user_id });
}

/** Scans these accounts one after another. An account another run is checking is tried again shortly. */
async function scanAll(accounts: { id: string; address: string; folders: Folder[] }[], rescan: boolean): Promise<ScanLine[]> {
  const deadline = Date.now() + RUN_MS;
  const lines: ScanLine[] = [];
  for (const acc of accounts) {
    let r = await runAccount(acc.id, { deadline, rescan });
    for (let i = 0; r.busy && i < 6 && Date.now() + 15_000 < deadline; i++) {
      await new Promise((ok) => setTimeout(ok, 10_000));
      r = await runAccount(acc.id, { deadline, rescan });
    }
    lines.push({
      address: acc.address,
      folders: acc.folders.map((f) => f.name.split('/').pop() || f.name),
      checked: r.checked ?? 0,
      caught: r.caught ?? 0,
      deleted: r.trashed ?? 0,
      error: r.error,
      busy: r.busy,
      more: r.more,
    });
  }
  return lines;
}

/** Scans in the background and sends a notification with what it checked and found. */
async function scanAndNotify(userId: string, accounts: { id: string; address: string; folders: Folder[] }[], rescan: boolean) {
  let lines: ScanLine[];
  try {
    lines = await scanAll(accounts, rescan);
  } catch (e) {
    console.error('scan', userId, errorMessage(e));
    await notify(userId, { title: 'Junk scan stopped', body: `Something went wrong: ${errorMessage(e).slice(0, 300)}`, url: EMAILS_PAGE, tag: 'junk-scan' }).catch(() => {});
    return;
  }
  await notify(userId, { ...scanMessage(lines, rescan), url: EMAILS_PAGE, tag: 'junk-scan' }).catch((e) => console.error('scan notify', errorMessage(e)));
}

/** Deletes junk from this day a year ago or earlier for good and tells each person how many went (nothing when none did). */
async function purgeOld() {
  const { data, error } = await db.rpc('junk_purge_old');
  if (error) {
    console.error('purge', errorMessage(error));
    return;
  }
  for (const row of (data ?? []) as { user_id: string; deleted: number }[]) {
    const n = Number(row.deleted) || 0;
    console.log('purge', row.user_id, n);
    if (n > 0) await notify(row.user_id, { ...purgeMessage(n), url: EMAILS_PAGE, tag: 'junk-purge' }).catch((e) => console.error('purge notify', errorMessage(e)));
  }
}

async function kick(action: string, extra: Json = {}) {
  const res = await fetch(SELF, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-junk-internal': await internal() },
    body: JSON.stringify({ action, ...extra }),
  });
  await res.body?.cancel();
}

/** Every 5 minutes: each account with folders to watch or mail to restore. */
async function tick(again = 0) {
  const deadline = Date.now() + RUN_MS;
  // Restores of imported emails wait for an account with their mailbox's address; link any that now have one.
  await db.rpc('junk_mail_link_restores', {});
  const { data: accounts } = await db.from('junk_mail_accounts').select('id,enabled,folders,status').order('last_checked_at', { ascending: true, nullsFirst: true }).limit(100);
  const { data: waiting } = await db.from('junk_emails').select('mail_account_id').eq('status', 'restoring').not('mail_account_id', 'is', null).limit(500);
  const restoring = new Set((waiting ?? []).map((w) => w.mail_account_id as string));
  let more = false;
  for (const acc of accounts ?? []) {
    // An account that needs signing in again waits for that, rather than failing every 5 minutes
    // (and making its mail server suspicious of repeated bad sign-ins).
    if (acc.status === 'signin') continue;
    const watch = acc.enabled && Array.isArray(acc.folders) && acc.folders.length > 0;
    if (!watch && !restoring.has(acc.id)) continue;
    if (Date.now() > deadline) {
      more = true;
      break;
    }
    const r = await runAccount(acc.id, { deadline });
    if (r.more) more = true;
  }
  // A backlog: keep going now rather than waiting for the next 5 minutes (a few times at most).
  if (more && again < 5) await kick('tick', { again: again + 1 });
}

// ---------- Outlook sign-in ----------

function randomState(): string {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function back(params: Record<string, string>): Response {
  return Response.redirect(`${APP}?${new URLSearchParams(params)}`, 302);
}

async function startOutlook(userId: string, accountId?: string): Promise<string> {
  let hint = '';
  if (accountId) {
    const a = await loadAccount(accountId, userId);
    if (!a || a.kind !== 'outlook') throw new MailError('No such Outlook account.');
    hint = a.address;
  }
  const state = randomState();
  await db.from('junk_mail_oauth_states').delete().lt('created_at', new Date(Date.now() - 60 * 60_000).toISOString());
  const { error } = await db.from('junk_mail_oauth_states').insert({ state, user_id: userId, account_id: accountId ?? null });
  if (error) throw error;
  return authorizeUrl(MS, state, hint);
}

async function outlookCallback(url: URL): Promise<Response> {
  const state = url.searchParams.get('state') ?? '';
  const { data: st } = await db.from('junk_mail_oauth_states').select('state,user_id,account_id,created_at').eq('state', state).maybeSingle();
  if (st) await db.from('junk_mail_oauth_states').delete().eq('state', state);
  if (!st || Date.now() - new Date(st.created_at).getTime() > 20 * 60_000) return back({ mail: 'error', reason: 'That sign-in link expired. Try adding the account again.' });
  if (url.searchParams.get('error')) {
    const d = (url.searchParams.get('error_description') ?? url.searchParams.get('error') ?? '').split('\r\n')[0].slice(0, 300);
    return back({ mail: 'error', reason: url.searchParams.get('error') === 'access_denied' ? 'The Microsoft sign-in was cancelled.' : `Microsoft said: ${d}` });
  }
  try {
    const tokens = await redeemCode(MS, url.searchParams.get('code') ?? '');
    const mb = graphMailbox(null, tokens.refresh);
    const address = await mb.address();
    if (!address) throw new MailError('Microsoft didn’t say which mailbox this is.');
    let id: string;
    if (st.account_id) {
      const a = await loadAccount(st.account_id, st.user_id);
      if (!a) throw new MailError('That account was removed from Junk.');
      if (a.address !== address) throw new MailError(`You signed in as ${address}, not ${a.address}.`);
      id = a.id;
      await patchAccount(id, { status: 'ok', last_error: null, aliases: cleanAliases([...(a.aliases ?? []), ...(await mb.addresses())], a.address), aliases_checked_at: new Date().toISOString() });
    } else {
      const others = await mb.addresses();
      const { data: existing } = await db.from('junk_mail_accounts').select('id,aliases').eq('user_id', st.user_id).eq('address', address).maybeSingle();
      if (existing) {
        id = existing.id;
        const aliases = cleanAliases([...((existing.aliases as string[]) ?? []), ...others], address);
        await patchAccount(id, { kind: 'outlook', imap_host: null, imap_port: null, status: 'ok', last_error: null, aliases, aliases_checked_at: new Date().toISOString() });
      } else {
        const folders = await mb.folders();
        const junk = defaultFolder(folders);
        const watched = junk ? [{ id: junk.id, name: junk.name }] : [];
        const cursors: Record<string, Cursor> = {};
        if (junk) cursors[junk.id] = await mb.start();
        const { data, error } = await db
          .from('junk_mail_accounts')
          .insert({ user_id: st.user_id, kind: 'outlook', address, folders: watched, cursors, aliases: cleanAliases(others, address), aliases_checked_at: new Date().toISOString() })
          .select('id')
          .single();
        if (error) throw error;
        id = data.id;
      }
    }
    await setSecret(id, tokens.refresh);
    await db.rpc('junk_mail_link_restores', { p_user: st.user_id });
    return back({ mail: 'connected', address });
  } catch (e) {
    return back({ mail: 'error', reason: errorMessage(e).slice(0, 300) });
  }
}

// ---------- app actions ----------

function cleanFolders(v: unknown): Folder[] {
  if (!Array.isArray(v)) throw new MailError('Pick the folders to watch.');
  const out: Folder[] = [];
  for (const f of v.slice(0, 20)) {
    const id = String((f as Json)?.id ?? '').slice(0, 1000);
    const name = String((f as Json)?.name ?? id).slice(0, 300);
    if (id && !out.some((x) => x.id === id)) out.push({ id, name });
  }
  return out;
}

function validHost(host: string): boolean {
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(host) && !/^\d+(\.\d+)*$/.test(host) && !/(^|\.)(localhost|local|internal)$/i.test(host);
}

async function addImap(userId: string, body: Json): Promise<Json> {
  const kind = String(body.kind ?? '');
  if (!['gmail', 'icloud', 'imap'].includes(kind)) throw new MailError('Pick Gmail, iCloud or another mail service.');
  const address = String(body.address ?? '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address) || address.length > 320) throw new MailError('Enter the account’s full email address.');
  const password = String(body.password ?? '').trim();
  if (!password || password.length > 500) throw new MailError('Enter the account’s app password.');
  const host = kind === 'imap' ? String(body.host ?? '').trim().toLowerCase() : IMAP_HOSTS[kind].host;
  const port = kind === 'imap' ? Number(body.port) || 993 : IMAP_HOSTS[kind].port;
  if (!validHost(host)) throw new MailError('Enter the mail server’s name, like imap.example.com.');
  if (!(port > 0 && port < 65536)) throw new MailError('Enter the mail server’s port, usually 993.');

  const mb = imapMailbox(host, port, address, password);
  try {
    const folders = await mb.folders();
    const { data: existing } = await db.from('junk_mail_accounts').select('id').eq('user_id', userId).eq('address', address).maybeSingle();
    let id: string;
    if (existing) {
      id = existing.id;
      await patchAccount(id, { kind, imap_host: kind === 'imap' ? host : null, imap_port: kind === 'imap' ? port : null, status: 'ok', last_error: null });
    } else {
      const junk = defaultFolder(folders);
      const watched = junk ? [{ id: junk.id, name: junk.name }] : [];
      const cursors: Record<string, Cursor> = {};
      if (junk) cursors[junk.id] = await mb.start(junk);
      const { data, error } = await db
        .from('junk_mail_accounts')
        .insert({ user_id: userId, kind, address, imap_host: kind === 'imap' ? host : null, imap_port: kind === 'imap' ? port : null, folders: watched, cursors })
        .select('id')
        .single();
      if (error) throw error;
      id = data.id;
    }
    await setSecret(id, password);
    return { accountId: id, folders };
  } finally {
    await mb.close().catch(() => {});
  }
}

async function folderList(userId: string, accountId: string): Promise<Folder[]> {
  const a = await loadAccount(accountId, userId);
  if (!a) throw new MailError('No such account.');
  const mb = await mailboxFor(a);
  try {
    return await mb.folders();
  } catch (e) {
    throw e instanceof MailError ? e : a.kind === 'outlook' ? new MailError(errorMessage(e)) : friendlyImapError(e);
  } finally {
    await mb.close().catch(() => {});
  }
}

async function newPassword(userId: string, accountId: string, password: string) {
  const a = await loadAccount(accountId, userId);
  if (!a || a.kind === 'outlook') throw new MailError('No such account.');
  password = password.trim();
  if (!password || password.length > 500) throw new MailError('Enter the account’s app password.');
  const host = a.imap_host || IMAP_HOSTS[a.kind].host;
  const mb = imapMailbox(host, a.imap_port || IMAP_HOSTS[a.kind]?.port || 993, a.address, password);
  try {
    await mb.folders();
  } finally {
    await mb.close().catch(() => {});
  }
  await setSecret(a.id, password);
  await patchAccount(a.id, { status: 'ok', last_error: null });
}

/** A quick look at whether a mail server answers from here (for setup checks). */
function probe(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const s = tls.connect({ host, port, servername: host }, () => {});
    const t = setTimeout(() => (s.destroy(), resolve('timeout')), 10_000);
    s.once('data', (d: Uint8Array) => (clearTimeout(t), s.destroy(), resolve(new TextDecoder().decode(d).split('\r\n')[0].slice(0, 200))));
    s.once('error', (e: Error) => (clearTimeout(t), resolve(`error: ${e.message}`)));
  });
}

async function userFrom(req: Request): Promise<string | null> {
  const jwt = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!jwt) return null;
  const { data } = await db.auth.getUser(jwt);
  return data.user?.id ?? null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  const url = new URL(req.url);
  if (req.method === 'GET') {
    if (url.searchParams.has('state')) return outlookCallback(url);
    return reply({ ok: false, error: 'Use POST.' }, 405);
  }
  if (req.method !== 'POST') return reply({ ok: false, error: 'Use POST.' }, 405);
  const body = (await req.json().catch(() => ({}))) as Json;
  const action = String(body.action ?? '');

  try {
    const key = req.headers.get('x-junk-internal');
    if (key) {
      const k = await internal();
      if (!k || key !== k) return reply({ ok: false, error: 'Not allowed.' }, 403);
      if (action === 'tick') {
        EdgeRuntime.waitUntil(tick(Number(body.again) || 0));
        return reply({ ok: true }, 202);
      }
      if (action === 'purge') {
        // Every night: junk from this day a year ago or earlier is deleted for good, and each person hears how many went.
        EdgeRuntime.waitUntil(purgeOld());
        return reply({ ok: true }, 202);
      }
      if (action === 'probe') {
        const host = String(body.host ?? '');
        if (!validHost(host)) return reply({ ok: false, error: 'Bad host.' }, 400);
        return reply({ ok: true, greeting: await probe(host, Number(body.port) || 993) });
      }
      return reply({ ok: false, error: 'Unknown action.' }, 400);
    }

    const userId = await userFrom(req);
    if (!userId) return reply({ ok: false, error: 'Sign in to Junk first.' }, 401);
    const accountId = String(body.accountId ?? '');

    switch (action) {
      case 'status':
        return reply({ ok: true, outlookReady: !!MS.clientSecret, redirectUri: SELF });

      case 'connectOutlook':
        if (!MS.clientSecret) return reply({ ok: false, error: 'Outlook sign-in isn’t set up on the server yet.' }, 409);
        return reply({ ok: true, url: await startOutlook(userId, accountId || undefined) });

      case 'addImap':
        return reply({ ok: true, ...(await addImap(userId, body)) });

      case 'folders':
        return reply({ ok: true, folders: await folderList(userId, accountId) });

      case 'update': {
        const a = await loadAccount(accountId, userId);
        if (!a) return reply({ ok: false, error: 'No such account.' }, 404);
        const patch: Json = {};
        if (body.folders !== undefined) {
          const folders = cleanFolders(body.folders);
          patch.folders = folders;
          // Forget where unwatched folders were read up to; newly watched ones start from their next check.
          patch.cursors = Object.fromEntries(Object.entries(a.cursors ?? {}).filter(([k]) => folders.some((f) => f.id === k)));
        }
        if (typeof body.deleteMatches === 'boolean') patch.delete_matches = body.deleteMatches;
        if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
        if (body.aliases !== undefined) patch.aliases = cleanAliases(body.aliases, a.address);
        await patchAccount(a.id, patch);
        if (patch.aliases) {
          // Restores waiting for one of these addresses go through this account now.
          await db.rpc('junk_mail_link_restores', { p_user: userId });
          EdgeRuntime.waitUntil(runAccount(a.id, { deadline: Date.now() + 60_000, restoreOnly: true }).then(() => {}));
        }
        // Start new folders from now, rather than at the next 5 minute check.
        if (patch.folders) EdgeRuntime.waitUntil(runAccount(a.id, { deadline: Date.now() + 60_000 }).then(() => {}));
        return reply({ ok: true });
      }

      case 'password':
        await newPassword(userId, accountId, String(body.password ?? ''));
        return reply({ ok: true });

      case 'remove': {
        const a = await loadAccount(accountId, userId);
        if (!a) return reply({ ok: false, error: 'No such account.' }, 404);
        await db.rpc('junk_mail_delete_secret', { p_account: a.id });
        const { error } = await db.from('junk_mail_accounts').delete().eq('id', a.id).eq('user_id', userId);
        if (error) throw error;
        return reply({ ok: true });
      }

      case 'check': {
        const a = await loadAccount(accountId, userId);
        if (!a) return reply({ ok: false, error: 'No such account.' }, 404);
        const r = await runAccount(a.id, { deadline: Date.now() + 45_000 });
        if (r.busy) return reply({ ok: true, busy: true });
        if (r.error) return reply({ ok: false, error: r.error });
        return reply({ ok: true, ...r });
      }

      case 'scan': {
        // Scan now (new mail in every account), or with rescan, the mail already in the watched folders,
        // as when a keyword is added. Either runs on the server, so Junk can be closed, and sends a
        // notification with what it checked and found when it's done.
        const rescan = body.rescan === true;
        const { data: accs, error } = await db.from('junk_mail_accounts').select('id,address,folders,enabled,status').eq('user_id', userId).order('address');
        if (error) throw error;
        const list = (accs ?? [])
          .filter((x) => x.enabled && Array.isArray(x.folders) && x.folders.length > 0 && x.status !== 'signin')
          .map((x) => ({ id: x.id as string, address: x.address as string, folders: x.folders as Folder[] }));
        if (list.length) EdgeRuntime.waitUntil(scanAndNotify(userId, list, rescan));
        const { count } = await db.from('junk_push_subscriptions').select('id', { count: 'exact', head: true }).eq('user_id', userId);
        return reply({ ok: true, accounts: list.length, started: list.length > 0, notify: (count ?? 0) > 0 });
      }

      case 'restore': {
        // The app has already marked these as restoring and whitelisted their senders.
        const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).slice(0, 200);
        await db.rpc('junk_mail_link_restores', { p_user: userId });
        const { data, error } = await db.from('junk_emails').select('id,mail_account_id').eq('user_id', userId).eq('status', 'restoring').in('id', ids).not('mail_account_id', 'is', null);
        if (error) throw error;
        const byAccount = new Map<string, string[]>();
        for (const r of data ?? []) byAccount.set(r.mail_account_id, [...(byAccount.get(r.mail_account_id) ?? []), r.id]);
        let restored = 0;
        let failed = 0;
        let waiting = 0;
        const errors: string[] = [];
        for (const [acc, accIds] of byAccount) {
          const r = await runAccount(acc, { deadline: Date.now() + 30_000, restoreOnly: true, restoreIds: accIds });
          if (r.busy) waiting += accIds.length;
          restored += r.restored ?? 0;
          failed += r.restoreFailed ?? 0;
          if (r.error) {
            errors.push(r.error);
            waiting += accIds.length - (r.restored ?? 0) - (r.restoreFailed ?? 0);
          }
        }
        return reply({ ok: true, mailbox: data?.length ?? 0, restored, failed, waiting, errors });
      }
    }
    return reply({ ok: false, error: 'Unknown action.' }, 400);
  } catch (e) {
    console.error(e);
    return reply({ ok: false, error: errorMessage(e) }, e instanceof MailError ? 400 : 500);
  }
});
