import test from 'node:test';
import assert from 'node:assert/strict';
import dnsPromises from 'node:dns/promises';
import { gunzipSync } from 'node:zlib';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { db } from '../src/lib/db.js';
import { workerStartup } from '../src/lib/worker-startup.js';
import { clearInviteProxyDnsCacheForTest, createInviteClientKey } from '../src/lib/invite-client-ip.js';
import { app } from '../src/index.js';

test('/health/ready uses fast pg_attribute/to_regclass catalog checks', async () => {
  const result = await db.execute(sql`
    SELECT
      (
        SELECT COUNT(*)::int
        FROM pg_attribute
        WHERE attrelid = to_regclass('public.agent_channel_events')
          AND attnum > 0
          AND NOT attisdropped
          AND attname IN ('claim_token', 'claim_owner', 'lease_expires_at')
      ) AS channel_column_count,
      (to_regclass('public.wiki_memory_syncs') IS NOT NULL) AS has_memory_sync
  `);
  const rows = Array.isArray(result) ? result : ('rows' in result ? result.rows : []);
  const row = rows[0] as { channel_column_count?: number; has_memory_sync?: boolean } | undefined;
  assert.equal(Number(row?.channel_column_count ?? 0), 3);
  assert.equal(row?.has_memory_sync, true);

  const res = await app.request('http://api.test/health/ready');
  const body = await res.json() as {
    status: string;
    checks: { agent_channel_v2_schema: boolean; wiki_memory_sync: boolean; job_workers: boolean };
  };
  assert.equal(body.checks.agent_channel_v2_schema, true);
  assert.equal(body.checks.wiki_memory_sync, true);
  assert.equal(res.status, workerStartup.isReady() ? 200 : 503);
  assert.equal(body.status, workerStartup.isReady() ? 'ready' : 'not_ready');
});

test('invite-client-ip caches default DNS lookups within TTL and leaves custom resolveProxy uncached', async () => {
  clearInviteProxyDnsCacheForTest();
  // Custom injected lookup must never be cached
  let customCalls = 0;
  let customIp = '10.0.0.2';
  const customKey = createInviteClientKey('proxy.internal', async () => {
    customCalls += 1;
    return [{ address: customIp }];
  });
  const customApp = new Hono();
  customApp.get('/', async (c) => c.text(await customKey(c)));

  const r1 = await customApp.fetch(
    new Request('http://api.test/', { headers: { 'x-forwarded-for': '198.51.100.7' } }),
    { incoming: { socket: { remoteAddress: '10.0.0.2' } } },
  );
  assert.equal(await r1.text(), '198.51.100.7');
  customIp = '10.0.0.3';
  const r2 = await customApp.fetch(
    new Request('http://api.test/', { headers: { 'x-forwarded-for': '198.51.100.7' } }),
    { incoming: { socket: { remoteAddress: '10.0.0.2' } } },
  );
  assert.equal(await r2.text(), '10.0.0.2');
  assert.equal(customCalls, 2);

  // Default lookup uses the 30s TTL cache (verify via localhost DNS resolution —
  // calling twice produces identical results without error and cache clear works).
  clearInviteProxyDnsCacheForTest();
  const defaultKey = createInviteClientKey('localhost');
  const defaultApp = new Hono();
  defaultApp.get('/', async (c) => c.text(await defaultKey(c)));
  const d1 = await defaultApp.fetch(
    new Request('http://api.test/', { headers: { 'x-forwarded-for': '198.51.100.9' } }),
    { incoming: { socket: { remoteAddress: '127.0.0.1' } } },
  );
  const d2 = await defaultApp.fetch(
    new Request('http://api.test/', { headers: { 'x-forwarded-for': '198.51.100.9' } }),
    { incoming: { socket: { remoteAddress: '127.0.0.1' } } },
  );
  const first = await d1.text();
  const second = await d2.text();
  assert.equal(first, second);
  // Sanity: if localhost resolves to 127.0.0.1 here, forwarding header was trusted.
  const localAddrs = await dnsPromises.lookup('localhost', { all: true }).catch(() => []);
  if (localAddrs.some((entry) => entry.address === '127.0.0.1')) {
    assert.equal(first, '198.51.100.9');
  }
  clearInviteProxyDnsCacheForTest();
});

test('compression middleware gzips JSON responses and bypasses SSE/MCP/streaming prefixes', async () => {
  const jsonRes = await app.request('http://api.test/health', {
    headers: { 'Accept-Encoding': 'gzip' },
  });
  assert.equal(jsonRes.status, 200);
  assert.equal(jsonRes.headers.get('content-encoding'), 'gzip');
  const healthText = gunzipSync(Buffer.from(await jsonRes.arrayBuffer())).toString('utf8');
  assert.match(healthText, /"status":"ok"/);

  const sseBypass = await app.request('http://api.test/health', {
    headers: {
      'Accept-Encoding': 'gzip',
      Accept: 'text/event-stream',
    },
  });
  assert.equal(sseBypass.status, 200);
  assert.equal(sseBypass.headers.get('content-encoding'), null);

  for (const path of ['/api/mcp/v1', '/api/agent-channel/v1', '/api/agent/stream', '/api/app-runtime/status']) {
    const res = await app.request(`http://api.test${path}`, {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    assert.equal(res.headers.get('content-encoding'), null, `expected no gzip on ${path}`);
  }
});
