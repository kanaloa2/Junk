import { describe, expect, it } from 'vitest';
import { runJob, jobMessage, type ImportJob, type JobPatch, errorText } from './importJob';
import type { Mapping, Metas, Store, TableMeta } from '../dataverse/junkImporter';

const emailMeta = {
  logicalName: 'cr1_junkemail',
  displayName: 'Junk Email',
  entitySet: 'cr1_junkemails',
  primaryId: 'cr1_junkemailid',
  primaryName: 'cr1_subject',
  columns: [
    { name: 'cr1_subject', label: 'Subject', type: 'String' },
    { name: 'cr1_keyword', label: 'Keyword', type: 'Lookup', targets: ['cr1_keyword'] },
    { name: 'modifiedon', label: 'Modified On', type: 'DateTime' },
  ],
  links: [],
} as TableMeta;
const keywordMeta = {
  logicalName: 'cr1_keyword',
  displayName: 'Keyword',
  entitySet: 'cr1_keywords',
  primaryId: 'cr1_keywordid',
  primaryName: 'cr1_name',
  columns: [{ name: 'cr1_name', label: 'Name', type: 'String' }],
  links: [],
} as TableMeta;
const metas: Metas = { email: emailMeta, keyword: keywordMeta, whitelist: null };
const mapping: Mapping = { emailTable: 'cr1_junkemail', keywordTable: 'cr1_keyword', whitelistTable: '', email: { subject: 'cr1_subject', keyword1: 'cr1_keyword' }, keyword: { name: 'cr1_name' }, whitelist: {} };

const base = 'https://org.crm.dynamics.com/api/data/v9.2/';

function fakeDataverse(emailPages: number) {
  const urls: string[] = [];
  const fetcher = (async (url: string) => {
    urls.push(url);
    if (url.startsWith(`${base}cr1_keywords`)) return Response.json({ value: [{ cr1_keywordid: 'k1', cr1_name: 'Casino' }] });
    const page = url.startsWith(`${base}cr1_junkemails`) ? Number(new URL(url).searchParams.get('page') ?? 1) : 0;
    const rows = [1, 2].map((i) => ({ cr1_junkemailid: `e${page}-${i}`, cr1_subject: `Email ${page}-${i}`, _cr1_keyword_value: 'k1' }));
    return Response.json({ value: rows, ...(page < emailPages ? { '@odata.nextLink': `${base}cr1_junkemails?page=${page + 1}` } : {}) });
  }) as unknown as typeof fetch;
  return { fetcher, urls };
}

function fakeStore() {
  const keywords = new Map<string, { id: string; keyword: string; dataverse_id: string | null }>();
  const emails = new Map<string, Record<string, unknown>>();
  const store: Store = {
    existingKeywords: async () => [...keywords.values()],
    upsertKeywords: async (rows) => rows.forEach((r) => keywords.set(String(r.id), { id: String(r.id), keyword: String(r.keyword), dataverse_id: (r.dataverse_id as string) ?? null })),
    upsertEmails: async (rows) => {
      rows.forEach((r) => emails.set(String(r.id), r));
      return { skipped: 0, savedIds: rows.map((r) => String(r.id)) };
    },
    replaceLinks: async () => {},
    addWhitelist: async () => {},
  };
  return { store, keywords, emails };
}

const newJob = (): ImportJob => ({
  id: 'job-1',
  user_id: 'user-1',
  status: 'running',
  phase: 'start',
  env_url: 'https://org.crm.dynamics.com',
  tenant_id: 't',
  mapping,
  metas,
  since: null,
  read_at: '2026-11-29T16:00:00Z',
  next_link: null,
  read_count: 0,
  saved_count: 0,
  skipped_count: 0,
  keyword_count: 0,
  new_keywords: 0,
  whitelist_count: 0,
  cancel_requested: false,
  error: null,
});

describe('runJob', () => {
  it('saves page by page and carries on from where the last run stopped', async () => {
    const dv = fakeDataverse(3);
    const { store, keywords, emails } = fakeStore();
    const saved: JobPatch[] = [];
    let job = newJob();
    const save = async (p: JobPatch) => void saved.push(p);
    // The first run gets time for the keywords and one page.
    let pages = 0;
    const first = await runJob(job, { dv: { fetcher: dv.fetcher, token: 't' }, store, save, cancelled: async () => false, timeUp: () => pages++ >= 1 });
    expect(first).toBe('continue');
    expect(emails.size).toBe(2);
    expect(job.next_link).toContain('page=2');

    // The next run starts from the saved job, as the server reloads it.
    job = { ...job, ...Object.assign({}, ...saved) };
    const second = await runJob(job, { dv: { fetcher: dv.fetcher, token: 't' }, store, save, cancelled: async () => false, timeUp: () => false });
    expect(second).toBe('done');
    expect(emails.size).toBe(6);
    expect(job).toMatchObject({ read_count: 6, saved_count: 6, keyword_count: 1, status: 'done' });
    expect(keywords.size).toBe(1);
    expect(saved.at(-1)).toMatchObject({ status: 'done' });
  });

  it('stops when cancelled and records an error when Dataverse fails', async () => {
    const dv = fakeDataverse(3);
    const { store } = fakeStore();
    const job = newJob();
    expect(await runJob(job, { dv: { fetcher: dv.fetcher, token: 't' }, store, save: async () => {}, cancelled: async () => true, timeUp: () => false })).toBe('cancelled');

    const broken = (async () => new Response('{"error":{"message":"Principal user is missing prvReadcr1_keyword"}}', { status: 403 })) as unknown as typeof fetch;
    const failing = newJob();
    expect(await runJob(failing, { dv: { fetcher: broken, token: 't' }, store, save: async () => {}, cancelled: async () => false, timeUp: () => false })).toBe('failed');
    expect(failing.error).toContain('prvReadcr1_keyword');
  });

  it('words the notification', () => {
    expect(jobMessage({ status: 'done', saved_count: 1234, skipped_count: 0, keyword_count: 12, whitelist_count: 3, since: null, error: null })).toEqual({
      title: 'Junk import finished',
      body: 'Saved 1,234 emails and 12 keywords and 3 whitelist entries.',
    });
  });
});

describe('errorText', () => {
  it('reads database errors that are plain objects, not [object Object]', () => {
    expect(errorText({ code: '57014', message: 'canceling statement due to statement timeout', details: null, hint: null })).toBe('canceling statement due to statement timeout');
    expect(errorText({ message: 'duplicate key', details: 'Key (id) exists.' })).toBe('duplicate key (Key (id) exists.)');
    expect(errorText(new Error('boom'))).toBe('boom');
    expect(errorText({ status: 500 })).toBe('{"status":500}');
    expect(errorText('plain')).toBe('plain');
  });
});
