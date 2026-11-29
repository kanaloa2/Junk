// An Outlook mailbox through Microsoft Graph, signed in as the mailbox owner (delegated, with a
// refresh token). Ids are requested as immutable, so an email keeps its id when it's moved.
import { GoneError, MailError, bareAddress, type Cursor, type Folder, type MailMessage, type Mailbox, type Ref, type SavedEmail } from './mailCheck';

export const GRAPH = 'https://graph.microsoft.com/v1.0';
export const MS_SCOPES = 'offline_access User.Read Mail.ReadWrite';
const AUTHORITY = 'https://login.microsoftonline.com/common/oauth2/v2.0';

export interface MsApp {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function authorizeUrl(app: MsApp, state: string, loginHint = ''): string {
  const q = new URLSearchParams({
    client_id: app.clientId,
    response_type: 'code',
    redirect_uri: app.redirectUri,
    response_mode: 'query',
    scope: MS_SCOPES,
    state,
    prompt: 'select_account',
  });
  if (loginHint) q.set('login_hint', loginHint);
  return `${AUTHORITY}/authorize?${q}`;
}

interface TokenReply {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

async function tokenRequest(app: MsApp, params: Record<string, string>, fetchFn: typeof fetch): Promise<{ access: string; refresh: string }> {
  const res = await fetchFn(`${AUTHORITY}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, scope: MS_SCOPES, ...params }),
  });
  const body = (await res.json().catch(() => ({}))) as TokenReply;
  if (!res.ok || !body.access_token) {
    const d = (body.error_description ?? '').split('\r\n')[0];
    if (body.error === 'invalid_grant') throw new MailError('Microsoft wants you to sign in to this Outlook account again.', true);
    if (/AADSTS7000215|AADSTS7000222/.test(d)) throw new MailError('Microsoft rejected Junk’s client secret. It may be wrong or expired.');
    throw new MailError(`Microsoft sign-in failed: ${d || body.error || res.status}`);
  }
  return { access: body.access_token, refresh: body.refresh_token ?? params.refresh_token ?? '' };
}

/** Swaps the code Microsoft sent back for tokens. */
export function redeemCode(app: MsApp, code: string, fetchFn: typeof fetch = fetch) {
  return tokenRequest(app, { grant_type: 'authorization_code', code, redirect_uri: app.redirectUri }, fetchFn);
}

interface GraphMessage {
  id: string;
  subject?: string;
  receivedDateTime: string;
  internetMessageId?: string;
  from?: { emailAddress?: { address?: string; name?: string } };
  sender?: { emailAddress?: { address?: string; name?: string } };
  body?: { contentType?: string; content?: string };
}

const WELL_KNOWN: [string, string][] = [
  ['junkemail', 'junk'],
  ['inbox', 'inbox'],
  ['deleteditems', 'trash'],
  ['sentitems', 'sent'],
  ['drafts', 'drafts'],
  ['archive', 'archive'],
];

export class GraphMailbox implements Mailbox {
  private access = '';

  constructor(
    private app: MsApp,
    private refresh: string,
    /** Called when Microsoft hands out a new refresh token, to keep it. */
    private onRefresh: (refresh: string) => Promise<void>,
    private fetchFn: typeof fetch = fetch,
  ) {}

  private async token(): Promise<string> {
    if (this.access) return this.access;
    const t = await tokenRequest(this.app, { grant_type: 'refresh_token', refresh_token: this.refresh }, this.fetchFn);
    this.access = t.access;
    if (t.refresh && t.refresh !== this.refresh) {
      this.refresh = t.refresh;
      await this.onRefresh(t.refresh);
    }
    return this.access;
  }

  async call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await this.fetchFn(path.startsWith('https://') ? path : `${GRAPH}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        Accept: 'application/json',
        Prefer: 'IdType="ImmutableId", outlook.body-content-type="html"',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
    if (res.status === 204) return {} as T;
    const body = (await res.json().catch(() => ({}))) as T & { error?: { code?: string; message?: string } };
    if (!res.ok) {
      const err = body.error ?? {};
      if (res.status === 401) throw new MailError('Microsoft wants you to sign in to this Outlook account again.', true);
      if (res.status === 404 || err.code === 'ErrorItemNotFound' || err.code === 'ErrorInvalidIdMalformed') throw new GoneError('That email or folder isn’t in this mailbox any more.');
      throw new MailError(`Outlook said: ${err.message || err.code || res.status}`);
    }
    return body;
  }

  /** The signed-in mailbox's address. */
  async address(): Promise<string> {
    const me = await this.call<{ mail?: string | null; userPrincipalName?: string }>('/me?$select=mail,userPrincipalName');
    return (me.mail || me.userPrincipalName || '').toLowerCase();
  }

  /**
   * Every address this mailbox gets mail for that Microsoft reports: its mail address, sign-in name and
   * other emails. Personal accounts may not list all their aliases, so these can be added by hand too.
   */
  async addresses(): Promise<string[]> {
    type Me = { mail?: string | null; userPrincipalName?: string; otherMails?: string[] };
    let me: Me;
    try {
      me = await this.call<Me>('/me?$select=mail,userPrincipalName,otherMails');
    } catch (e) {
      if (e instanceof MailError && e.signin) throw e;
      me = await this.call<Me>('/me?$select=mail,userPrincipalName');
    }
    const all = [me.mail ?? '', me.userPrincipalName ?? '', ...(me.otherMails ?? [])].map((x) => x.trim().toLowerCase());
    return [...new Set(all.filter((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x)))];
  }

  async folders(): Promise<Folder[]> {
    const special = new Map<string, string>();
    for (const [name, kind] of WELL_KNOWN) {
      try {
        const f = await this.call<{ id: string }>(`/me/mailFolders/${name}?$select=id`);
        special.set(f.id, kind);
      } catch {
        /* not every mailbox has every folder */
      }
    }
    const out: Folder[] = [];
    const walk = async (url: string, prefix: string, depth: number) => {
      let next: string | undefined = url;
      while (next) {
        const page: { value: { id: string; displayName: string; childFolderCount?: number }[]; '@odata.nextLink'?: string } = await this.call(next);
        for (const f of page.value) {
          const name = prefix ? `${prefix}/${f.displayName}` : f.displayName;
          out.push({ id: f.id, name, special: special.get(f.id) ?? '' });
          if ((f.childFolderCount ?? 0) > 0 && depth < 3) await walk(`/me/mailFolders/${encodeURIComponent(f.id)}/childFolders?$top=100&$select=id,displayName,childFolderCount`, name, depth + 1);
        }
        next = page['@odata.nextLink'];
      }
    };
    await walk('/me/mailFolders?$top=100&$select=id,displayName,childFolderCount', '', 0);
    return out;
  }

  async start(): Promise<Cursor> {
    return { since: new Date().toISOString(), seen: [] };
  }

  async fetchNew(folder: Folder, cursor: Cursor, limit: number) {
    const since = String(cursor.since ?? new Date().toISOString());
    const seen = new Set(Array.isArray(cursor.seen) ? (cursor.seen as string[]) : []);
    // Spaces as %20 (not +), which OData reads reliably.
    const q = Object.entries({
      $filter: `receivedDateTime ge ${new Date(since).toISOString()}`,
      $orderby: 'receivedDateTime asc',
      $top: String(limit + seen.size),
      $select: 'id,subject,receivedDateTime,internetMessageId,from,sender,body',
    })
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&');
    const page = await this.call<{ value: GraphMessage[] }>(`/me/mailFolders/${encodeURIComponent(folder.id)}/messages?${q}`);
    const messages: MailMessage[] = [];
    let at = since;
    let atSeen = [...seen];
    for (const m of page.value) {
      if (seen.has(m.id)) continue;
      const when = new Date(m.receivedDateTime).toISOString();
      if (when !== new Date(at).toISOString()) {
        at = when;
        atSeen = [];
      }
      atSeen.push(m.id);
      const who = m.from?.emailAddress ?? m.sender?.emailAddress ?? {};
      messages.push({
        ref: { folder: folder.id, id: m.id },
        after: { since: at, seen: [...atSeen] },
        messageId: m.internetMessageId || m.id,
        from: bareAddress(who.address ?? ''),
        fromName: who.name ?? '',
        subject: m.subject ?? '',
        body: m.body?.content ?? '',
        bodyType: m.body?.contentType === 'text' ? 'text' : 'html',
        receivedAt: when,
      });
      if (messages.length >= limit) break;
    }
    return { messages, more: page.value.length >= limit + seen.size };
  }

  async recent(folder: Folder, limit: number): Promise<Omit<MailMessage, 'after'>[]> {
    const q = Object.entries({
      $orderby: 'receivedDateTime desc',
      $top: String(Math.min(limit, 50)),
      $select: 'id,subject,receivedDateTime,internetMessageId,from,sender,body',
    })
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&');
    const out: Omit<MailMessage, 'after'>[] = [];
    let next: string | undefined = `/me/mailFolders/${encodeURIComponent(folder.id)}/messages?${q}`;
    while (next && out.length < limit) {
      const page: { value: GraphMessage[]; '@odata.nextLink'?: string } = await this.call(next);
      for (const m of page.value) {
        if (out.length >= limit) break;
        const who = m.from?.emailAddress ?? m.sender?.emailAddress ?? {};
        out.push({
          ref: { folder: folder.id, id: m.id },
          messageId: m.internetMessageId || m.id,
          from: bareAddress(who.address ?? ''),
          fromName: who.name ?? '',
          subject: m.subject ?? '',
          body: m.body?.content ?? '',
          bodyType: m.body?.contentType === 'text' ? 'text' : 'html',
          receivedAt: new Date(m.receivedDateTime).toISOString(),
        });
      }
      next = page['@odata.nextLink'];
    }
    return out;
  }

  async trash(ref: Ref): Promise<Ref> {
    const m = await this.call<{ id: string }>(`/me/messages/${encodeURIComponent(String(ref.id))}/move`, { method: 'POST', body: { destinationId: 'deleteditems' } });
    return { folder: 'deleteditems', id: m.id };
  }

  /** Deleting an email that's in Deleted Items removes it from the mailbox. */
  async purge(ref: Ref): Promise<void> {
    await this.call(`/me/messages/${encodeURIComponent(String(ref.id))}`, { method: 'DELETE' });
  }

  async toInbox(ref: Ref): Promise<Ref> {
    try {
      const m = await this.call<{ id: string }>(`/me/messages/${encodeURIComponent(String(ref.id))}/move`, { method: 'POST', body: { destinationId: 'inbox' } });
      return { folder: 'inbox', id: m.id };
    } catch (e) {
      if (e instanceof GoneError)
        throw new GoneError(ref.folder === 'deleteditems' ? 'It’s no longer in Deleted Items, so it may have been emptied.' : 'It’s no longer in that folder, so it may have been moved or deleted.');
      throw e;
    }
  }

  /**
   * A new email in the inbox from the saved copy. Message flags 1 (read, not a draft) make it a received
   * email rather than a draft, and the delivery and sent times give it the original date. It's then
   * marked unread, like new mail.
   */
  async recreate(email: SavedEmail): Promise<Ref> {
    const when = new Date(email.receivedAt);
    const at = (isNaN(when.getTime()) ? new Date() : when).toISOString();
    const who = { emailAddress: { address: email.from, ...(email.fromName ? { name: email.fromName } : {}) } };
    const m = await this.call<{ id: string }>('/me/mailFolders/inbox/messages', {
      method: 'POST',
      body: {
        subject: email.subject,
        body: { contentType: email.bodyType === 'text' ? 'text' : 'html', content: email.body },
        from: who,
        sender: who,
        ...(email.to ? { toRecipients: [{ emailAddress: { address: email.to } }] } : {}),
        singleValueExtendedProperties: [
          { id: 'Integer 0x0E07', value: '1' },
          { id: 'SystemTime 0x0E06', value: at },
          { id: 'SystemTime 0x0039', value: at },
        ],
      },
    });
    try {
      await this.call(`/me/messages/${encodeURIComponent(m.id)}`, { method: 'PATCH', body: { isRead: false } });
    } catch {
      /* it's back either way, just marked read */
    }
    return { folder: 'inbox', id: m.id };
  }

  async close() {}
}
