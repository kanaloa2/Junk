import { useEffect, useMemo, useState } from 'react';
import { addWhitelist, listWhitelist, removeWhitelist, type WhitelistEntry } from '../lib/repo';
import { whitelistEntry } from '../lib/mail';
import { plural, shortWhen } from '../lib/format';
import { useToast } from '../components/Toast';

const SOURCE: Record<string, string> = { restore: 'Added when you restored an email', import: 'From Dataverse', manual: 'Added by you' };

/** Senders the flow should never catch. "@domain.com" covers a whole domain. */
export function WhitelistPage() {
  const toast = useToast();
  const [list, setList] = useState<WhitelistEntry[] | null>(null);
  const [address, setAddress] = useState('');
  const [note, setNote] = useState('');
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');

  const load = () => listWhitelist().then(setList, (e: Error) => setError(`Couldn’t load the whitelist: ${e.message}`));
  useEffect(() => {
    void load();
  }, []);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (list ?? []).filter((w) => !q || w.address.includes(q) || w.note.toLowerCase().includes(q));
  }, [list, filter]);

  return (
    <div className="page">
      <h1 className="page-title">Whitelist</h1>
      <p className="muted small">Mail from these senders is never caught. Restoring an email adds its sender here. Type @domain.com to allow a whole domain.</p>

      <form
        className="form wl-form"
        onSubmit={async (e) => {
          e.preventDefault();
          const a = whitelistEntry(address);
          if (!a) return setError('Type an email address, or @ and a domain.');
          try {
            await addWhitelist(a, note);
            setAddress('');
            setNote('');
            setError('');
            toast(`${a} is on the whitelist.`);
            await load();
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        <div className="inline-form">
          <input type="email" inputMode="email" autoCapitalize="none" placeholder="name@example.com or @example.com" value={address} onChange={(e) => setAddress(e.target.value)} aria-label="Address to allow" />
          <button type="submit" className="btn btn-primary" disabled={!address.trim()}>
            Add
          </button>
        </div>
        <input type="text" placeholder="Note (optional)" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} aria-label="Note" />
      </form>
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}

      {list && list.length > 8 && (
        <div className="search-bar">
          <input type="search" placeholder="Find an address" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Find an address" />
        </div>
      )}
      {list && <p className="result-count">{plural(list.length, 'sender')}</p>}
      {list === null && !error && <p className="muted center">Loading…</p>}
      {list && list.length === 0 && <p className="muted center">Nobody yet.</p>}

      <ul className="item-list">
        {shown.map((w) => (
          <li key={w.id} className="item-row">
            <div className="wl-main">
              <span className="item-name">{w.address}</span>
              <span className="muted small">
                {w.note || SOURCE[w.source] || w.source} · {shortWhen(w.created_at)}
              </span>
            </div>
            <button
              className="btn btn-small btn-ghost"
              onClick={async () => {
                if (!confirm(`Take ${w.address} off the whitelist? Your flow can catch their mail again.`)) return;
                try {
                  await removeWhitelist(w.id);
                  await load();
                } catch (err) {
                  setError((err as Error).message);
                }
              }}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
