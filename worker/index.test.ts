import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { toEmail } from './index';

const env = { ASSETS: { fetch: async () => new Response('app') }, SUPABASE_URL: 'https://db.test', SUPABASE_KEY: 'pub' };

afterEach(() => vi.restoreAllMocks());

describe('toEmail', () => {
  it('takes Junk’s own names', () => {
    expect(toEmail({ account: 'chris.browning@live.com', from: 'a@b.com', subject: 'Hi', body: '<p>x</p>', keywords: ['casino'] })).toMatchObject({
      account: 'chris.browning@live.com',
      from: 'a@b.com',
      subject: 'Hi',
      bodyType: 'html',
      keywords: ['casino'],
    });
  });
  it('takes the Outlook trigger’s names', () => {
    const e = toEmail({ From: 'win@prize.biz', To: 'tamara.kirkland@live.com; other@x.com', Subject: 'You won', Body: '<b>cash</b>', DateTimeReceived: '2026-11-29T10:00:00Z', Id: 'AAMk1' });
    expect(e).toMatchObject({ account: 'tamara.kirkland@live.com', from: 'win@prize.biz', subject: 'You won', body: '<b>cash</b>', receivedAt: '2026-11-29T10:00:00Z', messageId: 'AAMk1' });
    expect(e.keywords).toBeUndefined();
  });
  it('reads the V2 trigger’s lowercase names', () => {
    expect(toEmail({ from: 'a@b.com', subject: 'S', body: 'plain', isHtml: false, receivedDateTime: '2026-11-29T10:00:00Z', id: 'AQMk' })).toMatchObject({ bodyType: 'text', receivedAt: '2026-11-29T10:00:00Z', messageId: 'AQMk' });
  });
  it('reads a Graph-style from object and comma keywords', () => {
    expect(toEmail({ from: { emailAddress: { address: 'x@y.com', name: 'X' } }, keywords: 'lottery, cash' })).toMatchObject({ from: 'x@y.com', fromName: 'X', keywords: ['lottery', 'cash'] });
  });
});

describe('api', () => {
  it('needs a key', async () => {
    const res = await worker.fetch(new Request('https://junk.test/api/keywords'), env);
    expect(res.status).toBe(401);
  });
  it('passes the key and email to the database and returns its answer', async () => {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ ok: true, action: 'delete', reason: 'matched' });
    });
    const res = await worker.fetch(
      new Request('https://junk.test/api/junk', { method: 'POST', headers: { 'x-junk-key': 'k'.repeat(32), 'content-type': 'application/json' }, body: JSON.stringify({ From: 'a@b.com', Subject: 'casino' }) }),
      env,
    );
    expect(await res.json()).toMatchObject({ action: 'delete' });
    expect(calls[0].url).toBe('https://db.test/rest/v1/rpc/junk_add_email');
    expect(calls[0].body).toMatchObject({ p_key: 'k'.repeat(32), p_email: { from: 'a@b.com', subject: 'casino' } });
  });
  it('takes the mailbox from the address', async () => {
    let sent: { p_email?: { account?: string } } = {};
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ ok: true, action: 'keep' });
    });
    await worker.fetch(new Request(`https://junk.test/api/junk?account=Tamara.Kirkland@live.com`, { method: 'POST', headers: { 'x-junk-key': 'k'.repeat(32) }, body: JSON.stringify({ from: 'x@y.com' }) }), env);
    expect(sent.p_email?.account).toBe('Tamara.Kirkland@live.com');
  });
  it('reports a failed restore', async () => {
    let sent: Record<string, unknown> = {};
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ ok: true });
    });
    const id = '11111111-2222-3333-4444-555555555555';
    await worker.fetch(new Request(`https://junk.test/api/restore/done?k=${'k'.repeat(32)}`, { method: 'POST', body: JSON.stringify({ id, ok: false, error: 'Mailbox full' }) }), env);
    expect(sent).toMatchObject({ p_id: id, p_ok: false, p_error: 'Mailbox full' });
  });
  it('serves the app for other paths', async () => {
    const res = await worker.fetch(new Request('https://junk.test/'), env);
    expect(await res.text()).toBe('app');
  });
});
