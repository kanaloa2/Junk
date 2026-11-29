import { describe, expect, it } from 'vitest';
import { applyPlan, buildPlan, tableQuery, guessColumns, guessTables, type Mapping, type Metas, type Store, type TableMeta } from './junkImporter';
import type { TableInfo } from './api';

const t = (logicalName: string, displayName: string): TableInfo => ({ logicalName, displayName, entitySet: `${logicalName}s` }) as TableInfo;

const emailMeta: TableMeta = {
  logicalName: 'cr1_junkemail',
  displayName: 'Junk Email',
  entitySet: 'cr1_junkemails',
  primaryId: 'cr1_junkemailid',
  primaryName: 'cr1_subject',
  columns: [
    { name: 'cr1_subject', label: 'Subject', type: 'String' },
    { name: 'cr1_sender', label: 'Sender', type: 'String' },
    { name: 'cr1_account', label: 'Account', type: 'String' },
    { name: 'cr1_body', label: 'Body', type: 'Memo' },
    { name: 'cr1_received', label: 'Received', type: 'DateTime' },
    { name: 'cr1_keyword', label: 'Keyword', type: 'Lookup', targets: ['cr1_keyword'] },
    { name: 'createdon', label: 'Created On', type: 'DateTime' },
    { name: 'modifiedon', label: 'Modified On', type: 'DateTime' },
    { name: 'statecode', label: 'Status', type: 'State' },
  ],
  links: [],
} as TableMeta;

const keywordMeta: TableMeta = {
  logicalName: 'cr1_keyword',
  displayName: 'Keyword',
  entitySet: 'cr1_keywords',
  primaryId: 'cr1_keywordid',
  primaryName: 'cr1_name',
  columns: [
    { name: 'cr1_name', label: 'Name', type: 'String' },
    { name: 'cr1_count', label: 'Count', type: 'Integer' },
  ],
  links: [],
} as TableMeta;

const metas: Metas = { email: emailMeta, keyword: keywordMeta, whitelist: null };

describe('guessing', () => {
  it('finds the junk email, keyword and whitelist tables, skipping Microsoft’s', () => {
    const g = guessTables([t('msdyn_email', 'Email Template'), t('cr1_junkemail', 'Junk Email'), t('cr1_keyword', 'Keyword'), t('cr1_whitelist', 'Whitelist'), t('cr1_trip', 'Trip')]);
    expect(g).toEqual({ emailTable: 'cr1_junkemail', keywordTable: 'cr1_keyword', whitelistTable: 'cr1_whitelist' });
  });
  it('matches columns by name and type', () => {
    const g = guessColumns(metas);
    expect(g.email).toMatchObject({ subject: 'cr1_subject', sender: 'cr1_sender', account: 'cr1_account', body: 'cr1_body', receivedAt: 'cr1_received', keyword1: 'cr1_keyword' });
    expect(g.keyword.name).toBe('cr1_name');
  });
});

const mapping: Mapping = { emailTable: 'cr1_junkemail', keywordTable: 'cr1_keyword', whitelistTable: '', ...guessColumns(metas) };

describe('buildPlan', () => {
  it('keeps the Dataverse keyword, and matches emails that don’t say', async () => {
    const plan = await buildPlan(
      {
        keywords: [{ cr1_keywordid: 'k1', cr1_name: 'Casino' }],
        emails: [
          { cr1_junkemailid: 'e1', cr1_subject: 'Big win', cr1_sender: 'Lucky <WIN@prize.biz>', cr1_account: 'Chris.Browning@live.com', cr1_body: '<p>hi</p>', cr1_received: '2026-11-01T10:00:00Z', _cr1_keyword_value: 'k1' },
          { cr1_junkemailid: 'e2', cr1_subject: 'Free lottery tickets', cr1_sender: 'x@y.com', cr1_account: 'tamara.kirkland@live.com', cr1_body: 'casino night', createdon: '2026-11-02T10:00:00Z' },
        ],
        whitelist: [],
      },
      mapping,
      metas,
      'user-1',
      ['lottery'],
    );
    expect(plan.emails).toHaveLength(2);
    expect(plan.emails[0]).toMatchObject({ sender: 'win@prize.biz', senderName: 'Lucky', account: 'chris.browning@live.com', keywords: ['casino'], matchedHere: false });
    expect(plan.emails[1].keywords.sort()).toEqual(['casino', 'lottery']);
    expect(plan.emails[1]).toMatchObject({ matchedHere: true, bodyType: 'text', receivedAt: '2026-11-02T10:00:00.000Z' });
    // The same row always gets the same id, so importing again updates it.
    const again = await buildPlan({ keywords: [], emails: [{ cr1_junkemailid: 'e1' }], whitelist: [] }, mapping, metas, 'user-1');
    expect(again.emails[0].id).toBe(plan.emails[0].id);
  });
});

describe('applyPlan', () => {
  it('reuses keywords that already exist and links each email', async () => {
    const calls: Record<string, unknown[]> = { keywords: [], emails: [], links: [] };
    const store: Store = {
      existingKeywords: async () => [{ id: 'kw-old', keyword: 'casino', dataverse_id: null }],
      upsertKeywords: async (rows) => void calls.keywords.push(...rows),
      upsertEmails: async (rows) => {
        calls.emails.push(...rows);
        return { skipped: 0, savedIds: rows.map((r) => String(r.id)) };
      },
      replaceLinks: async (_ids, links) => void calls.links.push(...links),
      addWhitelist: async () => {},
    };
    const plan = await buildPlan(
      { keywords: [{ cr1_keywordid: 'k1', cr1_name: 'Casino' }, { cr1_keywordid: 'k2', cr1_name: 'Viagra' }], emails: [{ cr1_junkemailid: 'e1', cr1_subject: 'x', _cr1_keyword_value: 'k1' }], whitelist: [] },
      mapping,
      metas,
      'user-1',
    );
    const r = await applyPlan(store, plan);
    expect(r).toMatchObject({ emails: 1, keywords: 2, newKeywords: 1 });
    expect(calls.keywords[0]).toMatchObject({ id: 'kw-old', keyword: 'casino', dataverse_id: 'k1' });
    expect(calls.links).toEqual([{ email_id: plan.emails[0].id, keyword_id: 'kw-old' }]);
    expect(calls.emails[0]).not.toHaveProperty('status');
  });
});

describe('tableQuery', () => {
  it('sends the since time as UTC with a Z, whatever offset it came with', () => {
    const q = tableQuery(emailMeta, [], '2026-11-29T17:47:57.771+00:00');
    expect(q).toContain('modifiedon gt 2026-11-29T17:47:57.771Z');
    expect(q).not.toContain('+');
    expect(tableQuery(emailMeta, [], '2026-11-29T10:47:57-07:00')).toContain('modifiedon gt 2026-11-29T17:47:57.000Z');
  });

  it('leaves out a since time it cannot read', () => {
    expect(tableQuery(emailMeta, [], 'not a date')).not.toContain('modifiedon gt');
  });
});
