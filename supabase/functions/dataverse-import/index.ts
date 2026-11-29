// Junk's Dataverse import, run on the server so it keeps going with the app closed.
//
// The app starts a job here. Each run works for about 90 seconds, saving after every page of
// emails, then starts the next run, until the job is done. A schedule in the database restarts a job
// whose run was lost. When a job ends, every device that turned on notifications gets a push.
//
// Dataverse is read as Junk's Entra app (client credentials), not as the user, so it needs the
// app's client secret (DATAVERSE_CLIENT_SECRET) and an application user in the Dataverse environment.
//
// The shared import code is bundled into job.js by scripts/build-function.mjs.
import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import webpush from 'npm:web-push@3.6.7';
import { errorText, jobMessage, runJob } from './job.js';

type Json = Record<string, unknown>;

const CLIENT_ID = Deno.env.get('DATAVERSE_CLIENT_ID') || '18c75187-3491-4b70-9a49-36d936b97b4a';
const CLIENT_SECRET = Deno.env.get('DATAVERSE_CLIENT_SECRET') ?? '';
const VAPID_PUBLIC = 'BNpdBguhwEBLDA7i7w6Z24AqtQhHJKCb8tjXjw2XgX6T6J39kYFggJ8JE6RjknZEdJJoKPsCzUMnh-4Wf0WOUH8';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SELF = `${SUPABASE_URL}/functions/v1/dataverse-import`;
const RUN_MS = 90_000;
const EMAIL_BATCH = 50;
const APP_URL = 'https://junk.cjbrowning7.workers.dev/#/settings';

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

let secrets: { junk_vapid_private?: string; junk_import_internal?: string } | null = null;
async function serverSecrets() {
  if (!secrets) {
    const { data, error } = await db.rpc('junk_server_secrets');
    if (error) throw error;
    secrets = data as typeof secrets;
  }
  return secrets!;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-junk-internal',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (body: Json, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

// ---------- Dataverse sign-in as the app ----------

const tokens = new Map<string, { token: string; until: number }>();
async function dataverseToken(tenant: string, envUrl: string): Promise<string> {
  const key = `${tenant}|${envUrl}`;
  const cached = tokens.get(key);
  if (cached && cached.until > Date.now() + 120_000) return cached.token;
  if (!CLIENT_SECRET) throw new Error('The server import isn’t set up yet: Junk’s client secret is missing.');
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope: `${envUrl}/.default`, grant_type: 'client_credentials' }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!res.ok || !body.access_token) {
    const d = body.error_description ?? '';
    if (/AADSTS7000215|AADSTS7000222/.test(d)) throw new Error('Microsoft rejected Junk’s client secret. It may be wrong or expired. Make a new one and save it again.');
    if (/AADSTS700016/.test(d)) throw new Error('Microsoft couldn’t find Junk’s Entra app in your tenant.');
    throw new Error(`Microsoft sign-in for the server import failed: ${d.split('\r\n')[0] || res.status}`);
  }
  tokens.set(key, { token: body.access_token, until: Date.now() + (body.expires_in ?? 3600) * 1000 });
  return body.access_token;
}

function friendly(message: string): string {
  if (/rejected the sign-in/i.test(message)) return 'Dataverse rejected Junk’s app. Check that it’s added as an application user in your environment.';
  if (/not a member of the organization|does not exist in the organization|SystemUser.*not found/i.test(message))
    return 'Dataverse doesn’t know Junk’s app yet. Add it as an application user in your environment.';
  if (/prvRead/i.test(message)) return `Junk’s application user can’t read one of the tables. Give its security role read access. (${message})`;
  return message;
}

// ---------- storage, as the job's user ----------

function storeFor(userId: string) {
  return {
    async existingKeywords() {
      const { data, error } = await db.from('junk_keywords').select('id,keyword,dataverse_id').eq('user_id', userId).limit(10000);
      if (error) throw error;
      return data ?? [];
    },
    async upsertKeywords(rows: Json[]) {
      const { error } = await db.from('junk_keywords').upsert(rows.map((r) => ({ ...r, user_id: userId })), { onConflict: 'id' });
      if (error) throw error;
    },
    async upsertEmails(rows: Json[]) {
      const savedIds: string[] = [];
      let skipped = 0;
      // Small batches, split further if one is too slow, so no single save hits the database's 8 second limit.
      const save = async (part: Json[]): Promise<void> => {
        const own = part.map((r) => ({ ...r, user_id: userId }));
        const { error } = await db.from('junk_emails').upsert(own, { onConflict: 'id' });
        if (!error) {
          for (const r of own) savedIds.push(String(r.id));
          return;
        }
        if (error.code === '57014' && part.length > 1) {
          const half = Math.ceil(part.length / 2);
          await save(part.slice(0, half));
          await save(part.slice(half));
          return;
        }
        if (error.code !== '23505') throw error;
        // Some email is already saved under the same Outlook message id (the flow saved it). Save the rest one by one.
        for (const r of own) {
          const one = await db.from('junk_emails').upsert(r, { onConflict: 'id' });
          if (!one.error) savedIds.push(String(r.id));
          else if (one.error.code === '23505') skipped++;
          else throw one.error;
        }
      };
      for (let i = 0; i < rows.length; i += EMAIL_BATCH) await save(rows.slice(i, i + EMAIL_BATCH));
      return { skipped, savedIds };
    },
    async replaceLinks(emailIds: string[], links: { email_id: string; keyword_id: string }[]) {
      if (!emailIds.length) return;
      for (let i = 0; i < emailIds.length; i += 100) {
        const del = await db.from('junk_email_keywords').delete().eq('user_id', userId).in('email_id', emailIds.slice(i, i + 100));
        if (del.error) throw del.error;
      }
      if (!links.length) return;
      const ins = await db.from('junk_email_keywords').upsert(links.map((l) => ({ ...l, user_id: userId })), { onConflict: 'email_id,keyword_id', ignoreDuplicates: true });
      if (ins.error) throw ins.error;
    },
    async addWhitelist(rows: Json[]) {
      const { error } = await db.from('junk_whitelist').upsert(rows.map((r) => ({ ...r, user_id: userId })), { onConflict: 'user_id,address', ignoreDuplicates: true });
      if (error) throw error;
    },
  };
}

// ---------- notifications ----------

async function notify(userId: string, message: { title: string; body: string }) {
  const { data: subs } = await db.from('junk_push_subscriptions').select('id,endpoint,p256dh,auth').eq('user_id', userId);
  if (!subs?.length) return 0;
  const { junk_vapid_private } = await serverSecrets();
  if (!junk_vapid_private) return 0;
  webpush.setVapidDetails('https://junk.cjbrowning7.workers.dev', VAPID_PUBLIC, junk_vapid_private);
  let sent = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify({ ...message, url: APP_URL }), { TTL: 86400, urgency: 'high' });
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

// ---------- runs ----------

async function kick(jobId: string) {
  const { junk_import_internal } = await serverSecrets();
  const res = await fetch(SELF, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-junk-internal': junk_import_internal ?? '' },
    body: JSON.stringify({ action: 'continue', jobId }),
  });
  await res.body?.cancel();
}

async function work(jobId: string) {
  const started = Date.now();
  const { data: job, error } = await db.from('junk_import_jobs').select('*').eq('id', jobId).single();
  if (error || !job || job.status !== 'running') return;
  const save = async (patch: Json) => {
    if (typeof patch.error === 'string') patch.error = friendly(patch.error);
    const { error } = await db.from('junk_import_jobs').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', jobId);
    if (error) throw error;
  };
  await save({});
  let token = '';
  try {
    token = await dataverseToken(job.tenant_id, job.env_url);
  } catch (e) {
    await save({ status: 'failed', error: (e as Error).message, finished_at: new Date().toISOString() });
    await notify(job.user_id, jobMessage({ ...job, status: 'failed', error: (e as Error).message }));
    return;
  }
  const result = await runJob(job, {
    dv: { token },
    store: storeFor(job.user_id),
    save,
    cancelled: async () => !!(await db.from('junk_import_jobs').select('cancel_requested').eq('id', jobId).single()).data?.cancel_requested,
    timeUp: () => Date.now() - started > RUN_MS,
  });
  if (result === 'continue') return kick(jobId);
  await notify(job.user_id, jobMessage({ ...job, status: result, error: job.error ? friendly(job.error) : null }));
}

/** Restarts running jobs whose last run stopped without starting the next one. */
async function tick() {
  const stale = new Date(Date.now() - 4 * 60_000).toISOString();
  const { data } = await db.from('junk_import_jobs').select('id').eq('status', 'running').lt('updated_at', stale).limit(20);
  for (const j of data ?? []) await kick(j.id);
  return data?.length ?? 0;
}

/** Signs in to Dataverse as Junk's app and asks who it is, to show whether the setup is complete. */
async function check(tenant: string, envUrl: string): Promise<Json> {
  try {
    const token = await dataverseToken(tenant, envUrl);
    const res = await fetch(`${envUrl}/api/data/v9.2/WhoAmI`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    if (res.ok) return { signedIn: true, dataverse: true };
    const detail = ((await res.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message ?? `status ${res.status}`;
    return { signedIn: true, dataverse: false, error: friendly(detail) };
  } catch (e) {
    return { signedIn: false, dataverse: false, error: (e as Error).message };
  }
}

// ---------- requests ----------

async function userFrom(req: Request): Promise<string | null> {
  const jwt = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!jwt) return null;
  const { data } = await db.auth.getUser(jwt);
  return data.user?.id ?? null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST') return reply({ ok: false, error: 'Use POST.' }, 405);
  const body = (await req.json().catch(() => ({}))) as Json;
  const action = String(body.action ?? '');

  try {
    const internal = req.headers.get('x-junk-internal');
    if (internal) {
      const { junk_import_internal } = await serverSecrets();
      if (!junk_import_internal || internal !== junk_import_internal) return reply({ ok: false, error: 'Not allowed.' }, 403);
      if (action === 'continue') {
        EdgeRuntime.waitUntil(work(String(body.jobId)));
        return reply({ ok: true }, 202);
      }
      if (action === 'tick') return reply({ ok: true, restarted: await tick() });
      if (action === 'check') return reply({ ok: true, ...(await check(String(body.tenantId), String(body.envUrl).replace(/\/+$/, ''))) });
      return reply({ ok: false, error: 'Unknown action.' }, 400);
    }

    const userId = await userFrom(req);
    if (!userId) return reply({ ok: false, error: 'Sign in to Junk first.' }, 401);

    if (action === 'status') return reply({ ok: true, ready: !!CLIENT_SECRET, vapidPublicKey: VAPID_PUBLIC });
    if (action === 'check') return reply({ ok: true, ...(await check(String(body.tenantId), String(body.envUrl).replace(/\/+$/, '').toLowerCase())) });

    if (action === 'start') {
      if (!CLIENT_SECRET) return reply({ ok: false, error: 'The server import isn’t set up yet: Junk’s client secret is missing.' }, 409);
      const { data: running } = await db.from('junk_import_jobs').select('id').eq('user_id', userId).eq('status', 'running').limit(1);
      if (running?.length) return reply({ ok: true, jobId: running[0].id, already: true });
      const envUrl = String(body.envUrl ?? '').replace(/\/+$/, '').toLowerCase();
      const { data: job, error } = await db
        .from('junk_import_jobs')
        .insert({ user_id: userId, env_url: envUrl, tenant_id: String(body.tenantId ?? ''), mapping: body.mapping, metas: body.metas, since: body.since || null, read_at: new Date().toISOString() })
        .select('id')
        .single();
      if (error) return reply({ ok: false, error: error.message }, 400);
      EdgeRuntime.waitUntil(work(job.id));
      return reply({ ok: true, jobId: job.id });
    }

    if (action === 'cancel') {
      const { error } = await db.from('junk_import_jobs').update({ cancel_requested: true }).eq('id', String(body.jobId)).eq('user_id', userId).eq('status', 'running');
      if (error) throw error;
      return reply({ ok: true });
    }

    if (action === 'test') return reply({ ok: true, sent: await notify(userId, { title: 'Junk notifications are on', body: 'You’ll get one here when an import finishes.' }) });

    return reply({ ok: false, error: 'Unknown action.' }, 400);
  } catch (e) {
    console.error(e);
    return reply({ ok: false, error: errorText(e) }, 500);
  }
});
