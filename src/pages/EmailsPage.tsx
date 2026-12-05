import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { listAccounts, listEmails, listKeywords, mailboxOf, restoreEmails, type EmailFilter, type EmailRow, type Keyword, type MailboxCount } from '../lib/repo';
import { mailboxLabel, plural, shortWhen } from '../lib/format';
import { RANGES, dateRange, hasListParams, loadListView, restoredSearch, saveFilters, saveListView, setDate, toggleRange, type ListView } from '../lib/savedFilters';
import { StatusPill } from '../components/ui';
import { useToast } from '../components/Toast';
import { canSync } from '../dataverse/DataversePanel';
import { supabase } from '../supabase';
import { listMailAccounts, scanAllNow, scanStartedText } from '../lib/mailAccounts';

const PAGE = 50;
/** The most rows brought back at once when returning to a long list. */
const MAX_RESTORE = 500;

const STATUSES: [string, string][] = [
  ['junk', 'Junk'],
  ['restoring', 'Restoring'],
  ['restored', 'Restored'],
  ['all', 'All'],
];

/** Every saved junk email, with filters by mailbox, keyword, time and search, and restore. */
export function EmailsPage() {
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  // Opening the list with nothing in its address brings back the list as it was last shown
  // (search, filters, rows loaded and scroll), or the saved filters on a new visit.
  const [ready, setReady] = useState(false);
  const restoring = useRef<ListView | null>(null);
  // Nothing is saved or loaded until the restored address is in place, so an empty one never wipes it.
  const waitFor = useRef<string | null>(null);
  useEffect(() => {
    let search = params.toString();
    if (!hasListParams(params)) {
      search = restoredSearch();
      if (search) setParams(new URLSearchParams(search), { replace: true });
    }
    const view = loadListView();
    if (view && view.search === search && (view.scrollY > 0 || view.rows > PAGE)) restoring.current = view;
    waitFor.current = search;
    setReady(true);
  }, []);
  const dates = dateRange(params);
  const f: EmailFilter = {
    q: params.get('q') ?? '',
    account: params.get('account') ?? '',
    keyword: params.get('kw') ?? '',
    from: dates.from,
    to: dates.to,
    status: params.get('status') ?? 'junk',
  };
  const [search, setSearch] = useState(f.q);
  // The search box follows the address when the address changes by itself, like coming back to the list.
  const sentQ = useRef(f.q);
  useEffect(() => {
    if (f.q === sentQ.current) return;
    sentQ.current = f.q;
    setSearch(f.q);
  }, [f.q]);
  const [rows, setRows] = useState<EmailRow[] | null>(null);
  const rowsRef = useRef<EmailRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [accounts, setAccounts] = useState<MailboxCount[]>([]);
  // A mailbox includes the other addresses its account gets mail for, so filter by all of them.
  const boxAddresses = accounts.find((a) => a.account === f.account)?.addresses;
  if (boxAddresses) f.accounts = boxAddresses;
  const [keywords, setKeywords] = useState<Keyword[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [syncable, setSyncable] = useState(false);
  const [canScan, setCanScan] = useState(false);
  const [scanning, setScanning] = useState(false);
  const key = `${params.toString()}|${(f.accounts ?? []).join(',')}`;
  const latest = useRef(key);

  const set = (k: string, v: string) => {
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        if (v) p.set(k, v);
        else p.delete(k);
        if (k === 'status' && v === 'junk') p.delete('status');
        return p;
      },
      { replace: true },
    );
  };

  // What the list shows right now, so a refresh or a return keeps the same rows.
  const listSearch = params.toString();
  const shown = useRef({ search: '', count: 0, scrollY: 0 });

  const load = useCallback(
    async (offset = 0) => {
      const mine = key;
      latest.current = key;
      let limit = PAGE;
      if (!offset) {
        // A refresh keeps the rows already loaded, and a return brings back as many as were showing.
        const want = shown.current.search === listSearch ? shown.current.count : restoring.current?.search === listSearch ? restoring.current.rows : 0;
        limit = Math.min(Math.max(PAGE, want), MAX_RESTORE);
      }
      try {
        const r = await listEmails(f, offset, limit);
        if (latest.current !== mine) return;
        const next = offset && rowsRef.current ? [...rowsRef.current, ...r.rows.filter((x) => !rowsRef.current!.some((o) => o.id === x.id))] : r.rows;
        rowsRef.current = next;
        shown.current = { ...shown.current, search: listSearch, count: next.length };
        setRows(next);
        setTotal(r.total);
        setError('');
      } catch (e) {
        if (latest.current === mine) setError(`Couldn’t load emails: ${(e as Error).message}`);
      }
    },
    [key],
  );

  const loadSide = useCallback(() => {
    listAccounts().then(setAccounts, () => {});
    listKeywords().then(setKeywords, () => {});
  }, []);

  useEffect(() => {
    if (!ready) return;
    if (waitFor.current !== null) {
      if (listSearch !== waitFor.current) return;
      waitFor.current = null;
    }
    saveFilters(params);
    if (loadListView()?.search !== listSearch) saveListView({ search: listSearch, scrollY: 0, rows: 0 });
    setSelected(new Set());
    void load(0);
  }, [load, ready]);

  // Once the rows are back, scroll to where the list was.
  useEffect(() => {
    const view = restoring.current;
    if (!rows || !view) return;
    if (view.search !== listSearch) {
      restoring.current = null;
      return;
    }
    if (rows.length < Math.min(view.rows, total, MAX_RESTORE)) return;
    restoring.current = null;
    requestAnimationFrame(() => window.scrollTo(0, view.scrollY));
  }, [rows, total, listSearch]);

  // Remember how far down the list is, and keep it when leaving for an email or another tab.
  useEffect(() => {
    const onScroll = () => {
      if (!restoring.current) shown.current.scrollY = window.scrollY;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      rememberView();
    };
  }, []);

  function rememberView() {
    const s = shown.current;
    if (s.search !== loadListView()?.search) return;
    saveListView({ search: s.search, scrollY: s.scrollY, rows: s.count });
  }

  useEffect(() => {
    loadSide();
    canSync().then(setSyncable);
    listMailAccounts()
      .then((list) => setCanScan(list.some((a) => a.enabled && a.folders.length > 0)))
      .catch(() => setCanScan(false));
  }, [loadSide]);

  // A saved filter for one of a mailbox's other addresses now means that whole mailbox.
  useEffect(() => {
    if (!f.account || accounts.some((a) => a.account === f.account)) return;
    const box = accounts.find((a) => a.addresses.includes(f.account));
    if (box) set('account', box.account);
  }, [accounts, f.account]);

  // Debounce typing into the search box.
  useEffect(() => {
    if (search === f.q) return;
    const t = setTimeout(() => {
      const q = search.trim() ? search : '';
      sentQ.current = q;
      set('q', q);
    }, 350);
    return () => clearTimeout(t);
  }, [search]);

  // New mail from the flow, or a restore finishing, shows up without a reload.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void load(0);
        loadSide();
      }, 800);
    };
    const channel = supabase
      .channel('junk-emails')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'junk_emails' }, refresh)
      .subscribe();
    const onVisible = () => document.visibilityState === 'visible' && refresh();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      if (timer) clearTimeout(timer);
      void supabase.removeChannel(channel);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load, loadSide]);

  const kwById = useMemo(() => new Map(keywords.map((k) => [k.id, k.keyword])), [keywords]);
  const sortedKeywords = useMemo(() => [...keywords].sort((a, b) => a.keyword.localeCompare(b.keyword)), [keywords]);
  const restorable = (rows ?? []).filter((r) => r.status === 'junk' || r.status === 'failed');
  const allPicked = restorable.length > 0 && restorable.every((r) => selected.has(r.id));
  const active = (f.account ? 1 : 0) + (f.keyword ? 1 : 0) + (f.from || f.to ? 1 : 0) + (f.status !== 'junk' ? 1 : 0);

  function toggle(id: string) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  }

  async function restore() {
    const ids = [...selected];
    const picked = (rows ?? []).filter((r) => selected.has(r.id));
    const senders = [...new Set(picked.map((r) => r.sender).filter(Boolean))];
    const msg =
      `Restore ${plural(ids.length, 'email')}?\n\n` +
      `Junk puts ${ids.length === 1 ? 'it' : 'them'} back in ${ids.length === 1 ? 'its inbox' : 'their inboxes'}, and ` +
      (senders.length ? `${senders.slice(0, 5).join(', ')}${senders.length > 5 ? ` and ${senders.length - 5} more` : ''} will be added to the whitelist.` : 'the senders will be added to the whitelist.');
    if (!confirm(msg)) return;
    setBusy(true);
    try {
      const line = await restoreEmails(ids);
      setSelected(new Set());
      toast(line);
      await load(0);
      loadSide();
    } catch (e) {
      setError(`Couldn’t restore: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function scanNow() {
    setScanning(true);
    try {
      toast(scanStartedText(await scanAllNow()));
    } catch (e) {
      toast(`Couldn’t scan: ${(e as Error).message}`);
    } finally {
      setScanning(false);
    }
  }

  return (
    <div className="page">
      <div className="section-header">
        <h1 className="page-title">Junk</h1>
        {(canScan || syncable) && (
          <div className="row-actions">
            {canScan && (
              <button className="btn btn-small btn-primary" disabled={scanning} onClick={() => void scanNow()}>
                {scanning ? 'Scanning…' : 'Scan now'}
              </button>
            )}
            {syncable && (
              <Link className="btn btn-small btn-ghost" to="/settings?sync=1">
                Sync with Dataverse
              </Link>
            )}
          </div>
        )}
      </div>
      <div className="search-bar">
        <input type="search" placeholder="Search sender, subject or text" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search emails" enterKeyHint="search" />
      </div>

      <div className="filters">
        {accounts.length > 0 && (
          <div className="chips chips-scroll" role="group" aria-label="Mailbox">
            <button className={`chip${!f.account ? ' on' : ''}`} aria-pressed={!f.account} onClick={() => set('account', '')}>
              All mailboxes
            </button>
            {accounts.map((a) => (
              <button key={a.account} className={`chip${f.account === a.account ? ' on' : ''}`} aria-pressed={f.account === a.account} onClick={() => set('account', f.account === a.account ? '' : a.account)} title={a.addresses.join(', ')}>
                {mailboxLabel(a.account)}
              </button>
            ))}
          </div>
        )}
        <div className="chips chips-scroll" role="group" aria-label="Status">
          {STATUSES.map(([v, label]) => (
            <button key={v} className={`chip${f.status === v ? ' on' : ''}`} aria-pressed={f.status === v} onClick={() => set('status', v)}>
              {label}
            </button>
          ))}
        </div>
        <div className="filter-row">
          <label className="filter-kw">
            <span className="label">Keyword</span>
            <select value={f.keyword} onChange={(e) => set('kw', e.target.value)}>
              <option value="">Any keyword</option>
              {sortedKeywords.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.keyword} ({k.email_count})
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="date-filter">
          <label>
            <span className="label">From</span>
            <input type="date" value={f.from} onChange={(e) => setParams(setDate(params, 'from', e.target.value), { replace: true })} />
          </label>
          <label>
            <span className="label">To</span>
            <input type="date" value={f.to} onChange={(e) => setParams(setDate(params, 'to', e.target.value), { replace: true })} />
          </label>
          <div className="chips">
            {RANGES.map((r) => (
              <button key={r.id} className={`chip${dates.range === r.id ? ' on' : ''}`} aria-pressed={dates.range === r.id} onClick={() => setParams(toggleRange(params, r.id), { replace: true })}>
                {r.label}
              </button>
            ))}
          </div>
        </div>
        {(active > 0 || f.q) && (
          <button
            className="link-btn"
            onClick={() => {
              setSearch('');
              setParams(new URLSearchParams(), { replace: true });
            }}
          >
            Clear search and filters
          </button>
        )}
      </div>

      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}

      {rows && (
        <div className="result-bar">
          <p className="result-count">{plural(total, 'email')}</p>
          {restorable.length > 0 && (
            <label className="toggle small">
              <input type="checkbox" checked={allPicked} onChange={() => setSelected(allPicked ? new Set() : new Set(restorable.map((r) => r.id)))} />
              Select all shown
            </label>
          )}
        </div>
      )}

      {rows === null && !error && <p className="muted center">Loading…</p>}
      {rows && rows.length === 0 && <p className="muted center">{active || f.q ? 'Nothing matches.' : 'No junk emails yet. They’ll show here once your flow sends them, or after you import from Dataverse in Settings.'}</p>}

      <ul className="mail-list">
        {(rows ?? []).map((r) => {
          const canPick = r.status === 'junk' || r.status === 'failed';
          return (
            <li key={r.id} className={`mail-row${selected.has(r.id) ? ' picked' : ''}`}>
              <label className="mail-check" aria-label={`Select ${r.subject || 'email'}`}>
                <input type="checkbox" disabled={!canPick} checked={selected.has(r.id)} onChange={() => toggle(r.id)} />
              </label>
              <Link
                to={`/email/${r.id}`}
                className="mail-link"
                onClick={() => {
                  shown.current.scrollY = window.scrollY;
                  rememberView();
                }}
              >
                <span className="mail-top">
                  <span className="mail-from">{r.sender_name || r.sender || 'Unknown sender'}</span>
                  <span className="mail-when">{shortWhen(r.received_at)}</span>
                </span>
                <span className="mail-subject">{r.subject || '(no subject)'}</span>
                <span className="mail-meta">
                  {!f.account && accounts.length > 1 && <span className="mail-box">{mailboxLabel(mailboxOf(r.account, accounts))}</span>}
                  {r.keywordIds.slice(0, 3).map((id) => (
                    <span key={id} className="kw-tag">
                      {kwById.get(id) ?? '…'}
                    </span>
                  ))}
                  {r.keywordIds.length > 3 && <span className="muted small">+{r.keywordIds.length - 3}</span>}
                  <StatusPill status={r.status} />
                </span>
              </Link>
            </li>
          );
        })}
      </ul>

      {rows && rows.length < total && (
        <p className="center">
          <button
            className="btn btn-secondary"
            disabled={loadingMore}
            onClick={async () => {
              setLoadingMore(true);
              await load(rows.length);
              setLoadingMore(false);
            }}
          >
            {loadingMore ? 'Loading…' : `Show more (${(total - rows.length).toLocaleString()} left)`}
          </button>
        </p>
      )}

      {selected.size > 0 && (
        <div className="select-bar" role="region" aria-label="Selected emails">
          <span>{plural(selected.size, 'selected', 'selected')}</span>
          <button className="btn btn-ghost btn-small" onClick={() => setSelected(new Set())}>
            Clear
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={restore}>
            {busy ? 'Restoring…' : `Restore ${selected.size}`}
          </button>
        </div>
      )}
    </div>
  );
}
