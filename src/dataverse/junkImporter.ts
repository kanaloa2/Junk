import { describeTables, dvGet, dvGetAll, FORMATTED, type ColumnSummary, type DvDeps, type TableInfo } from './api';
import type { DataverseConfig } from './config';
import { matchKeywords, normalizeAddress, parseSender } from '../lib/mail';

/*
 * Import (and later sync) junk emails, keywords and a whitelist from Dataverse.
 *
 * It doesn't assume a fixed schema. It finds a junk email table, a keyword table and (if there is
 * one) a whitelist table by name, matches their columns to Junk's fields by name and type, and
 * lets you change any choice before importing:
 *
 *   Email table     → account, sender, sender name, subject, body, received, message id, and which
 *                     keywords it matched (up to 3 keyword lookups, a many-to-many link, or names in text)
 *   Keyword table   → keyword, active
 *   Whitelist table → address, note
 *
 * An email whose keywords can't be read from Dataverse is matched against your keywords, the same
 * way the API does. Keyword counts aren't copied: Junk counts the emails each keyword is linked to.
 *
 * Every row keeps its Dataverse id, so importing or syncing again updates the same rows instead of
 * making copies. A sync only reads rows created or changed since the last one.
 */

type Json = Record<string, unknown>;

export const EMAIL_FIELDS = ['account', 'sender', 'senderName', 'subject', 'body', 'receivedAt', 'messageId', 'keyword1', 'keyword2', 'keyword3', 'keywordNames'] as const;
export type EmailField = (typeof EMAIL_FIELDS)[number];
export const KEYWORD_FIELDS = ['name', 'active'] as const;
export type KeywordField = (typeof KEYWORD_FIELDS)[number];
export const WHITELIST_FIELDS = ['address', 'note'] as const;
export type WhitelistField = (typeof WHITELIST_FIELDS)[number];

export const FIELD_LABELS: Record<EmailField | KeywordField | WhitelistField, string> = {
  account: 'Mailbox (account)',
  sender: 'Sender',
  senderName: 'Sender name',
  subject: 'Subject',
  body: 'Body',
  receivedAt: 'Received',
  messageId: 'Outlook message id',
  keyword1: 'Keyword (lookup)',
  keyword2: 'Second keyword (lookup)',
  keyword3: 'Third keyword (lookup)',
  keywordNames: 'Keywords (text)',
  name: 'Keyword',
  active: 'Active',
  address: 'Email address',
  note: 'Note',
};

/** Which tables and columns to read. Column values are Dataverse logical names; '' = not imported. */
export interface Mapping {
  emailTable: string;
  keywordTable: string;
  whitelistTable: string;
  email: Partial<Record<EmailField, string>>;
  keyword: Partial<Record<KeywordField, string>>;
  whitelist: Partial<Record<WhitelistField, string>>;
  /** Navigation property of a many-to-many link from emails to keywords; '' = none. */
  keywordLink?: string;
}

export const EMPTY_MAPPING: Mapping = { emailTable: '', keywordTable: '', whitelistTable: '', email: {}, keyword: {}, whitelist: {}, keywordLink: '' };

export interface LinkInfo {
  nav: string;
  with: string;
  name: string;
}

export interface TableMeta {
  logicalName: string;
  displayName: string;
  entitySet: string;
  primaryId: string;
  primaryName: string;
  columns: ColumnSummary[];
  links: LinkInfo[];
}

export type Metas = { email: TableMeta | null; keyword: TableMeta | null; whitelist: TableMeta | null };

// ---------- reading metadata ----------

async function manyToMany(c: DataverseConfig, table: string, deps: DvDeps): Promise<LinkInfo[]> {
  try {
    const res = await dvGet<{ value: Json[] }>(
      c,
      `EntityDefinitions(LogicalName='${table}')/ManyToManyRelationships?$select=SchemaName,Entity1LogicalName,Entity2LogicalName,Entity1NavigationPropertyName,Entity2NavigationPropertyName`,
      deps,
    );
    return (res.value ?? []).map((r) => {
      const first = r.Entity1LogicalName === table;
      return {
        nav: String((first ? r.Entity1NavigationPropertyName : r.Entity2NavigationPropertyName) ?? r.SchemaName),
        with: String(first ? r.Entity2LogicalName : r.Entity1LogicalName),
        name: String(r.SchemaName),
      };
    });
  } catch {
    return [];
  }
}

export async function loadTableMeta(c: DataverseConfig, t: TableInfo, deps: DvDeps = {}): Promise<TableMeta> {
  const [summary] = await describeTables(c, [t], deps);
  if (summary.error) throw new Error(`Couldn’t read ${t.displayName}: ${summary.error}`);
  return {
    logicalName: t.logicalName,
    displayName: t.displayName,
    entitySet: t.entitySet,
    primaryId: summary.primaryId,
    primaryName: summary.primaryName,
    columns: summary.columns.filter((col) => col.type !== 'Virtual' && col.type !== 'Uniqueidentifier'),
    links: await manyToMany(c, t.logicalName, deps),
  };
}

// ---------- guessing the mapping ----------

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const bare = (logical: string) => squash(logical.includes('_') ? logical.slice(logical.indexOf('_') + 1) : logical);
const prefixOf = (logical: string) => (logical.includes('_') ? logical.slice(0, logical.indexOf('_')) : '');

/** Microsoft's own solutions (Dynamics, Power Pages…) also count as "custom" tables in Dataverse. */
export function isMicrosoftTable(logical: string): boolean {
  return /^(ms[a-z0-9]*|adx|powerpage[a-z]*)$/i.test(prefixOf(logical));
}

/** Picks the most likely email, keyword and whitelist tables (your own tables over Microsoft's). */
export function guessTables(tables: TableInfo[]): Pick<Mapping, 'emailTable' | 'keywordTable' | 'whitelistTable'> {
  const own = tables.filter((t) => !isMicrosoftTable(t.logicalName));
  const score = (t: TableInfo, words: RegExp[], avoid?: RegExp) => {
    const names = [squash(t.displayName), bare(t.logicalName)];
    if (avoid && names.some((n) => avoid.test(n))) return 0;
    for (let i = 0; i < words.length; i++) if (names.some((n) => words[i].test(n))) return words.length - i;
    return 0;
  };
  const best = (words: RegExp[], avoid?: RegExp, not: string[] = []) =>
    own
      .filter((t) => !not.includes(t.logicalName))
      .map((t) => ({ t, s: score(t, words, avoid) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || a.t.displayName.length - b.t.displayName.length)[0]?.t.logicalName ?? '';
  const keywordTable = best([/^(junk|spam)?keywords?$/, /keyword/, /(junk|spam).*(term|word|filter|rule)/, /term|filter|trigger/], /white|allow|safe|email|mail|message/);
  const whitelistTable = best([/whitelist|allowlist|safesender/, /(white|allow|safe|trusted).*(list|sender)?/], undefined, [keywordTable]);
  const emailTable = best(
    [/^(junk|spam)(emails?|mails?|messages?)$/, /(junk|spam).*(email|mail|message)/, /^(junk|spam)/, /email|mail|message/],
    /keyword|white|allow|safe|setting|template/,
    [keywordTable, whitelistTable],
  );
  return { emailTable, keywordTable, whitelistTable };
}

const TEXT = ['String', 'Memo'];
const CHOICE = ['Picklist', 'State', 'Status'];
const LOOKUP = ['Lookup', 'Customer', 'Owner'];

interface Rule {
  words: RegExp;
  types: string[];
  avoid?: RegExp;
}

const RULES = {
  account: { words: /account|mailbox|inbox|recipient|^to$|toaddress|toemail|owneremail|user/, types: [...TEXT, ...CHOICE], avoid: /from|sender|name|body|subject|keyword/ },
  sender: { words: /senderemail|senderaddress|fromaddress|fromemail|^from$|sender|^email$|emailaddress/, types: TEXT, avoid: /name|body|subject|keyword|account|mailbox|^to/ },
  senderName: { words: /sendername|fromname|displayname/, types: TEXT },
  subject: { words: /subject|title/, types: TEXT, avoid: /body/ },
  body: { words: /body|content|html|message|text|preview/, types: ['Memo', 'String'], avoid: /subject|id$|keyword|sender|from/ },
  receivedAt: { words: /received|datetime|date|time|sent|arrived/, types: ['DateTime'], avoid: /createdon|modifiedon|restored/ },
  messageId: { words: /messageid|emailid|outlookid|internetmessage|msgid/, types: TEXT },
  keywordNames: { words: /keyword|matched|trigger|term/, types: TEXT },
  keywordName: { words: /keyword|term|word|phrase|name/, types: TEXT, avoid: /count|note|description/ },
  active: { words: /active|enabled|on$|use/, types: ['Boolean'] },
  address: { words: /email|address|sender|from/, types: TEXT, avoid: /note|name/ },
  note: { words: /note|description|reason|comment/, types: TEXT },
} satisfies Record<string, Rule>;

function pick(cols: ColumnSummary[], rule: Rule, used: Set<string>): string {
  const hit = cols.find((col) => {
    if (used.has(col.name) || !rule.types.includes(col.type)) return false;
    const n = squash(col.label);
    const b = bare(col.name);
    const test = (s: string) => rule.words.test(s) && !(rule.avoid && rule.avoid.test(s));
    return test(n) || test(b);
  });
  if (hit) used.add(hit.name);
  return hit?.name ?? '';
}

/** Matches columns to Junk's fields by name and type. */
export function guessColumns(m: Metas): Pick<Mapping, 'email' | 'keyword' | 'whitelist' | 'keywordLink'> {
  const email: Mapping['email'] = {};
  const keyword: Mapping['keyword'] = {};
  const whitelist: Mapping['whitelist'] = {};
  let keywordLink = '';
  if (m.email) {
    const e = m.email;
    const used = new Set<string>();
    email.subject = pick(e.columns, RULES.subject, used) || e.primaryName;
    used.add(email.subject);
    email.senderName = pick(e.columns, RULES.senderName, used);
    email.sender = pick(e.columns, RULES.sender, used);
    email.account = pick(e.columns, RULES.account, used);
    email.messageId = pick(e.columns, RULES.messageId, used);
    email.body = pick(e.columns.filter((c) => c.type === 'Memo'), RULES.body, used) || pick(e.columns, RULES.body, used);
    email.receivedAt = pick(e.columns, RULES.receivedAt, used) || (e.columns.some((c) => c.name === 'createdon') ? 'createdon' : '');
    if (m.keyword) {
      const lookups = e.columns.filter((col) => LOOKUP.includes(col.type) && col.targets?.includes(m.keyword!.logicalName));
      (['keyword1', 'keyword2', 'keyword3'] as const).forEach((f, i) => {
        email[f] = lookups[i]?.name ?? '';
        if (email[f]) used.add(email[f]!);
      });
      keywordLink = e.links.find((l) => l.with === m.keyword!.logicalName)?.nav ?? '';
    }
    email.keywordNames = email.keyword1 || keywordLink ? '' : pick(e.columns, RULES.keywordNames, used);
  }
  if (m.keyword) {
    const used = new Set<string>();
    keyword.name = m.keyword.primaryName || pick(m.keyword.columns, RULES.keywordName, used);
    used.add(keyword.name);
    keyword.active = pick(m.keyword.columns, RULES.active, used);
  }
  if (m.whitelist) {
    const used = new Set<string>();
    whitelist.address = pick(m.whitelist.columns, RULES.address, used) || m.whitelist.primaryName;
    used.add(whitelist.address);
    whitelist.note = pick(m.whitelist.columns, RULES.note, used);
  }
  return { email, keyword, whitelist, keywordLink };
}

/** Keeps only columns and links that still exist (a saved mapping may refer to deleted ones). */
export function cleanMapping(m: Mapping, metas: Metas): Mapping {
  const keep = <K extends string>(cols: Partial<Record<K, string>>, meta: TableMeta | null) =>
    Object.fromEntries(Object.entries(cols).filter(([, v]) => !v || meta?.columns.some((c) => c.name === v))) as Partial<Record<K, string>>;
  return {
    ...m,
    email: keep(m.email, metas.email),
    keyword: keep(m.keyword, metas.keyword),
    whitelist: keep(m.whitelist, metas.whitelist),
    keywordLink: m.keywordLink && metas.email?.links.some((l) => l.nav === m.keywordLink) ? m.keywordLink : '',
  };
}

// ---------- reading rows ----------

export function propFor(meta: TableMeta, column: string): string {
  const col = meta.columns.find((c) => c.name === column);
  return col && LOOKUP.includes(col.type) ? `_${column}_value` : column;
}

export interface Source {
  emails: Json[];
  keywords: Json[];
  whitelist: Json[];
}

/** The Web API query for a mapped table: its columns, active rows only, and with `since` only rows changed after it. */
export function tableQuery(meta: TableMeta, columns: string[], since?: string, expand?: string): string {
  const props = new Set([meta.primaryId, meta.primaryName, ...columns.filter(Boolean).map((col) => propFor(meta, col))]);
  const has = (n: string) => meta.columns.some((col) => col.name === n);
  if (has('createdon')) props.add('createdon');
  if (has('modifiedon')) props.add('modifiedon');
  const filters: string[] = [];
  if (has('statecode')) filters.push('statecode eq 0');
  // Always send UTC with a Z: a "+00:00" offset (as the database returns it) turns into a space in the address.
  const sinceUtc = since && !isNaN(Date.parse(since)) ? new Date(since).toISOString() : '';
  if (sinceUtc && has('modifiedon')) filters.push(`modifiedon gt ${sinceUtc}`);
  const parts = [`$select=${[...props].filter(Boolean).join(',')}`];
  if (filters.length) parts.push(`$filter=${filters.join(' and ')}`);
  if (expand) parts.push(`$expand=${expand}`);
  return `${meta.entitySet}?${parts.join('&')}`;
}

/** The query for the email table, including its many-to-many keyword link if there is one. */
export function emailQuery(m: Mapping, metas: Metas, since?: string): string | null {
  if (!metas.email) return null;
  const expand = m.keywordLink && metas.keyword ? `${m.keywordLink}($select=${metas.keyword.primaryId},${metas.keyword.primaryName})` : undefined;
  return tableQuery(metas.email, Object.values(m.email) as string[], since, expand);
}

async function readTable(c: DataverseConfig, meta: TableMeta, columns: string[], deps: DvDeps, since?: string, expand?: string, onPage?: (rowsSoFar: number) => void): Promise<Json[]> {
  return dvGetAll(c, tableQuery(meta, columns, since, expand), deps, onPage);
}

/**
 * Reads the mapped tables. With `since` (an ISO time), only rows created or changed after it.
 * Keywords and the whitelist are small, so they're always read in full.
 */
export async function fetchSource(c: DataverseConfig, m: Mapping, metas: Metas, opts: { since?: string; deps?: DvDeps; onProgress?: (msg: string) => void } = {}): Promise<Source> {
  const say = opts.onProgress ?? (() => {});
  const deps = opts.deps ?? {};
  const out: Source = { emails: [], keywords: [], whitelist: [] };
  if (metas.keyword) {
    say('Reading keywords…');
    out.keywords = await readTable(c, metas.keyword, Object.values(m.keyword) as string[], deps);
  }
  if (metas.whitelist) {
    say('Reading the whitelist…');
    out.whitelist = await readTable(c, metas.whitelist, Object.values(m.whitelist) as string[], deps);
  }
  if (metas.email) {
    const reading = opts.since ? 'Reading new and changed emails…' : 'Reading emails…';
    say(reading);
    out.emails = await dvGetAll(c, emailQuery(m, metas, opts.since)!, deps, (n) => say(`${reading} ${n.toLocaleString()} so far`));
  }
  return out;
}

// ---------- converting values ----------

/** A UUID derived from text, so the same Dataverse row always gets the same Junk id. */
export async function stableId(text: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = [...h.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function textOf(row: Json, prop: string): string {
  const f = row[prop + FORMATTED];
  const v = typeof f === 'string' && f ? f : row[prop];
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

/** The raw value of a column, without its display text (for bodies, which shouldn't be reformatted). */
function rawOf(row: Json, prop: string): string {
  const v = row[prop];
  return v === null || v === undefined ? '' : String(v);
}

/** Splits "casino, lottery; viagra" into keywords. */
export function splitKeywords(raw: string): string[] {
  return raw
    .split(/\s*(?:,|;|\||\r?\n)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isoOf(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return null;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T12:00:00Z` : v);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

const looksHtml = (s: string) => /<\/?(html|body|div|p|br|table|span|a|img|font|td)\b/i.test(s);

// ---------- planning ----------

export interface PlannedKeyword {
  key: string; // lowercased keyword
  keyword: string;
  active: boolean;
  dataverseId: string | null;
}

export interface PlannedEmail {
  id: string;
  dataverseId: string;
  account: string;
  sender: string;
  senderName: string;
  subject: string;
  body: string;
  bodyType: 'html' | 'text';
  receivedAt: string;
  messageId: string | null;
  /** Lowercased keywords it matched. */
  keywords: string[];
  /** True when the keywords came from your keyword list rather than from Dataverse. */
  matchedHere: boolean;
}

export interface PlannedWhitelist {
  address: string;
  note: string;
  dataverseId: string;
}

export interface Plan {
  keywords: PlannedKeyword[];
  emails: PlannedEmail[];
  whitelist: PlannedWhitelist[];
  warnings: string[];
  /** When this read started, saved as the starting point of the next sync. */
  readAt: string;
}

/**
 * Turns Dataverse rows into Junk rows. `existingKeywords` are the keywords already in Junk
 * (used to match emails whose keywords Dataverse doesn't say).
 */
export async function buildPlan(src: Source, m: Mapping, metas: Metas, userId: string, existingKeywords: string[] = [], readAt = new Date().toISOString()): Promise<Plan> {
  const warnings: string[] = [];
  const keywords = new Map<string, PlannedKeyword>();
  const byDvId = new Map<string, string>();
  const km = metas.keyword;
  const addKeyword = (word: string, dataverseId: string | null = null, active = true) => {
    const keyword = word.trim().slice(0, 200);
    if (!keyword) return '';
    const key = keyword.toLowerCase();
    const old = keywords.get(key);
    if (!old) keywords.set(key, { key, keyword, active, dataverseId });
    else if (dataverseId && !old.dataverseId) keywords.set(key, { ...old, dataverseId, active });
    return key;
  };

  if (km) {
    const col = (f: KeywordField) => (m.keyword[f] ? propFor(km, m.keyword[f]!) : '');
    let blank = 0;
    for (const row of src.keywords) {
      const dvId = String(row[km.primaryId]);
      const name = col('name') ? textOf(row, col('name')) : '';
      if (!name) {
        blank++;
        continue;
      }
      const activeRaw = col('active') ? row[col('active')] : true;
      const key = addKeyword(name, dvId, activeRaw !== false);
      byDvId.set(dvId, key);
    }
    if (blank) warnings.push(`${blank} keyword${blank === 1 ? ' was' : 's were'} blank, so ${blank === 1 ? 'it was' : 'they were'} skipped.`);
  }

  const emails: PlannedEmail[] = [];
  const em = metas.email;
  let matchedHere = 0;
  let noKeyword = 0;
  let noAccount = 0;
  if (em) {
    const col = (f: EmailField) => (m.email[f] ? propFor(em, m.email[f]!) : '');
    const kwPk = km?.primaryId ?? '';
    // Keywords to match against: the ones in Dataverse plus the ones already in Junk.
    const pool = [...new Set([...[...keywords.values()].filter((k) => k.active).map((k) => k.keyword), ...existingKeywords])];
    for (const row of src.emails) {
      const dvId = String(row[em.primaryId]);
      const found: string[] = [];
      const push = (k: string) => k && !found.includes(k) && found.push(k);
      for (const f of ['keyword1', 'keyword2', 'keyword3'] as const) {
        if (!col(f)) continue;
        const v = row[col(f)];
        if (typeof v === 'string' && v) push(byDvId.get(v) ?? addKeyword(textOf(row, col(f))));
      }
      if (m.keywordLink && Array.isArray(row[m.keywordLink])) {
        for (const linked of row[m.keywordLink] as Json[]) {
          const known = byDvId.get(String(linked[kwPk]));
          if (known) push(known);
          else if (km && typeof linked[km.primaryName] === 'string') push(addKeyword(String(linked[km.primaryName])));
        }
      }
      if (col('keywordNames')) for (const k of splitKeywords(textOf(row, col('keywordNames')))) push(addKeyword(k));

      const rawSender = col('sender') ? textOf(row, col('sender')) : '';
      const parsed = parseSender(rawSender);
      const senderName = (col('senderName') ? textOf(row, col('senderName')) : '') || parsed.name;
      const subject = col('subject') ? textOf(row, col('subject')) : em.primaryName ? textOf(row, em.primaryName) : '';
      const body = col('body') ? rawOf(row, col('body')) : '';
      const account = normalizeAddress(col('account') ? textOf(row, col('account')) : '');
      if (!account) noAccount++;

      let here = false;
      if (!found.length) {
        for (const k of matchKeywords(pool, { sender: parsed.address, senderName, subject, body })) push(addKeyword(k));
        if (found.length) {
          here = true;
          matchedHere++;
        } else noKeyword++;
      }
      const receivedAt = (col('receivedAt') ? isoOf(row[col('receivedAt')]) : null) ?? isoOf(row.createdon) ?? readAt;
      emails.push({
        id: await stableId(`dv-junk-email|${userId}|${dvId}`),
        dataverseId: dvId,
        account,
        sender: parsed.address,
        senderName: senderName.slice(0, 500),
        subject: subject.slice(0, 2000),
        body: body.slice(0, 2_000_000),
        bodyType: !body || looksHtml(body) ? 'html' : 'text',
        receivedAt,
        messageId: (col('messageId') ? textOf(row, col('messageId')) : '').slice(0, 1000) || null,
        keywords: found,
        matchedHere: here,
      });
    }
  }
  if (matchedHere) warnings.push(`${matchedHere} email${matchedHere === 1 ? '' : 's'} didn’t say which keyword caught ${matchedHere === 1 ? 'it' : 'them'} in Dataverse, so Junk matched ${matchedHere === 1 ? 'it' : 'them'} against your keywords.`);
  if (noKeyword) warnings.push(`${noKeyword} email${noKeyword === 1 ? '' : 's'} didn’t match any keyword. ${noKeyword === 1 ? 'It’s' : 'They’re'} still imported.`);
  if (noAccount) warnings.push(`${noAccount} email${noAccount === 1 ? '' : 's'} didn’t say which mailbox ${noAccount === 1 ? 'it' : 'they'} came from.`);

  const whitelist: PlannedWhitelist[] = [];
  const wm = metas.whitelist;
  if (wm) {
    const col = (f: WhitelistField) => (m.whitelist[f] ? propFor(wm, m.whitelist[f]!) : '');
    const seen = new Set<string>();
    let bad = 0;
    for (const row of src.whitelist) {
      const raw = col('address') ? textOf(row, col('address')) : '';
      let address = parseSender(raw).address;
      if (!address.includes('@') && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(raw.trim())) address = `@${raw.trim().toLowerCase()}`;
      if (!/^[^@\s]*@[^@\s]+$/.test(address)) {
        bad++;
        continue;
      }
      if (seen.has(address)) continue;
      seen.add(address);
      whitelist.push({ address, note: (col('note') ? textOf(row, col('note')) : '').slice(0, 500), dataverseId: String(row[wm.primaryId]) });
    }
    if (bad) warnings.push(`${bad} whitelist entr${bad === 1 ? 'y wasn’t an email address' : 'ies weren’t email addresses'}, so ${bad === 1 ? 'it was' : 'they were'} skipped.`);
  }

  return { keywords: [...keywords.values()], emails, whitelist, warnings, readAt };
}

// ---------- applying ----------

/** The parts of the Supabase client the import uses (so tests can pass a fake). */
export interface Store {
  existingKeywords(): Promise<{ id: string; keyword: string; dataverse_id: string | null }[]>;
  upsertKeywords(rows: Json[]): Promise<void>;
  upsertEmails(rows: Json[]): Promise<{ skipped: number; savedIds: string[] }>;
  replaceLinks(emailIds: string[], links: { email_id: string; keyword_id: string }[]): Promise<void>;
  addWhitelist(rows: Json[]): Promise<void>;
}

export interface ApplyResult {
  emails: number;
  keywords: number;
  newKeywords: number;
  whitelist: number;
  skipped: number;
}

function newId(): string {
  return crypto.randomUUID();
}

/**
 * Writes the plan to the account. Emails are upserted by their Dataverse-derived id, so their
 * restore status is kept. Each imported email's keyword links are replaced with what Dataverse says.
 */
export async function applyPlan(store: Store, plan: Plan, onProgress?: (msg: string) => void): Promise<ApplyResult> {
  const say = onProgress ?? (() => {});
  const now = new Date().toISOString();

  say('Saving keywords…');
  const existing = await store.existingKeywords();
  const byName = new Map(existing.map((k) => [k.keyword.trim().toLowerCase(), k]));
  const byDv = new Map(existing.filter((k) => k.dataverse_id).map((k) => [k.dataverse_id!, k]));
  const idFor = new Map<string, string>();
  const rows: Json[] = [];
  let newKeywords = 0;
  for (const k of plan.keywords) {
    const old = (k.dataverseId && byDv.get(k.dataverseId)) || byName.get(k.key);
    const id = old?.id ?? newId();
    if (!old) newKeywords++;
    idFor.set(k.key, id);
    const row: Json = { id, keyword: old && old.keyword.trim().toLowerCase() === k.key ? old.keyword : k.keyword, active: k.active, updated_at: now };
    if (k.dataverseId) row.dataverse_id = k.dataverseId;
    else if (old?.dataverse_id) row.dataverse_id = old.dataverse_id;
    rows.push(row);
  }
  // Keywords that are only in Junk keep their ids for matching.
  for (const [key, k] of byName) if (!idFor.has(key)) idFor.set(key, k.id);
  for (let i = 0; i < rows.length; i += 500) await store.upsertKeywords(rows.slice(i, i + 500));

  let skipped = 0;
  let saved = 0;
  const batches: PlannedEmail[][] = [];
  let cur: PlannedEmail[] = [];
  let size = 0;
  for (const e of plan.emails) {
    const s = e.body.length + e.subject.length + 500;
    if (cur.length && (cur.length >= 200 || size + s > 2_000_000)) {
      batches.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(e);
    size += s;
  }
  if (cur.length) batches.push(cur);
  for (const batch of batches) {
    say(`Saving emails… ${saved} of ${plan.emails.length}`);
    const res = await store.upsertEmails(
      batch.map((e) => ({
        id: e.id,
        account: e.account,
        sender: e.sender,
        sender_name: e.senderName,
        subject: e.subject,
        body: e.body,
        body_type: e.bodyType,
        received_at: e.receivedAt,
        message_id: e.messageId,
        source: 'import',
        dataverse_id: e.dataverseId,
        updated_at: now,
      })),
    );
    skipped += res.skipped;
    const ok = new Set(res.savedIds);
    const done = batch.filter((e) => ok.has(e.id));
    const links = done.flatMap((e) => e.keywords.map((k) => idFor.get(k)).filter((id): id is string => !!id).map((keyword_id) => ({ email_id: e.id, keyword_id })));
    await store.replaceLinks(
      done.map((e) => e.id),
      links,
    );
    saved += done.length;
  }

  if (plan.whitelist.length) {
    say('Saving the whitelist…');
    for (let i = 0; i < plan.whitelist.length; i += 500)
      await store.addWhitelist(plan.whitelist.slice(i, i + 500).map((w) => ({ address: w.address, note: w.note, source: 'import', dataverse_id: w.dataverseId })));
  }
  return { emails: saved, keywords: plan.keywords.length, newKeywords, whitelist: plan.whitelist.length, skipped };
}
