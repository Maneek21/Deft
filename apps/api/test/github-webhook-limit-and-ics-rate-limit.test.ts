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

test('ICS feed limiter allows many valid feeds from one IP, caps per feed token, and rate-limits failed lookups per IP', async () => {
  const prevFailed = process.env.DEFT_ICS_FAILED_IP_RATE_LIMIT_PER_MINUTE;
  const prevToken = process.env.DEFT_ICS_TOKEN_RATE_LIMIT_PER_MINUTE;
  const prevTrusted = process.env.DEFT_INVITE_TRUSTED_PROXIES;
  try {
    process.env.DEFT_INVITE_TRUSTED_PROXIES = '';

    const indexSource = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
    const publicRouteIndex = indexSource.indexOf("app.route('/api/ics', icsPublicRoutes);");
    const authIndex = indexSource.indexOf("app.use('/api/*', authMiddleware);");
    assert.ok(publicRouteIndex !== -1, 'index.ts must mount icsPublicRoutes');
    assert.ok(publicRouteIndex < authIndex, 'public ICS routes must stay mounted before authMiddleware');
    assert.equal(indexSource.includes("app.use('/api/ics/*', icsLimiter);"), false, 'index.ts must not apply a blanket per-IP limit to valid ICS feeds');

    const { createIcsFeedRateLimiter } = await import('../src/middleware/rate-limit.js');
    assert.equal(typeof createIcsFeedRateLimiter, 'function');

    let nowMs = 1_700_000_000_000;
    const limiter = createIcsFeedRateLimiter({
      failedIpLimit: 3,
      tokenLimit: 2,
      now: () => nowMs,
    });

    const validTokens = new Set(Array.from({ length: 16 }, (_, idx) => `valid-feed-token-${String(idx + 1).padStart(2, '0')}`));
    let handlerCalls = 0;
    let expensiveReads = 0;

    const app = new Hono();
    app.use('/api/ics/feed/*', limiter.middleware);
    app.get('/api/ics/feed/:token', (c) => {
      handlerCalls += 1;
      const token = c.req.param('token');
      if (!validTokens.has(token)) {
        return c.text('Not found', 404);
      }
      const limited = limiter.consumeValidToken(c, token);
      if (limited) return limited;
      expensiveReads += 1;
      return c.text(`BEGIN:VCALENDAR\r\nX-TOKEN:${token}\r\nEND:VCALENDAR`, 200);
    });

    const send = (token: string, peer: string, headers: Record<string, string> = {}) =>
      app.fetch(new Request(`http://api.test/api/ics/feed/${token}`, { headers }), {
        incoming: { socket: { remoteAddress: peer } },
      });

    // 1. One shared calendar-fetcher IP fetches 15 different valid feeds twice each (30 fetches >> failedIpLimit 3) without any 429.
    const sharedFetcherIp = '209.85.220.41';
    for (let round = 0; round < 2; round++) {
      for (let i = 1; i <= 15; i++) {
        const token = `valid-feed-token-${String(i).padStart(2, '0')}`;
        const res = await send(token, sharedFetcherIp);
        assert.equal(res.status, 200, `shared IP round ${round + 1} feed ${i} must succeed`);
      }
    }
    assert.equal(expensiveReads, 30);

    // 2. A 3rd fetch for valid-feed-token-01 hits the per-token cap (429) without running the expensive read,
    //    even from a different IP, and does NOT block other valid feeds from the shared IP.
    const tokenLimitedSameIp = await send('valid-feed-token-01', sharedFetcherIp);
    assert.equal(tokenLimitedSameIp.status, 429);
    assert.deepEqual(await tokenLimitedSameIp.json(), {
      error: 'Calendar feed rate limit hit. Retry shortly.',
      code: 'ICS_RATE_LIMITED',
    });
    assert.ok(Number(tokenLimitedSameIp.headers.get('retry-after')) >= 1);

    const tokenLimitedOtherIp = await send('valid-feed-token-01', '198.51.100.77');
    assert.equal(tokenLimitedOtherIp.status, 429);
    assert.equal(expensiveReads, 30);

    const otherValidFromSharedIp = await send('valid-feed-token-16', sharedFetcherIp);
    assert.equal(otherValidFromSharedIp.status, 200);
    assert.equal(expensiveReads, 31);

    // 3. A stream of bad tokens (404) from one IP hits 429 after failedIpLimit,
    //    blocks before the handler runs, and ignores spoofed forwarded headers without trusted proxies.
    const noisyPeer = '198.51.100.10';
    for (let i = 1; i <= 3; i++) {
      const badRes = await send(`missing-token-${i}-000000`, noisyPeer);
      assert.equal(badRes.status, 404, `bad token ${i} should return 404`);
    }
    const callsBeforeBlock = handlerCalls;
    const blockedBad = await send('missing-token-4-000000', noisyPeer, {
      'x-forwarded-for': '203.0.113.99',
      'x-real-ip': '203.0.113.99',
    });
    assert.equal(blockedBad.status, 429);
    assert.deepEqual(await blockedBad.json(), {
      error: 'Calendar feed rate limit hit. Retry shortly.',
      code: 'ICS_RATE_LIMITED',
    });
    assert.equal(handlerCalls, callsBeforeBlock, 'blocked IP must be rejected before reaching the handler');

    // Once an IP is blocked by failed lookups, even a valid token from that IP is rejected before DB lookup.
    const blockedValid = await send('valid-feed-token-16', noisyPeer);
    assert.equal(blockedValid.status, 429);
    assert.equal(handlerCalls, callsBeforeBlock);

    // A different IP is unaffected.
    const cleanPeer = await send('valid-feed-token-16', '198.51.100.20');
    assert.equal(cleanPeer.status, 200);

    // 4. Advancing the clock past the 60s window resets both per-IP failure and per-token buckets.
    nowMs += 60_000;
    assert.equal((await send('valid-feed-token-01', sharedFetcherIp)).status, 200);
    assert.equal((await send('valid-feed-token-16', noisyPeer)).status, 200);

    // 5. Trusted proxy mode isolates forwarded client IPs behind a configured proxy.
    process.env.DEFT_INVITE_TRUSTED_PROXIES = '10.0.0.1';
    const proxyLimiter = createIcsFeedRateLimiter({ failedIpLimit: 1, tokenLimit: 5, now: () => nowMs });
    const proxyApp = new Hono();
    proxyApp.use('/api/ics/feed/*', proxyLimiter.middleware);
    proxyApp.get('/api/ics/feed/:token', (c) => c.text('Not found', 404));

    const proxySend = (clientIp: string) =>
      proxyApp.fetch(new Request('http://api.test/api/ics/feed/bad-token-00000000', {
        headers: { 'x-forwarded-for': clientIp },
      }), { incoming: { socket: { remoteAddress: '10.0.0.1' } } });

    assert.equal((await proxySend('203.0.113.1')).status, 404);
    assert.equal((await proxySend('203.0.113.1')).status, 429);
    assert.equal((await proxySend('203.0.113.2')).status, 404);

    // 6. Real createIcsPublicRoutes enforces the failed-lookup limiter on /feed/:token.
    process.env.DEFT_INVITE_TRUSTED_PROXIES = '';
    const { createIcsPublicRoutes } = await import('../src/routes/ics.js');
    assert.equal(typeof createIcsPublicRoutes, 'function');
    const realRoutesApp = new Hono();
    realRoutesApp.route('/api/ics', createIcsPublicRoutes(createIcsFeedRateLimiter({ failedIpLimit: 2, tokenLimit: 2, now: () => nowMs })));
    const sendShort = (peer: string) =>
      realRoutesApp.fetch(new Request('http://api.test/api/ics/feed/short'), {
        incoming: { socket: { remoteAddress: peer } },
      });
    assert.equal((await sendShort('198.51.100.55')).status, 404);
    assert.equal((await sendShort('198.51.100.55')).status, 404);
    assert.equal((await sendShort('198.51.100.55')).status, 429);
  } finally {
    if (prevFailed === undefined) delete process.env.DEFT_ICS_FAILED_IP_RATE_LIMIT_PER_MINUTE;
    else process.env.DEFT_ICS_FAILED_IP_RATE_LIMIT_PER_MINUTE = prevFailed;
    if (prevToken === undefined) delete process.env.DEFT_ICS_TOKEN_RATE_LIMIT_PER_MINUTE;
    else process.env.DEFT_ICS_TOKEN_RATE_LIMIT_PER_MINUTE = prevToken;
    if (prevTrusted === undefined) delete process.env.DEFT_INVITE_TRUSTED_PROXIES;
    else process.env.DEFT_INVITE_TRUSTED_PROXIES = prevTrusted;
  }
});
