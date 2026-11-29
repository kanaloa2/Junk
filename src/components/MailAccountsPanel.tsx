import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  KIND_NAMES,
  addImapAccount,
  checkMailNow,
  listMailAccounts,
  mailFolders,
  mailStatus,
  outlookSignInUrl,
  removeMailAccount,
  setAppPassword,
  sortFolders,
  updateMailAccount,
  type MailAccount,
  type MailFolder,
} from '../lib/mailAccounts';
import { plural, shortWhen } from '../lib/format';
import { Modal } from './Modal';
import { useToast } from './Toast';

type ImapKind = 'gmail' | 'icloud' | 'imap';

/** Settings → Mail accounts: mailboxes Junk checks itself, and which of their folders. */
export function MailAccountsPanel() {
  const [accounts, setAccounts] = useState<MailAccount[] | null>(null);
  const [outlookReady, setOutlookReady] = useState<boolean | null>(null);
  const [redirectUri, setRedirectUri] = useState('');
  const [adding, setAdding] = useState<ImapKind | null>(null);
  const [folderFor, setFolderFor] = useState<{ account: MailAccount; folders?: MailFolder[] } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [params, setParams] = useSearchParams();
  const toast = useToast();

  const load = () =>
    listMailAccounts().then(
      (a) => (setAccounts(a), a),
      (e: Error) => (setError(`Couldn’t load your mail accounts: ${e.message}`), [] as MailAccount[]),
    );

  useEffect(() => {
    void load();
    mailStatus()
      .then((s) => (setOutlookReady(s.outlookReady), setRedirectUri(s.redirectUri)))
      .catch(() => setOutlookReady(false));
  }, []);

  // Back from the Microsoft sign-in.
  useEffect(() => {
    const mail = params.get('mail');
    if (!mail) return;
    if (mail === 'connected') toast(`Connected ${params.get('address') || 'your Outlook account'}.`);
    else setError(params.get('reason') || 'The Outlook sign-in didn’t finish.');
    const next = new URLSearchParams(params);
    ['mail', 'address', 'reason'].forEach((k) => next.delete(k));
    setParams(next, { replace: true });
    void load();
    document.getElementById('mail-accounts')?.scrollIntoView();
  }, [params.get('mail')]);

  // Keep "checked … ago" fresh while Settings is open.
  useEffect(() => {
    const t = setInterval(() => void load(), 60_000);
    return () => clearInterval(t);
  }, []);

  async function act(what: string, fn: () => Promise<void>) {
    setBusy(what);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  const signInOutlook = (accountId?: string) =>
    act('outlook', async () => {
      window.location.href = await outlookSignInUrl(accountId);
    });

  const openFolders = (account: MailAccount) =>
    act(`folders-${account.id}`, async () => {
      setFolderFor({ account });
      try {
        setFolderFor({ account, folders: sortFolders(await mailFolders(account.id)) });
      } catch (e) {
        setFolderFor(null);
        throw e;
      }
    });

  return (
    <section className="panel" id="mail-accounts">
      <h2>Mail accounts</h2>
      <p className="muted">
        Junk checks the folders you pick every 5 minutes. When a keyword matches and the sender isn’t on your whitelist, it saves the email here. With Delete matches on, it also deletes the original from that account, trash included. Restore puts it back in the inbox either way.
      </p>

      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}

      {accounts === null ? (
        <p className="muted small">Loading…</p>
      ) : (
        accounts.length > 0 && (
          <ul className="mail-accounts">
            {accounts.map((a) => (
              <AccountRow
                key={a.id}
                account={a}
                busy={busy}
                onFolders={() => openFolders(a)}
                onSignIn={() => signInOutlook(a.id)}
                onChanged={load}
                act={act}
              />
            ))}
          </ul>
        )
      )}

      <h3>Add an account</h3>
      <div className="row-actions">
        <button className="btn btn-secondary" disabled={!!busy || outlookReady === false} onClick={() => signInOutlook()}>
          {busy === 'outlook' ? 'Opening Microsoft…' : 'Outlook'}
        </button>
        <button className="btn btn-secondary" disabled={!!busy} onClick={() => setAdding('gmail')}>
          Gmail
        </button>
        <button className="btn btn-secondary" disabled={!!busy} onClick={() => setAdding('icloud')}>
          iCloud
        </button>
        <button className="btn btn-ghost" disabled={!!busy} onClick={() => setAdding('imap')}>
          Other
        </button>
      </div>
      {outlookReady === false && (
        <details className="howto">
          <summary className="small">Outlook sign-in isn’t set up yet</summary>
          <ol className="small">
            <li>In Entra, open Junk’s app. Under Authentication, let it sign in personal Microsoft accounts as well as work ones.</li>
            <li>Add a Web redirect URI: {redirectUri ? <code>{redirectUri}</code> : 'the mail-accounts function’s address'}.</li>
            <li>Under API permissions, add Microsoft Graph delegated permissions Mail.ReadWrite, User.Read and offline_access.</li>
            <li>Junk uses the app’s client secret, the same one the server import uses.</li>
          </ol>
        </details>
      )}
      <p className="muted small">Once Junk checks a mailbox, turn off your Power Automate flow for it, so the two don’t both handle the same mail.</p>

      <AddImapModal
        kind={adding}
        onClose={() => setAdding(null)}
        onAdded={async (accountId, folders) => {
          setAdding(null);
          const list = await load();
          const account = list.find((x) => x.id === accountId);
          if (account) setFolderFor({ account, folders: sortFolders(folders) });
          toast('Account added. Pick the folders Junk should watch.');
        }}
      />

      {folderFor && (
        <FoldersModal
          account={folderFor.account}
          folders={folderFor.folders}
          onClose={() => setFolderFor(null)}
          onSaved={async (n) => {
            setFolderFor(null);
            toast(n ? `Watching ${plural(n, 'folder')}.` : 'Not watching any folders in this account.');
            await load();
          }}
        />
      )}
    </section>
  );
}

function AccountRow(props: {
  account: MailAccount;
  busy: string;
  onFolders: () => void;
  onSignIn: () => void;
  onChanged: () => Promise<unknown>;
  act: (what: string, fn: () => Promise<void>) => Promise<void>;
}) {
  const { account: a, busy, act } = props;
  const toast = useToast();
  const [pwOpen, setPwOpen] = useState(false);
  const [aliasOpen, setAliasOpen] = useState(false);
  const mine = (what: string) => busy === `${what}-${a.id}`;
  const watched = a.folders.map((f) => f.name).join(', ');

  return (
    <li className="mail-account">
      <div className="mail-account-head">
        <div className="wl-main">
          <span className="item-name">{a.address}</span>
          <span className="muted small">
            {KIND_NAMES[a.kind]}
            {a.last_checked_at ? ` · checked ${shortWhen(a.last_checked_at)}` : ' · not checked yet'}
            {a.caught_count > 0 && ` · caught ${a.caught_count.toLocaleString()}`}
          </span>
        </div>
        {!a.enabled && <span className="pill">Paused</span>}
        {a.status !== 'ok' && <span className="pill pill-warn">{a.status === 'signin' ? 'Needs sign-in' : 'Problem'}</span>}
      </div>

      {a.status !== 'ok' && a.last_error && <p className="small">{a.last_error}</p>}

      <p className="small">
        <strong>Watching:</strong> {watched || 'no folders yet'}{' '}
        <button className="link-btn" disabled={!!busy} onClick={props.onFolders}>
          {mine('folders') ? 'Loading…' : 'Change'}
        </button>
      </p>

      <p className="small">
        <strong>Also gets mail for:</strong> {a.aliases?.length ? a.aliases.join(', ') : 'no other addresses'}{' '}
        <button className="link-btn" disabled={!!busy} onClick={() => setAliasOpen(true)}>
          Change
        </button>
      </p>

      <label className="toggle">
        <input
          type="checkbox"
          checked={a.delete_matches}
          disabled={!!busy}
          onChange={(e) => {
            const on = e.target.checked;
            if (on && !confirm(`Delete matching emails from ${a.address}?\n\nFrom now on, when Junk catches an email in ${watched || 'the folders you pick'}, it deletes the original from this account, then deletes it from the trash too. Junk keeps its own copy, and Restore puts it back in the inbox, even after it’s gone from the trash.`)) return;
            void act(`delete-${a.id}`, async () => {
              await updateMailAccount(a.id, { deleteMatches: on });
              await props.onChanged();
              toast(on ? 'Matches are now deleted, trash included.' : 'Matches now stay where they are.');
            });
          }}
        />
        Delete matches (trash included)
      </label>
      {!a.delete_matches && <p className="hint">Off for now: Junk saves matches here and leaves the originals where they are.</p>}

      <div className="row-actions">
        <button
          className="btn btn-small btn-secondary"
          disabled={!!busy || !a.folders.length}
          onClick={() =>
            act(`check-${a.id}`, async () => {
              const r = await checkMailNow(a.id);
              await props.onChanged();
              if (r.busy) toast('Junk is checking this account right now.');
              else
                toast(
                  `Checked ${plural(r.checked ?? 0, 'new email')}${r.caught ? `, caught ${r.caught}` : ''}${r.trashed ? `, deleted ${r.trashed}` : ''}.`,
                );
            })
          }
        >
          {mine('check') ? 'Checking…' : 'Check now'}
        </button>
        {a.kind === 'outlook' ? (
          a.status === 'signin' && (
            <button className="btn btn-small btn-primary" disabled={!!busy} onClick={props.onSignIn}>
              Sign in again
            </button>
          )
        ) : (
          <button className={`btn btn-small ${a.status === 'signin' ? 'btn-primary' : 'btn-ghost'}`} disabled={!!busy} onClick={() => setPwOpen(true)}>
            New app password
          </button>
        )}
        <button
          className="btn btn-small btn-ghost"
          disabled={!!busy}
          onClick={() =>
            act(`enable-${a.id}`, async () => {
              await updateMailAccount(a.id, { enabled: !a.enabled });
              await props.onChanged();
            })
          }
        >
          {a.enabled ? 'Pause' : 'Resume'}
        </button>
        <button
          className="btn btn-small btn-ghost"
          disabled={!!busy}
          onClick={() => {
            if (!confirm(`Remove ${a.address} from Junk?\n\nJunk stops checking it and forgets its sign-in. Emails it already caught stay here.`)) return;
            void act(`remove-${a.id}`, async () => {
              await removeMailAccount(a.id);
              await props.onChanged();
              toast(`Removed ${a.address}.`);
            });
          }}
        >
          Remove
        </button>
      </div>

      {aliasOpen && (
        <AliasesModal
          account={a}
          onClose={() => setAliasOpen(false)}
          onSaved={async (n) => {
            setAliasOpen(false);
            await props.onChanged();
            toast(n ? `Saved. Restores of mail sent to ${n === 1 ? 'that address' : 'those addresses'} now go through ${a.address}.` : 'Saved.');
          }}
        />
      )}

      <PasswordModal
        open={pwOpen}
        account={a}
        onClose={() => setPwOpen(false)}
        onSaved={async () => {
          setPwOpen(false);
          await props.onChanged();
          toast('Saved the new app password.');
        }}
      />
    </li>
  );
}

const IMAP_HELP: Record<ImapKind, { title: string; steps: string[] }> = {
  gmail: {
    title: 'Add Gmail',
    steps: [
      'Turn on 2-Step Verification for the Google account if it isn’t on.',
      'In your Google account, search for App passwords, make one named Junk, and copy it.',
      'In Gmail settings, under Forwarding and POP/IMAP, make sure IMAP is on.',
    ],
  },
  icloud: {
    title: 'Add iCloud Mail',
    steps: ['At account.apple.com, sign in and open Sign-In and Security, then App-Specific Passwords.', 'Make one named Junk and copy it.'],
  },
  imap: {
    title: 'Add another mail account',
    steps: ['Junk signs in with IMAP over a secure connection. Use an app password if your mail service offers one.'],
  },
};

function AddImapModal({ kind, onClose, onAdded }: { kind: ImapKind | null; onClose: () => void; onAdded: (accountId: string, folders: MailFolder[]) => void }) {
  const [address, setAddress] = useState('');
  const [password, setPassword] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('993');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setAddress('');
    setPassword('');
    setHost('');
    setPort('993');
    setError('');
  }, [kind]);
  const help = IMAP_HELP[kind ?? 'imap'];

  return (
    <Modal open={!!kind} title={help.title} onClose={onClose}>
      <form
        className="form"
        noValidate
        onSubmit={async (e) => {
          e.preventDefault();
          if (!kind) return;
          setBusy(true);
          setError('');
          try {
            const r = await addImapAccount({ kind, address, password, host: kind === 'imap' ? host : undefined, port: kind === 'imap' ? Number(port) : undefined });
            setPassword('');
            onAdded(r.accountId, r.folders);
          } catch (err) {
            setError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <ol className="small">
          {help.steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
        <div className="field">
          <label className="label" htmlFor="mail-address">
            Email address
          </label>
          <input id="mail-address" type="email" inputMode="email" autoComplete="off" autoCapitalize="none" value={address} onChange={(e) => setAddress(e.target.value)} />
        </div>
        <div className="field">
          <label className="label" htmlFor="mail-password">
            App password
          </label>
          <input id="mail-password" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
          <p className="hint">Junk keeps it encrypted on the server and never shows it again. Removing the account deletes it.</p>
        </div>
        {kind === 'imap' && (
          <div className="field">
            <label className="label" htmlFor="mail-host">
              IMAP server and port
            </label>
            <div className="inline-form">
              <input id="mail-host" type="text" autoCapitalize="none" placeholder="imap.example.com" value={host} onChange={(e) => setHost(e.target.value)} />
              <input type="number" inputMode="numeric" aria-label="Port" value={port} onChange={(e) => setPort(e.target.value)} style={{ maxWidth: '6rem' }} />
            </div>
          </div>
        )}
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Signing in…' : 'Add account'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function PasswordModal({ open, account, onClose, onSaved }: { open: boolean; account: MailAccount; onClose: () => void; onSaved: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal open={open} title="New app password" onClose={onClose}>
      <form
        className="form"
        noValidate
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await setAppPassword(account.id, password);
            setPassword('');
            onSaved();
          } catch (err) {
            setError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="field">
          <label className="label" htmlFor={`pw-${account.id}`}>
            App password for {account.address}
          </label>
          <input id={`pw-${account.id}`} type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Checking…' : 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** The other addresses a mailbox gets mail for, such as an Outlook.com account's live.com alias. */
function AliasesModal({ account, onClose, onSaved }: { account: MailAccount; onClose: () => void; onSaved: (n: number) => void }) {
  const [text, setText] = useState(() => (account.aliases ?? []).join('\n'));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal open title={`Other addresses for ${account.address}`} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const list = text
            .split(/[\s,;]+/)
            .map((x) => x.trim().toLowerCase())
            .filter(Boolean);
          const bad = list.find((x) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
          if (bad) {
            setError(`“${bad}” isn’t an email address.`);
            return;
          }
          setBusy(true);
          setError('');
          try {
            await updateMailAccount(account.id, { aliases: list });
            onSaved(list.filter((x) => x !== account.address).length);
          } catch (err) {
            setError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <p className="small muted">If this mailbox also gets mail sent to other addresses (an alias), list them here, one per line. Junk restores mail sent to them through this account.</p>
        <div className="field">
          <label className="label" htmlFor={`aliases-${account.id}`}>
            Other addresses
          </label>
          <textarea
            id={`aliases-${account.id}`}
            rows={3}
            inputMode="email"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="name@live.com"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function FoldersModal({ account, folders, onClose, onSaved }: { account: MailAccount; folders?: MailFolder[]; onClose: () => void; onSaved: (n: number) => void }) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set(account.folders.map((f) => f.id)));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <Modal open title={`Folders to watch in ${account.address}`} onClose={onClose}>
      {!folders ? (
        <p className="muted">Loading folders…</p>
      ) : (
        <>
          <p className="muted small">Junk only looks at mail that arrives after you pick a folder.</p>
          <ul className="picker-list">
            {folders.filter((f) => f.special !== 'trash').map((f) => (
              <li key={f.id}>
                <button type="button" className={`picker-item${picked.has(f.id) ? ' added' : ''}`} aria-pressed={picked.has(f.id)} onClick={() => toggle(f.id)}>
                  <span className="picker-text">
                    <span>{f.name}</span>
                    {f.special === 'inbox' && <span className="muted small">Watching your inbox catches junk that got past the provider’s filter.</span>}
                  </span>
                  <span className="picker-check" aria-hidden>
                    {picked.has(f.id) ? '✓' : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  const chosen = folders.filter((f) => picked.has(f.id)).map((f) => ({ id: f.id, name: f.name }));
                  await updateMailAccount(account.id, { folders: chosen });
                  onSaved(chosen.length);
                } catch (err) {
                  setError((err as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? 'Saving…' : 'Save'}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
