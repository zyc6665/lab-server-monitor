import { describe, it, expect } from 'vitest';
import { startServer } from '../src/server';

describe('health', () => {
  it('GET /api/system/health -> 200 {status:ok}', async () => {
    const s = await startServer({ port: 0 });
    expect(s.host).toBe('127.0.0.1');
    try {
      const r = await fetch(s.url + '/healthz');
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ status: 'ok' });

      const detailed = await fetch(s.url + '/api/system/health');
      expect(detailed.status).toBe(200);
      expect(await detailed.json()).toMatchObject({ status: 'ok' });
    } finally {
      await s.close();
    }
  });
});
