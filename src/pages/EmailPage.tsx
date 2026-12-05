import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { cancelRestore, getEmail, listKeywords, restoreEmails, type EmailFull, type Keyword } from '../lib/repo';
import { longWhen, plural } from '../lib/format';
import { Empty, StatusPill } from '../components/ui';
import { useToast } from '../components/Toast';
import { listPath } from '../lib/savedFilters';

/** The email's body in a locked-down frame: no scripts, no forms, and remote images only when asked. */
export function bodyDoc(e: Pick<EmailFull, 'body' | 'body_type'>, images: boolean): string {
  const img = images ? 'data: cid: https: http:' : 'data:';
  const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src ${img}; font-src data:; media-src data:`;
  const base = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1"><base target="_blank">`;
  const style = '<style>html,body{margin:0;padding:12px;font:15px/1.45 -apple-system,system-ui,sans-serif;color:#1d1d1f;background:#fff;word-wrap:break-word;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}</style>';
  if (e.body_type === 'text') {
    const esc = e.body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return `<!doctype html><html><head>${base}${style}</head><body><pre>${esc}</pre></body></html>`;
  }
  return `<!doctype html><html><head>${base}${style}</head><body>${e.body}</body></html>`;
}

export function EmailPage() {
  const { emailId = '' } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const [email, setEmail] = useState<EmailFull | null | undefined>(undefined);
  const [keywords, setKeywords] = useState<Keyword[]>([]);
  const [images, setImages] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = () =>
    getEmail(emailId).then(setEmail, (e: Error) => {
      setError(`Couldn’t load this email: ${e.message}`);
      setEmail(null);
    });

  useEffect(() => {
    void load();
    listKeywords().then(setKeywords, () => {});
  }, [emailId]);

  const doc = useMemo(() => (email ? bodyDoc(email, images) : ''), [email, images]);
  const hasRemoteImages = !!email && email.body_type === 'html' && /<img[^>]+src=["']?https?:/i.test(email.body);

  if (email === undefined) return <p className="muted center">Loading…</p>;
  if (email === null)
    return (
      <Empty icon="📭" title={error || 'Email not found'}>
        <Link className="btn btn-secondary" to={listPath()}>
          Back to Junk
        </Link>
      </Empty>
    );

  const kwById = new Map(keywords.map((k) => [k.id, k]));

  // Back to the list as it was: one step back when the list is behind this page in the app,
  // otherwise straight to the last list shown (say after opening a link or reopening the app).
  function goBack() {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) navigate(-1);
    else navigate(listPath(), { replace: true });
  }

  async function restore() {
    if (!email) return;
    if (!confirm(`Restore this email to ${email.account ? `the inbox of ${email.account}` : 'its inbox'}?\n\n${email.sender || 'The sender'} will be added to the whitelist so Junk leaves their mail alone.`)) return;
    setBusy(true);
    try {
      toast(await restoreEmails([email.id]));
      await load();
    } catch (e) {
      setError(`Couldn’t restore: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <nav className="crumbs" aria-label="Breadcrumb">
        <span className="crumb">
          <button className="link-btn" onClick={goBack}>
            ‹ Junk
          </button>
        </span>
      </nav>
      <article className="mail-view">
        <header className="mail-head">
          <h1>{email.subject || '(no subject)'}</h1>
          <p className="mail-sender">
            <strong>{email.sender_name || email.sender || 'Unknown sender'}</strong>
            {email.sender_name && email.sender && <span className="muted"> &lt;{email.sender}&gt;</span>}
          </p>
          <dl className="mail-facts">
            <dt>To</dt>
            <dd>{email.account || 'Unknown mailbox'}</dd>
            <dt>Received</dt>
            <dd>{longWhen(email.received_at)}</dd>
            <dt>Caught by</dt>
            <dd>
              {email.keywordIds.length
                ? email.keywordIds.map((id) => (
                    <Link key={id} className="kw-tag" to={`/?kw=${id}&status=all`}>
                      {kwById.get(id)?.keyword ?? '…'}
                    </Link>
                  ))
                : 'No keyword'}
            </dd>
          </dl>
          <div className="mail-status">
            <StatusPill status={email.status} />
            {email.status === 'restoring' && (
              <span className="muted small">
                {email.mail_account_id ? (
                  'Moving it back to the inbox.'
                ) : (
                  <>
                    {email.account} isn’t connected to Junk yet. Add it in <Link to="/settings">Settings under Mail accounts</Link>, or if it’s another address of an account you’ve connected, add it there under Also gets mail for. Junk puts this email back within 5 minutes.
                  </>
                )}
              </span>
            )}
            {email.status === 'junk' && email.mail_state === 'left' && <span className="muted small">The original is still in your mailbox.</span>}
            {email.status === 'junk' && email.mail_state === 'trashed' && <span className="muted small">The original is in the account’s trash.</span>}
            {email.status === 'junk' && email.mail_state === 'deleted' && <span className="muted small">The original was deleted. Restore puts a copy back in the inbox.</span>}
            {email.status === 'restored' && email.restored_at && <span className="muted small">Restored {longWhen(email.restored_at)}.</span>}
            {email.status === 'failed' && <span className="small">{email.restore_error || 'The restore reported a problem.'}</span>}
          </div>
          <div className="row-actions">
            {(email.status === 'junk' || email.status === 'failed') && (
              <button className="btn btn-primary" disabled={busy} onClick={restore}>
                {email.status === 'failed' ? 'Try restoring again' : 'Restore'}
              </button>
            )}
            {email.status === 'restoring' && (
              <button
                className="btn btn-secondary"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await cancelRestore(email.id);
                    toast('Taken out of the restore queue. The sender stays on the whitelist.');
                    await load();
                  } catch (e) {
                    setError((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Cancel restore
              </button>
            )}
            {hasRemoteImages && (
              <button className="btn btn-ghost" onClick={() => setImages(!images)}>
                {images ? 'Hide images' : 'Load images'}
              </button>
            )}
          </div>
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
        </header>
        {email.body ? (
          <iframe className="mail-frame" title="Email content" sandbox="" srcDoc={doc} referrerPolicy="no-referrer" />
        ) : (
          <p className="muted">This email has no saved content.</p>
        )}
        {hasRemoteImages && !images && <p className="muted small">Remote images are hidden, so the sender can’t tell you opened it.</p>}
        {email.keywordIds.length > 0 && <p className="muted small">{plural(email.keywordIds.length, 'keyword')} matched this email.</p>}
      </article>
    </div>
  );
}
