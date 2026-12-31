/**
 * Regression unit tests for chat/spaces AG bugfix batch:
 * - M-15: POST /api/ai/transform prompt integrity ($& / {text}), target max length, and agentLimiter enforcement.
 *
 * Run:
 *   pnpm --filter @deft/api exec tsx --test test/ag-bugfix-chat-spaces.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';

async function buildApp(userId: string) {
  const mod = await import('../src/routes/ai-transform.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: userId, org_id: `org-${userId}` } as never);
    await next();
  });
  app.route('/api/ai', mod.aiTransformRoutes);
  return { app, mod };
}

test('M-15: ai-transform preserves $ replacement patterns and prevents {text} injection from target', async () => {
  const { app, mod } = await buildApp(`m15-prompt-${randomUUID()}`);
  const origLlm = mod._deps.llm;
  const origCfg = mod._deps.getOrgAIConfig;
  const origHas = mod._deps.hasAnyAIProvider;

  const capturedPrompts: string[] = [];
  mod._deps.llm = (async (opts: any) => {
    capturedPrompts.push(opts.messages?.[0]?.content ?? '');
    return { text: 'ok', usage: { input: 1, output: 1 }, model: 'stub' };
  }) as typeof mod._deps.llm;
  mod._deps.getOrgAIConfig = (async () => ({ api_keys: { anthropic: 'stub' } })) as typeof mod._deps.getOrgAIConfig;
  mod._deps.hasAnyAIProvider = async () => true;

  try {
    const dollarText = "Revenue was $& and profit was $' with $` and $$!";
    const res1 = await app.request('/api/ai/transform', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'summarize', text: dollarText }),
    });
    assert.equal(res1.status, 200);
    assert.ok(capturedPrompts[0]!.endsWith(dollarText), `expected verbatim dollar text, got: ${capturedPrompts[0]}`);
    assert.ok(!capturedPrompts[0]!.includes('{text}'), 'prompt must not leak {text}');

    const res2 = await app.request('/api/ai/transform', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'translate',
        target: 'Spanish ({text})',
        text: 'ACTUAL_SOURCE_TEXT',
      }),
    });
    assert.equal(res2.status, 200);
    assert.equal(
      capturedPrompts[1],
      'Translate the following text to Spanish ({text}). Return only the translation, no preamble:\n\nACTUAL_SOURCE_TEXT',
    );
  } finally {
    mod._deps.llm = origLlm;
    mod._deps.getOrgAIConfig = origCfg;
    mod._deps.hasAnyAIProvider = origHas;
  }
});

test('M-15: ai-transform rejects overly long target (>80 chars) with 400', async () => {
  const { app, mod } = await buildApp(`m15-target-${randomUUID()}`);
  const origHas = mod._deps.hasAnyAIProvider;
  mod._deps.hasAnyAIProvider = async () => true;
  try {
    const res = await app.request('/api/ai/transform', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'translate', target: 'Z'.repeat(81), text: 'Hi' }),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as { code: string };
    assert.equal(body.code, 'BAD_REQUEST');
  } finally {
    mod._deps.hasAnyAIProvider = origHas;
  }
});

test('M-15: ai-transform enforces agentLimiter rate limiting per user', async () => {
  const { app, mod } = await buildApp(`m15-rl-${randomUUID()}`);
  const origHas = mod._deps.hasAnyAIProvider;
  mod._deps.hasAnyAIProvider = async () => false;
  try {
    const first = await app.request('/api/ai/transform', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'summarize', text: 'hi' }),
    });
    assert.equal(first.status, 409);
    const rateHeader = first.headers.get('ratelimit-policy') ?? first.headers.get('ratelimit');
    assert.ok(rateHeader, 'expected draft-7 rate limit headers from agentLimiter');
    const limitMatch = rateHeader.match(/(\d+);w=60/);
    const limit = limitMatch ? Number(limitMatch[1]) : 300;

    let hit429 = false;
    let body429: { code?: string } = {};
    for (let i = 1; i <= limit + 2; i += 1) {
      const res = await app.request('/api/ai/transform', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'summarize', text: 'hi' }),
      });
      if (res.status === 429) {
        hit429 = true;
        body429 = await res.json() as { code?: string };
        break;
      }
    }
    assert.equal(hit429, true, `expected 429 after ${limit} requests`);
    assert.equal(body429.code, 'AGENT_RATE_LIMITED');
  } finally {
    mod._deps.hasAnyAIProvider = origHas;
  }
});
