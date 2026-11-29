import { describe, expect, it } from 'vitest';
import { dateRange, setDate, toggleRange } from './savedFilters';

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
