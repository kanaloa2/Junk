import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dateRange, hasListParams, listPath, loadListView, restoredSearch, saveFilters, saveListView, setDate, toggleRange } from './savedFilters';

const today = new Date(2026, 10, 29, 10, 0);
const p = (s: string) => new URLSearchParams(s);

describe('time period chips', () => {
  it('turns a chip on, and off again on a second tap', () => {
    const on = toggleRange(p('status=all'), '7d');
    expect(dateRange(on, today)).toEqual({ range: '7d', from: '2026-11-23', to: '2026-11-29' });
    const off = toggleRange(on, '7d');
    expect(off.toString()).toBe('status=all');
    expect(dateRange(off, today)).toEqual({ range: '', from: '', to: '' });
  });

  it('switches from one chip to another', () => {
    expect(toggleRange(toggleRange(p(''), 'today'), '30d').get('range')).toBe('30d');
  });

  it('keeps meaning the same period on a later day', () => {
    const later = new Date(2026, 11, 3, 9, 0);
    expect(dateRange(p('range=7d'), later)).toEqual({ range: '7d', from: '2026-11-27', to: '2026-12-03' });
  });

  it('turns the chip off when a date is typed, keeping the other end', () => {
    const next = setDate(p('range=30d'), 'from', '2026-11-15', today);
    expect(next.get('range')).toBeNull();
    expect(dateRange(next, today)).toEqual({ range: '', from: '2026-11-15', to: '2026-11-29' });
  });

  it('clears a typed date', () => {
    expect(setDate(p('from=2026-11-01&to=2026-11-10'), 'to', '', today).toString()).toBe('from=2026-11-01');
  });
});

describe('list view', () => {
  const store = new Map<string, string>();
  const fake = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: () => null,
    length: 0,
  } as unknown as Storage;
  beforeEach(() => {
    store.clear();
    vi.stubGlobal('sessionStorage', fake);
    vi.stubGlobal('localStorage', fake);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the whole list address, search text included', () => {
    saveListView({ search: 'q=invoice&account=a%40b.com&range=7d', scrollY: 840, rows: 100 });
    expect(loadListView()).toEqual({ search: 'q=invoice&account=a%40b.com&range=7d', scrollY: 840, rows: 100 });
    expect(listPath()).toBe('/?q=invoice&account=a%40b.com&range=7d');
    expect(restoredSearch()).toBe('q=invoice&account=a%40b.com&range=7d');
  });

  it('falls back to the saved filters on a new visit', () => {
    saveFilters(new URLSearchParams('status=all&kw=k1&q=ignored'));
    sessionStorage.removeItem('junk.emailListView');
    expect(loadListView()).toBeNull();
    expect(restoredSearch()).toBe('kw=k1&status=all');
    expect(listPath()).toBe('/');
  });

  it('a cleared list stays cleared', () => {
    saveFilters(new URLSearchParams('status=all'));
    saveListView({ search: '', scrollY: 0, rows: 0 });
    expect(restoredSearch()).toBe('');
  });

  it('counts search text as part of the address', () => {
    expect(hasListParams(new URLSearchParams('q=hi'))).toBe(true);
    expect(hasListParams(new URLSearchParams('kw=1'))).toBe(true);
    expect(hasListParams(new URLSearchParams(''))).toBe(false);
  });
});
