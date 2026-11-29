import type { ReactNode } from 'react';

export function Empty({ icon, title, children }: { icon: string; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-icon" aria-hidden>
        {icon}
      </div>
      <p className="empty-title">{title}</p>
      {children}
    </div>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  return (
    <button
      type="button"
      className="btn btn-small btn-secondary"
      onClick={async (e) => {
        const btn = e.currentTarget;
        try {
          await navigator.clipboard.writeText(text);
          btn.textContent = 'Copied ✓';
          setTimeout(() => (btn.textContent = label), 2000);
        } catch {
          prompt('Copy this:', text);
        }
      }}
    >
      {label}
    </button>
  );
}

const STATUS: Record<string, [string, string]> = {
  restoring: ['Restoring', 'pill'],
  restored: ['Restored', 'pill'],
  failed: ['Restore failed', 'pill pill-warn'],
};

export function StatusPill({ status }: { status: string }) {
  const s = STATUS[status];
  return s ? <span className={s[1]}>{s[0]}</span> : null;
}
