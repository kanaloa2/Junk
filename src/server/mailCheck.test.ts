import { describe, expect, it } from 'vitest';
import { GraphMailbox, authorizeUrl } from './graph';
import { ImapMailbox, buildMime, type FetchedMessage, type ImapClient } from './imap';
import { GoneError, MailError, bareAddress, checkAccount, cleanAliases, defaultFolder, rescanAccount, restoreToInbox, type Account, type SavedEmail, type Cursor, type Folder, type MailMessage, type Mailbox, type MailStore, type Ref, type SaveResult } from './mailCheck';

function msg(n: number, from = `s${n}@spam.biz`): MailMessage {
  return {
    ref: { folder: 'junk', id: `m${n}` },
    after: { n },
    messageId: `<${n}@x>`,
    from,
    fromName: '',
    subject: `Subject ${n}`,
    body: '<p>hi</p>',
    bodyType: 'html',
    receivedAt: new Date(2026, 10, 29, 10, n).toISOString(),
  };
}

class FakeMailbox implements Mailbox {
  trashed: Ref[] = [];
  purged: Ref[] = [];
  inboxed: Ref[] = [];
  recreated: SavedEmail[] = [];
  purgeFails = false;
  constructor(private mail: Record<string, MailMessage[]>) {}
  async folders() {
    return [];
  }
  async start(): Promise<Cursor> {
    return { n: 99 };
  }
  async fetchNew(folder: Folder, cursor: Cursor, limit: number) {
    const all = (this.mail[folder.id] ?? []).filter((m) => (m.after.n as number) > ((cursor.n as number) ?? 0));
    return { messages: all.slice(0, limit), more: all.length > limit };
  }
  async recent(folder: Folder, limit: number) {
    return [...(this.mail[folder.id] ?? [])]
      .reverse()
      .slice(0, limit)
      .map(({ after: _after, ...m }) => m);
  }
  async trash(ref: Ref) {
    this.trashed.push(ref);
    return { ...ref, folder: 'trash' };
  }
  async purge(ref: Ref) {
    if (this.purgeFails) throw new MailError('nope');
    this.purged.push(ref);
  }
  async toInbox(ref: Ref) {
    if (ref.gone) throw new GoneError('It’s no longer in the trash.');
    if (ref.broken) throw new MailError('Microsoft wants you to sign in to this Outlook account again.', true);
    this.inboxed.push(ref);
    return { ...ref, folder: 'inbox' };
  }
  async recreate(email: SavedEmail) {
    this.recreated.push(email);
    return { folder: 'inbox', id: `copy-${email.subject}` };
  }
  async close() {}
}

function store(decide: (m: Omit<MailMessage, 'ref' | 'after'>) => SaveResult) {
  const saved: string[] = [];
  const moved: [string, string][] = [];
  const cursors: [string, Cursor][] = [];
  const s: MailStore = {
    async save(m) {
      saved.push(m.subject);
      return decide(m);
    },
    async moved(id, _ref, state) {
      moved.push([id, state]);
    },
    async saveCursor(folderId, c) {
      cursors.push([folderId, c]);
    },
  };
  return { s, saved, moved, cursors };
}

const account = (over: Partial<Account> = {}): Account => ({
  id: 'a1',
  address: 'me@icloud.com',
  folders: [{ id: 'junk', name: 'Junk' }],
  cursors: { junk: { n: 0 } },
  delete_matches: false,
  ...over,
});

describe('cleanAliases', () => {
  it('keeps valid other addresses, lowercased, once each, without the account’s own', () => {
    expect(cleanAliases(['Chris.Browning@Live.com', 'cjbrowning7@outlook.com', 'chris.browning@live.com', 'nope', ''], 'cjbrowning7@outlook.com')).toEqual(['chris.browning@live.com']);
    expect(cleanAliases('a@x.com, B@y.org\nc@z.net', 'me@x.com')).toEqual(['a@x.com', 'b@y.org', 'c@z.net']);
  });
});

describe('rescanAccount', () => {
  it('checks the mail already in each folder, newest first, without moving the cursor', async () => {
    const mb = new FakeMailbox({ junk: [msg(1), msg(2), msg(3)] });
    const st = store((m) => (m.subject === 'Subject 2' ? { action: 'delete', reason: 'matched', id: 'e2', mailState: 'left' } : { action: 'keep', reason: 'no match' }));
    const r = await rescanAccount(account({ delete_matches: true }), mb, st.s, { timeUp: () => false, limit: 2 });
    expect(st.saved).toEqual(['Subject 3', 'Subject 2']);
    expect(r).toEqual({ checked: 2, caught: 1, trashed: 1, deleted: 1, more: false });
    expect(mb.trashed).toEqual([{ folder: 'junk', id: 'm2' }]);
    expect(st.cursors).toEqual([]);
  });

  it('leaves mail alone while deleting is off, and stops when time runs out', async () => {
    const mb = new FakeMailbox({ junk: [msg(1), msg(2)] });
    const st = store(() => ({ action: 'delete', reason: 'matched', id: 'e1', mailState: 'left' }));
    let n = 0;
    const r = await rescanAccount(account(), mb, st.s, { timeUp: () => n++ > 1 });
    expect(r).toMatchObject({ checked: 1, caught: 1, trashed: 0, more: true });
    expect(mb.trashed).toEqual([]);
  });
});

describe('checkAccount', () => {
  it('saves matches and leaves the originals while deleting is off', async () => {
    const mb = new FakeMailbox({ junk: [msg(1), msg(2, 'mom@example.com')] });
    const st = store((m) => (m.from === 'mom@example.com' ? { action: 'keep', reason: 'whitelisted' } : { action: 'delete', reason: 'matched', id: 'e1', mailState: 'left' }));
    const r = await checkAccount(account(), mb, st.s, { timeUp: () => false });
    expect(r).toEqual({ checked: 2, caught: 1, trashed: 0, deleted: 0, more: false });
    expect(mb.trashed).toEqual([]);
    expect(st.cursors.at(-1)).toEqual(['junk', { n: 2 }]);
  });

  it('deletes matches, trash included, when deleting is on, but not whitelisted mail', async () => {
    const mb = new FakeMailbox({ junk: [msg(1), msg(2, 'mom@example.com')] });
    const st = store((m) => (m.from === 'mom@example.com' ? { action: 'keep', reason: 'whitelisted' } : { action: 'delete', reason: 'matched', id: 'e1', mailState: 'left' }));
    const r = await checkAccount(account({ delete_matches: true }), mb, st.s, { timeUp: () => false });
    expect(r).toMatchObject({ trashed: 1, deleted: 1 });
    expect(mb.trashed).toEqual([{ folder: 'junk', id: 'm1' }]);
    expect(mb.purged).toEqual([{ folder: 'trash', id: 'm1' }]);
    expect(st.moved).toEqual([
      ['e1', 'trashed'],
      ['e1', 'deleted'],
    ]);
  });

  it('leaves an email in the trash when deleting it from the trash fails', async () => {
    const mb = new FakeMailbox({ junk: [msg(1)] });
    mb.purgeFails = true;
    const st = store(() => ({ action: 'delete', reason: 'matched', id: 'e1', mailState: 'left' }));
    const r = await checkAccount(account({ delete_matches: true }), mb, st.s, { timeUp: () => false });
    expect(r).toMatchObject({ trashed: 1, deleted: 0 });
    expect(st.moved).toEqual([['e1', 'trashed']]);
    expect(st.cursors.at(-1)).toEqual(['junk', { n: 1 }]);
  });

  it('deletes a duplicate that was saved but not moved yet, and skips one already trashed or deleted', async () => {
    const mb = new FakeMailbox({ junk: [msg(1), msg(2), msg(3)] });
    const st = store((m) => ({ action: 'delete', reason: 'duplicate', id: m.subject, mailState: m.subject === 'Subject 1' ? 'left' : m.subject === 'Subject 2' ? 'trashed' : 'deleted' }));
    const r = await checkAccount(account({ delete_matches: true }), mb, st.s, { timeUp: () => false });
    expect(r.caught).toBe(0);
    expect(mb.trashed.map((x) => x.id)).toEqual(['m1']);
  });

  it('starts a newly watched folder from now without reading old mail', async () => {
    const mb = new FakeMailbox({ junk: [msg(1)] });
    const st = store(() => ({ action: 'delete', reason: 'matched', id: 'e1' }));
    const a = account({ cursors: {} });
    const r = await checkAccount(a, mb, st.s, { timeUp: () => false });
    expect(r.checked).toBe(0);
    expect(st.saved).toEqual([]);
    expect(a.cursors.junk).toEqual({ n: 99 });
  });

  it('reads in pages and stops when time is up', async () => {
    const mail = Array.from({ length: 5 }, (_, i) => msg(i + 1));
    const mb = new FakeMailbox({ junk: mail });
    const st = store(() => ({ action: 'keep', reason: 'no_match' }));
    let calls = 0;
    const r = await checkAccount(account(), mb, st.s, { timeUp: () => ++calls > 2, batch: 2 });
    expect(r.checked).toBe(4);
    expect(r.more).toBe(true);
  });
});

const saved = (subject: string): SavedEmail => ({
  to: 'me@outlook.com',
  from: 'win@lotto.biz',
  fromName: 'Lotto',
  subject,
  body: '<p>hi</p>',
  bodyType: 'html',
  receivedAt: '2026-11-29T18:00:00.000Z',
  messageId: `<${subject}@x>`,
});

describe('restoreToInbox', () => {
  it('moves originals back, puts a copy back when the original is gone, and reports other failures', async () => {
    const mb = new FakeMailbox({});
    const done: [string, boolean, Ref | null, string][] = [];
    const r = await restoreToInbox(
      [
        { id: 'a', mail_ref: { folder: 'trash', id: 'x' }, mail_state: 'trashed', email: saved('a') },
        { id: 'b', mail_ref: { folder: 'trash', id: 'y', gone: 1 }, mail_state: 'trashed', email: saved('b') },
        { id: 'c', mail_ref: { folder: 'trash', id: 'z' }, mail_state: 'deleted', email: saved('c') },
        { id: 'd', mail_ref: null, mail_state: null, email: saved('d') },
        { id: 'e', mail_ref: { folder: 'trash', id: 'w', broken: 1 }, mail_state: 'trashed', email: saved('e') },
      ],
      mb,
      async (id, ok, ref, error) => void done.push([id, ok, ref, error]),
    );
    expect(r).toEqual({ restored: 4, failed: 1 });
    expect(mb.inboxed.map((x) => x.id)).toEqual(['x']);
    expect(mb.recreated.map((x) => x.subject)).toEqual(['b', 'c', 'd']);
    expect(done[1]).toEqual(['b', true, { folder: 'inbox', id: 'copy-b' }, '']);
    expect(done[4]).toEqual(['e', false, null, 'Microsoft wants you to sign in to this Outlook account again.']);
  });
});

describe('helpers', () => {
  it('builds a simple email for a restored copy', () => {
    const raw = buildMime({ ...saved('Café “deal”'), fromName: 'Lö"tto' }, new Date('2026-11-29T18:00:00Z'));
    const [head, body] = raw.split('\r\n\r\n');
    expect(head).toContain('From: =?UTF-8?B?');
    expect(head).toContain('To: <me@outlook.com>');
    expect(head).toContain('Subject: =?UTF-8?B?');
    expect(head).toContain('Date: Sun, 29 Nov 2026 18:00:00 +0000');
    expect(head).toMatch(/Message-ID: <junk-restored-\d+-\w+@junk\.local>/);
    expect(head).toContain('Content-Type: text/html; charset=utf-8');
    expect(atob(body.replace(/\r\n/g, ''))).toBe('<p>hi</p>');
    const plain = buildMime({ ...saved('Hello'), fromName: 'A "B"', bodyType: 'text', body: 'x' }, new Date(0));
    expect(plain).toContain('From: "A \\"B\\"" <win@lotto.biz>');
    expect(plain).toContain('Message-ID: <Hello@x>');
    expect(plain).toContain('Content-Type: text/plain');
  });

  it('reads bare addresses', () => {
    expect(bareAddress('Big Win <WIN@Lotto.biz>')).toBe('win@lotto.biz');
    expect(bareAddress('a@b.com')).toBe('a@b.com');
  });
  it('picks the junk folder by default', () => {
    expect(defaultFolder([{ id: 'INBOX', name: 'INBOX', special: 'inbox' }, { id: '[Gmail]/Spam', name: '[Gmail]/Spam' }])?.id).toBe('[Gmail]/Spam');
    expect(defaultFolder([{ id: 'x', name: 'Junk Email', special: 'junk' }])?.id).toBe('x');
  });
});

// ---------- Graph ----------

function fakeFetch(routes: [RegExp, (url: string, init: RequestInit) => unknown][]) {
  const calls: string[] = [];
  const fn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push(`${init.method ?? 'GET'} ${url}`);
    for (const [re, h] of routes) if (re.test(url)) return new Response(JSON.stringify(h(url, init)), { status: 200 });
    return new Response(JSON.stringify({ error: { code: 'ErrorItemNotFound', message: 'nope' } }), { status: 404 });
  }) as typeof fetch;
  return { fn, calls };
}

const APP = { clientId: 'cid', clientSecret: 'sec', redirectUri: 'https://x.supabase.co/functions/v1/mail-accounts' };

describe('GraphMailbox', () => {
  it('builds the Microsoft sign-in address', () => {
    const u = new URL(authorizeUrl(APP, 'state123'));
    expect(u.searchParams.get('scope')).toContain('Mail.ReadWrite');
    expect(u.searchParams.get('redirect_uri')).toBe(APP.redirectUri);
    expect(u.searchParams.get('state')).toBe('state123');
  });

  it('refreshes the token, keeps a new refresh token, and reads new mail past the cursor', async () => {
    const kept: string[] = [];
    const t = '2026-11-29T18:00:00.000Z';
    const { fn, calls } = fakeFetch([
      [/oauth2\/v2.0\/token/, () => ({ access_token: 'acc', refresh_token: 'new-refresh' })],
      [
        /mailFolders\/junk\/messages/,
        () => ({
          value: [
            { id: 'seen1', receivedDateTime: t },
            { id: 'm2', receivedDateTime: t, subject: 'Win', internetMessageId: '<2@x>', from: { emailAddress: { address: 'Win@Lotto.biz', name: 'Lotto' } }, body: { contentType: 'html', content: '<b>x</b>' } },
            { id: 'm3', receivedDateTime: '2026-11-29T18:05:00Z', subject: 'Again' },
          ],
        }),
      ],
    ]);
    const mb = new GraphMailbox(APP, 'old', async (r) => void kept.push(r), fn);
    const page = await mb.fetchNew({ id: 'junk', name: 'Junk Email' }, { since: t, seen: ['seen1'] }, 20);
    expect(kept).toEqual(['new-refresh']);
    expect(page.messages.map((m) => m.ref.id)).toEqual(['m2', 'm3']);
    expect(page.messages[0]).toMatchObject({ from: 'win@lotto.biz', fromName: 'Lotto', messageId: '<2@x>', bodyType: 'html' });
    expect(page.messages[0].after).toEqual({ since: t, seen: ['seen1', 'm2'] });
    expect(page.messages[1].after).toEqual({ since: '2026-11-29T18:05:00.000Z', seen: ['m3'] });
    expect(decodeURIComponent(calls[1])).toContain(`receivedDateTime ge ${t}`);
  });

  it('lists the addresses Microsoft reports for the mailbox', async () => {
    const { fn } = fakeFetch([
      [/oauth2/, () => ({ access_token: 'acc' })],
      [/\/me\?/, () => ({ mail: 'CJbrowning7@outlook.com', userPrincipalName: 'chris.browning@live.com', otherMails: ['chris.browning@live.com', 'x'] })],
    ]);
    const mb = new GraphMailbox(APP, 'r', async () => {}, fn);
    expect(await mb.addresses()).toEqual(['cjbrowning7@outlook.com', 'chris.browning@live.com']);
  });

  it('reads the newest mail in a folder, following pages up to the limit', async () => {
    let page = 0;
    const { fn, calls } = fakeFetch([
      [/oauth2/, () => ({ access_token: 'acc' })],
      [
        /mailFolders\/junk\/messages/,
        () =>
          page++ === 0
            ? { value: [{ id: 'm3', receivedDateTime: '2026-11-29T18:03:00Z', subject: 'Three' }, { id: 'm2', receivedDateTime: '2026-11-29T18:02:00Z' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/junk/messages?skip=2' }
            : { value: [{ id: 'm1', receivedDateTime: '2026-11-29T18:01:00Z' }, { id: 'm0', receivedDateTime: '2026-11-29T18:00:00Z' }] },
      ],
    ]);
    const mb = new GraphMailbox(APP, 'r', async () => {}, fn);
    const got = await mb.recent({ id: 'junk', name: 'Junk Email' }, 3);
    expect(got.map((m) => m.ref.id)).toEqual(['m3', 'm2', 'm1']);
    expect(got[0]).not.toHaveProperty('after');
    expect(got[0]).toMatchObject({ subject: 'Three', ref: { folder: 'junk', id: 'm3' } });
    expect(decodeURIComponent(calls[1])).toContain('$orderby=receivedDateTime desc');
  });

  it('moves to Deleted Items and back to the inbox, and explains a missing email', async () => {
    const { fn, calls } = fakeFetch([
      [/oauth2/, () => ({ access_token: 'acc' })],
      [/messages\/m1\/move/, (_u, init) => ({ id: `m1-${JSON.parse(String(init.body)).destinationId}` })],
    ]);
    const mb = new GraphMailbox(APP, 'r', async () => {}, fn);
    expect(await mb.trash({ folder: 'junk', id: 'm1' })).toEqual({ folder: 'deleteditems', id: 'm1-deleteditems' });
    expect(await mb.toInbox({ folder: 'deleteditems', id: 'm1' })).toEqual({ folder: 'inbox', id: 'm1-inbox' });
    await expect(mb.toInbox({ folder: 'deleteditems', id: 'gone' })).rejects.toThrow('no longer in Deleted Items');
    expect(calls.filter((c) => c.startsWith('POST https://graph')).length).toBe(3);
  });

  it('treats an Outlook id this mailbox can’t read as a missing email', async () => {
    const fn = (async (input: RequestInfo | URL) =>
      /oauth2/.test(String(input))
        ? Response.json({ access_token: 'acc' })
        : new Response(JSON.stringify({ error: { code: 'ErrorInvalidIdMalformed', message: 'Id is malformed.' } }), { status: 400 })) as typeof fetch;
    const mb = new GraphMailbox(APP, 'r', async () => {}, fn);
    await expect(mb.toInbox({ folder: '', id: 'AQMk-old-id' })).rejects.toBeInstanceOf(GoneError);
  });

  it('deletes from Deleted Items and puts a copy in the inbox as received, unread mail', async () => {
    const bodies: Record<string, unknown>[] = [];
    const { fn, calls } = fakeFetch([
      [/oauth2/, () => ({ access_token: 'acc' })],
      [/messages\/m1$/, (_u, init) => (init.method === 'DELETE' ? {} : (bodies.push(JSON.parse(String(init.body))), {}))],
      [/mailFolders\/inbox\/messages/, (_u, init) => (bodies.push(JSON.parse(String(init.body))), { id: 'new1' })],
      [/messages\/new1$/, (_u, init) => (bodies.push(JSON.parse(String(init.body))), {})],
    ]);
    const mb = new GraphMailbox(APP, 'r', async () => {}, fn);
    await mb.purge({ folder: 'deleteditems', id: 'm1' });
    expect(calls).toContain('DELETE https://graph.microsoft.com/v1.0/me/messages/m1');
    await expect(mb.purge({ folder: 'deleteditems', id: 'gone' })).rejects.toBeInstanceOf(GoneError);
    expect(await mb.recreate(saved('Win'))).toEqual({ folder: 'inbox', id: 'new1' });
    expect(bodies[0]).toMatchObject({
      subject: 'Win',
      body: { contentType: 'html', content: '<p>hi</p>' },
      from: { emailAddress: { address: 'win@lotto.biz', name: 'Lotto' } },
      toRecipients: [{ emailAddress: { address: 'me@outlook.com' } }],
      singleValueExtendedProperties: [
        { id: 'Integer 0x0E07', value: '1' },
        { id: 'SystemTime 0x0E06', value: '2026-11-29T18:00:00.000Z' },
        { id: 'SystemTime 0x0039', value: '2026-11-29T18:00:00.000Z' },
      ],
    });
    expect(bodies[1]).toEqual({ isRead: false });
  });

  it('asks to sign in again when the refresh token is refused', async () => {
    const fn = (async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'AADSTS70000' }), { status: 400 })) as unknown as typeof fetch;
    const mb = new GraphMailbox(APP, 'r', async () => {}, fn);
    await expect(mb.fetchNew({ id: 'junk', name: 'Junk' }, { since: new Date().toISOString() }, 5)).rejects.toMatchObject({ signin: true });
  });
});

// ---------- IMAP ----------

class FakeImap implements ImapClient {
  boxes: Record<string, { uidValidity: number; uidNext: number; msgs: { uid: number; raw: string; id: string }[] }> = {
    INBOX: { uidValidity: 1, uidNext: 1, msgs: [] },
    Junk: { uidValidity: 7, uidNext: 4, msgs: [] },
    Trash: { uidValidity: 9, uidNext: 1, msgs: [] },
  };
  mailbox: ImapClient['mailbox'] = false;
  async connect() {}
  async logout() {}
  async list() {
    return [
      { path: 'INBOX', name: 'INBOX' },
      { path: 'Junk', name: 'Junk', specialUse: '\\Junk' },
      { path: 'Trash', name: 'Trash', specialUse: '\\Trash' },
    ];
  }
  async status(path: string) {
    return { uidNext: this.boxes[path].uidNext, uidValidity: BigInt(this.boxes[path].uidValidity) };
  }
  async getMailboxLock(path: string) {
    const b = this.boxes[path];
    this.mailbox = { path, uidValidity: BigInt(b.uidValidity), uidNext: b.uidNext, exists: b.msgs.length };
    return { release: () => void (this.mailbox = false) };
  }
  private box() {
    return this.boxes[(this.mailbox as { path: string }).path];
  }
  add(path: string, id: string, from: string) {
    const b = this.boxes[path];
    b.msgs.push({ uid: b.uidNext, id, raw: `${id}|${from}` });
    b.uidNext++;
  }
  async search(q: Record<string, unknown>) {
    const b = this.box();
    if (typeof q.uid === 'string') {
      const [lo, hi] = q.uid.split(':');
      const max = b.msgs.at(-1)?.uid ?? 0;
      return b.msgs.filter((m) => m.uid >= Number(lo) && m.uid <= (hi === '*' ? max : Number(hi ?? lo))).map((m) => m.uid);
    }
    const want = (q.header as Record<string, string>)['message-id'];
    return b.msgs.filter((m) => m.id === want).map((m) => m.uid);
  }
  async fetchAll(range: string | number[], query: Record<string, unknown>): Promise<FetchedMessage[]> {
    const uids = range as number[];
    return this.box()
      .msgs.filter((m) => uids.includes(m.uid))
      .map((m) => (query.size ? { uid: m.uid, size: 100 } : { uid: m.uid, source: m.raw, internalDate: new Date('2026-11-29T18:00:00Z') }));
  }
  async messageMove(range: string | number[], dest: string) {
    const b = this.box();
    const uid = (range as number[])[0];
    const i = b.msgs.findIndex((m) => m.uid === uid);
    const [m] = b.msgs.splice(i, 1);
    const d = this.boxes[dest];
    const nu = d.uidNext++;
    d.msgs.push({ ...m, uid: nu });
    return { uidMap: new Map([[uid, nu]]) };
  }
  async messageDelete(range: string | number[]) {
    const b = this.box();
    b.msgs = b.msgs.filter((m) => !(range as number[]).includes(m.uid));
    return true;
  }
  appended: { path: string; raw: string; flags?: string[]; date?: Date }[] = [];
  async append(path: string, content: string | Uint8Array, flags?: string[], date?: Date) {
    const raw = String(content);
    this.appended.push({ path, raw, flags, date });
    const b = this.boxes[path];
    const uid = b.uidNext++;
    b.msgs.push({ uid, raw, id: /Message-ID: (\S+)/.exec(raw)?.[1] ?? '' });
    return { destination: path, uid, uidValidity: BigInt(b.uidValidity) };
  }
}

const parse = async (src: Uint8Array | string) => {
  const [id, from] = String(src).split('|');
  return { messageId: id, from: { address: from, name: 'X' }, subject: `About ${id}`, html: '<p>x</p>' };
};

describe('ImapMailbox', () => {
  it('starts at the end of the folder, reads only newer mail, and moves it to the trash and back', async () => {
    const c = new FakeImap();
    const mb = new ImapMailbox(c, parse);
    const folders = await mb.folders();
    expect(defaultFolder(folders)?.id).toBe('Junk');
    const junk = folders.find((f) => f.id === 'Junk')!;
    const cursor = await mb.start(junk);
    expect(cursor).toEqual({ uidValidity: '7', lastUid: 3 });

    c.add('Junk', '<a@x>', 'Win@Lotto.biz');
    c.add('Junk', '<b@x>', 'b@x.com');
    const page = await mb.fetchNew(junk, cursor, 1);
    expect(page.more).toBe(true);
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]).toMatchObject({ from: 'win@lotto.biz', messageId: '<a@x>', ref: { folder: 'Junk', uid: 4, uidValidity: '7' }, after: { lastUid: 4 } });

    const trashed = await mb.trash(page.messages[0].ref);
    expect(trashed).toMatchObject({ folder: 'Trash', uid: 1, uidValidity: '9' });
    const back = await mb.toInbox(trashed);
    expect(back).toMatchObject({ folder: 'INBOX', uid: 1 });
    expect(c.boxes.INBOX.msgs.map((m) => m.id)).toEqual(['<a@x>']);

    // Found by Message-ID when the uid no longer matches.
    c.add('Junk', '<c@x>', 'c@x.com');
    expect(await mb.trash({ folder: 'Junk', uid: 999, uidValidity: '7', messageId: '<c@x>' })).toMatchObject({ folder: 'Trash' });
    await expect(mb.toInbox({ folder: 'Trash', uid: 999, uidValidity: '9', messageId: '<gone@x>' })).rejects.toThrow('no longer in the trash');
  });

  it('deletes from the trash and appends a copy to the inbox', async () => {
    const c = new FakeImap();
    const mb = new ImapMailbox(c, parse);
    c.add('Junk', '<a@x>', 'a@x.com');
    const trashed = await mb.trash({ folder: 'Junk', uid: 4, uidValidity: '7', messageId: '<a@x>' });
    await mb.purge(trashed);
    expect(c.boxes.Trash.msgs).toEqual([]);
    await expect(mb.toInbox(trashed)).rejects.toBeInstanceOf(GoneError);

    const ref = await mb.recreate(saved('Win'));
    expect(ref).toEqual({ folder: 'INBOX', uid: 1, uidValidity: '1', messageId: '<Win@x>' });
    expect(c.appended[0]).toMatchObject({ path: 'INBOX', flags: [], date: new Date('2026-11-29T18:00:00.000Z') });
  });

  it('reads the newest mail already in a folder, newest first', async () => {
    const c = new FakeImap();
    const mb = new ImapMailbox(c, parse);
    c.add('Junk', '<a@x>', 'a@x.com');
    c.add('Junk', '<b@x>', 'b@x.com');
    c.add('Junk', '<c@x>', 'c@x.com');
    const got = await mb.recent({ id: 'Junk', name: 'Junk' }, 2);
    expect(got.map((m) => m.messageId)).toEqual(['<c@x>', '<b@x>']);
    expect(got[0]).toMatchObject({ ref: { folder: 'Junk', uid: 6, uidValidity: '7' } });
    expect(got[0]).not.toHaveProperty('after');
  });

  it('starts again when the server renumbers a folder', async () => {
    const c = new FakeImap();
    const mb = new ImapMailbox(c, parse);
    const page = await mb.fetchNew({ id: 'Junk', name: 'Junk' }, { uidValidity: '1', lastUid: 1 }, 10);
    expect(page.messages).toEqual([]);
    expect(page.cursor).toEqual({ uidValidity: '7', lastUid: 3 });
  });

  it('explains a refused sign-in', async () => {
    const c = new FakeImap();
    c.connect = async () => {
      throw Object.assign(new Error('Command failed'), { authenticationFailed: true });
    };
    await expect(new ImapMailbox(c, parse).folders()).rejects.toMatchObject({ signin: true, message: 'The mail server didn’t accept that address and app password.' });
  });
});

describe('scanMessage', () => {
  it('sums up a scan and lists each account', async () => {
    const { scanMessage } = await import('./mailCheck');
    const m = scanMessage(
      [
        { address: 'cjbrowning7@outlook.com', folders: ['Junk Email'], checked: 30, caught: 2, deleted: 2 },
        { address: 'billy.bob.burke@outlook.com', folders: ['Junk Email'], checked: 12, caught: 0, deleted: 0 },
      ],
      false,
    );
    expect(m.title).toBe('Junk scan done');
    expect(m.body).toBe('Caught 2 of 42 new emails, deleted 2.\ncjbrowning7 (Junk Email): 30 checked, 2 caught.\nbilly.bob.burke (Junk Email): 12 checked, 0 caught.');
  });
  it('says when nothing was caught or an account failed', async () => {
    const { scanMessage } = await import('./mailCheck');
    const m = scanMessage([{ address: 'a@b.com', folders: ['Spam'], checked: 0, caught: 0, deleted: 0, error: 'Sign in again.' }], true);
    expect(m.title).toBe('Junk scan done, 1 account with a problem');
    expect(m.body).toBe('Checked 0 emails, nothing caught.\na (Spam): couldn’t check. Sign in again.');
  });
});

describe('purgeMessage', () => {
  it('says how many old junk emails were deleted', async () => {
    const { purgeMessage } = await import('./mailCheck');
    expect(purgeMessage(58)).toEqual({ title: 'Junk cleanup done', body: 'Deleted 58 junk emails from this day a year ago or earlier for good.' });
    expect(purgeMessage(1).body).toBe('Deleted 1 junk email from this day a year ago or earlier for good.');
  });
});
