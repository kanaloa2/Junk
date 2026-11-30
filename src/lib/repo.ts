import { supabase } from '../supabase';
import { dayEndIso, dayStartIso, plural } from './format';
import { restoreFromMailbox } from './mailAccounts';

export type Status = 'junk' | 'restoring' | 'restored' | 'failed';

export interface EmailRow {
  id: string;
  account: string;
  sender: string;
  sender_name: string;
  subject: string;
  received_at: string;
  status: Status;
  restore_error: string;
  keywordIds: string[];
}

export interface EmailFull extends EmailRow {
  body: string;
  body_type: 'html' | 'text';
  message_id: string | null;
  source: string;
  restore_requested_at: string | null;
  restored_at: string | null;
  /** The connected mail account it was caught in, or that will restore it. */
  mail_account_id: string | null;
  /** left: still where it arrived. trashed: in the account's trash. deleted: gone from the mailbox. inbox: back in the inbox. */
  mail_state: 'left' | 'trashed' | 'deleted' | 'inbox' | null;
}

export interface Keyword {
  id: string;
  keyword: string;
  active: boolean;
  email_count: number;
  restored_count: number;
  last_hit_at: string | null;
  created_at: string;
}

export interface WhitelistEntry {
  id: string;
  address: string;
  note: string;
  source: string;
  created_at: string;
}

/** Which emails to show. Dates are local "YYYY-MM-DD"; '' = no limit. */
export interface EmailFilter {
  q: string;
  account: string;
  /** Every address saved for that mailbox (its own and its aliases); filters by these when given. */
  accounts?: string[];
  keyword: string;
  from: string;
  to: string;
  /** 'junk' (still junk, or a restore that failed), 'restoring', 'restored' or 'all'. */
  status: string;
}

const LIST = 'id,account,sender,sender_name,subject,received_at,status,restore_error';

type Raw = Omit<EmailRow, 'keywordIds'> & { junk_email_keywords?: { keyword_id: string }[] };
const withKeywords = <T extends Raw>(r: T) => {
  const { junk_email_keywords, ...rest } = r;
  return { ...rest, keywordIds: (junk_email_keywords ?? []).map((k) => k.keyword_id) };
};

/** A contains pattern quoted for PostgREST's or=(…) filter. */
export function orTerm(word: string): string {
  return `"${likePattern(word).replace(/"/g, '\\"')}"`;
}

/** A "contains" pattern for a search word, with LIKE's wildcards in it taken literally. */
export function likePattern(word: string): string {
  return `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export async function listEmails(f: EmailFilter, offset: number, limit: number): Promise<{ rows: EmailRow[]; total: number }> {
  const embed = f.keyword ? 'junk_email_keywords!inner(keyword_id)' : 'junk_email_keywords(keyword_id)';
  let q = supabase.from('junk_emails').select(`${LIST},${embed}`, { count: 'exact' });
  if (f.keyword) q = q.eq('junk_email_keywords.keyword_id', f.keyword);
  if (f.accounts?.length) q = q.in('account', f.accounts);
  else if (f.account) q = q.eq('account', f.account);
  if (f.status === 'junk' || !f.status) q = q.in('status', ['junk', 'failed']);
  else if (f.status !== 'all') q = q.eq('status', f.status);
  if (f.from) q = q.gte('received_at', dayStartIso(f.from));
  if (f.to) q = q.lt('received_at', dayEndIso(f.to));
  for (const word of f.q.trim().split(/\s+/).filter(Boolean)) {
    const w = word.toLowerCase();
    // search_text is a lowercased plain-text copy of the subject, sender and body, with a trigram index.
    // The index needs 3 or more characters, so a shorter word only looks at the subject and sender.
    if (w.length >= 3) q = q.like('search_text', likePattern(w));
    else {
      const t = orTerm(w);
      q = q.or(`subject.ilike.${t},sender.ilike.${t},sender_name.ilike.${t}`);
    }
  }
  const { data, error, count } = await q.order('received_at', { ascending: false }).order('id').range(offset, offset + limit - 1);
  if (error) throw error;
  return { rows: ((data ?? []) as unknown as Raw[]).map(withKeywords), total: count ?? 0 };
}

export async function getEmail(id: string): Promise<EmailFull | null> {
  const { data, error } = await supabase
    .from('junk_emails')
    .select(`${LIST},body,body_type,message_id,source,restore_requested_at,restored_at,mail_account_id,mail_state,junk_email_keywords(keyword_id)`)
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  return data ? (withKeywords(data as unknown as Raw & EmailFull) as EmailFull) : null;
}

export interface MailboxCount {
  /** The mailbox: a connected account's address, or the address emails were saved under. */
  account: string;
  emails: number;
  /** The addresses its emails were saved under: its own and any it also gets mail for. */
  addresses: string[];
}

/** Each mailbox with its email count. A connected account's other addresses are counted as part of it. */
export async function listAccounts(): Promise<MailboxCount[]> {
  const { data, error } = await supabase.rpc('junk_accounts');
  if (error) throw error;
  return ((data ?? []) as { account: string; emails: number; addresses?: string[] | null }[]).map((r) => ({
    account: r.account,
    emails: Number(r.emails),
    addresses: r.addresses?.length ? r.addresses : [r.account],
  }));
}

/** The mailbox an email saved under this address belongs to. */
export function mailboxOf(address: string, mailboxes: MailboxCount[]): string {
  return mailboxes.find((m) => m.addresses.includes(address))?.account ?? address;
}

/** Marks emails to be restored (linking each to the connected account for its mailbox) and whitelists their senders. */
export async function requestRestore(ids: string[]): Promise<{ queued: number; whitelisted: string[] }> {
  const { data, error } = await supabase.rpc('junk_request_restore', { p_ids: ids });
  if (error) throw error;
  const r = data as { queued: number; whitelisted: string[] };
  return { queued: r.queued ?? 0, whitelisted: r.whitelisted ?? [] };
}

/**
 * Restores emails: whitelists their senders and puts each back in the inbox of the connected mail
 * account for its mailbox. One whose mailbox isn't connected waits until it is. Answers a short line
 * saying what happened.
 */
export async function restoreEmails(ids: string[]): Promise<string> {
  const r = await requestRestore(ids);
  if (!r.queued) return 'Already restored.';
  const parts: string[] = [];
  let flow = r.queued;
  try {
    const m = await restoreFromMailbox(ids);
    flow -= m.mailbox;
    if (m.restored) parts.push(`${plural(m.restored, 'email')} back in the inbox.`);
    if (m.failed) parts.push(`${plural(m.failed, 'email')} couldn’t be moved back (see ${m.failed === 1 ? 'it' : 'them'} for why).`);
    if (m.waiting) parts.push(`${plural(m.waiting, 'email')} will be moved back within 5 minutes.`);
  } catch {
    parts.push('Junk will move mail from your accounts back within 5 minutes.');
    flow = 0;
  }
  if (flow > 0) parts.push(`${plural(flow, 'email')} will go back once you add ${flow === 1 ? 'its mailbox' : 'their mailboxes'} in Settings under Mail accounts.`);
  if (r.whitelisted.length) parts.push(`Whitelisted ${r.whitelisted.length === 1 ? r.whitelisted[0] : plural(r.whitelisted.length, 'sender')}.`);
  return parts.join(' ');
}

/** Takes an email out of the restore queue (its sender stays on the whitelist). */
export async function cancelRestore(id: string): Promise<void> {
  const { error } = await supabase.from('junk_emails').update({ status: 'junk', restore_requested_at: null, updated_at: new Date().toISOString() }).eq('id', id).eq('status', 'restoring');
  if (error) throw error;
}

// ---------- keywords ----------

export async function listKeywords(): Promise<Keyword[]> {
  const { data, error } = await supabase.from('junk_keyword_stats').select('id,keyword,active,email_count,restored_count,last_hit_at,created_at').limit(10000);
  if (error) throw error;
  return (data ?? []) as Keyword[];
}

export async function addKeyword(keyword: string): Promise<void> {
  const { error } = await supabase.from('junk_keywords').insert({ keyword: keyword.trim() });
  if (error) throw error.code === '23505' ? new Error(`“${keyword.trim()}” is already a keyword.`) : error;
}

export async function updateKeyword(id: string, patch: { keyword?: string; active?: boolean }): Promise<void> {
  const { error } = await supabase.from('junk_keywords').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id);
  if (error) throw error.code === '23505' ? new Error('That keyword is already in the list.') : error;
}

export async function deleteKeyword(id: string): Promise<void> {
  const { error } = await supabase.from('junk_keywords').delete().eq('id', id);
  if (error) throw error;
}

// ---------- whitelist ----------

export async function listWhitelist(): Promise<WhitelistEntry[]> {
  const { data, error } = await supabase.from('junk_whitelist').select('id,address,note,source,created_at').order('address').limit(10000);
  if (error) throw error;
  return (data ?? []) as WhitelistEntry[];
}

export async function addWhitelist(address: string, note = ''): Promise<void> {
  const { error } = await supabase.from('junk_whitelist').insert({ address, note: note.trim().slice(0, 500), source: 'manual' });
  if (error) throw error.code === '23505' ? new Error(`${address} is already on the whitelist.`) : error;
}

export async function removeWhitelist(id: string): Promise<void> {
  const { error } = await supabase.from('junk_whitelist').delete().eq('id', id);
  if (error) throw error;
}
