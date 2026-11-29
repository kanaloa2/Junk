import { describe, expect, it } from 'vitest';
import { dvGetAll } from './api';

const c = { envUrl: 'https://org.crm.dynamics.com', clientId: 'x', tenantId: 'y' };
const base = 'https://org.crm.dynamics.com/api/data/v9.2/';

describe('dvGetAll', () => {
  it('follows paging links and reports the running count', async () => {
    const pages: Record<string, unknown> = {
      [`${base}emails`]: { value: [{ id: 1 }, { id: 2 }], '@odata.nextLink': `${base}emails?page=2` },
      [`${base}emails?page=2`]: { value: [{ id: 3 }] },
    };
    const fetcher = (async (url: string) => new Response(JSON.stringify(pages[url]), { status: 200 })) as unknown as typeof fetch;
    const seen: number[] = [];
    const rows = await dvGetAll(c, 'emails', { fetcher, token: 't' }, (n) => seen.push(n));
    expect(rows).toHaveLength(3);
    expect(seen).toEqual([2, 3]);
  });
});
