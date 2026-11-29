import { supabase } from '../supabase';

/** A mail account Junk checks itself (see supabase/functions/mail-accounts). */
export interface MailAccount {
  id: string;
  kind: 'outlook' | 'gmail' | 'icloud' | 'imap';
  address: string;
  /** Other addresses this mailbox gets mail for. Restores of mail sent to them go through it. */
  aliases: string[];
  imap_host: string | null;
  imap_port: number | null;
  folders: MailFolder[];
  delete_matches: boolean;
  enabled: boolean;
  status: 'ok' | 'error' | 'signin';
  last_error: string | null;
  last_checked_at: string | null;
  checked_count: number;
  caught_count: number;
  created_at: string;
}

export interface MailFolder {
  id: string;
  name: string;
  /** junk, inbox, trash, sent, drafts, archive, all or '' */
  special?: string;
}

export const KIND_NAMES: Record<MailAccount['kind'], string> = {
  outlook: 'Outlook',
  gmail: 'Gmail',
  icloud: 'iCloud',
  imap: 'Other mail',
};

const FN = 'mail-accounts';

async function call<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke(FN, { body });
  if (error) {
    let message = error.message;
    try {
      const res = (error as { context?: Response }).context;
      const json = res ? ((await res.json()) as { error?: string }) : null;
      if (json?.error) message = json.error;
    } catch {
      /* not JSON */
    }
    throw new Error(message);
  }
  const out = data as T & { ok?: boolean; error?: string };
  if (out?.ok === false) throw new Error(out.error ?? 'Junk’s mail checker didn’t answer.');
  return out;
}

export async function listMailAccounts(): Promise<MailAccount[]> {
  const { data, error } = await supabase
    .from('junk_mail_accounts')
    .select('id,kind,address,aliases,imap_host,imap_port,folders,delete_matches,enabled,status,last_error,last_checked_at,checked_count,caught_count,created_at')
    .order('created_at');
  if (error) throw error;
  return (data ?? []) as MailAccount[];
}

export function mailStatus() {
  return call<{ outlookReady: boolean; redirectUri: string }>({ action: 'status' });
}

/** Where to send the browser to sign in to Outlook (again, for an existing account). */
export async function outlookSignInUrl(accountId?: string): Promise<string> {
  return (await call<{ url: string }>({ action: 'connectOutlook', accountId })).url;
}

export function addImapAccount(args: { kind: 'gmail' | 'icloud' | 'imap'; address: string; password: string; host?: string; port?: number }) {
  return call<{ accountId: string; folders: MailFolder[] }>({ action: 'addImap', ...args });
}

export async function mailFolders(accountId: string): Promise<MailFolder[]> {
  return (await call<{ folders: MailFolder[] }>({ action: 'folders', accountId })).folders;
}

export function updateMailAccount(accountId: string, patch: { folders?: MailFolder[]; deleteMatches?: boolean; enabled?: boolean; aliases?: string[] }) {
  return call<{ ok: true }>({ action: 'update', accountId, ...patch });
}

export function setAppPassword(accountId: string, password: string) {
  return call<{ ok: true }>({ action: 'password', accountId, password });
}

export function removeMailAccount(accountId: string) {
  return call<{ ok: true }>({ action: 'remove', accountId });
}

export function checkMailNow(accountId: string) {
  return call<{ busy?: boolean; checked?: number; caught?: number; trashed?: number; deleted?: number; restored?: number }>({ action: 'check', accountId });
}

export interface ScanResult {
  /** How many accounts were checked. */
  accounts: number;
  checked: number;
  caught: number;
  deleted: number;
  /** Accounts Junk was already checking. */
  busy: number;
  errors: string[];
}

/** Checks every connected account for new mail now, the same check the 5 minute one makes. */
export function scanAllNow() {
  return call<ScanResult>({ action: 'scan' });
}

/** Starts a check of the mail already in every account's watched folders, as when a keyword is added. Answers how many accounts. */
export async function rescanAll(): Promise<number> {
  return (await call<{ accounts: number }>({ action: 'scan', rescan: true })).accounts;
}

/** Moves restored emails that came from a mail account back to its inbox. */
export function restoreFromMailbox(ids: string[]) {
  return call<{ mailbox: number; restored: number; failed: number; waiting: number; errors: string[] }>({ action: 'restore', ids });
}

/** The folder list in the order people look for them: junk first, then inbox, then the rest by name. */
export function sortFolders(folders: MailFolder[]): MailFolder[] {
  const rank = (f: MailFolder) => ({ junk: 0, inbox: 1 })[f.special ?? ''] ?? (['trash', 'sent', 'drafts', 'all'].includes(f.special ?? '') ? 3 : 2);
  return [...folders].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
