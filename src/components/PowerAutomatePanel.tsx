import { useEffect, useState } from 'react';
import { API_BASE, createKey, deleteKey, listKeys, type ApiKey } from '../lib/apiKeys';
import { shortWhen } from '../lib/format';
import { CopyButton } from './ui';

const ADD_BODY_OWN = `{
  "account": "chris.browning@live.com",
  "from": "sender@example.com",
  "fromName": "Sender",
  "subject": "…",
  "body": "<html>…",
  "receivedAt": "2026-11-29T15:04:00Z",
  "messageId": "…"
}`;

const ADD_REPLY = `{ "ok": true, "action": "delete", "reason": "matched",
  "id": "…", "keywords": ["casino"], "whitelisted": false }`;


/** Settings → Power Automate: API keys and the addresses the flows call. */
export function PowerAutomatePanel() {
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [newKey, setNewKey] = useState('');
  const [label, setLabel] = useState('Power Automate');
  const [error, setError] = useState('');

  const load = () => listKeys().then(setKeys, (e: Error) => setError(`Couldn’t load your API keys: ${e.message}`));
  useEffect(() => {
    void load();
  }, []);

  const shownKey = newKey || 'YOUR_KEY';
  const endpoints: [string, string, string][] = [
    ['POST', `${API_BASE}/api/junk`, 'Send each email from a junk folder. Junk checks the whitelist and your keywords and answers "delete" (saved, matched a keyword) or "keep" (whitelisted, or no keyword matched).'],
    ['GET', `${API_BASE}/api/whitelist?email=someone@example.com`, 'Is this sender on the whitelist? Answers { "whitelisted": true }.'],
    ['GET', `${API_BASE}/api/keywords`, 'Your active keywords, if the flow wants to match them itself.'],
  ];

  return (
    <section className="panel" id="power-automate">
      <h2>Power Automate</h2>
      <p className="muted">Your flows call these addresses with an API key in a header named x-junk-key. Keep the key private: anyone with it can add emails and read your keywords and whitelist.</p>

      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}

      {newKey ? (
        <div className="callout">
          <p>
            <strong>Your new key.</strong> Copy it now. Junk only keeps a fingerprint of it, so it can’t show it again.
          </p>
          <p className="key-text">
            <code>{newKey}</code>
          </p>
          <div className="row-actions">
            <CopyButton text={newKey} label="Copy key" />
            <button className="btn btn-small btn-ghost" onClick={() => setNewKey('')}>
              I’ve saved it
            </button>
          </div>
        </div>
      ) : (
        <form
          className="inline-form"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              setNewKey(await createKey(label));
              setError('');
              await load();
            } catch (err) {
              setError(`Couldn’t make a key: ${(err as Error).message}`);
            }
          }}
        >
          <input type="text" value={label} maxLength={100} onChange={(e) => setLabel(e.target.value)} aria-label="Key name" />
          <button type="submit" className="btn btn-primary">
            Make a key
          </button>
        </form>
      )}

      {keys && keys.length > 0 && (
        <ul className="item-list key-list">
          {keys.map((k) => (
            <li key={k.id} className="item-row">
              <div className="wl-main">
                <span className="item-name">{k.label || 'API key'}</span>
                <span className="muted small">
                  Made {shortWhen(k.created_at)} · {k.last_used_at ? `last used ${shortWhen(k.last_used_at)}` : 'not used yet'}
                </span>
              </div>
              <button
                className="btn btn-small btn-ghost"
                onClick={async () => {
                  if (!confirm(`Delete “${k.label}”? Flows using it will stop working.`)) return;
                  try {
                    await deleteKey(k.id);
                    await load();
                  } catch (err) {
                    setError((err as Error).message);
                  }
                }}
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}

      <h3>Addresses</h3>
      <ul className="api-list">
        {endpoints.map(([method, url, what]) => (
          <li key={url}>
            <div className="api-line">
              <span className="pill">{method}</span>
              <code>{url}</code>
              <CopyButton text={url} />
            </div>
            <p className="muted small">{what}</p>
          </li>
        ))}
      </ul>

      <details className="howto">
        <summary>Catching junk: change your current flow</summary>
        <ol>
          <li>Keep the trigger on each junk folder (one flow per mailbox, or one per account connection).</li>
          <li>
            Replace the Dataverse steps with an <strong>HTTP</strong> action:
            <ul>
              <li>
                Method POST, URI <code>{API_BASE}/api/junk?account=chris.browning@live.com</code> (that mailbox’s address)
              </li>
              <li>
                Headers: <code>x-junk-key</code> set to <code>{shownKey}</code>, and <code>Content-Type</code> set to <code>application/json</code>
              </li>
              <li>
                Body: the expression <code>triggerBody()</code>, which sends the whole email as Outlook gave it
              </li>
            </ul>
            Set the trigger’s Include Attachments to No, so the email stays small.
          </li>
          <li>
            Add <strong>Parse JSON</strong> on the HTTP body, then a <strong>Condition</strong>: if <code>action</code> is <code>delete</code>, delete the email from Outlook as you do now. Otherwise leave it, or move it to the Inbox if it was whitelisted.
          </li>
        </ol>
        <p className="muted small">If you’d rather build the body yourself, these are the names Junk reads:</p>
        <pre className="code">{ADD_BODY_OWN}</pre>
        <p className="muted small">Junk answers like this:</p>
        <pre className="code">{ADD_REPLY}</pre>
        <p className="muted small">The flow no longer needs to check keywords or count them. Junk does both. If the flow passes its own "keywords": ["…"], those count too.</p>
      </details>

    </section>
  );
}
