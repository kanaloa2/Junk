import { useState } from 'react';
import { useAuth } from '../auth/AuthGate';
import { Modal } from '../components/Modal';
import { MailAccountsPanel } from '../components/MailAccountsPanel';
import { PowerAutomatePanel } from '../components/PowerAutomatePanel';
import { DataversePanel } from '../dataverse/DataversePanel';
import { supabase } from '../supabase';

export function SettingsPage() {
  const { session, signOut } = useAuth();
  return (
    <div className="page narrow">
      <h1 className="page-title">Settings</h1>

      <section className="panel">
        <h2>Account</h2>
        <p>
          Signed in as <strong>{session.user.email}</strong>
        </p>
        <p className="muted small">Junk keeps the emails for all your mailboxes in this one account.</p>
        <div className="row-actions">
          <ChangePassword />
          <button className="btn btn-ghost" onClick={signOut}>
            Sign out
          </button>
        </div>
      </section>

      <MailAccountsPanel />

      <DataversePanel />

      <PowerAutomatePanel />

      <section className="panel">
        <h2>Install</h2>
        <p className="muted">Add Junk to your home screen so it opens like an app: in Safari tap Share, then Add to Home Screen. In Chrome, use the menu and choose Install app.</p>
      </section>
    </div>
  );
}

function ChangePassword() {
  const [open, setOpen] = useState(false);
  const [pw, setPw] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const close = () => {
    setOpen(false);
    setPw('');
    setError('');
  };
  return (
    <>
      <button className="btn btn-ghost" onClick={() => setOpen(true)}>
        {done ? 'Password updated ✓' : 'Change password'}
      </button>
      <Modal open={open} title="Change password" onClose={close}>
        <form
          className="form"
          noValidate
          onSubmit={async (e) => {
            e.preventDefault();
            if (pw.length < 8) return setError('Passwords must be at least 8 characters.');
            const { error } = await supabase.auth.updateUser({ password: pw });
            if (error) return setError(error.message);
            setDone(true);
            close();
          }}
        >
          <div className="field">
            <label className="label" htmlFor="change-pw">
              New password
            </label>
            <input id="change-pw" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
            <p className="hint">At least 8 characters. This is the same password you use for Packlist, Pickup and CatLog.</p>
          </div>
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <button type="button" className="btn btn-ghost" onClick={close}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary">
              Save password
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}
