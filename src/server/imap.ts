// A Gmail, iCloud or other IMAP mailbox, signed in with an app password. The edge function passes in
// an ImapFlow client and a MIME parser (postal-mime), so this file has no server-only imports.
import { GoneError, MailError, bareAddress, type Cursor, type Folder, type MailMessage, type Mailbox, type Ref, type SavedEmail } from './mailCheck';

/** The parts of ImapFlow this uses. */
export interface ImapClient {
  connect(): Promise<void>;
  logout(): Promise<void>;
  /** Drops the connection without logging out. */
  close?(): void;
  list(): Promise<{ path: string; name: string; specialUse?: string; flags?: Set<string> }[]>;
  status(path: string, query: { uidNext?: boolean; uidValidity?: boolean }): Promise<{ uidNext?: number; uidValidity?: bigint | number }>;
  getMailboxLock(path: string): Promise<{ release(): void }>;
  mailbox: false | { path: string; uidValidity: bigint | number; uidNext: number; exists: number };
  search(query: Record<string, unknown>, options: { uid: true }): Promise<number[] | false>;
  fetchAll(range: string | number[], query: Record<string, unknown>, options: { uid: true }): Promise<FetchedMessage[]>;
  messageMove(range: string | number[], destination: string, options: { uid: true }): Promise<false | { uidMap?: Map<number, number> }>;
  /** Flags as deleted and expunges. */
  messageDelete(range: string | number[], options: { uid: true }): Promise<boolean>;
  append(path: string, content: string | Uint8Array, flags?: string[], idate?: Date): Promise<false | { destination?: string; uid?: number; uidValidity?: bigint | number }>;
}

export interface FetchedMessage {
  uid: number;
  size?: number;
  internalDate?: Date | string;
  source?: Uint8Array | string;
  envelope?: { subject?: string; messageId?: string; from?: { address?: string; name?: string }[]; date?: Date | string };
}

export interface ParsedMail {
  from?: { address?: string; name?: string };
  subject?: string;
  messageId?: string;
  html?: string;
  text?: string;
  date?: string;
}

export type Parser = (source: Uint8Array | string) => Promise<ParsedMail>;

export const IMAP_HOSTS: Record<string, { host: string; port: number }> = {
  gmail: { host: 'imap.gmail.com', port: 993 },
  icloud: { host: 'imap.mail.me.com', port: 993 },
};

/** Larger emails are saved without their content (attachments and all stay in the mailbox). */
const MAX_SOURCE = 8 * 1024 * 1024;

const SPECIAL: Record<string, string> = {
  '\\Junk': 'junk',
  '\\Trash': 'trash',
  '\\Sent': 'sent',
  '\\Drafts': 'drafts',
  '\\Archive': 'archive',
  '\\All': 'all',
  '\\Flagged': 'flagged',
};
const TRASH_NAMES = ['trash', 'deleted messages', 'deleted items', 'deleted', '[gmail]/trash', '[google mail]/trash'];

export function friendlyImapError(e: unknown): MailError {
  if (e instanceof MailError) return e;
  const x = e as { authenticationFailed?: boolean; responseText?: string; message?: string; code?: string };
  if (x?.authenticationFailed || /AUTHENTICATIONFAILED|Invalid credentials|LOGIN failed|authentication failed/i.test(`${x?.responseText ?? ''} ${x?.message ?? ''}`))
    return new MailError('The mail server didn’t accept that address and app password.', true);
  if (x?.code === 'ENOTFOUND' || x?.code === 'ECONNREFUSED' || x?.code === 'ETIMEDOUT') return new MailError('Junk couldn’t reach the mail server.');
  return new MailError(`The mail server said: ${x?.responseText || x?.message || String(e)}`);
}

export class ImapMailbox implements Mailbox {
  private connected = false;
  private trashPath = '';
  private listed: { path: string; name: string; specialUse?: string }[] | null = null;

  constructor(
    private client: ImapClient,
    private parse: Parser,
  ) {}

  private async open() {
    if (this.connected) return;
    try {
      await this.client.connect();
    } catch (e) {
      try {
        this.client.close?.();
      } catch {
        /* already closed */
      }
      throw friendlyImapError(e);
    }
    this.connected = true;
  }

  private async withFolder<T>(path: string, fn: () => Promise<T>): Promise<T> {
    await this.open();
    const lock = await this.client.getMailboxLock(path);
    try {
      return await fn();
    } catch (e) {
      throw friendlyImapError(e);
    } finally {
      lock.release();
    }
  }

  private async all() {
    if (!this.listed) {
      await this.open();
      this.listed = (await this.client.list()).filter((f) => !f.flags?.has('\\Noselect'));
    }
    return this.listed;
  }

  async folders(): Promise<Folder[]> {
    return (await this.all()).map((f) => ({ id: f.path, name: f.path, special: f.path.toUpperCase() === 'INBOX' ? 'inbox' : SPECIAL[f.specialUse ?? ''] ?? '' }));
  }

  private async trashFolder(): Promise<string> {
    if (this.trashPath) return this.trashPath;
    const all = await this.all();
    const f = all.find((x) => x.specialUse === '\\Trash') ?? all.find((x) => TRASH_NAMES.includes(x.path.toLowerCase()));
    if (!f) throw new MailError('Junk couldn’t find this account’s trash folder.');
    this.trashPath = f.path;
    return f.path;
  }

  async start(folder: Folder): Promise<Cursor> {
    await this.open();
    const s = await this.client.status(folder.id, { uidNext: true, uidValidity: true });
    return { uidValidity: String(s.uidValidity ?? ''), lastUid: Math.max(0, (s.uidNext ?? 1) - 1) };
  }

  async fetchNew(folder: Folder, cursor: Cursor, limit: number) {
    return this.withFolder(folder.id, async () => {
      const box = this.client.mailbox;
      if (!box) throw new MailError(`Couldn’t open ${folder.name}.`);
      const validity = String(box.uidValidity);
      if (validity !== String(cursor.uidValidity)) {
        // The server renumbered the folder. Start again from now.
        return { messages: [], more: false, cursor: { uidValidity: validity, lastUid: Math.max(0, box.uidNext - 1) } };
      }
      const last = Number(cursor.lastUid) || 0;
      if (box.uidNext <= last + 1) return { messages: [], more: false };
      const found = ((await this.client.search({ uid: `${last + 1}:*` }, { uid: true })) || []).filter((u) => u > last).sort((a, b) => a - b);
      const uids = found.slice(0, limit);
      if (!uids.length) return { messages: [], more: false, cursor: { uidValidity: validity, lastUid: Math.max(last, box.uidNext - 1) } };
      const messages = await this.read(folder, validity, uids);
      return { messages, more: found.length > uids.length };
    });
  }

  /** Reads these emails (uids in the open folder), oldest first. */
  private async read(folder: Folder, validity: string, uids: number[]): Promise<MailMessage[]> {
    const sizes = await this.client.fetchAll(uids, { uid: true, size: true }, { uid: true });
    const small = sizes.filter((m) => (m.size ?? 0) <= MAX_SOURCE).map((m) => m.uid);
    const big = sizes.filter((m) => (m.size ?? 0) > MAX_SOURCE).map((m) => m.uid);
    const fetched = [
      ...(small.length ? await this.client.fetchAll(small, { uid: true, source: true, internalDate: true }, { uid: true }) : []),
      ...(big.length ? await this.client.fetchAll(big, { uid: true, envelope: true, internalDate: true }, { uid: true }) : []),
    ].sort((a, b) => a.uid - b.uid);
    const messages: MailMessage[] = [];
    for (const m of fetched) {
      const p: ParsedMail = m.source
        ? await this.parse(m.source)
        : {
            from: m.envelope?.from?.[0],
            subject: m.envelope?.subject,
            messageId: m.envelope?.messageId,
            text: 'This email was too large for Junk to save. Its content is still in your mailbox.',
          };
      const when = m.internalDate ? new Date(m.internalDate) : p.date ? new Date(p.date) : new Date();
      const messageId = (p.messageId ?? '').trim();
      messages.push({
        ref: { folder: folder.id, uid: m.uid, uidValidity: validity, messageId },
        after: { uidValidity: validity, lastUid: m.uid },
        messageId: messageId || `${folder.id}:${validity}:${m.uid}`,
        from: bareAddress(p.from?.address ?? ''),
        fromName: p.from?.name ?? '',
        subject: p.subject ?? '',
        body: p.html ?? p.text ?? '',
        bodyType: p.html ? 'html' : 'text',
        receivedAt: isNaN(when.getTime()) ? new Date().toISOString() : when.toISOString(),
      });
    }
    return messages;
  }

  async recent(folder: Folder, limit: number): Promise<Omit<MailMessage, 'after'>[]> {
    return this.withFolder(folder.id, async () => {
      const box = this.client.mailbox;
      if (!box) throw new MailError(`Couldn’t open ${folder.name}.`);
      const all = (await this.client.search({ uid: '1:*' }, { uid: true })) || [];
      const uids = [...all].sort((a, b) => b - a).slice(0, limit);
      if (!uids.length) return [];
      const read = await this.read(folder, String(box.uidValidity), uids);
      return read.reverse().map(({ after: _after, ...m }) => m);
    });
  }

  /** The email's uid in its folder now: by uid if the folder wasn't renumbered, else by Message-ID. */
  private async locate(ref: Ref): Promise<number | null> {
    const box = this.client.mailbox;
    if (box && String(box.uidValidity) === String(ref.uidValidity) && ref.uid) {
      const hit = await this.client.search({ uid: String(ref.uid) }, { uid: true });
      if (hit && hit.includes(Number(ref.uid))) return Number(ref.uid);
    }
    if (ref.messageId) {
      const hit = await this.client.search({ header: { 'message-id': String(ref.messageId) } }, { uid: true });
      if (hit && hit.length) return hit[hit.length - 1];
    }
    return null;
  }

  private async move(ref: Ref, dest: string, missing: string): Promise<Ref> {
    const from = String(ref.folder);
    return this.withFolder(from, async () => {
      const uid = await this.locate(ref);
      if (uid === null) throw new GoneError(missing);
      const r = await this.client.messageMove([uid], dest, { uid: true });
      if (!r) throw new MailError(`The mail server wouldn’t move it to ${dest}.`);
      const s = await this.client.status(dest, { uidValidity: true });
      return { folder: dest, uid: r.uidMap?.get(uid) ?? 0, uidValidity: String(s.uidValidity ?? ''), messageId: String(ref.messageId ?? '') };
    });
  }

  async trash(ref: Ref): Promise<Ref> {
    return this.move(ref, await this.trashFolder(), 'It’s no longer in that folder.');
  }

  /** Deleting an email in the trash folder removes it for good (on Gmail too). */
  async purge(ref: Ref): Promise<void> {
    await this.withFolder(String(ref.folder), async () => {
      const uid = await this.locate(ref);
      if (uid === null) throw new GoneError('It’s no longer in the trash.');
      const ok = await this.client.messageDelete([uid], { uid: true });
      if (!ok) throw new MailError('The mail server wouldn’t delete it from the trash.');
    });
  }

  async recreate(email: SavedEmail): Promise<Ref> {
    await this.open();
    const when = new Date(email.receivedAt);
    const date = isNaN(when.getTime()) ? new Date() : when;
    const raw = buildMime(email, date);
    let r;
    try {
      r = await this.client.append('INBOX', raw, [], date);
    } catch (e) {
      throw friendlyImapError(e);
    }
    if (!r) throw new MailError('The mail server wouldn’t add it to the inbox.');
    const s = r.uidValidity === undefined ? await this.client.status('INBOX', { uidValidity: true }) : { uidValidity: r.uidValidity };
    return { folder: 'INBOX', uid: r.uid ?? 0, uidValidity: String(s.uidValidity ?? ''), messageId: messageIdOf(email) };
  }

  async toInbox(ref: Ref): Promise<Ref> {
    const inTrash = String(ref.folder) === (await this.trashFolder().catch(() => ''));
    return this.move(ref, 'INBOX', inTrash ? 'It’s no longer in the trash, so it may have been emptied.' : 'It’s no longer in that folder, so it may have been moved or deleted.');
  }

  async close() {
    if (!this.connected) return;
    this.connected = false;
    await this.client.logout().catch(() => this.client.close?.());
  }
}

const ASCII = /^[\x20-\x7e]*$/;

/** A header value, RFC 2047 encoded when it isn't plain ASCII. */
function headerText(s: string): string {
  const clean = s.replace(/[\r\n]+/g, ' ');
  return ASCII.test(clean) ? clean : `=?UTF-8?B?${base64(clean)}?=`;
}

function base64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function messageIdOf(email: SavedEmail): string {
  const id = (email.messageId ?? '').trim();
  return /^<[^<>\s]+@[^<>\s]+>$/.test(id) ? id : '';
}

/** A simple one-part email with the saved sender, subject, date, Message-ID and body. */
export function buildMime(email: SavedEmail, date: Date): string {
  const clean = (email.fromName ?? '').replace(/[\r\n]+/g, ' ').trim();
  const name = !clean ? '' : ASCII.test(clean) ? `"${clean.replace(/["\\]/g, '\\$&')}" ` : `${headerText(clean)} `;
  const id = messageIdOf(email) || `<junk-restored-${date.getTime()}-${Math.random().toString(36).slice(2)}@junk.local>`;
  const body = base64(email.body ?? '').replace(/.{1,76}/g, '$&\r\n');
  return [
    `From: ${name}<${email.from || 'unknown@unknown.invalid'}>`,
    ...(email.to ? [`To: <${email.to}>`] : []),
    `Subject: ${headerText(email.subject ?? '')}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${id}`,
    'MIME-Version: 1.0',
    `Content-Type: ${email.bodyType === 'text' ? 'text/plain' : 'text/html'}; charset=utf-8`,
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].join('\r\n');
}
