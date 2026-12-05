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
import { privateDeftyModelTurn } from '../src/lib/app-private-defty-turn.js';
import { equalPrivateDeftyDestination, privateDeftyDestination } from '../src/lib/app-private-defty-model.js';
import { parseEnvironmentAppRunKeyrings } from '../src/lib/app-run-keyrings.js';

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

test('only the retired Sonnet 4 and 4.5 ids are remapped; other Anthropic models are sent as named', async (t) => {
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).model);
    return anthropicReply();
  });
  for (const model of [RETIRED, 'claude-sonnet-4-0', 'claude-sonnet-4', 'claude-sonnet-4-5', 'claude-sonnet-4-5-20250929', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001', 'claude-opus-4-8', CURRENT]) {
    await llm({
      task: 'reason', messages: [{ role: 'user', content: 'hi' }],
      orgConfig: { api_keys: { anthropic: 'org-key' }, ai_models: { reason: { provider: 'anthropic', model } } },
    });
  }
  // Sonnet 4.5 retired on 30 Nov 2026 and is remapped too.
  assert.deepEqual(sent, [CURRENT, CURRENT, CURRENT, CURRENT, CURRENT, 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001', 'claude-opus-4-8', CURRENT]);
});

test('the current Sonnet has a price, so its turns are not costed as unknown', () => {
  // $2 per MTok in, $10 per MTok out (Anthropic pricing, read 5 Dec 2026).
  assert.equal(computeTurnCostUsd(`anthropic/${CURRENT}`, 1_000_000, 1_000_000), 12);
});

// Sonnet 5.5 thinks unless told not to, and thinking shares max_tokens with the
// answer. `thinking: {type: 'between_tools'}` (accepted by Sonnet 5.5 only)
// keeps Sonnet 4's no-thinking behaviour.
const BETWEEN_TOOLS = { type: 'between_tools' };
const THINKING_FIRST = [
  { type: 'thinking', thinking: '', signature: 'sig-1' },
  { type: 'text', text: 'Hello ' },
  { type: 'text', text: 'there' },
];

function captureAnthropic(t: any, content: unknown[] = [{ type: 'text', text: 'ok' }]) {
  const bodies: Array<Record<string, any>> = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({
      id: 'msg_test', type: 'message', role: 'assistant', model: CURRENT, content,
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 },
    });
  });
  return bodies;
}

test('llm() turns thinking off with between_tools exactly when it sends claude-sonnet-5-5', async (t) => {
  const bodies = captureAnthropic(t);
  await llm({ task: 'reason', messages: [{ role: 'user', content: 'hi' }], orgConfig: { api_keys: { anthropic: 'org-key' } } });
  const models = [RETIRED, 'claude-sonnet-4-5', CURRENT, 'claude-haiku-4-5-20251001', 'claude-sonnet-4-6', 'claude-opus-4-8'];
  for (const model of models) {
    await llm({
      task: 'reason', messages: [{ role: 'user', content: 'hi' }],
      orgConfig: { api_keys: { anthropic: 'org-key' }, ai_models: { reason: { provider: 'anthropic', model } } },
    });
  }
  await llm({ task: 'classify', messages: [{ role: 'user', content: 'hi' }], orgConfig: { api_keys: { anthropic: 'org-key' } } });
  assert.deepEqual(bodies.map((b) => [b.model, b.thinking ?? null]), [
    [CURRENT, BETWEEN_TOOLS],
    [CURRENT, BETWEEN_TOOLS],
    [CURRENT, BETWEEN_TOOLS],
    [CURRENT, BETWEEN_TOOLS],
    ['claude-haiku-4-5-20251001', null],
    ['claude-sonnet-4-6', null],
    ['claude-opus-4-8', null],
    ['claude-haiku-4-5-20251001', null],
  ]);
});

test('Defty agent and image questions send between_tools only for claude-sonnet-5-5', async (t) => {
  const bodies = captureAnthropic(t, [{ type: 'text', text: 'A logo.' }]);
  for (const model of [RETIRED, 'claude-haiku-4-5-20251001']) {
    await createAgentMessage({ resolved: { provider: 'anthropic', model, apiKey: 'org-key' }, system: 'Be brief.', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 256 });
    await answerImageAttachmentQuestion({
      orgId: 'vision-test-org', bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png',
      provider: { ready: true, provider: 'anthropic', model, apiKey: 'org-key' },
      fetchImpl: globalThis.fetch,
    });
  }
  assert.deepEqual(bodies.map((b) => [b.model, b.thinking ?? null]), [
    [CURRENT, BETWEEN_TOOLS], [CURRENT, BETWEEN_TOOLS],
    ['claude-haiku-4-5-20251001', null], ['claude-haiku-4-5-20251001', null],
  ]);
});

test('OpenRouter calls map the retired anthropic/claude-sonnet-4 slug and never send between_tools', async (t) => {
  const sent: Array<[string, string, unknown]> = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push([String(url), body.model, body.thinking ?? null]);
    return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  });
  const saved = { provider: 'openrouter', model: 'anthropic/claude-sonnet-4' };
  for (const model of ['anthropic/claude-sonnet-4', 'anthropic/claude-sonnet-4.5', 'anthropic/claude-sonnet-5.5']) {
    await llm({ task: 'reason', messages: [{ role: 'user', content: 'hi' }], orgConfig: { api_keys: { openrouter: 'or-key' }, ai_models: { reason: { ...saved, model } } } });
  }
  await createAgentMessage({ resolved: { provider: 'openrouter', model: 'anthropic/claude-sonnet-4', apiKey: 'or-key', baseUrl: 'https://openrouter.ai/api/v1' }, system: 'Be brief.', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 256 });
  await answerImageAttachmentQuestion({
    orgId: 'vision-test-org', bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png',
    provider: { ready: true, provider: 'openrouter', model: 'anthropic/claude-sonnet-4', apiKey: 'or-key', baseUrl: 'https://openrouter.ai/api/v1' },
    fetchImpl: globalThis.fetch,
  });
  // An OpenAI model of the same shape is not touched.
  await llm({ task: 'reason', messages: [{ role: 'user', content: 'hi' }], orgConfig: { api_keys: { openai: 'oa-key' }, ai_models: { reason: { provider: 'openai', model: 'anthropic/claude-sonnet-4' } } } });
  assert.deepEqual(sent.map(([, model, thinking]) => [model, thinking]), [
    ['anthropic/claude-sonnet-5.5', null],
    ['anthropic/claude-sonnet-4.5', null],
    ['anthropic/claude-sonnet-5.5', null],
    ['anthropic/claude-sonnet-5.5', null],
    ['anthropic/claude-sonnet-5.5', null],
    ['anthropic/claude-sonnet-4', null],
  ]);
  assert.equal(saved.model, 'anthropic/claude-sonnet-4');
});

test('a response that starts with a thinking block still yields its text', async (t) => {
  captureAnthropic(t, THINKING_FIRST);
  const routed = await llm({ task: 'reason', messages: [{ role: 'user', content: 'hi' }], orgConfig: { api_keys: { anthropic: 'org-key' } } });
  assert.equal(routed.text, 'Hello there');

  const agent = await createAgentMessage({ resolved: { provider: 'anthropic', model: CURRENT, apiKey: 'org-key' }, system: 'Be brief.', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 256 });
  assert.deepEqual(agent.content, THINKING_FIRST, 'the agent path returns every block, thinking included, unchanged');

  const vision = await answerImageAttachmentQuestion({
    orgId: 'vision-test-org', bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png',
    provider: { ready: true, provider: 'anthropic', model: CURRENT, apiKey: 'org-key' }, fetchImpl: globalThis.fetch,
  });
  assert.equal(vision.answer, 'Hello there');

  const privateAnswer = await privateDeftyModelTurn({
    resolved: { provider: 'anthropic', model: CURRENT, apiKey: 'org-key' },
    selected: { subject: 'selected-context' }, history: [], prompt: 'Summarize this record',
  });
  assert.equal(privateAnswer, 'Hello there');
});

test('the agent loop sends an assistant reply back unchanged, thinking blocks included', async () => {
  const runner = await import('../src/lib/agent-runner.js') as Record<string, unknown>;
  const next = runner.toolLoopContinuation as undefined | ((...args: unknown[]) => unknown);
  assert.equal(typeof next, 'function', 'agent-runner exports the tool-loop continuation it uses');
  const reply = [
    { type: 'thinking', thinking: '', signature: 'sig-1' },
    { type: 'text', text: 'Looking that up.' },
    { type: 'tool_use', id: 'tu-1', name: 'search_tasks', input: { query: 'launch' } },
  ];
  const results = [{ type: 'tool_result', tool_use_id: 'tu-1', content: '[]' }];
  const before = [{ role: 'user', content: 'Find the launch tasks' }];
  const messages = next!(before, reply, results) as Array<{ role: string; content: unknown }>;
  assert.deepEqual(messages, [...before, { role: 'assistant', content: reply }, { role: 'user', content: results }]);
  assert.equal((messages[1]!.content as unknown[])[0], reply[0], 'the same thinking block object, not a copy or a rewrite');
});

test('createAgentMessage reports the model it called, after the remap', async (t) => {
  captureAnthropic(t);
  const reply = (provider: 'anthropic' | 'openrouter', model: string) => createAgentMessage({
    resolved: { provider, model, apiKey: 'org-key' }, system: 'Be brief.', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 256,
  });
  assert.equal((await reply('anthropic', RETIRED)).model, CURRENT);
  assert.equal((await reply('anthropic', 'claude-haiku-4-5-20251001')).model, 'claude-haiku-4-5-20251001');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  assert.equal((await reply('openrouter', 'anthropic/claude-sonnet-4')).model, 'anthropic/claude-sonnet-5.5');
});

// A private Defty grant binds the model the request will reach. A grant
// recorded while the route named a retired id must not cover its successor.
test('a private grant recorded for a retired id no longer matches once the call goes to the successor', async (t) => {
  const keys = parseEnvironmentAppRunKeyrings(JSON.stringify({
    schema_version: 'deft.app_run_keyring.v1',
    run_encryption: { current: 'e1', keys: { e1: Buffer.alloc(32, 1).toString('base64') } },
    receipt_signing: { current: 's1', keys: { s1: Buffer.alloc(32, 2).toString('base64') } },
    fingerprint: { current: 'f1', keys: { f1: Buffer.alloc(32, 3).toString('base64') } },
  }));
  t.after(() => keys.destroy());
  for (const [provider, retired, successor] of [
    ['anthropic', RETIRED, CURRENT],
    ['anthropic', 'claude-sonnet-4-5-20250929', CURRENT],
    ['openrouter', 'anthropic/claude-sonnet-4', 'anthropic/claude-sonnet-5.5'],
  ] as const) {
    const savedRoute = { provider, model: retired, apiKey: 'org-key' };
    const now = privateDeftyDestination(keys, savedRoute);
    assert.equal(now.model, successor, `${retired}: the destination names the model the call reaches`);
    // What a grant approved before this change recorded: the retired id itself.
    const recordedForRetired = { ...now, model: retired };
    assert.equal(equalPrivateDeftyDestination(recordedForRetired, now), false, `${retired}: an old grant needs a fresh approval`);
    const recordedForSuccessor = privateDeftyDestination(keys, { provider, model: successor, apiKey: 'org-key' });
    assert.equal(equalPrivateDeftyDestination(recordedForSuccessor, now), true, `${retired}: a grant for ${successor} matches`);
    assert.equal(savedRoute.model, retired, 'saved settings are not changed');
  }
  const haiku = privateDeftyDestination(keys, { provider: 'anthropic', model: 'claude-haiku-4-5-20251001', apiKey: 'org-key' });
  assert.equal(haiku.model, 'claude-haiku-4-5-20251001');
});
