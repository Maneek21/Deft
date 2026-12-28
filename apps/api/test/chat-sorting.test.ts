import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DEFAULT_DEFTY_OPENAI_MODEL as main, DEFAULT_SMALL_OPENAI_MODEL as sorting } from '@deft/shared';
import { _deps, classifyMessage, classifyMessageLocally } from '../src/lib/classifier.js';
import { db } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { llm } from '../src/lib/llm.js';
import { getOrgAIConfigMasked, setOrgAPIKey, type OrgAIConfigRuntime } from '../src/lib/org-ai-config.js';

const content = 'Is the draft ready?';
const config = { api_keys: { openai: 'fake' } };

function setup(t: TestContext, replies: (number | string)[] = [], cfg: OrgAIConfigRuntime = config) {
  const calls: { url: string; body: any }[] = [];
  t.mock.method(_deps, 'hasAnyAIProvider', async () => true);
  t.mock.method(_deps, 'getOrgAIConfig', async () => cfg);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    const reply = replies.shift();
    if (reply === 'timeout') throw new DOMException('Timeout', 'TimeoutError');
    if (typeof reply === 'number') return new Response('model not found', { status: reply });
    if (reply === 'key') return new Response('invalid key', { status: 403 });
    if (reply === 'permission') return new Response('Missing scopes: api.responses.write', { status: 403 });
    if (reply === 'verification') return new Response('Your organization must be verified to use the model', { status: 403 });
    if (reply === 'missing') return Response.json({ error: { code: 'model_not_found' } }, { status: 400 });
    if (reply === 'long') return Response.json({ error: { message: 'x'.repeat(600), code: 'model_not_found' } }, { status: 400 });
    return Response.json({
      status: reply === 'cut' ? 'incomplete' : 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: reply === 'invalid' ? 'oops' : '{"confidence":0.91}' }] }],
    });
  });
  return calls;
}

test('only sorting asks the small model for a short answer without thinking', async t => {
  const calls = setup(t);
  assert.equal((await classifyMessage(content, 'default')).confidence, 0.91);
  const { url, body } = calls[0]!;
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.match(body.instructions, /^You are a workspace message classifier/);
  assert.deepEqual(body, {
    model: sorting, instructions: body.instructions, store: false,
    input: [{ role: 'user', content: '<workspace_context>\nMessage to classify:\nIs the draft ready?\n</workspace_context>' }],
    reasoning: { effort: 'none' }, max_output_tokens: 2048,
  });
  await llm({ task: 'classify', orgConfig: config, orgId: 'default', messages: body.input, maxTokens: 512 });
  assert.deepEqual(calls[1]!.body, {
    model: sorting, instructions: '', input: body.input, store: false, max_output_tokens: 16384,
  });
});

for (const baseUrl of [undefined, 'https://custom.test/v1']) {
  test('saved model and effort stay authoritative at ' + (baseUrl ?? 'the standard address'), async t => {
    const route = { provider: 'openai' as const, model: baseUrl ? sorting : main, reasoning_effort: 'low', baseUrl };
    const calls = setup(t, [404], { ...config, ai_models: { classify: route } });
    await classifyMessage(content, 'saved');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, (baseUrl ?? 'https://api.openai.com/v1') + '/responses');
    assert.equal(calls[0]!.body.model, route.model);
    assert.deepEqual(calls[0]!.body.reasoning, { effort: 'low' });
    assert.equal(calls[0]!.body.max_output_tokens, 16384);
  });
}

test('an OpenRouter workspace still uses its usual chat completions route', async t => {
  const calls = setup(t, [404], { api_keys: { openrouter: 'fake' } });
  await classifyMessage(content, 'other-provider');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(calls[0]!.body.model, 'openai/gpt-6-luna');
  assert.deepEqual(calls[0]!.body.reasoning, { effort: 'none' });
  assert.equal(calls[0]!.body.max_tokens, 512);
});

for (const status of [403, 404, 'verification', 'missing', 'long']) {
  test('model denial ' + status + ' is isolated by workspace and expires after an hour or with a saved key', async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const org = 'denied-' + status;
    const calls = setup(t, [status, 'ok', 'ok', 'ok', status]);
    t.mock.method(db, 'select', () => ({ from: () => ({ where: () => ({ limit: async () => [{ ai_config: {} }] }) }) }));
    t.mock.method(db, 'update', () => ({ set: () => ({ where: async () => {} }) }));
    assert.equal((await classifyMessage(content, org)).confidence, 0.91);
    assert.equal(calls[1]!.body.max_output_tokens, 16384);
    assert.equal(calls[1]!.body.reasoning, undefined);
    await classifyMessage(content, org + '-other');
    await setOrgAPIKey(org + '-other', 'openai', 'replacement');
    await classifyMessage(content, org);
    await setOrgAPIKey(org, 'openai', 'replacement');
    await classifyMessage(content, org);
    now += 3_599_999;
    await classifyMessage(content, org);
    now++;
    await classifyMessage(content, org);
    assert.deepEqual(calls.map(c => c.body.model), [sorting, main, sorting, main, sorting, main, main, sorting]);
  });
}

test('a key without the small model does every small job with the main one', async t => {
  const org = 'small-jobs';
  const calls = setup(t, [404, 'ok', 'ok', 403, 'ok', 404, 503]);
  const ask = (task: 'summarize' | 'extract' | 'reason', orgId?: string) =>
    llm({ task, orgId, orgConfig: config, messages: [{ role: 'user', content }] });
  assert.equal((await ask('summarize', org)).model, main);
  await ask('extract', org); // remembered for this workspace
  await ask('summarize'); // no workspace named: tried again each time
  await assert.rejects(ask('extract', org + '-other'), /503/); // the main one failed too: not remembered
  await ask('extract', org + '-other');
  await ask('reason', org + '-other');
  assert.deepEqual(calls.map(c => c.body.model), [sorting, main, main, sorting, main, sorting, main, sorting, main]);
  assert.ok(calls.every(c => c.body.reasoning === undefined && c.body.max_output_tokens === 16384));
});

for (const error of [400, 429, 503, 401, 'timeout', 'cut', 'invalid']) {
  test('local rules and no remembered denial for ' + error, async t => {
    const calls = setup(t, [error]);
    assert.deepEqual(await classifyMessage(content, 'retry'), classifyMessageLocally(content));
    assert.equal((await classifyMessage(content, 'retry')).confidence, 0.91);
    assert.deepEqual(calls.map(c => c.body.model), [sorting, sorting]);
  });
}

for (const error of ['permission', 'key', 403, 404, 503, 'timeout', 'cut', 'invalid']) {
  test('failed fallback is not remembered for ' + error, async t => {
    const org = 'both-fail-' + error;
    const calls = setup(t, [error === 'permission' || error === 'key' ? error : 404, error]);
    assert.deepEqual(await classifyMessage(content, org), classifyMessageLocally(content));
    assert.equal((await classifyMessage(content, org)).confidence, 0.91);
    assert.deepEqual(calls.map(c => c.body.model), [sorting, main, sorting]);
    assert.deepEqual(calls[1]!.body.input, calls[0]!.body.input);
  });
}

test('masked settings follow the environment route and model denial, separate from key refusal', async t => {
  const original = { OPENAI_API_KEY: env.OPENAI_API_KEY, ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY };
  t.after(() => { Object.assign(env, original); });
  Object.assign(env, { OPENAI_API_KEY: 'fake', ANTHROPIC_API_KEY: '' });
  const row: OrgAIConfigRuntime = {};
  t.mock.method(db, 'select', () => ({ from: () => ({ where: () => ({ limit: async () => [{ ai_config: row }] }) }) }));
  const calls = setup(t, [404, 503, 'verification'], row);
  const info = async (id: string) => (await getOrgAIConfigMasked(id)).chat_sorting;
  assert.deepEqual(await info('env'), { model: sorting, fallback: false });
  assert.deepEqual(await classifyMessage(content, 'env'), classifyMessageLocally(content));
  assert.deepEqual(calls.map(c => c.body.model), [sorting, main]);
  assert.deepEqual(await info('env'), { model: sorting, fallback: false });
  assert.equal((await classifyMessage(content, 'env')).confidence, 0.91);
  assert.deepEqual(calls.map(c => c.body.model), [sorting, main, sorting, main]);
  assert.deepEqual(await info('env'), { model: main, fallback: true });
  assert.deepEqual((await getOrgAIConfigMasked('env')).refused_keys, []);
  assert.deepEqual(await info('another'), { model: sorting, fallback: false });
  Object.assign(env, { ANTHROPIC_API_KEY: 'also-fake' });
  assert.deepEqual(await info('env'), { model: 'claude-haiku-4-5-20251001', fallback: false });
  row.ai_models = { classify: { provider: 'openai', model: 'pinned' } };
  assert.deepEqual(await info('env'), { model: 'pinned', fallback: false });
});
