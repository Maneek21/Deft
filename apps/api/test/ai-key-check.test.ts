import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

import { aiKeyCheckDeps, checkAiKey, usesCustomAiAddress } from '../src/lib/ai-key-check.js';
import { createAgentMessage } from '../src/lib/agent-llm.js';
import { AiProviderError, isAiKeyRefusal } from '../src/lib/ai-provider-error.js';

// A key is tried against its provider's own read endpoint before it is saved.
// Only a clear "no" refuses it: anything else means "not checked yet".

const KEY = 'sk-made-up-key-0000';
const realFetch = aiKeyCheckDeps.fetch;
const realTimeout = aiKeyCheckDeps.timeoutMs;
type Sent = { url: string; init: RequestInit };
let sent: Sent[] = [];

function answer(status: number, body: unknown = {}) {
  aiKeyCheckDeps.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

afterEach(() => {
  aiKeyCheckDeps.fetch = realFetch;
  aiKeyCheckDeps.timeoutMs = realTimeout;
  sent = [];
  mock.restoreAll();
});

test('each provider is asked at its own address, with its own header, by a read that costs nothing', async () => {
  answer(200, { data: [] });
  assert.equal(await checkAiKey('openai', KEY), 'accepted');
  assert.equal(await checkAiKey('anthropic', KEY), 'accepted');
  assert.equal(await checkAiKey('openrouter', KEY), 'accepted');
  assert.deepEqual(sent.map((s) => [s.init.method, s.url]), [
    ['GET', 'https://api.openai.com/v1/models'],
    ['GET', 'https://api.anthropic.com/v1/models?limit=1'],
    ['GET', 'https://openrouter.ai/api/v1/key'],
  ]);
  const headers = sent.map((s) => s.init.headers as Record<string, string>);
  assert.equal(headers[0]!.authorization, `Bearer ${KEY}`);
  assert.equal(headers[1]!['x-api-key'], KEY);
  assert.equal(headers[2]!.authorization, `Bearer ${KEY}`);
  for (const { url, init } of sent) {
    assert.equal(url.includes(KEY), false, 'the key is never part of an address');
    assert.equal(init.redirect, 'error', 'the key never follows a redirect');
    assert.equal(init.body, undefined);
  }
});

test('only a 401 refuses a key', async () => {
  answer(401, { error: { message: 'no' } });
  for (const provider of ['openai', 'anthropic', 'openrouter'] as const) assert.equal(await checkAiKey(provider, KEY), 'refused', provider);
  // A 403 is a key the provider knows, without the right to this read.
  for (const status of [400, 402, 403, 404, 408, 409, 422, 429, 500, 502, 503, 529]) {
    answer(status, { error: { message: 'later' } });
    for (const provider of ['openai', 'anthropic', 'openrouter'] as const) assert.equal(await checkAiKey(provider, KEY), 'unchecked', `${provider} ${status}`);
  }
});

test('a working key that may not list models is not refused', async () => {
  answer(403, { error: { message: 'You have insufficient permissions for this operation. Missing scopes: api.model.read.' } });
  assert.equal(await checkAiKey('openai', KEY), 'unchecked');
});

test('no answer, or an answer that takes too long, means the key could not be checked', async () => {
  aiKeyCheckDeps.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
  assert.equal(await checkAiKey('openai', KEY), 'unchecked');
  aiKeyCheckDeps.timeoutMs = 20;
  aiKeyCheckDeps.fetch = ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
    setTimeout(() => undefined, 200); // AbortSignal.timeout alone does not hold the process open
  })) as typeof fetch;
  assert.equal(await checkAiKey('openai', KEY), 'unchecked');
});

test('a value that cannot be a key is never sent', async () => {
  answer(200);
  for (const value of ['sk-two words', 'sk-line\nbreak', 'sk-ключ', 'sk-“quoted”']) assert.equal(await checkAiKey('openai', value), 'malformed', value);
  assert.equal(sent.length, 0);
});

test('the check writes nothing to the log and puts the key in no result', async () => {
  const lines: unknown[] = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) mock.method(console, level, (...args: unknown[]) => { lines.push(...args); });
  const results: unknown[] = [];
  for (const status of [200, 401, 403, 429, 500]) {
    answer(status, { error: { message: `Incorrect API key provided: ${KEY}` } });
    results.push(await checkAiKey('openai', KEY));
  }
  aiKeyCheckDeps.fetch = (async () => { throw new Error(`Bearer ${KEY} is an invalid header value`); }) as typeof fetch;
  results.push(await checkAiKey('openai', KEY));
  assert.deepEqual(lines, []);
  assert.equal(JSON.stringify(results).includes(KEY), false);
});

test('a provider used at another address is not asked at its standard one', () => {
  const gateway = { provider: 'openai' as const, model: 'm', baseUrl: 'https://gateway.example.test/v1' };
  assert.equal(usesCustomAiAddress('openai', { ai_models: { reason: gateway } }), true);
  assert.equal(usesCustomAiAddress('openrouter', { ai_models: { reason: gateway } }), false);
  assert.equal(usesCustomAiAddress('openai', { embed: { base_url: 'http://embed.example.test/v1' } }), true);
  assert.equal(usesCustomAiAddress('anthropic', { embed: { base_url: 'http://embed.example.test/v1' } }), false);
  assert.equal(usesCustomAiAddress('openai', { ai_models: { reason: { ...gateway, baseUrl: 'https://api.openai.com/v1/' } } }), false);
  assert.equal(usesCustomAiAddress('openai', {}), false);
});

test('a refused key is told apart from every other failure when Defty calls the provider', async () => {
  const original = globalThis.fetch;
  const call = (provider: 'openai' | 'openrouter', model: string) => createAgentMessage({
    resolved: { provider, model, apiKey: KEY }, system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 10,
  }).then(() => null, (error: unknown) => error);
  try {
    for (const [provider, model, status, body, refused] of [
      ['openai', 'gpt-4o', 401, 'Incorrect API key provided', true],
      ['openai', 'gpt-5.6-sol', 401, 'Incorrect API key provided', true],
      ['openai', 'gpt-5.6-sol', 403, '{"error":{"message":"Missing scopes: api.responses.write"}}', false],
      ['openai', 'gpt-4o', 403, 'You have insufficient permissions for this operation.', false],
      ['openai', 'gpt-4o', 403, '{"error":{"code":"insufficient_scope"}}', false],
      ['openai', 'gpt-4o', 403, '{"error":{"code":"invalid_api_key"}}', true],
      ['openai', 'gpt-4o', 403, '{"error":{"code":"model_not_found"}}', false],
      ['openai', 'gpt-5.6-sol', 403, 'Project does not have access to model gpt-5.6-sol', false],
      ['openai', 'gpt-4o', 429, 'You exceeded your current quota', false],
      ['openai', 'gpt-4o', 500, 'down', false],
      ['openrouter', 'some/model', 401, 'User not found', true],
      ['openrouter', 'some/model', 403, 'Your input was flagged', false],
    ] as const) {
      globalThis.fetch = (async () => new Response(body, { status })) as typeof fetch;
      const error = await call(provider, model);
      assert.ok(error instanceof AiProviderError, `${provider} ${status}`);
      assert.equal(error.status, status);
      assert.equal(isAiKeyRefusal(provider, error), refused, `${provider} ${model} ${status}`);
    }
  } finally {
    globalThis.fetch = original;
  }
  // The Anthropic SDK throws its own errors, which carry the status.
  assert.equal(isAiKeyRefusal('anthropic', Object.assign(new Error('401 invalid x-api-key'), { status: 401 })), true);
  assert.equal(isAiKeyRefusal('anthropic', Object.assign(new Error('403 permission_error'), { status: 403 })), false);
  assert.equal(isAiKeyRefusal('anthropic', Object.assign(new Error('Your API key does not have permission to use the specified resource.'), { status: 403 })), false);
  assert.equal(isAiKeyRefusal('anthropic', Object.assign(new Error('403 invalid x-api-key'), { status: 403 })), true);
  assert.equal(isAiKeyRefusal('anthropic', Object.assign(new Error('529 overloaded'), { status: 529 })), false);
  assert.equal(isAiKeyRefusal('openai', new TypeError('fetch failed')), false);
  assert.equal(isAiKeyRefusal('ollama', Object.assign(new Error('no'), { status: 401 })), false);
});
