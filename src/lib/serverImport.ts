import { supabase } from '../supabase';
import type { Mapping, Metas } from '../dataverse/junkImporter';

/** A server import job as the app sees it (see supabase/functions/dataverse-import). */
export interface ServerJob {
  id: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  phase: 'start' | 'emails';
  since: string | null;
  read_at: string;
  read_count: number;
  saved_count: number;
  skipped_count: number;
  keyword_count: number;
  new_keywords: number;
  whitelist_count: number;
  cancel_requested: boolean;
  error: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

const FN = 'dataverse-import';

async function call<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke(FN, { body });
  if (error) {
    let message = error.message;
    try {
      const res = (error as { context?: Response }).context;
      const json = res ? ((await res.json()) as { error?: string }) : null;
      if (json?.error) message = json.error;
    } catch {
      /* not JSON */
    }
    throw new Error(message);
  }
  const out = data as T & { ok?: boolean; error?: string };
  if (out?.ok === false) throw new Error(out.error ?? 'The server import didn’t answer.');
  return out;
}

export function serverStatus() {
  return call<{ ready: boolean; vapidPublicKey: string }>({ action: 'status' });
}

export function startServerJob(args: { envUrl: string; tenantId: string; mapping: Mapping; metas: Metas; since?: string }) {
  return call<{ jobId: string; already?: boolean }>({ action: 'start', ...args });
}

export function cancelServerJob(jobId: string) {
  return call<{ ok: true }>({ action: 'cancel', jobId });
}

export function sendTestNotification() {
  return call<{ sent: number }>({ action: 'test' });
}

export async function latestJob(): Promise<ServerJob | null> {
  const { data, error } = await supabase
    .from('junk_import_jobs')
    .select('id,status,phase,since,read_at,read_count,saved_count,skipped_count,keyword_count,new_keywords,whitelist_count,cancel_requested,error,created_at,updated_at,finished_at')
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw error;
  return (data?.[0] as ServerJob | undefined) ?? null;
}

// ---------- notifications on this device ----------

export function pushSupported(): boolean {
  return typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

/** iPhone and iPad only allow notifications for apps added to the Home Screen. */
export function needsHomeScreen(): boolean {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
  return ios && !standalone;
}

function keyBytes(base64url: string): Uint8Array {
  const b64 = base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob(b64);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** Whether this device already gets notifications. */
export async function pushEnabled(): Promise<boolean> {
  if (!pushSupported() || Notification.permission !== 'granted') return false;
  const reg = await navigator.serviceWorker.getRegistration();
  return !!(await reg?.pushManager.getSubscription());
}

/** Asks permission, subscribes this device and saves it to the account. */
export async function enablePush(vapidPublicKey: string): Promise<void> {
  if (!pushSupported()) throw new Error('This browser can’t show notifications from Junk.');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Notifications are blocked for Junk. Allow them in your browser or phone settings, then try again.');
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(vapidPublicKey) as BufferSource }));
  const json = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) throw new Error('This browser gave Junk an incomplete notification setup.');
  const { error } = await supabase
    .from('junk_push_subscriptions')
    .upsert({ endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth, device: navigator.userAgent.slice(0, 200) }, { onConflict: 'endpoint' });
  if (error) throw error;
}

export async function disablePush(): Promise<void> {
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  await supabase.from('junk_push_subscriptions').delete().eq('endpoint', sub.endpoint);
  await sub.unsubscribe();
}
