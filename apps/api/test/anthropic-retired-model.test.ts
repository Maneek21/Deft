// 164 P12: Anthropic retired claude-sonnet-4-20250514 on 15 June 2026; the
// Messages API answers 404 for it. Defaults must name the current Sonnet, and
// any stored or configured use of the retired id must call the current Sonnet
// instead, without rewriting what the workspace saved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getModelConfig, llm } from '../src/lib/llm.js';
import { resolveAnthropicModel, selectReasonProvider } from '../src/lib/org-ai-config.js';
import { createAgentMessage } from '../src/lib/agent-llm.js';
import { answerImageAttachmentQuestion } from '../src/lib/attachment-vision.js';
import { computeTurnCostUsd } from '../src/lib/model-pricing.js';

const RETIRED = 'claude-sonnet-4-20250514';
const CURRENT = 'claude-sonnet-5-5';

function anthropicReply() {
  return Response.json({
    id: 'msg_test', type: 'message', role: 'assistant', model: CURRENT,
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 1 },
  });
}

test('default Anthropic reason routes name the current Sonnet', async () => {
  assert.equal(getModelConfig('reason', { api_keys: { anthropic: 'org-key' } }).model, CURRENT);
  assert.equal(selectReasonProvider({ orgApiKeys: { anthropic: 'org-key' } }).model, CURRENT);
  assert.equal(selectReasonProvider({ envApiKeys: { anthropic: 'env-key' } }).model, CURRENT);
  assert.equal(selectReasonProvider({}).model, CURRENT);
  assert.equal(await resolveAnthropicModel(null, 'reason'), CURRENT);
  // OpenRouter's slug for the same model (its public model list, 5 Dec 2026); anthropic/claude-sonnet-4 is no longer listed.
  assert.equal(selectReasonProvider({ orgApiKeys: { openrouter: 'org-key' } }).model, 'anthropic/claude-sonnet-5.5');
  // Haiku 4.5 is still served; its defaults stay.
  assert.equal(getModelConfig('classify', { api_keys: { anthropic: 'org-key' } }).model, 'claude-haiku-4-5-20251001');
});

test('llm() calls the current Sonnet when a saved reason route names the retired id, and leaves the saved route alone', async (t) => {
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).model);
    return anthropicReply();
  });
  const orgConfig = {
    api_keys: { anthropic: 'org-key' },
    ai_models: { reason: { provider: 'anthropic', model: RETIRED } },
  };
  const result = await llm({ task: 'reason', messages: [{ role: 'user', content: 'hi' }], orgConfig });
  assert.deepEqual(sent, [CURRENT]);
  assert.equal(result.model, CURRENT);
  assert.equal(orgConfig.ai_models.reason.model, RETIRED);
});

test('Defty agent calls the current Sonnet when the resolved Anthropic model is the retired id', async (t) => {
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).model);
    return anthropicReply();
  });
  const resolved = { provider: 'anthropic' as const, model: RETIRED, apiKey: 'org-key' };
  await createAgentMessage({ resolved, system: 'Be brief.', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 256 });
  assert.deepEqual(sent, [CURRENT]);
  assert.equal(resolved.model, RETIRED);
});

test('image questions call the current Sonnet when the Anthropic reason model is the retired id', async () => {
  let sentModel = '';
  const result = await answerImageAttachmentQuestion({
    orgId: 'vision-test-org',
    bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
    mimeType: 'image/png',
    provider: { ready: true, provider: 'anthropic', model: RETIRED, apiKey: 'org-key' },
    fetchImpl: (async (_url, init) => {
      sentModel = JSON.parse(String(init?.body)).model;
      return Response.json({ content: [{ type: 'text', text: 'A logo.' }] });
    }) as typeof fetch,
  });
  assert.equal(sentModel, CURRENT);
  assert.equal(result.model, CURRENT);
});

test('only the retired Sonnet 4 ids are remapped; other Anthropic models are sent as named', async (t) => {
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).model);
    return anthropicReply();
  });
  for (const model of [RETIRED, 'claude-sonnet-4-0', 'claude-sonnet-4', 'claude-sonnet-4-5', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001', CURRENT]) {
    await llm({
      task: 'reason', messages: [{ role: 'user', content: 'hi' }],
      orgConfig: { api_keys: { anthropic: 'org-key' }, ai_models: { reason: { provider: 'anthropic', model } } },
    });
  }
  assert.deepEqual(sent, [CURRENT, CURRENT, CURRENT, 'claude-sonnet-4-5', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001', CURRENT]);
});

test('the current Sonnet has a price, so its turns are not costed as unknown', () => {
  // $2 per MTok in, $10 per MTok out (Anthropic pricing, read 5 Dec 2026).
  assert.equal(computeTurnCostUsd(`anthropic/${CURRENT}`, 1_000_000, 1_000_000), 12);
});
