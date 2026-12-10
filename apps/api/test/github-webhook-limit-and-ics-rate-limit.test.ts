import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Hono } from 'hono';

const ONE_MIB = 1024 * 1024;

function signBody(rawBody: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

function makeExactMergedPrJson(targetBytes: number): string {
  const prefix = '{"action":"closed","pull_request":{"merged":true},"pad":"';
  const suffix = '"}';
  const padLen = targetBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  assert.ok(padLen >= 0, 'targetBytes too small for JSON envelope');
  const raw = `${prefix}${'a'.repeat(padLen)}${suffix}`;
  assert.equal(Buffer.byteLength(raw), targetBytes);
  return raw;
}

function makeChunkedStream(totalBytes: number): { stream: ReadableStream<Uint8Array>; getBytesProduced: () => number } {
  const chunk = new Uint8Array(64 * 1024);
  chunk.fill(0x61);
  let produced = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced >= totalBytes) {
        controller.close();
        return;
      }
      const nextLen = Math.min(chunk.byteLength, totalBytes - produced);
      produced += nextLen;
      controller.enqueue(nextLen === chunk.byteLength ? chunk : chunk.subarray(0, nextLen));
    },
  }, { highWaterMark: 0 });
  return { stream, getBytesProduced: () => produced };
}

test('GitHub webhook route enforces 1MB body limit while preserving 503/401/400/200 behavior', async () => {
  const previousSecret = process.env.GITHUB_WEBHOOK_SECRET;
  const testSecret = 'github-webhook-size-limit-secret';
  try {
    const githubModule = await import('../src/routes/webhooks/github.js');
    assert.equal(githubModule.GITHUB_WEBHOOK_MAX_BODY_BYTES, ONE_MIB);

    const app = new Hono();
    app.route('/api/webhooks', githubModule.githubWebhookRoutes);

    // Unconfigured webhook returns 503 without reading the stream.
    delete process.env.GITHUB_WEBHOOK_SECRET;
    const unconfiguredStream = makeChunkedStream(3 * ONE_MIB);
    const unconfiguredRes = await app.fetch(new Request('http://api.test/api/webhooks/github', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request' },
      body: unconfiguredStream.stream,
      // @ts-expect-error Node fetch requires duplex for ReadableStream bodies
      duplex: 'half',
    }));
    assert.equal(unconfiguredRes.status, 503);
    assert.deepEqual(await unconfiguredRes.json(), {
      error: 'GitHub webhook is not configured',
      code: 'GITHUB_WEBHOOK_NOT_CONFIGURED',
    });
    assert.equal(unconfiguredStream.getBytesProduced(), 0);

    // Configured webhook accepts an exact 1MB signed delivery.
    process.env.GITHUB_WEBHOOK_SECRET = testSecret;
    const exactBody = makeExactMergedPrJson(ONE_MIB);
    const exactRes = await app.fetch(new Request('http://api.test/api/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signBody(exactBody, testSecret),
      },
      body: exactBody,
    }));
    assert.equal(exactRes.status, 200);
    assert.deepEqual(await exactRes.json(), { ok: true, skipped: 'unattributed' });

    // Oversized body with Content-Length returns 413 before signature verification.
    const tooLargeBody = makeExactMergedPrJson(ONE_MIB + 1);
    const tooLargeRes = await app.fetch(new Request('http://api.test/api/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(tooLargeBody)),
        'x-github-event': 'pull_request',
        'x-hub-signature-256': 'sha256=invalid',
      },
      body: tooLargeBody,
    }));
    assert.equal(tooLargeRes.status, 413);
    assert.deepEqual(await tooLargeRes.json(), {
      error: 'Webhook request body too large (max 1MB)',
      code: 'REQUEST_TOO_LARGE',
    });

    // Oversized chunked stream without Content-Length returns 413 and stops early.
    const totalStreamBytes = 5 * ONE_MIB;
    const chunked = makeChunkedStream(totalStreamBytes);
    const streamRes = await app.fetch(new Request('http://api.test/api/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
      },
      body: chunked.stream,
      // @ts-expect-error Node fetch requires duplex for ReadableStream bodies
      duplex: 'half',
    }));
    assert.equal(streamRes.status, 413);
    assert.deepEqual(await streamRes.json(), {
      error: 'Webhook request body too large (max 1MB)',
      code: 'REQUEST_TOO_LARGE',
    });
    assert.ok(chunked.getBytesProduced() < totalStreamBytes, `expected early abort, produced ${chunked.getBytesProduced()}`);

    // Within-limit invalid signature still returns 401.
    const badSigRes = await app.fetch(new Request('http://api.test/api/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': 'sha256=0000',
      },
      body: '{}',
    }));
    assert.equal(badSigRes.status, 401);

    // Within-limit signed invalid JSON still returns 400.
    const badJsonBody = '{not-json';
    const badJsonRes = await app.fetch(new Request('http://api.test/api/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signBody(badJsonBody, testSecret),
      },
      body: badJsonBody,
    }));
    assert.equal(badJsonRes.status, 400);
  } finally {
    if (previousSecret === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
    else process.env.GITHUB_WEBHOOK_SECRET = previousSecret;
  }
});

test('index.ts registers icsLimiter on /api/ics/* before icsPublicRoutes and enforces per-IP limits', async () => {
  const prevLimit = process.env.DEFT_ICS_RATE_LIMIT_PER_MINUTE;
  const prevTrusted = process.env.DEFT_INVITE_TRUSTED_PROXIES;
  try {
    process.env.DEFT_ICS_RATE_LIMIT_PER_MINUTE = '3';
    process.env.DEFT_INVITE_TRUSTED_PROXIES = '';

    const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
    const useIndex = source.indexOf("app.use('/api/ics/*', icsLimiter);");
    const publicRouteIndex = source.indexOf("app.route('/api/ics', icsPublicRoutes);");
    const authIndex = source.indexOf("app.use('/api/*', authMiddleware);");
    assert.ok(useIndex !== -1, 'index.ts must register app.use(\'/api/ics/*\', icsLimiter)');
    assert.ok(publicRouteIndex !== -1, 'index.ts must mount icsPublicRoutes');
    assert.ok(useIndex < publicRouteIndex, 'icsLimiter must run before icsPublicRoutes');
    assert.ok(publicRouteIndex < authIndex, 'public ICS routes must stay mounted before authMiddleware');

    const { icsLimiter } = await import(`../src/middleware/rate-limit.js?icsDirect=${Date.now()}`);
    assert.equal(typeof icsLimiter, 'function');

    const app = new Hono();
    app.use('/api/ics/*', icsLimiter);
    app.all('/api/ics/*', (c) => c.text('ok'));
    app.all('/api/ics', (c) => c.text('ok'));

    const send = (path: string, peer: string, headers: Record<string, string> = {}) =>
      app.fetch(new Request(`http://api.test${path}`, { headers }), {
        incoming: { socket: { remoteAddress: peer } },
      });

    // Each /api/ics/* path consumes exactly 1 request in the peer's bucket.
    const paths = ['/api/ics/feed/token-a', '/api/ics/feed/token-b', '/api/ics/subscriptions'];
    for (let i = 0; i < paths.length; i++) {
      const res = await send(paths[i], '198.51.100.10');
      assert.equal(res.status, 200, `peer A request ${i + 1}`);
      assert.match(res.headers.get('ratelimit') ?? '', new RegExp(`remaining=${3 - (i + 1)}(?:,|;|$)`));
    }

    // 4th request from peer A hits 429, even when rotating X-Forwarded-For / X-Real-IP without trusted proxies.
    const limited = await send('/api/ics/feed/token-c', '198.51.100.10', {
      'x-forwarded-for': '203.0.113.99',
      'x-real-ip': '203.0.113.99',
    });
    assert.equal(limited.status, 429);
    assert.deepEqual(await limited.json(), {
      error: 'Calendar feed rate limit hit. Retry shortly.',
      code: 'ICS_RATE_LIMITED',
    });

    // Root /api/ics path from the same peer also shares the bucket.
    const limitedRoot = await send('/api/ics', '198.51.100.10');
    assert.equal(limitedRoot.status, 429);

    // Independent peer IP keeps its own full budget.
    const otherPeer = await send('/api/ics/feed/token-a', '198.51.100.20');
    assert.equal(otherPeer.status, 200);
    assert.match(otherPeer.headers.get('ratelimit') ?? '', /remaining=2(?:,|;|$)/);

    // Trusted proxy mode isolates forwarded client IPs.
    process.env.DEFT_ICS_RATE_LIMIT_PER_MINUTE = '1';
    process.env.DEFT_INVITE_TRUSTED_PROXIES = '10.0.0.1';
    const { icsLimiter: trustedIcsLimiter } = await import(`../src/middleware/rate-limit.js?icsProxy=${Date.now()}`);
    const proxyApp = new Hono();
    proxyApp.use('/api/ics/*', trustedIcsLimiter);
    proxyApp.all('/api/ics/*', (c) => c.text('ok'));

    const proxySend = (clientIp: string) =>
      proxyApp.fetch(new Request('http://api.test/api/ics/feed/token-a', {
        headers: { 'x-forwarded-for': clientIp },
      }), { incoming: { socket: { remoteAddress: '10.0.0.1' } } });

    assert.equal((await proxySend('203.0.113.1')).status, 200);
    assert.equal((await proxySend('203.0.113.1')).status, 429);
    assert.equal((await proxySend('203.0.113.2')).status, 200);
  } finally {
    if (prevLimit === undefined) delete process.env.DEFT_ICS_RATE_LIMIT_PER_MINUTE;
    else process.env.DEFT_ICS_RATE_LIMIT_PER_MINUTE = prevLimit;
    if (prevTrusted === undefined) delete process.env.DEFT_INVITE_TRUSTED_PROXIES;
    else process.env.DEFT_INVITE_TRUSTED_PROXIES = prevTrusted;
  }
});
