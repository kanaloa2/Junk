import { dvGetPage, type DvDeps } from '../dataverse/api';
import type { DataverseConfig } from '../dataverse/config';
import { applyPlan, buildPlan, emailQuery, fetchSource, type Mapping, type Metas, type Source, type Store } from '../dataverse/junkImporter';

/*
 * The Dataverse import as a server job, so it keeps going when the app is closed.
 *
 * A job is worked in short runs. Each run reads one page of emails at a time, saves it, and records
 * where it got to (the page link and the counts) before reading the next, so the next run carries on
 * from there. Runs stop when their time is up, and the server starts the next one.
 *
 * This file has no runtime of its own: the edge function passes in the Dataverse token, the store
 * and how to save the job, so the same code is tested here with fakes.
 */

/** Readable text for any thrown value, including the plain objects that database errors arrive as. */
export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === 'object') {
    const o = e as { message?: unknown; details?: unknown; hint?: unknown; code?: unknown };
    if (typeof o.message === 'string' && o.message) {
      const extra = [o.details, o.hint].filter((x) => typeof x === 'string' && x).join(' ');
      return extra ? `${o.message} (${extra})` : o.message;
    }
    try {
      return JSON.stringify(e);
    } catch {
      /* fall through */
    }
  }
  return String(e);
}

export type JobStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface ImportJob {
  id: string;
  user_id: string;
  status: JobStatus;
  /** start: keywords and whitelist next. emails: reading emails from next_link. */
  phase: 'start' | 'emails';
  env_url: string;
  tenant_id: string;
  mapping: Mapping;
  metas: Metas;
  /** Only rows changed after this (ISO), for a sync. */
  since: string | null;
  /** When the job started reading, which becomes the next sync's starting point. */
  read_at: string;
  next_link: string | null;
  read_count: number;
  saved_count: number;
  skipped_count: number;
  keyword_count: number;
  new_keywords: number;
  whitelist_count: number;
  cancel_requested: boolean;
  error: string | null;
}

export type JobPatch = Partial<Omit<ImportJob, 'id' | 'user_id'>> & { finished_at?: string };

export interface RunDeps {
  dv: DvDeps;
  store: Store;
  save(patch: JobPatch): Promise<void>;
  /** Re-reads the job's cancel flag. */
  cancelled(): Promise<boolean>;
  /** True once this run should stop and hand over to the next. */
  timeUp(): boolean;
  pageSize?: number;
}

/** What a run ended with: more to do, or the job's final state. */
export type RunResult = 'continue' | JobStatus;

const noKeywordTables = (metas: Metas): Metas => ({ email: null, keyword: metas.keyword, whitelist: metas.whitelist });

/** Works the job until it's finished or this run's time is up. Saves progress after every page. */
export async function runJob(job: ImportJob, deps: RunDeps): Promise<RunResult> {
  const cfg: DataverseConfig = { envUrl: job.env_url, tenantId: job.tenant_id, clientId: '' };
  const { mapping: m, metas } = job;
  try {
    const existing = async () => (await deps.store.existingKeywords()).map((k) => k.keyword);

    if (job.phase === 'start') {
      const src = await fetchSource(cfg, m, noKeywordTables(metas), { deps: deps.dv });
      const plan = await buildPlan(src, m, noKeywordTables(metas), job.user_id, await existing(), job.read_at);
      const r = await applyPlan(deps.store, plan);
      const next = emailQuery(m, metas, job.since ?? undefined);
      Object.assign(job, { phase: 'emails', next_link: next, keyword_count: r.keywords, new_keywords: r.newKeywords, whitelist_count: r.whitelist });
      if (!next) return await finish(job, deps, 'done');
      await deps.save({ phase: 'emails', next_link: next, keyword_count: r.keywords, new_keywords: r.newKeywords, whitelist_count: r.whitelist });
    }

    // Keywords are small, so each run reads them once to turn keyword lookups into names.
    let keywords: Source['keywords'] | null = null;
    while (job.next_link) {
      if (deps.timeUp()) return 'continue';
      if (await deps.cancelled()) return await finish(job, deps, 'cancelled');
      if (!keywords) keywords = (await fetchSource(cfg, m, { email: null, keyword: metas.keyword, whitelist: null }, { deps: deps.dv })).keywords;
      const page = await dvGetPage(cfg, job.next_link, deps.dv, deps.pageSize ?? 250);
      const plan = await buildPlan({ emails: page.rows, keywords, whitelist: [] }, m, { ...metas, whitelist: null }, job.user_id, await existing(), job.read_at);
      const r = plan.emails.length ? await applyPlan(deps.store, { ...plan, keywords: plan.keywords.filter((k) => !k.dataverseId) }) : { emails: 0, skipped: 0 };
      job.read_count += page.rows.length;
      job.saved_count += r.emails;
      job.skipped_count += r.skipped;
      job.next_link = page.next ?? null;
      await deps.save({ next_link: job.next_link, read_count: job.read_count, saved_count: job.saved_count, skipped_count: job.skipped_count });
    }
    return await finish(job, deps, 'done');
  } catch (e) {
    job.error = errorText(e);
    return await finish(job, deps, 'failed');
  }
}

async function finish(job: ImportJob, deps: RunDeps, status: JobStatus): Promise<JobStatus> {
  job.status = status;
  await deps.save({
    status,
    error: job.error,
    finished_at: new Date().toISOString(),
    phase: job.phase,
    next_link: job.next_link,
    keyword_count: job.keyword_count,
    new_keywords: job.new_keywords,
    whitelist_count: job.whitelist_count,
  });
  return status;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** The notification's words for a finished job. */
export function jobMessage(job: Pick<ImportJob, 'status' | 'saved_count' | 'skipped_count' | 'keyword_count' | 'whitelist_count' | 'since' | 'error'>): { title: string; body: string } {
  if (job.status === 'failed') return { title: 'Junk import stopped', body: job.error ? `It stopped with an error: ${job.error}`.slice(0, 200) : 'It stopped with an error. Open Junk to see it.' };
  if (job.status === 'cancelled') return { title: 'Junk import cancelled', body: `${plural(job.saved_count, 'email')} ${job.saved_count === 1 ? 'was' : 'were'} saved before it stopped.` };
  const what = job.since ? `${plural(job.saved_count, 'new or changed email', 'new or changed emails')}` : plural(job.saved_count, 'email');
  return {
    title: job.since ? 'Junk sync finished' : 'Junk import finished',
    body:
      `Saved ${what} and ${plural(job.keyword_count, 'keyword')}` +
      (job.whitelist_count ? ` and ${plural(job.whitelist_count, 'whitelist entry', 'whitelist entries')}` : '') +
      '.' +
      (job.skipped_count ? ` ${plural(job.skipped_count, 'email was', 'emails were')} already saved by your flow.` : ''),
  };
}
