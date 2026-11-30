import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { addKeyword, deleteKeyword, listKeywords, updateKeyword, type Keyword } from '../lib/repo';
import { plural, shortWhen } from '../lib/format';
import { Modal } from '../components/Modal';
import { useToast } from '../components/Toast';
import { rescanAll, scanStartedText } from '../lib/mailAccounts';

type Sort = 'count' | 'name' | 'recent';

/** Keywords with how many emails each one caught; sortable, editable. */
export function KeywordsPage() {
  const toast = useToast();
  const [list, setList] = useState<Keyword[] | null>(null);
  const [sort, setSort] = useState<Sort>(() => {
    try {
      return (localStorage.getItem('junk.kwSort') as Sort) || 'count';
    } catch {
      return 'count';
    }
  });
  const [filter, setFilter] = useState('');
  const [adding, setAdding] = useState('');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Keyword | null>(null);

  const load = () => listKeywords().then(setList, (e: Error) => setError(`Couldn’t load keywords: ${e.message}`));
  useEffect(() => {
    void load();
  }, []);
  useEffect(() => {
    try {
      localStorage.setItem('junk.kwSort', sort);
    } catch {
      /* storage unavailable */
    }
  }, [sort]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const rows = (list ?? []).filter((k) => !q || k.keyword.toLowerCase().includes(q));
    const byName = (a: Keyword, b: Keyword) => a.keyword.localeCompare(b.keyword);
    if (sort === 'name') return rows.sort(byName);
    if (sort === 'recent') return rows.sort((a, b) => (b.last_hit_at ?? '').localeCompare(a.last_hit_at ?? '') || byName(a, b));
    return rows.sort((a, b) => b.email_count - a.email_count || byName(a, b));
  }, [list, sort, filter]);

  const total = (list ?? []).reduce((n, k) => n + k.email_count, 0);

  return (
    <div className="page">
      <h1 className="page-title">Keywords</h1>
      <p className="muted small">An email that has a keyword in its sender, subject or text is caught. Case doesn’t matter.</p>

      <form
        className="inline-form"
        onSubmit={async (e) => {
          e.preventDefault();
          const k = adding.trim();
          if (!k) return;
          try {
            await addKeyword(k);
            setAdding('');
            setError('');
            await load();
            // Look for it in the mail already in each connected account's watched folders too.
            const r = await rescanAll().catch(() => null);
            toast(r?.started ? `Added “${k}”. ${scanStartedText(r, 'Checking the mail already in')}` : `Added “${k}”. It catches new mail from now on.`);
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        <input type="text" placeholder="Add a keyword or phrase" value={adding} onChange={(e) => setAdding(e.target.value)} aria-label="New keyword" maxLength={200} />
        <button type="submit" className="btn btn-primary" disabled={!adding.trim()}>
          Add
        </button>
      </form>
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}

      <div className="kw-tools">
        <input type="search" placeholder="Find a keyword" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Find a keyword" />
        <div className="segmented" role="group" aria-label="Sort by">
          {(
            [
              ['count', 'Most emails'],
              ['recent', 'Recent'],
              ['name', 'A to Z'],
            ] as [Sort, string][]
          ).map(([v, label]) => (
            <button key={v} className={sort === v ? 'active' : ''} aria-pressed={sort === v} onClick={() => setSort(v)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {list && (
        <p className="result-count">
          {plural(list.length, 'keyword')} <span className="muted">· {plural(total, 'catch', 'catches')}</span>
        </p>
      )}
      {list === null && !error && <p className="muted center">Loading…</p>}
      {list && list.length === 0 && <p className="muted center">No keywords yet. Add one above, or import yours from Dataverse in Settings.</p>}

      <ul className="kw-list">
        {shown.map((k) => (
          <li key={k.id} className={`kw-row${k.active ? '' : ' kw-off'}`}>
            <Link className="kw-main" to={`/?kw=${k.id}&status=all`}>
              <span className="kw-name">{k.keyword}</span>
              <span className="kw-sub">
                {k.active ? '' : 'Off · '}
                {k.last_hit_at ? `Last caught ${shortWhen(k.last_hit_at)}` : 'Hasn’t caught anything yet'}
                {k.restored_count ? ` · ${k.restored_count} restored` : ''}
              </span>
            </Link>
            <span className="kw-count" aria-label={plural(k.email_count, 'email')}>
              {k.email_count.toLocaleString()}
            </span>
            <button className="icon-btn" aria-label={`Edit ${k.keyword}`} onClick={() => setEditing(k)}>
              ⋯
            </button>
          </li>
        ))}
      </ul>

      <EditKeyword
        keyword={editing}
        onClose={() => setEditing(null)}
        onSaved={async (msg) => {
          setEditing(null);
          toast(msg);
          await load();
        }}
      />
    </div>
  );
}

function EditKeyword({ keyword, onClose, onSaved }: { keyword: Keyword | null; onClose: () => void; onSaved: (msg: string) => void }) {
  const [text, setText] = useState('');
  const [active, setActive] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    if (keyword) {
      setText(keyword.keyword);
      setActive(keyword.active);
      setError('');
    }
  }, [keyword]);
  return (
    <Modal open={!!keyword} title="Edit keyword" onClose={onClose}>
      {keyword && (
        <form
          className="form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!text.trim()) return setError('A keyword can’t be blank.');
            try {
              await updateKeyword(keyword.id, { keyword: text.trim(), active });
              onSaved('Saved.');
            } catch (err) {
              setError((err as Error).message);
            }
          }}
        >
          <div className="field">
            <label className="label" htmlFor="kw-text">
              Keyword
            </label>
            <input id="kw-text" type="text" value={text} maxLength={200} onChange={(e) => setText(e.target.value)} />
            <p className="hint">Renaming keeps the {plural(keyword.email_count, 'email')} it already caught.</p>
          </div>
          <label className="toggle">
            <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
            Catch new mail with this keyword
          </label>
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="btn btn-danger"
              onClick={async () => {
                if (!confirm(`Delete “${keyword.keyword}”? The ${plural(keyword.email_count, 'email')} it caught stay in Junk.`)) return;
                try {
                  await deleteKeyword(keyword.id);
                  onSaved(`Deleted “${keyword.keyword}”.`);
                } catch (err) {
                  setError((err as Error).message);
                }
              }}
            >
              Delete
            </button>
            <button type="submit" className="btn btn-primary">
              Save
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
