/*
 * Junk's Cloudflare Worker. It serves the built app (static assets) and the API that the Power
 * Automate flows call. Every API call needs a Junk API key (make one in Junk, Settings, Power
 * Automate), sent as the x-junk-key header or ?k=. The database keeps only the key's hash.
 *
 *   POST /api/junk                 save a junk-folder email if it matches a keyword; says delete or keep
 *   GET  /api/whitelist?email=     is this sender on the whitelist?
 *   GET  /api/keywords             the active keywords
 *   GET  /api/restore/pending      emails waiting to be put back in their mailbox (?account=&limit=)
 *   POST /api/restore/done         the restore flow reports back { id, ok, error }
 *   GET  /api/ping                 health check, no key needed
 *
 * The Supabase URL and publishable key are public (the same ones the app ships).
 */

interface Env {
  ASSETS: { fetch(req: Request): Promise<Response> };
  SUPABASE_URL: string;
  SUPABASE_KEY: string;
}

type Json = Record<string, unknown>;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, x-junk-key',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

async function rpc(env: Env, fn: string, args: Json): Promise<Json> {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${env.SUPABASE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const body = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok) return { ok: false, error: String(body.message ?? `Couldn’t reach Junk’s database (${res.status}).` ) };
  return body;
}

function reply(body: Json, status?: number): Response {
  const unknownKey = body.ok === false && /api key/i.test(String(body.error ?? ''));
  return Response.json(body, { status: status ?? (body.ok === false ? (unknownKey ? 401 : 400) : 200), headers: { ...CORS, 'Cache-Control': 'no-store' } });
}

async function readBody(req: Request): Promise<Json> {
  if (req.method !== 'POST') return {};
  const type = req.headers.get('content-type') ?? '';
  if (type.includes('form')) {
    const out: Json = {};
    for (const [k, v] of await req.formData()) out[k] = String(v);
    return out;
  }
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Json) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'string' ? v : typeof v === 'object' ? '' : String(v));

/** The first of these names that has a value (matching case-insensitively, so Outlook's "From" works as "from"). */
function field(b: Json, ...names: string[]): unknown {
  const lower = new Map(Object.keys(b).map((k) => [k.toLowerCase(), k]));
  for (const n of names) {
    const k = lower.get(n.toLowerCase());
    if (k !== undefined && b[k] !== null && b[k] !== undefined && b[k] !== '') return b[k];
  }
  return undefined;
}

/**
 * Accepts Junk's own names and the names Outlook's "When a new email arrives" trigger uses
 * (From, To, Subject, Body, DateTimeReceived, Id), so the flow can pass the email as it is.
 */
export function toEmail(b: Json): Json {
  const from = field(b, 'from', 'sender', 'fromAddress');
  const fromObj = from && typeof from === 'object' ? (from as Json) : null;
  const address = fromObj ? str(field((fromObj.emailAddress as Json) ?? fromObj, 'address')) : str(from);
  const kw = field(b, 'keywords', 'keyword', 'matched');
  const keywords = Array.isArray(kw) ? kw.map(str).filter(Boolean) : str(kw).split(/\s*[,;|]\s*/).filter(Boolean);
  const out: Json = {
    account: str(field(b, 'account', 'mailbox', 'to', 'toRecipients')).split(/[;,]/)[0].trim(),
    from: address,
    fromName: str(field(b, 'fromName', 'senderName', 'name')) || (fromObj ? str(field((fromObj.emailAddress as Json) ?? fromObj, 'name')) : ''),
    subject: str(field(b, 'subject')),
    body: str(field(b, 'body', 'html', 'content', 'bodyPreview')),
    bodyType: str(field(b, 'bodyType', 'contentType')).toLowerCase() === 'text' || field(b, 'isHtml') === false ? 'text' : 'html',
    receivedAt: str(field(b, 'receivedAt', 'DateTimeReceived', 'receivedDateTime', 'received')),
    messageId: str(field(b, 'messageId', 'id', 'internetMessageId')),
  };
  if (keywords.length) out.keywords = keywords;
  return out;
}

async function api(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '/api/ping') return reply({ ok: true, app: 'junk' });
  const body = await readBody(req);
  const key = req.headers.get('x-junk-key') ?? url.searchParams.get('k') ?? str(body.k ?? body.key);
  if (!key) return reply({ ok: false, error: 'Missing API key. Send it as the x-junk-key header (make one in Junk, Settings, Power Automate).' }, 401);

  if (path === '/api/junk') {
    if (req.method !== 'POST') return reply({ ok: false, error: 'Send the email with POST.' }, 405);
    const email = toEmail(body);
    // The mailbox can come in the address (?account=…), so the flow can send the trigger's output as it is.
    const account = url.searchParams.get('account');
    if (account) email.account = account.trim();
    return reply(await rpc(env, 'junk_add_email', { p_key: key, p_email: email }));
  }
  if (path === '/api/whitelist') {
    const email = url.searchParams.get('email') ?? str(field(body, 'email', 'address', 'from'));
    return reply(await rpc(env, 'junk_check_whitelist', { p_key: key, p_address: email }));
  }
  if (path === '/api/keywords') return reply(await rpc(env, 'junk_list_keywords', { p_key: key }));
  if (path === '/api/restore/pending') {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? body.limit ?? 25) || 25));
    return reply(await rpc(env, 'junk_restore_queue', { p_key: key, p_account: url.searchParams.get('account') ?? str(body.account), p_limit: limit }));
  }
  if (path === '/api/restore/done') {
    if (req.method !== 'POST') return reply({ ok: false, error: 'Report back with POST.' }, 405);
    const id = str(field(body, 'id')) || (url.searchParams.get('id') ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply({ ok: false, error: 'Send the id of the email from /api/restore/pending.' });
    const okRaw = field(body, 'ok', 'success') ?? url.searchParams.get('ok');
    const ok = !(okRaw === false || /^(false|0|no)$/i.test(str(okRaw)));
    return reply(await rpc(env, 'junk_restore_done', { p_key: key, p_id: id, p_ok: ok, p_error: str(field(body, 'error', 'message')) }));
  }
  return reply({ ok: false, error: 'Unknown Junk API address.' }, 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) return api(req, env, url);
    return env.ASSETS.fetch(req);
  },
};
