import { shiftDays, ymd } from './format';

/** The email list's filters that are kept between visits (search text isn't). */
export const SAVED_KEYS = ['account', 'kw', 'status', 'from', 'to', 'range'] as const;
const KEY = 'junk.emailFilters';

/** Time period chips. A chip keeps its meaning, so "7 days" next week still means the last 7 days. */
export const RANGES: { id: string; label: string; dates: (today?: Date) => [string, string] }[] = [
  { id: 'today', label: 'Today', dates: (t = new Date()) => [ymd(t), ymd(t)] },
  { id: '7d', label: '7 days', dates: (t = new Date()) => [shiftDays(-6, t), ymd(t)] },
  { id: '30d', label: '30 days', dates: (t = new Date()) => [shiftDays(-29, t), ymd(t)] },
  { id: 'year', label: 'This year', dates: (t = new Date()) => [`${ymd(t).slice(0, 4)}-01-01`, ymd(t)] },
];

/** The from and to dates the filters mean: a chip's dates when one is on, otherwise the typed dates. */
export function dateRange(params: URLSearchParams, today = new Date()): { range: string; from: string; to: string } {
  const range = RANGES.find((r) => r.id === params.get('range'));
  if (range) {
    const [from, to] = range.dates(today);
    return { range: range.id, from, to };
  }
  return { range: '', from: params.get('from') ?? '', to: params.get('to') ?? '' };
}

/** Tapping a chip turns it on, or off when it's already on. */
export function toggleRange(params: URLSearchParams, id: string): URLSearchParams {
  const p = new URLSearchParams(params);
  const wasOn = p.get('range') === id;
  p.delete('from');
  p.delete('to');
  if (wasOn) p.delete('range');
  else p.set('range', id);
  return p;
}

/** Typing a date turns the chip off and keeps the other end of its range. */
export function setDate(params: URLSearchParams, end: 'from' | 'to', value: string, today = new Date()): URLSearchParams {
  const current = dateRange(params, today);
  const p = new URLSearchParams(params);
  p.delete('range');
  const next = { from: current.from, to: current.to, [end]: value };
  for (const k of ['from', 'to'] as const) {
    if (next[k]) p.set(k, next[k]);
    else p.delete(k);
  }
  return p;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadSavedFilters(): URLSearchParams {
  const out = new URLSearchParams();
  try {
    const saved = JSON.parse(storage()?.getItem(KEY) ?? '{}') as Record<string, unknown>;
    for (const k of SAVED_KEYS) if (typeof saved[k] === 'string' && saved[k]) out.set(k, saved[k] as string);
  } catch {
    /* nothing saved, or it can't be read */
  }
  return out;
}

export function saveFilters(params: URLSearchParams): void {
  const out: Record<string, string> = {};
  for (const k of SAVED_KEYS) {
    const v = params.get(k);
    if (v) out[k] = v;
  }
  try {
    storage()?.setItem(KEY, JSON.stringify(out));
  } catch {
    /* storage is full or blocked */
  }
}

/** Whether the address already carries any filter, so a saved set shouldn't replace it. */
export function hasFilters(params: URLSearchParams): boolean {
  return SAVED_KEYS.some((k) => params.has(k));
}

/**
 * The list exactly as it was last shown: its whole address (search text included), how far down it
 * was scrolled and how many rows were loaded. Kept for this visit only, so going back from an email,
 * or tapping the Emails tab, returns to the same spot.
 */
export interface ListView {
  search: string;
  scrollY: number;
  rows: number;
}
const VIEW_KEY = 'junk.emailListView';

function sessionStore(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function loadListView(): ListView | null {
  try {
    const v = JSON.parse(sessionStore()?.getItem(VIEW_KEY) ?? 'null') as Partial<ListView> | null;
    if (!v || typeof v.search !== 'string') return null;
    return { search: v.search, scrollY: Number(v.scrollY) || 0, rows: Number(v.rows) || 0 };
  } catch {
    return null;
  }
}

export function saveListView(view: ListView): void {
  try {
    sessionStore()?.setItem(VIEW_KEY, JSON.stringify(view));
  } catch {
    /* storage is full or blocked */
  }
}

/** Whether the address says anything about what the list shows, search text included. */
export function hasListParams(params: URLSearchParams): boolean {
  return hasFilters(params) || params.has('q');
}

/** The search string to open the list with when its address says nothing: this visit's list, else the saved filters. */
export function restoredSearch(): string {
  const view = loadListView();
  if (view) return view.search;
  return loadSavedFilters().toString();
}

/** Where "back to the list" goes: the list as it was last shown. */
export function listPath(): string {
  const search = loadListView()?.search ?? '';
  return search ? `/?${search}` : '/';
}
