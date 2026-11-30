import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { AccountInfo } from '@azure/msal-browser';
import { checkConfig, loadConfig, redirectUri, saveConfig, type DataverseConfig } from './config';
import { currentAccount, friendlyAuthError, signIn, signOut } from './auth';
import { describeTables, listTables, summaryText, type ColumnSummary, type TableInfo } from './api';
import {
  applyPlan,
  buildPlan,
  cleanMapping,
  EMAIL_FIELDS,
  EMPTY_MAPPING,
  fetchSource,
  FIELD_LABELS,
  guessColumns,
  guessTables,
  KEYWORD_FIELDS,
  loadTableMeta,
  WHITELIST_FIELDS,
  type EmailField,
  type KeywordField,
  type Mapping,
  type Metas,
  type Plan,
  type WhitelistField,
} from './junkImporter';
import type { TableMeta } from './junkImporter';
import { useAuth } from '../auth/AuthGate';
import { fetchAccountSettings, reconcileSettings, saveAccountSettings } from './accountSettings';
import { saveReport } from './report';
import { supabaseStore } from './store';
import { longWhen, plural } from '../lib/format';
import { ServerImport } from './ServerImport';

const MAPPING_KEY = 'junk.dataverse.mapping';
const SYNC_KEY = 'junk.dataverse.lastSyncAt';
/** A sync reads from a little before the last one, in case a row was saved while it ran. */
const SYNC_MARGIN_MS = 10 * 60_000;

function loadMapping(): Mapping | null {
  try {
    const m = JSON.parse(localStorage.getItem(MAPPING_KEY) ?? 'null') as Mapping | null;
    return m && typeof m === 'object' && 'emailTable' in m && 'email' in m ? m : null;
  } catch {
    return null;
  }
}
function storeMapping(m: Mapping) {
  try {
    localStorage.setItem(MAPPING_KEY, JSON.stringify(m));
  } catch {
    /* storage unavailable */
  }
}
function loadLastSync(): string {
  try {
    return localStorage.getItem(SYNC_KEY) ?? '';
  } catch {
    return '';
  }
}
function storeLastSync(v: string) {
  try {
    localStorage.setItem(SYNC_KEY, v);
  } catch {
    /* storage unavailable */
  }
}

const FIELD_TYPES: Partial<Record<EmailField | KeywordField | WhitelistField, string[]>> = {
  receivedAt: ['DateTime'],
  keyword1: ['Lookup', 'Customer'],
  keyword2: ['Lookup', 'Customer'],
  keyword3: ['Lookup', 'Customer'],
  active: ['Boolean', 'State', 'Picklist'],
};
const TEXTISH = ['String', 'Memo', 'Picklist', 'Lookup', 'Customer', 'Owner', 'Integer', 'BigInt'];

const EMPTY_METAS: Metas = { email: null, keyword: null, whitelist: null };

/**
 * Settings → Dataverse: connect with Microsoft, choose (or accept the guessed) junk email, keyword
 * and whitelist tables and columns, preview, then import. Afterwards, Sync brings in only the rows
 * added or changed in Dataverse since the last import or sync.
 */
export function DataversePanel() {
  const { session } = useAuth();
  const [params, setParams] = useSearchParams();
  const [config, setConfig] = useState<DataverseConfig & { updatedAt?: number }>(loadConfig);
  const [editing, setEditing] = useState(() => checkConfig(loadConfig()) !== null);
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [tables, setTables] = useState<TableInfo[] | null>(null);
  const [mapping, setMapping] = useState<Mapping>(() => loadMapping() ?? EMPTY_MAPPING);
  const [metas, setMetas] = useState<Metas>(EMPTY_METAS);
  const [lastSyncAt, setLastSyncAt] = useState(loadLastSync);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planIsSync, setPlanIsSync] = useState(false);
  const [importing, setImporting] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [syncNote, setSyncNote] = useState('');
  const [summary, setSummary] = useState('');
  const [copied, setCopied] = useState(false);
  const [reportNote, setReportNote] = useState('');
  const [, setAttempt] = useState(0);
  const attemptRef = useRef(0);
  const autoSync = useRef(params.get('sync') === '1');

  const problem = checkConfig(config);
  const ready = !!mapping.emailTable && !!lastSyncAt;

  // Use the settings saved to the account (entered on any device, or Packlist's connection).
  useEffect(() => {
    let cancelled = false;
    reconcileSettings({ ...loadConfig(), mapping: loadMapping() ?? undefined, lastSyncAt: loadLastSync() || undefined }).then(({ settings, uploaded }) => {
      if (cancelled || !settings) return;
      const { mapping: m, lastSyncAt: synced, ...cfg } = settings;
      saveConfig(cfg);
      setConfig(cfg);
      if (m) {
        storeMapping(m);
        setMapping(m);
      }
      if (synced && synced > loadLastSync()) {
        storeLastSync(synced);
        setLastSyncAt(synced);
      }
      setEditing(checkConfig(cfg) !== null);
      if (uploaded) setSyncNote('Saved these settings to your account, so your other devices use them too.');
      else if (!settings.updatedAt && checkConfig(cfg) === null) setSyncNote('Using the same Dataverse environment as Packlist, with Junk’s own app ID.');
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (editing || problem) return;
    currentAccount(config)
      .then(setAccount)
      .catch(() => setAccount(null));
  }, [editing, config.clientId, config.tenantId]);

  // Opened from the Emails page's "Sync with Dataverse": once signed in, sync on the server if it's set up
  // (it keeps going with Junk closed and reports what it saved), or else here in the browser.
  const [serverAuto, setServerAuto] = useState(false);
  useEffect(() => {
    if (!autoSync.current || !account || !ready || busy) return;
    autoSync.current = false;
    const p = new URLSearchParams(params);
    p.delete('sync');
    setParams(p, { replace: true });
    setServerAuto(true);
  }, [account, ready]);

  async function run<T>(what: string, fn: () => Promise<T>): Promise<T | undefined> {
    const mine = attemptRef.current;
    setBusy(what);
    setError('');
    try {
      const result = await fn();
      return attemptRef.current === mine ? result : undefined;
    } catch (e) {
      const msg = friendlyAuthError(e);
      if (attemptRef.current === mine) setError(msg);
      const raw = e as { errorCode?: string; message?: string };
      void saveReport(what, msg, { errorCode: raw?.errorCode ?? '', rawMessage: String(raw?.message ?? e).slice(0, 2000), ...context() });
    } finally {
      if (attemptRef.current === mine) setBusy('');
    }
  }

  function progress() {
    const mine = attemptRef.current;
    return (msg: string) => attemptRef.current === mine && setBusy(msg);
  }

  function persist(m: Mapping, synced = lastSyncAt) {
    storeMapping(m);
    const cfg = { ...config, updatedAt: Date.now() };
    saveConfig(cfg);
    setConfig(cfg);
    saveAccountSettings({ ...cfg, mapping: m, lastSyncAt: synced || undefined }).catch(() => {});
  }

  async function connect() {
    const acct = await run('Waiting for Microsoft sign-in…', () => signIn(config));
    if (acct) setAccount(acct);
  }

  async function loadMetas(list: TableInfo[], pick: Pick<Mapping, 'emailTable' | 'keywordTable' | 'whitelistTable'>, saved: Mapping | null) {
    const find = (n: string) => list.find((t) => t.logicalName === n);
    const load = (n: string) => (find(n) ? loadTableMeta(config, find(n)!) : Promise.resolve(null));
    const [email, keyword, whitelist] = await Promise.all([load(pick.emailTable), load(pick.keywordTable), load(pick.whitelistTable)]);
    const m2: Metas = { email, keyword, whitelist };
    const guessed = guessColumns(m2);
    let m: Mapping = { ...pick, ...guessed };
    if (saved) {
      const clean = cleanMapping(saved, m2);
      const same = (k: 'emailTable' | 'keywordTable' | 'whitelistTable') => saved[k] === pick[k];
      m = {
        ...pick,
        email: same('emailTable') && same('keywordTable') ? { ...guessed.email, ...clean.email } : guessed.email,
        keyword: same('keywordTable') ? { ...guessed.keyword, ...clean.keyword } : guessed.keyword,
        whitelist: same('whitelistTable') ? { ...guessed.whitelist, ...clean.whitelist } : guessed.whitelist,
        keywordLink: same('emailTable') && same('keywordTable') && saved.keywordLink !== undefined ? clean.keywordLink : guessed.keywordLink,
      };
    }
    return { metas: m2, mapping: m };
  }

  /** Loads the table list and the chosen tables' columns, guessing anything not chosen yet. */
  async function chooseTables() {
    setPlan(null);
    setDone('');
    const result = await run('Looking for your junk email tables…', async () => {
      const list = await listTables(config);
      const saved = loadMapping();
      const known = (name?: string) => (name && list.some((t) => t.logicalName === name) ? name : '');
      const guess = guessTables(list);
      const pick = {
        emailTable: saved ? known(saved.emailTable) : guess.emailTable,
        keywordTable: saved ? known(saved.keywordTable) : guess.keywordTable,
        whitelistTable: saved ? known(saved.whitelistTable) : guess.whitelistTable,
      };
      if (!saved || (!pick.emailTable && !pick.keywordTable)) Object.assign(pick, guess);
      return { list, ...(await loadMetas(list, pick, saved)) };
    });
    if (result) {
      setTables(result.list);
      setMetas(result.metas);
      setMapping(result.mapping);
    }
    return result;
  }

  async function changeTable(which: 'emailTable' | 'keywordTable' | 'whitelistTable', value: string) {
    if (!tables) return;
    setPlan(null);
    const next = { ...mapping, [which]: value };
    const reset: Mapping = {
      ...next,
      email: which === 'whitelistTable' ? mapping.email : {},
      keyword: which === 'keywordTable' ? {} : mapping.keyword,
      whitelist: which === 'whitelistTable' ? {} : mapping.whitelist,
      keywordLink: which === 'whitelistTable' ? mapping.keywordLink : undefined,
    };
    const result = await run('Reading the table’s columns…', () => loadMetas(tables, next, reset));
    if (result) {
      setMetas(result.metas);
      setMapping(result.mapping);
    }
  }

  async function existingKeywords(): Promise<string[]> {
    return (await supabaseStore().existingKeywords()).map((k) => k.keyword);
  }

  async function preview(sync: boolean, m = mapping, mt = metas) {
    setDone('');
    setPlan(null);
    if (!mt.email && !mt.keyword && !mt.whitelist) return setError('Choose at least one table.');
    persist(m);
    const say = progress();
    const readAt = new Date().toISOString();
    const since = sync && lastSyncAt ? new Date(new Date(lastSyncAt).getTime() - SYNC_MARGIN_MS).toISOString() : undefined;
    const p = await run(sync ? 'Checking Dataverse for new emails…' : 'Reading your data…', async () =>
      buildPlan(await fetchSource(config, m, mt, { since, onProgress: say }), m, mt, session.user.id, await existingKeywords(), readAt),
    );
    if (p) {
      setPlan(p);
      setPlanIsSync(sync);
    }
    return p;
  }

  async function doImport(p = plan, sync = planIsSync) {
    if (!p) return;
    setImporting(true);
    const say = progress();
    const r = await run(sync ? 'Syncing…' : 'Importing…', () => applyPlan(supabaseStore(), p, say));
    setImporting(false);
    if (r) {
      storeLastSync(p.readAt);
      setLastSyncAt(p.readAt);
      persist(mapping, p.readAt);
      setDone(
        (sync ? `Synced ${plural(r.emails, 'new or changed email', 'new or changed emails')}, and checked ${plural(r.keywords, 'keyword')}` : `Imported ${plural(r.emails, 'email')}, ${plural(r.keywords, 'keyword')}`) +
          (p.whitelist.length ? ` and ${plural(r.whitelist, 'whitelist entry', 'whitelist entries')}` : '') +
          '.' +
          (r.newKeywords ? ` ${plural(r.newKeywords, 'keyword was', 'keywords were')} new.` : '') +
          (r.skipped ? ` ${plural(r.skipped, 'email was', 'emails were')} already saved by your flow, so ${r.skipped === 1 ? 'it was' : 'they were'} skipped.` : ''),
      );
      setPlan(null);
    }
  }

  /** One tap: read what changed since the last import or sync and save it. */
  async function syncNow() {
    let m = mapping;
    let mt = metas;
    if (!mt.email && !mt.keyword) {
      const loaded = await chooseTables();
      if (!loaded) return;
      m = loaded.mapping;
      mt = loaded.metas;
    }
    const p = await preview(true, m, mt);
    if (p) await doImport(p, true);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(summary);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setError('Couldn’t copy automatically. Select the text below and copy it.');
    }
  }

  /** What the import was looking at: names and choices only, no email content. */
  function context(): Record<string, unknown> {
    return {
      environment: config.envUrl,
      signedIn: !!account,
      tables: tables?.map((t) => `${t.displayName} (${t.logicalName})`),
      mapping,
      lastSyncAt,
      emailColumns: metas.email?.columns.map((c) => `${c.name}:${c.type}`),
      keywordColumns: metas.keyword?.columns.map((c) => `${c.name}:${c.type}`),
      whitelistColumns: metas.whitelist?.columns.map((c) => `${c.name}:${c.type}`),
      emailLinks: metas.email?.links,
    };
  }

  async function sendDetails() {
    setReportNote('');
    const result = await run('Gathering table details…', async () => {
      const list = tables ?? (await listTables(config));
      if (!tables) setTables(list);
      const picked = list.filter((t) => [mapping.emailTable, mapping.keywordTable, mapping.whitelistTable].includes(t.logicalName));
      const described = picked.length ? await describeTables(config, picked) : [];
      if (described.length) setSummary(summaryText(config.envUrl, described));
      return saveReport('Shared table details', error, { ...context(), tables: list.map((t) => `${t.displayName} (${t.logicalName})`), described });
    });
    if (result === true) setReportNote('Saved to your account. Tell Claude and it can read them, no pasting needed.');
    else if (result === false) setReportNote('Couldn’t save the details. Check you’re online and try again.');
  }

  const setCol = <K extends 'email' | 'keyword' | 'whitelist'>(part: K, f: string, v: string) => {
    setPlan(null);
    setMapping({ ...mapping, [part]: { ...mapping[part], [f]: v } });
  };

  return (
    <section className="panel" id="dataverse">
      <h2>Dataverse</h2>
      <p className="muted">
        Bring in the junk emails, keywords and whitelist your flow saved to Dataverse. You’ll see a preview first. Importing again
        updates what was imported instead of making copies. After that, Sync brings in only what’s new or changed.
      </p>

      {editing ? (
        <form
          className="form dv-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (problem) return setError(problem);
            const clean = { envUrl: config.envUrl.trim(), clientId: config.clientId.trim(), tenantId: config.tenantId.trim(), updatedAt: Date.now() };
            saveConfig(clean);
            setConfig(clean);
            setEditing(false);
            saveAccountSettings({ ...clean, mapping, lastSyncAt: lastSyncAt || undefined })
              .then(() => setSyncNote('Saved to your account. Your other devices use these settings too.'))
              .catch(() => setSyncNote('Saved on this device. It’ll be added to your account next time you open this online.'));
            setError('');
          }}
        >
          <div className="field">
            <label className="label" htmlFor="dv-env">
              Environment URL
            </label>
            <input id="dv-env" type="text" placeholder="https://yourorg.crm.dynamics.com" value={config.envUrl} onChange={(e) => setConfig({ ...config, envUrl: e.target.value })} />
          </div>
          <div className="field">
            <label className="label" htmlFor="dv-client">
              Application (client) ID
            </label>
            <input id="dv-client" type="text" value={config.clientId} onChange={(e) => setConfig({ ...config, clientId: e.target.value })} />
          </div>
          <div className="field">
            <label className="label" htmlFor="dv-tenant">
              Directory (tenant) ID
            </label>
            <input id="dv-tenant" type="text" placeholder="On the Entra app’s Overview page" value={config.tenantId} onChange={(e) => setConfig({ ...config, tenantId: e.target.value })} />
          </div>
          <p className="hint">
            In the Entra app, add <code>{redirectUri()}</code> as a single-page application redirect URI.
          </p>
          <div className="row-actions">
            <button type="submit" className="btn btn-primary">
              Save
            </button>
          </div>
        </form>
      ) : (
        <>
          <p className="small">
            {config.envUrl.replace(/^https:\/\//, '')}
            {account ? ` · signed in as ${account.username}` : ''}{' '}
            <button className="link-btn" onClick={() => setEditing(true)}>
              Change
            </button>
          </p>
          {lastSyncAt && <p className="muted small">Last import or sync: {longWhen(lastSyncAt)}</p>}
          <div className="row-actions">
            {account ? (
              <>
                {ready && (
                  <button className="btn btn-primary" disabled={!!busy} onClick={syncNow}>
                    Sync now
                  </button>
                )}
                <button className={ready || tables ? 'btn btn-secondary' : 'btn btn-primary'} disabled={!!busy} onClick={chooseTables}>
                  {tables ? 'Reload tables' : ready ? 'Import again' : 'Find my tables'}
                </button>
                <button
                  className="btn btn-ghost"
                  disabled={!!busy}
                  onClick={async () => {
                    await run('Signing out…', () => signOut(config));
                    setAccount(null);
                    setTables(null);
                    setPlan(null);
                    setSummary('');
                  }}
                >
                  Disconnect
                </button>
              </>
            ) : (
              <button className="btn btn-primary" disabled={!!busy} onClick={connect}>
                Sign in with Microsoft
              </button>
            )}
          </div>
        </>
      )}

      {account && !editing && mapping.emailTable && (
        <ServerImport
          config={config}
          mapping={mapping}
          lastSyncAt={lastSyncAt}
          syncSince={lastSyncAt ? new Date(new Date(lastSyncAt).getTime() - SYNC_MARGIN_MS).toISOString() : undefined}
          disabled={!!busy}
          autoSync={serverAuto}
          onAutoSync={(started) => {
            setServerAuto(false);
            if (!started) void syncNow();
          }}
          getMetas={async () => {
            if (metas.email) {
              persist(mapping);
              return { mapping, metas };
            }
            const loaded = await chooseTables();
            if (loaded) persist(loaded.mapping);
            return loaded;
          }}
          onFinished={(job) => {
            if (lastSyncAt && new Date(job.read_at).getTime() <= new Date(lastSyncAt).getTime()) return;
            const at = new Date(job.read_at).toISOString();
            storeLastSync(at);
            setLastSyncAt(at);
            persist(mapping, at);
          }}
        />
      )}

      {busy && (
        <p className="muted small" role="status">
          {busy}{' '}
          {!importing && (
            <button
              className="link-btn"
              onClick={() => {
                attemptRef.current++;
                setAttempt(attemptRef.current);
                setBusy('');
              }}
            >
              Cancel
            </button>
          )}
        </p>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      {syncNote && !editing && (
        <p className="muted small" role="status">
          {syncNote}
        </p>
      )}
      {done && (
        <p className="success" role="status">
          {done} <Link to="/">See your emails →</Link>
        </p>
      )}

      {account && tables && !editing && (
        <div className="dv-mapping">
          {tables.length === 0 ? (
            <p className="small">No custom tables found in this environment.</p>
          ) : (
            <>
              <div className="dv-map-grid">
                <TablePick id="dv-email" label="Junk emails table" tables={tables} value={mapping.emailTable} disabled={!!busy} onChange={(v) => changeTable('emailTable', v)} />
                <TablePick id="dv-kw" label="Keywords table" tables={tables} value={mapping.keywordTable} disabled={!!busy} onChange={(v) => changeTable('keywordTable', v)} />
                <TablePick id="dv-wl" label="Whitelist table" tables={tables} value={mapping.whitelistTable} disabled={!!busy} onChange={(v) => changeTable('whitelistTable', v)} />
              </div>

              {metas.email && (
                <details className="dv-columns" open={!mapping.email.sender || !mapping.email.account}>
                  <summary>
                    Email columns <span className="muted small">{countMapped(mapping.email) + (mapping.keywordLink ? 1 : 0)} matched</span>
                  </summary>
                  <div className="dv-map-grid">
                    {metas.keyword && metas.email.links.some((l) => l.with === metas.keyword!.logicalName) && (
                      <div className="field">
                        <label className="label" htmlFor="dv-link">
                          Keywords (many-to-many)
                        </label>
                        <select id="dv-link" value={mapping.keywordLink ?? ''} onChange={(e) => (setPlan(null), setMapping({ ...mapping, keywordLink: e.target.value }))}>
                          <option value="">Don’t use</option>
                          {metas.email.links
                            .filter((l) => l.with === metas.keyword!.logicalName)
                            .map((l) => (
                              <option key={l.nav} value={l.nav}>
                                {l.name}
                              </option>
                            ))}
                        </select>
                      </div>
                    )}
                    {EMAIL_FIELDS.filter((f) => !/^keyword\d$/.test(f) || metas.keyword).map((f) => (
                      <ColumnPick
                        key={f}
                        field={f}
                        meta={metas.email!}
                        value={mapping.email[f] ?? ''}
                        onChange={(v) => setCol('email', f, v)}
                        lookupTarget={/^keyword\d$/.test(f) ? metas.keyword?.logicalName : undefined}
                      />
                    ))}
                  </div>
                  <p className="muted small">When an email doesn’t say which keyword caught it, Junk matches it against your keywords.</p>
                </details>
              )}
              {metas.keyword && (
                <details className="dv-columns" open={!mapping.keyword.name}>
                  <summary>
                    Keyword columns <span className="muted small">{countMapped(mapping.keyword)} matched</span>
                  </summary>
                  <div className="dv-map-grid">
                    {KEYWORD_FIELDS.map((f) => (
                      <ColumnPick key={f} field={f} meta={metas.keyword!} value={mapping.keyword[f] ?? ''} onChange={(v) => setCol('keyword', f, v)} />
                    ))}
                  </div>
                  <p className="muted small">Keyword counts aren’t copied. Junk counts the emails each keyword caught, so they always match.</p>
                </details>
              )}
              {metas.whitelist && (
                <details className="dv-columns" open={!mapping.whitelist.address}>
                  <summary>
                    Whitelist columns <span className="muted small">{countMapped(mapping.whitelist)} matched</span>
                  </summary>
                  <div className="dv-map-grid">
                    {WHITELIST_FIELDS.map((f) => (
                      <ColumnPick key={f} field={f} meta={metas.whitelist!} value={mapping.whitelist[f] ?? ''} onChange={(v) => setCol('whitelist', f, v)} />
                    ))}
                  </div>
                </details>
              )}

              <div className="row-actions">
                <button className="btn btn-primary" disabled={!!busy} onClick={() => preview(false)}>
                  {plan && !planIsSync ? 'Refresh preview' : 'Preview import'}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {plan && !busy && <ImportPreview plan={plan} sync={planIsSync} onImport={() => doImport()} />}

      {(account || error) && !editing && (
        <details className="dv-advanced" open={!!error}>
          <summary>Trouble importing? Share the details</summary>
          <p className="muted small">
            Saves the table and column names Junk sees, your column choices and the last error to your account, so Claude can read
            them. No email content is included.
          </p>
          <div className="row-actions">
            <button
              className="btn btn-small btn-secondary"
              disabled={!!busy}
              onClick={() =>
                account
                  ? sendDetails()
                  : saveReport('Shared error', error, context()).then((ok) =>
                      setReportNote(ok ? 'Saved to your account. Tell Claude and it can read it, no pasting needed.' : 'Couldn’t save the details. Check you’re online and try again.'),
                    )
              }
            >
              Save details for Claude
            </button>
            {summary && (
              <button className="btn btn-small btn-ghost" onClick={copy}>
                {copied ? 'Copied ✓' : 'Copy table details'}
              </button>
            )}
          </div>
          {reportNote && (
            <p className="muted small" role="status">
              {reportNote}
            </p>
          )}
        </details>
      )}
    </section>
  );
}

/** For the Emails page: whether Sync is set up (an import has run). */
export async function canSync(): Promise<boolean> {
  if (loadLastSync() && loadMapping()?.emailTable) return true;
  try {
    const s = await fetchAccountSettings();
    return !!(s?.lastSyncAt && s.mapping?.emailTable);
  } catch {
    return false;
  }
}

function countMapped(cols: Record<string, string | undefined>) {
  return Object.values(cols).filter(Boolean).length;
}

function TablePick(props: { id: string; label: string; tables: TableInfo[]; value: string; disabled: boolean; onChange: (v: string) => void }) {
  return (
    <div className="field">
      <label className="label" htmlFor={props.id}>
        {props.label}
      </label>
      <select id={props.id} value={props.value} disabled={props.disabled} onChange={(e) => props.onChange(e.target.value)}>
        <option value="">None</option>
        {props.tables.map((t) => (
          <option key={t.logicalName} value={t.logicalName}>
            {t.displayName} ({t.logicalName})
          </option>
        ))}
      </select>
    </div>
  );
}

function ColumnPick(props: { field: EmailField | KeywordField | WhitelistField; meta: TableMeta; value: string; onChange: (v: string) => void; lookupTarget?: string }) {
  const types = FIELD_TYPES[props.field] ?? TEXTISH;
  const fits = (c: ColumnSummary) => types.includes(c.type) && (!props.lookupTarget || !c.targets || c.targets.includes(props.lookupTarget));
  const cols = [...props.meta.columns].filter(fits).sort((a, b) => (a.label || a.name).localeCompare(b.label || b.name));
  const id = `dv-col-${props.meta.logicalName}-${props.field}`;
  return (
    <div className="field">
      <label className="label" htmlFor={id}>
        {FIELD_LABELS[props.field]}
      </label>
      <select id={id} value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        <option value="">Don’t import</option>
        {cols.map((c) => (
          <option key={c.name} value={c.name}>
            {c.label || c.name} ({c.type})
          </option>
        ))}
      </select>
    </div>
  );
}

function ImportPreview({ plan, sync, onImport }: { plan: Plan; sync: boolean; onImport: () => void }) {
  const sorted = [...plan.emails].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  const range = sorted.length ? `${sorted[0].receivedAt.slice(0, 10)} to ${sorted[sorted.length - 1].receivedAt.slice(0, 10)}` : '';
  const accounts = new Map<string, number>();
  for (const e of plan.emails) accounts.set(e.account || 'no mailbox', (accounts.get(e.account || 'no mailbox') ?? 0) + 1);
  const nothing = !plan.emails.length && !plan.keywords.length && !plan.whitelist.length;
  return (
    <div className="dv-preview">
      <h3>{sync ? (plan.emails.length ? 'New from Dataverse' : 'Nothing new in Dataverse') : 'Ready to import'}</h3>
      <ul className="dv-counts">
        <li>{plural(plan.emails.length, sync ? 'new or changed email' : 'email', sync ? 'new or changed emails' : 'emails')}</li>
        <li>{plural(plan.keywords.length, 'keyword')}</li>
        {plan.whitelist.length > 0 && <li>{plural(plan.whitelist.length, 'whitelist entry', 'whitelist entries')}</li>}
      </ul>
      {plan.emails.length > 0 && (
        <p className="muted small">
          {[...accounts].map(([a, n]) => `${a}: ${n.toLocaleString()}`).join(' · ')}
          {range && `. Received ${range}.`}
        </p>
      )}
      {plan.warnings.length > 0 && (
        <details className="dv-notes">
          <summary>{plural(plan.warnings.length, 'thing')} to know</summary>
          <ul>
            {plan.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </details>
      )}
      {!sync && (
        <div className="row-actions">
          <button className="btn btn-primary" disabled={nothing} onClick={onImport}>
            Import
          </button>
        </div>
      )}
    </div>
  );
}
