import { useEffect, useRef, useState } from 'react';
import type { DataverseConfig } from './config';
import type { Mapping, Metas } from './junkImporter';
import {
  cancelServerJob,
  disablePush,
  enablePush,
  latestJob,
  needsHomeScreen,
  pushEnabled,
  pushSupported,
  sendTestNotification,
  serverStatus,
  startServerJob,
  type ServerJob,
} from '../lib/serverImport';
import { longWhen, plural } from '../lib/format';

/**
 * Runs the import on the server, so it keeps going with Junk closed or the phone locked, and
 * sends a notification to this device when it's done.
 */
export function ServerImport(props: {
  config: DataverseConfig;
  mapping: Mapping;
  lastSyncAt: string;
  /** Where a sync should start reading from (the last sync, less a margin). */
  syncSince: string | undefined;
  /** The tables' details, read with the user's sign-in (loads them if needed). */
  getMetas: () => Promise<{ mapping: Mapping; metas: Metas } | undefined>;
  onFinished: (job: ServerJob) => void;
  disabled: boolean;
  /** Opened from the Emails page's Sync with Dataverse: start a sync here once the server is checked. */
  autoSync?: boolean;
  /** Says whether the asked-for sync was started on the server (false: the server isn't set up). */
  onAutoSync?: (started: boolean) => void;
}) {
  const [ready, setReady] = useState<boolean | null>(null);
  const [vapid, setVapid] = useState('');
  const [job, setJob] = useState<ServerJob | null>(null);
  const [push, setPush] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const reported = useRef('');
  const autoDone = useRef(false);

  useEffect(() => {
    serverStatus()
      .then((s) => {
        setReady(s.ready);
        setVapid(s.vapidPublicKey);
      })
      .catch(() => setReady(false));
    latestJob().then(setJob).catch(() => {});
    pushEnabled().then(setPush).catch(() => {});
  }, []);

  // Follow a running job.
  useEffect(() => {
    if (job?.status !== 'running') return;
    const t = setInterval(() => latestJob().then((j) => j && setJob(j)).catch(() => {}), 4000);
    return () => clearInterval(t);
  }, [job?.id, job?.status]);

  useEffect(() => {
    if (job && job.status === 'done' && reported.current !== job.id) {
      reported.current = job.id;
      props.onFinished(job);
    }
  }, [job?.id, job?.status]);

  async function act(what: string, fn: () => Promise<void>) {
    setBusy(what);
    setError('');
    setNote('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  const start = (sync: boolean) =>
    act('Starting…', async () => {
      const loaded = await props.getMetas();
      if (!loaded) return;
      await startServerJob({
        envUrl: props.config.envUrl,
        tenantId: props.config.tenantId,
        mapping: loaded.mapping,
        metas: loaded.metas,
        since: sync ? props.syncSince : undefined,
      });
      setJob(await latestJob());
    });

  // One tap on the Emails page runs one sync, here on the server, so its count is what it saved.
  useEffect(() => {
    if (!props.autoSync || autoDone.current || ready === null) return;
    autoDone.current = true;
    if (!ready || !props.lastSyncAt) return props.onAutoSync?.(false);
    if (job?.status === 'running') return props.onAutoSync?.(true);
    props.onAutoSync?.(true);
    start(true);
  }, [props.autoSync, ready]);

  const running = job?.status === 'running';

  return (
    <div className="dv-server">
      <h3>Run on the server</h3>
      {ready === null ? (
        <p className="muted small">Checking…</p>
      ) : !ready ? (
        <details>
          <summary className="small">The server import isn’t set up yet</summary>
          <ol className="small">
            <li>In Entra, open Junk’s app, then Certificates &amp; secrets, and add a client secret.</li>
            <li>Paste its value into the Supabase secret DATAVERSE_CLIENT_SECRET for the dataverse-import function.</li>
            <li>In the Power Platform admin center, add Junk’s app to your environment as an application user, with a role that can read the junk tables.</li>
          </ol>
        </details>
      ) : (
        <>
          <p className="muted small">Keeps going with Junk closed or your phone locked. It saves as it goes, so nothing is lost if it stops.</p>
          <div className="row-actions">
            {props.lastSyncAt && (
              <button className="btn btn-primary" disabled={props.disabled || running || !!busy} onClick={() => start(true)}>
                Sync on the server
              </button>
            )}
            <button className={props.lastSyncAt ? 'btn btn-secondary' : 'btn btn-primary'} disabled={props.disabled || running || !!busy} onClick={() => start(false)}>
              Import everything on the server
            </button>
          </div>
        </>
      )}

      {job && <JobLine job={job} onCancel={() => act('Cancelling…', async () => (await cancelServerJob(job.id), setJob(await latestJob())))} />}

      {ready && (
        <div className="row-actions">
          {push ? (
            <>
              <span className="small">Notifications are on for this device.</span>
              <button className="link-btn" disabled={!!busy} onClick={() => act('Sending…', async () => setNote((await sendTestNotification()).sent ? 'Sent a test notification.' : 'No device got it. Turn notifications off and on again.'))}>
                Send a test
              </button>
              <button className="link-btn" disabled={!!busy} onClick={() => act('Turning off…', async () => (await disablePush(), setPush(false)))}>
                Turn off
              </button>
            </>
          ) : pushSupported() && !needsHomeScreen() ? (
            <button className="btn btn-small btn-secondary" disabled={!!busy || !vapid} onClick={() => act('Turning on…', async () => (await enablePush(vapid), setPush(true), setNote('Notifications are on. You’ll get one when an import or a scan finishes.')))}>
              Notify me on this device when it’s done
            </button>
          ) : needsHomeScreen() ? (
            <p className="muted small">To get a notification when it’s done, add Junk to your Home Screen (Share, then Add to Home Screen), open it from there and come back here.</p>
          ) : (
            <p className="muted small">This browser can’t show notifications from Junk.</p>
          )}
        </div>
      )}

      {busy && (
        <p className="muted small" role="status">
          {busy}
        </p>
      )}
      {note && (
        <p className="muted small" role="status">
          {note}
        </p>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function JobLine({ job, onCancel }: { job: ServerJob; onCancel: () => void }) {
  const what = job.since ? 'Sync' : 'Import';
  if (job.status === 'running') {
    const stalled = Date.now() - new Date(job.updated_at).getTime() > 5 * 60_000;
    return (
      <p className="small" role="status">
        {job.phase === 'start'
          ? `${what} on the server: reading keywords and the whitelist…`
          : `${what} on the server: ${plural(job.read_count, 'email')} read, ${job.saved_count.toLocaleString()} saved so far.`}{' '}
        {stalled ? 'It’s paused and will pick up again within a few minutes.' : 'You can close Junk.'}{' '}
        {!job.cancel_requested ? (
          <button className="link-btn" onClick={onCancel}>
            Cancel
          </button>
        ) : (
          <span className="muted">Cancelling…</span>
        )}
      </p>
    );
  }
  const when = longWhen(job.finished_at ?? job.updated_at);
  if (job.status === 'failed')
    return (
      <p className="field-error" role="alert">
        The server {what.toLowerCase()} stopped on {when}: {job.error ?? 'unknown error'}
      </p>
    );
  if (job.status === 'cancelled')
    return (
      <p className="muted small">
        The server {what.toLowerCase()} was cancelled on {when}, after saving {plural(job.saved_count, 'email')}.
      </p>
    );
  if (job.since && !job.saved_count && !job.skipped_count)
    return (
      <p className="success small">
        Server sync finished on {when}: no new or changed emails in Dataverse since your last sync, and {plural(job.keyword_count, 'keyword')} checked.
      </p>
    );
  return (
    <p className="success small">
      Server {what.toLowerCase()} finished on {when}: saved {plural(job.saved_count, 'email')} and {plural(job.keyword_count, 'keyword')}
      {job.whitelist_count ? ` and ${plural(job.whitelist_count, 'whitelist entry', 'whitelist entries')}` : ''}.
      {job.skipped_count ? ` ${plural(job.skipped_count, 'email was', 'emails were')} already saved by your flow.` : ''}
    </p>
  );
}
