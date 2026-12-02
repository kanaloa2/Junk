// Checking a mail account's watched folders, and putting restored mail back, for the mail-accounts
// edge function. Provider details (Microsoft Graph, IMAP) live in graph.ts and imap.ts behind the
// Mailbox interface, so this file can be tested without a real mailbox.

export interface Folder {
  /** Graph folder id, or IMAP path. */
  id: string;
  name: string;
  /** junk, inbox, trash, sent, drafts, archive, all or '' */
  special?: string;
}

/** Where an email is in its mailbox. Graph: { folder, id }. IMAP: { folder, uid, uidValidity, messageId }. */
export type Ref = Record<string, string | number>;

/** Where a folder was read up to. Graph: { since, seen }. IMAP: { uidValidity, lastUid }. */
export type Cursor = Record<string, unknown>;

export interface MailMessage {
  ref: Ref;
  /** The cursor once this message is handled. */
  after: Cursor;
  messageId: string;
  from: string;
  fromName: string;
  subject: string;
  body: string;
  bodyType: 'html' | 'text';
  receivedAt: string;
}

export interface Mailbox {
  folders(): Promise<Folder[]>;
  /** A cursor at the end of the folder, so only mail that arrives later is read. */
  start(folder: Folder): Promise<Cursor>;
  /** Mail that arrived after the cursor, oldest first. more is true when there may be more. */
  fetchNew(folder: Folder, cursor: Cursor, limit: number): Promise<{ messages: MailMessage[]; more: boolean; cursor?: Cursor }>;
  /** The newest mail in the folder now, newest first, up to limit. */
  recent(folder: Folder, limit: number): Promise<Omit<MailMessage, 'after'>[]>;
  trash(ref: Ref): Promise<Ref>;
  /** Deletes an email that's in the trash for good. */
  purge(ref: Ref): Promise<void>;
  /** Moves an email back to the inbox. Throws GoneError when it's no longer where Junk left it. */
  toInbox(ref: Ref): Promise<Ref>;
  /** Puts a new copy of a saved email in the inbox, for one that's no longer in the mailbox. */
  recreate(email: SavedEmail): Promise<Ref>;
  close(): Promise<void>;
}

/** Junk's saved copy of an email, enough to put it back in the inbox. */
export interface SavedEmail {
  /** The mailbox's own address, used as the copy's To. */
  to: string;
  from: string;
  fromName: string;
  subject: string;
  body: string;
  bodyType: 'html' | 'text';
  receivedAt: string;
  messageId: string;
}

export interface SaveResult {
  action: 'delete' | 'keep';
  reason: string;
  id?: string;
  mailState?: string | null;
}

export interface MailStore {
  save(email: Omit<MailMessage, 'ref' | 'after'>, ref: Ref): Promise<SaveResult>;
  moved(emailId: string, ref: Ref, state: 'trashed' | 'deleted' | 'inbox'): Promise<void>;
  saveCursor(folderId: string, cursor: Cursor): Promise<void>;
}

export interface Account {
  id: string;
  address: string;
  folders: Folder[];
  cursors: Record<string, Cursor>;
  delete_matches: boolean;
}

export interface CheckResult {
  checked: number;
  caught: number;
  trashed: number;
  /** Of those, how many were also deleted from the trash. */
  deleted: number;
  /** True when a folder still had mail waiting when time ran out. */
  more: boolean;
}

/**
 * Reads new mail in each watched folder. A match is saved as junk; with delete_matches on, the
 * original goes to the trash and is then deleted from the trash, so it's gone from the mailbox. If that
 * last step fails, the email stays in the trash. The cursor moves past each email only once it's handled, so a run that
 * stops halfway picks up where it left off, and the database's duplicate check keeps it from saving
 * the same email twice.
 */
export async function checkAccount(
  account: Account,
  mailbox: Mailbox,
  store: MailStore,
  opts: { timeUp: () => boolean; batch?: number },
): Promise<CheckResult> {
  const out: CheckResult = { checked: 0, caught: 0, trashed: 0, deleted: 0, more: false };
  const batch = opts.batch ?? 20;
  for (const folder of account.folders) {
    let cursor = account.cursors[folder.id];
    if (!cursor) {
      // Newly watched: start from now, so mail already there is left alone.
      cursor = await mailbox.start(folder);
      account.cursors[folder.id] = cursor;
      await store.saveCursor(folder.id, cursor);
      continue;
    }
    for (;;) {
      if (opts.timeUp()) {
        out.more = true;
        return out;
      }
      const page = await mailbox.fetchNew(folder, cursor, batch);
      for (const m of page.messages) {
        const { after, ...message } = m;
        await handle(account, mailbox, store, message, out);
        cursor = after;
        account.cursors[folder.id] = cursor;
        await store.saveCursor(folder.id, cursor);
      }
      if (page.cursor) {
        cursor = page.cursor;
        account.cursors[folder.id] = cursor;
        await store.saveCursor(folder.id, cursor);
      }
      if (!page.more || !page.messages.length) break;
    }
  }
  return out;
}

/** Saves one email if it matches, and with delete_matches on deletes the original, trash included. */
async function handle(account: Account, mailbox: Mailbox, store: MailStore, message: Omit<MailMessage, 'after'>, out: CheckResult) {
  const { ref, ...email } = message;
  const r = await store.save(email, ref);
  out.checked++;
  if (r.action !== 'delete' || !r.id) return;
  if (r.reason === 'matched') out.caught++;
  if (!account.delete_matches || r.mailState === 'trashed' || r.mailState === 'deleted') return;
  const moved = await mailbox.trash(ref);
  await store.moved(r.id, moved, 'trashed');
  out.trashed++;
  try {
    await mailbox.purge(moved);
    await store.moved(r.id, moved, 'deleted');
    out.deleted++;
  } catch {
    // Left in the trash, where Restore can still move it back.
  }
}

/** How many of the newest emails in each watched folder a full scan looks at. */
export const RESCAN_LIMIT = 200;

/**
 * Checks the mail already in each watched folder (the newest RESCAN_LIMIT), as when a keyword is
 * added. The same rules as checkAccount; mail Junk already saved isn't saved again, and the folders'
 * cursors don't move, so the regular check carries on where it was.
 */
export async function rescanAccount(
  account: Account,
  mailbox: Mailbox,
  store: MailStore,
  opts: { timeUp: () => boolean; limit?: number },
): Promise<CheckResult> {
  const out: CheckResult = { checked: 0, caught: 0, trashed: 0, deleted: 0, more: false };
  for (const folder of account.folders) {
    if (opts.timeUp()) {
      out.more = true;
      return out;
    }
    const messages = await mailbox.recent(folder, opts.limit ?? RESCAN_LIMIT);
    for (const m of messages) {
      if (opts.timeUp()) {
        out.more = true;
        return out;
      }
      await handle(account, mailbox, store, m, out);
    }
  }
  return out;
}

export interface RestoreRow {
  id: string;
  mail_ref: Ref | null;
  mail_state: string | null;
  /** Junk's saved copy, used when the original is gone. */
  email: SavedEmail;
}

/**
 * Puts each email back in the account's inbox: the original when it's still in the mailbox, otherwise
 * a new copy made from what Junk saved. Answers the ones that couldn't be, with why.
 */
export async function restoreToInbox(
  rows: RestoreRow[],
  mailbox: Mailbox,
  done: (id: string, ok: boolean, ref: Ref | null, error: string) => Promise<void>,
): Promise<{ restored: number; failed: number }> {
  let restored = 0;
  let failed = 0;
  for (const row of rows) {
    if (row.mail_state === 'inbox' && row.mail_ref) {
      await done(row.id, true, row.mail_ref, '');
      restored++;
      continue;
    }
    try {
      let ref: Ref | null = null;
      if (row.mail_ref && row.mail_state !== 'deleted') {
        try {
          ref = await mailbox.toInbox(row.mail_ref);
        } catch (e) {
          if (!(e instanceof GoneError)) throw e;
        }
      }
      if (!ref) ref = await mailbox.recreate(row.email);
      await done(row.id, true, ref, '');
      restored++;
    } catch (e) {
      await done(row.id, false, null, errorMessage(e));
      failed++;
    }
  }
  return { restored, failed };
}

export class MailError extends Error {
  /** True when the account needs signing in again (or a new app password). */
  signin: boolean;
  constructor(message: string, signin = false) {
    super(message);
    this.signin = signin;
  }
}

/** The email isn't where Junk left it (moved, or deleted from the trash). */
export class GoneError extends MailError {}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === 'object') {
    const o = e as { message?: unknown };
    if (typeof o.message === 'string') return o.message;
    try {
      return JSON.stringify(e);
    } catch {
      /* fall through */
    }
  }
  return String(e);
}

/** Lowercased bare address from "Name <a@b.com>" or "a@b.com". */
export function bareAddress(s: string): string {
  const m = /<([^<>\s]+@[^<>\s]+)>/.exec(s) ?? /([^\s<>"',;]+@[^\s<>"',;]+)/.exec(s);
  return (m ? m[1] : s).trim().toLowerCase();
}

/**
 * A mail account's other addresses: valid, lowercased, without its own address or repeats, 10 at most.
 * Restores of mail sent to any of them go through that account.
 */
export function cleanAliases(list: unknown, own: string): string[] {
  const raw = Array.isArray(list) ? list : String(list ?? '').split(/[\s,;]+/);
  const out: string[] = [];
  for (const x of raw) {
    const a = bareAddress(String(x ?? ''));
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a) && a.length <= 320 && a !== own.toLowerCase() && !out.includes(a)) out.push(a);
  }
  return out.slice(0, 10);
}

const JUNK_NAMES = /^(junk|junk e-?mail|junk mail|spam|bulk mail|\[gmail\]\/spam)$/i;

/** The folder to watch by default: the junk or spam folder. */
export function defaultFolder(folders: Folder[]): Folder | undefined {
  return folders.find((f) => f.special === 'junk') ?? folders.find((f) => JUNK_NAMES.test(f.id) || JUNK_NAMES.test(f.name));
}

/** What one account's part of a scan came to, for the notification when it's done. */
export interface ScanLine {
  address: string;
  folders: string[];
  checked: number;
  caught: number;
  deleted: number;
  error?: string;
  /** Another check was already working on it. */
  busy?: boolean;
  /** Time ran out before it got through everything. */
  more?: boolean;
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * The notification for a finished scan: a summary line, then a line for each account with the
 * folders it checked and what it found. rescan: the mail already in the folders (as for a new keyword).
 */
export function scanMessage(lines: ScanLine[], rescan: boolean): { title: string; body: string } {
  const checked = lines.reduce((n, l) => n + l.checked, 0);
  const caught = lines.reduce((n, l) => n + l.caught, 0);
  const deleted = lines.reduce((n, l) => n + l.deleted, 0);
  const failed = lines.filter((l) => l.error).length;
  const what = rescan ? 'email' : 'new email';
  const title = failed ? `Junk scan done, ${count(failed, 'account')} with a problem` : rescan ? 'Junk keyword scan done' : 'Junk scan done';
  const summary = !lines.length
    ? 'No accounts have folders to watch.'
    : caught
      ? `Caught ${caught.toLocaleString('en-US')} of ${count(checked, what)}${deleted ? `, deleted ${deleted.toLocaleString('en-US')}` : ''}.`
      : `Checked ${count(checked, what)}, nothing caught.`;
  const rows = lines.map((l) => {
    const name = `${l.address.split('@')[0]} (${l.folders.join(', ') || 'no folders'})`;
    if (l.error) return `${name}: couldn’t check. ${l.error}`;
    if (l.busy) return `${name}: already being checked, new matches show in Junk.`;
    return `${name}: ${l.checked.toLocaleString('en-US')} checked, ${l.caught.toLocaleString('en-US')} caught${l.more ? ', more next check' : ''}.`;
  });
  return { title, body: [summary, ...rows].join('\n').slice(0, 1500) };
}

/** The notification for the nightly cleanup of junk from this day a year ago or earlier. */
export function purgeMessage(deleted: number): { title: string; body: string } {
  return {
    title: 'Junk cleanup done',
    body: `Deleted ${count(deleted, 'junk email')} from this day a year ago or earlier for good.`,
  };
}
