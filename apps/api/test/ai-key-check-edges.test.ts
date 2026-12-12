import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';

import {
  aiKeyCheckDeps,
  aiKeyNotSavedMessage,
  aiKeyUncheckedMessage,
  checkAiKey,
  noteRefusedWorkspaceKey,
  usesCustomAiAddress,
} from '../src/lib/ai-key-check.js';
import { isAiKeyRefusal } from '../src/lib/ai-provider-error.js';
import { _setPausedStartForTest } from '../src/lib/paused-start.js';

// Edges of the key check, written from its specification. The key is made up
// and every provider answer is a stand-in: no request leaves this machine.

const KEY = 'sk-made-up-edges-0001';
const PROVIDERS = ['openai', 'anthropic', 'openrouter'] as const;
const realFetch = aiKeyCheckDeps.fetch;
const realTimeout = aiKeyCheckDeps.timeoutMs;
const saved = { hosted: process.env.DEFT_HOSTED, anthropic: process.env.ANTHROPIC_BASE_URL };
let calls = 0;

function reply(make: (init: RequestInit) => Response | Promise<Response>) {
  aiKeyCheckDeps.fetch = ((_url: string, init: RequestInit) => {
    calls += 1;
    return make(init);
  }) as unknown as typeof fetch;
}
function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
}

beforeEach(() => {
  calls = 0;
  delete process.env.DEFT_HOSTED;
  delete process.env.ANTHROPIC_BASE_URL;
});

afterEach(() => {
  aiKeyCheckDeps.fetch = realFetch;
  aiKeyCheckDeps.timeoutMs = realTimeout;
  _setPausedStartForTest(false);
  mock.restoreAll();
  restore('DEFT_HOSTED', saved.hosted);
  restore('ANTHROPIC_BASE_URL', saved.anthropic);
});

test('a refusal is a refusal whatever its body looks like', async () => {
  const bodies: Array<BodyInit | null> = [null, '', '<html>Unauthorized</html>', '{"error":', new Uint8Array([0xff, 0xfe, 0x00])];
  for (const body of bodies) {
    reply(() => new Response(body, { status: 401 }));
    for (const provider of PROVIDERS) assert.equal(await checkAiKey(provider, KEY), 'refused', provider);
  }
});

test('OpenAI: a key without the right to list models is not refused, also when the answer is a 401', async () => {
  for (const status of [401, 403]) {
    reply(() => Response.json({ error: { message: 'You have insufficient permissions for this operation. Missing scopes: api.model.read. Check that you have the correct role in your organization.' } }, { status }));
    assert.equal(await checkAiKey('openai', KEY), 'unchecked', String(status));
  }
});

test('Anthropic: a key that is valid but may not use this read is not refused', async () => {
  // Anthropic answers 401 authentication_error for a bad key. Its 403
  // permission_error means the key is known and lacks a right.
  reply(() => Response.json({
    type: 'error',
    error: { type: 'permission_error', message: 'Your API key does not have permission to use the specified resource.' },
  }, { status: 403 }));
  assert.equal(await checkAiKey('anthropic', KEY), 'unchecked');
});

test('a body that never ends does not hold up the save', async () => {
  aiKeyCheckDeps.timeoutMs = 50;
  const hold = setInterval(() => undefined, 20); // AbortSignal.timeout alone does not keep the process alive
  try {
    let cancelled = false;
    // Like a real response: the request's own signal also ends its body.
    const endless = (status: number) => (init: RequestInit) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":['));
        init.signal!.addEventListener('abort', () => { try { controller.error(init.signal!.reason); } catch { /* cancelled */ } });
      },
      cancel() { cancelled = true; },
    }), { status });
    const started = Date.now();
    reply(endless(200));
    assert.equal(await checkAiKey('openai', KEY), 'accepted');
    assert.equal(cancelled, true, 'the unread list is let go');
    reply(endless(401));
    assert.equal(await checkAiKey('openai', KEY), 'refused', 'a 401 whose body never ends is still a refusal');
    assert.ok(Date.now() - started < 2_000, 'both answered within the timeout');
  } finally {
    clearInterval(hold);
  }
});

test('a 401 whose body breaks off is still a refusal', async () => {
  for (const provider of PROVIDERS) {
    reply(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":{"message":"Incorrect'));
        controller.error(new TypeError('terminated'));
      },
    }), { status: 401 }));
    assert.equal(await checkAiKey(provider, KEY), 'refused', provider);
  }
  // Without any answer the key is still only unchecked.
  aiKeyCheckDeps.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
  assert.equal(await checkAiKey('openai', KEY), 'unchecked');
});

test('a provider that redirects, or a call that throws at once, leaves the key unchecked after one try', async () => {
  for (const status of [301, 302, 307, 308]) {
    calls = 0;
    reply(() => new Response(null, { status, headers: { location: 'https://elsewhere.example.test/' } }));
    assert.equal(await checkAiKey('openrouter', KEY), 'unchecked', String(status));
    assert.equal(calls, 1);
  }
  aiKeyCheckDeps.fetch = (() => { throw new Error(`cannot send ${KEY}`); }) as unknown as typeof fetch;
  assert.equal(await checkAiKey('openai', KEY), 'unchecked');
});

test('a paused start asks no provider and refuses no key', async () => {
  reply(() => new Response('{}', { status: 401 }));
  _setPausedStartForTest(true);
  for (const provider of PROVIDERS) assert.equal(await checkAiKey(provider, KEY), 'unchecked');
  assert.equal(calls, 0);
});

test('nothing that could add a header, and no empty key, is sent', async () => {
  reply(() => new Response('{}'));
  for (const value of ['', ' ', `${KEY}\r\nx-extra: 1`, `${KEY}\0`, `${KEY}\n`, `${KEY} `, `${KEY} `, `${KEY}\x7f`]) {
    assert.equal(await checkAiKey('anthropic', value), 'malformed', JSON.stringify(value));
  }
  assert.equal(calls, 0);
});

test('a look-alike address is another address; odd stored values break nothing; hosted knows no other address', () => {
  const route = (provider: string, baseUrl: unknown) => ({ ai_models: { reason: { provider, model: 'm', baseUrl } } }) as never;
  for (const address of ['https://api.openai.com.example.test/v1', 'http://api.openai.com/v1', 'https://api.openai.com/v1@example.test', 42, {}]) {
    assert.equal(usesCustomAiAddress('openai', route('openai', address)), true, JSON.stringify(address));
  }
  for (const address of [undefined, null, '', '   ', ' HTTPS://API.OPENAI.COM/v1// ']) {
    assert.equal(usesCustomAiAddress('openai', route('openai', address)), false, JSON.stringify(address));
  }
  for (const config of [{}, { ai_models: null }, { ai_models: { reason: null } }, { embed: null }, { embed: {} }]) {
    assert.equal(usesCustomAiAddress('openai', config as never), false, JSON.stringify(config));
  }
  process.env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com/';
  assert.equal(usesCustomAiAddress('anthropic', {}), false);
  process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.test';
  assert.equal(usesCustomAiAddress('anthropic', {}), true);
  assert.equal(usesCustomAiAddress('openrouter', {}), false);
  process.env.DEFT_HOSTED = 'true';
  assert.equal(usesCustomAiAddress('anthropic', {}), false);
  assert.equal(usesCustomAiAddress('openai', route('openai', 'https://gateway.example.test')), false);
});

test('each provider is named in the answers a person reads', () => {
  process.env.DEFT_HOSTED = 'true';
  for (const [provider, label] of [['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['openrouter', 'OpenRouter']] as const) {
    assert.equal(aiKeyNotSavedMessage(provider, 'refused'), `${label} did not accept this key. Check it and try again.`);
    const unchecked = aiKeyUncheckedMessage(provider);
    assert.ok(unchecked.includes(label) && /could not be checked yet/.test(unchecked), unchecked);
    assert.doesNotMatch(unchecked, /did not accept|refused/);
  }
});

test('only an error with a real 401 or 403 status is a refused key later; a provider without keys never is', async () => {
  const failed = (status: unknown, message = 'no') => Object.assign(new Error(message), { status });
  for (const provider of PROVIDERS) {
    assert.equal(isAiKeyRefusal(provider, failed(401)), true, provider);
    for (const status of [undefined, null, '401', 400, 402, 404, 408, 409, 429, 500, 503]) {
      assert.equal(isAiKeyRefusal(provider, failed(status, 'request 401 was not finished')), false, `${provider} ${String(status)}`);
    }
    for (const thrown of [undefined, null, ' 401', { status: 401 }]) assert.equal(isAiKeyRefusal(provider, thrown), false);
  }
  const lines: unknown[] = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) mock.method(console, level, (...args: unknown[]) => { lines.push(...args); });
  for (const provider of ['ollama', 'toString', '']) assert.equal(await noteRefusedWorkspaceKey('no-such-workspace', provider, { id: 'a' }), false);
  assert.deepEqual(lines, []);
});
