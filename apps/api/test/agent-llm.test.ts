import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentMessage } from '../src/lib/agent-llm.js';

const params = {
  resolved: { provider: 'openai' as const, model: 'gpt-5.6-sol', apiKey: 'test-key', reasoningEffort: 'medium' },
  system: 'Read the requested record.', messages: [{ role: 'user' as const, content: 'Read record 1' }],
  tools: [{ name: 'module_record_get', input_schema: { type: 'object' as const, properties: { record_id: { type: 'string' }, data: { type: 'object', additionalProperties: true } }, required: ['record_id'] } }],
  maxTokens: 4096,
};

test('Responses adapter preserves optional and open-ended tool contracts with explicit non-strict mode', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.tools[0].strict, false);
    assert.deepEqual(body.tools[0].parameters, params.tools[0].input_schema);
    assert.deepEqual(body.reasoning, { effort: 'medium' });
    return Response.json({ status: 'completed', output: [{ type: 'function_call', name: 'module_record_get', call_id: 'call_1', arguments: '{"record_id":"1"}' }] });
  });
  const result = await createAgentMessage(params);
  assert.equal(result.stop_reason, 'tool_use');
  assert.deepEqual(result.content, [{ type: 'tool_use', id: 'call_1', name: 'module_record_get', input: { record_id: '1' } }]);
});

test('Responses adapter rejects incomplete output instead of reporting an empty successful turn', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [], usage: { input_tokens: 0, output_tokens: 0 } }));
  await assert.rejects(createAgentMessage(params), /incomplete/);
});

test('Responses adapter does not execute partial tool arguments from an incomplete response', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'incomplete', output: [{ type: 'function_call', name: 'module_record_get', call_id: 'partial', arguments: '{"record_id":' }] }));
  await assert.rejects(createAgentMessage(params), /incomplete/);
});

test('a chat answer that stopped at its length limit is told apart from a finished one', async (t) => {
  const ask = async (provider: 'openai' | 'openrouter' | 'ollama', reply: unknown) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
    return (await createAgentMessage({ ...params, tools: [], resolved: { provider, model: 'some-model', apiKey: 'test-key', baseUrl: 'https://models.example.test/v1' } })).stop_reason;
  };
  const message = { role: 'assistant', content: 'First, the pl' };
  assert.equal(await ask('openrouter', { choices: [{ message, finish_reason: 'length' }] }), 'max_tokens');
  assert.equal(await ask('openrouter', { choices: [{ message, finish_reason: 'stop' }] }), 'end_turn');
  assert.equal(await ask('ollama', { message, done_reason: 'length' }), 'max_tokens');
  assert.equal(await ask('ollama', { message, done_reason: 'stop' }), 'end_turn');
  assert.equal(await ask('ollama', { message }), 'end_turn');
  const call = { ...message, tool_calls: [{ function: { name: 'create_task', arguments: { title: 'Book' } } }] };
  assert.equal(await ask('ollama', { message: call, done_reason: 'length' }), 'max_tokens');
  assert.equal(await ask('ollama', { message: call, done_reason: 'stop' }), 'tool_use');
});

test('a call whose details cannot be read is named, and not taken for one without details', async (t) => {
  const calls = ['{"title":"Book the ha', '{"title":"Book"}', '', '["Book"]'].map((text, i) => ({ id: `c${i}`, function: { name: 'create_task', arguments: text } }));
  for (const [provider, reply] of [['openrouter', { choices: [{ message: { tool_calls: calls }, finish_reason: 'tool_calls' }] }], ['ollama', { message: { tool_calls: calls } }]] as const) {
    t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
    const result = await createAgentMessage({ ...params, resolved: { provider, model: 'some-model', apiKey: 'test-key', baseUrl: 'https://models.example.test/v1' } });
    const ids = result.content.map((block) => (block as { id: string }).id);
    assert.deepEqual(result.unreadable_calls, [ids[0], ids[3]], provider);
    assert.deepEqual(result.content.map((block) => (block as { input: unknown }).input), [{}, { title: 'Book' }, {}, {}]);
  }
  // Ollama sends them already read.
  t.mock.method(globalThis, 'fetch', async () => Response.json({ message: { tool_calls: [[], { title: 'Book' }, null].map((given) => ({ function: { name: 'create_task', arguments: given } })) } }));
  const result = await createAgentMessage({ ...params, resolved: { provider: 'ollama', model: 'some-model', apiKey: null, baseUrl: 'https://models.example.test' } as any });
  assert.deepEqual(result.unreadable_calls, ['call_0']);
  assert.deepEqual(result.content.map((block) => (block as { input: unknown }).input), [{}, { title: 'Book' }, {}]);
});

test('Responses adapter rejects a completed response without usable text or tool calls', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'completed', output: [] }));
  await assert.rejects(createAgentMessage(params), /empty/);
});

for (const model of ['gpt-6.1-sol', 'gpt-6.1-sol-2026-10-15']) {
  test(`${model} uses Responses for text and tool calls, preserving continuation IDs and usage`, async (t) => {
    const requests: any[] = [];
    t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
      assert.match(String(url), /\/responses$/);
      const body = JSON.parse(String(init.body)); requests.push(body);
      assert.equal(body.model, model); assert.equal(body.store, false);
      assert.equal(body.reasoning.effort, 'medium');
      return Response.json(requests.length === 1
        ? { status: 'completed', output: [{ type: 'function_call', name: 'module_record_get', call_id: 'sol_call', arguments: '{"record_id":"1"}' }], usage: { input_tokens: 11, output_tokens: 3 } }
        : { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Record found.' }] }], usage: { input_tokens: 15, output_tokens: 4 } });
    });
    const first = await createAgentMessage({ ...params, resolved: { ...params.resolved, model } });
    assert.equal(first.stop_reason, 'tool_use'); assert.deepEqual(first.usage, { input_tokens: 11, output_tokens: 3 });
    const final = await createAgentMessage({ ...params, resolved: { ...params.resolved, model }, messages: [...params.messages,
      { role: 'assistant', content: first.content as any }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'sol_call', content: 'Record 1 found' }] }] });
    assert.deepEqual(requests[1].input.slice(-2), [
      { type: 'function_call', call_id: 'sol_call', name: 'module_record_get', arguments: '{"record_id":"1"}' },
      { type: 'function_call_output', call_id: 'sol_call', output: 'Record 1 found' }]);
    assert.equal(final.stop_reason, 'end_turn'); assert.deepEqual(final.content, [{ type: 'text', text: 'Record found.' }]);
  });
}

test('Sol rejects malformed completed tool arguments rather than executing an empty object', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'completed', output: [{ type: 'function_call', name: 'module_record_get', call_id: 'bad', arguments: '{"record_id":' }] }));
  await assert.rejects(createAgentMessage({ ...params, resolved: { ...params.resolved, model: 'gpt-6.1-sol' } }), /invalid tool call/i);
});

type Marked = { cache_control?: unknown };
const anthropicCalls = (t: { mock: any }, usage = {}) => {
  const requests: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return Response.json({ id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1, ...usage } });
  });
  return requests;
};
const anthropic = {
  resolved: { provider: 'anthropic' as const, model: 'claude-sonnet-5-5', apiKey: 'test-key', baseUrl: 'https://api.anthropic.com' },
  system: 'Rules.\nCurrent time: now', stableSystem: 'Rules.' as string | undefined, maxTokens: 64,
  tools: [{ name: 'one', input_schema: { type: 'object' as const } }, { name: 'two', input_schema: { type: 'object' as const } }],
};
const marks = (request: any): Marked[] => [...request.tools, ...request.system, ...request.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])]
  .filter((block: Marked) => block.cache_control);

test('each Anthropic call of an answer marks the end of the conversation, and only there', async (t) => {
  const requests = anthropicCalls(t);
  const messages: any[] = [{ role: 'user', content: 'Which tasks are open?' }];
  await createAgentMessage({ ...anthropic, messages });
  for (const step of ['a', 'b', 'c']) {
    messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 's' }, { type: 'tool_use', id: step, name: 'one', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: step, content: 'found' }] });
    const before = structuredClone(messages);
    await createAgentMessage({ ...anthropic, messages });
    assert.deepEqual(messages, before, 'the history of the caller is not marked');
  }
  assert.deepEqual(requests[0].messages[0].content, [{ type: 'text', text: 'Which tasks are open?', cache_control: { type: 'ephemeral' } }]);
  requests.forEach((request, i) => {
    assert.equal(marks(request).length, 3);
    assert.deepEqual(request.messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral' });
    if (i === 0) return;
    // Without the markers, the call before is the start of this one.
    const plain = (value: any) => JSON.parse(JSON.stringify(value, (key, v) => key === 'cache_control' ? undefined : key === 'content' && typeof v === 'string' ? [{ type: 'text', text: v }] : v));
    const previous = plain(requests[i - 1]), current = plain(request);
    assert.deepEqual(current.tools, previous.tools);
    assert.deepEqual(current.system, previous.system);
    assert.deepEqual(current.messages.slice(0, previous.messages.length), previous.messages);
  });
});

test('no marker on empty text or thinking, and none on the conversation of a call without tools', async (t) => {
  const requests = anthropicCalls(t);
  await createAgentMessage({ ...anthropic, messages: [{ role: 'user', content: [{ type: 'text', text: 'Read this' }, { type: 'text', text: ' ' }] }] });
  assert.deepEqual(requests[0].messages[0].content, [{ type: 'text', text: 'Read this', cache_control: { type: 'ephemeral' } }, { type: 'text', text: ' ' }]);
  await createAgentMessage({ ...anthropic, messages: [{ role: 'user', content: '' }] });
  assert.equal(requests[1].messages[0].content, '');
  await createAgentMessage({ ...anthropic, tools: [], messages: [{ role: 'user', content: 'Hello' }] });
  assert.equal(requests[2].messages[0].content, 'Hello');
});

test('tools and instructions are kept for an hour where that is offered, the conversation for five minutes', async (t) => {
  const requests = anthropicCalls(t);
  const messages = [{ role: 'user' as const, content: 'Hello' }];
  const kept = async (change: Partial<typeof anthropic> & { model?: string; baseUrl?: string }) => {
    const { model, baseUrl, ...rest } = change;
    await createAgentMessage({ ...anthropic, ...rest, messages, resolved: { ...anthropic.resolved, ...(model ? { model } : {}), ...(baseUrl ? { baseUrl } : {}) } });
    return marks(requests.at(-1)).map((block: any) => block.cache_control.ttl ?? '5m');
  };
  for (const model of ['claude-sonnet-5-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-6', 'claude-opus-5']) assert.deepEqual(await kept({ model }), ['1h', '1h', '5m'], model);
  for (const model of ['claude-3-5-haiku-20241022', 'claude-opus-4-20250514', 'some-model']) assert.deepEqual(await kept({ model }), ['5m', '5m', '5m'], model);
  assert.deepEqual(await kept({ baseUrl: 'http://gateway.test/v1' }), ['5m', '5m', '5m'], 'another address');
  assert.deepEqual(await kept({ stableSystem: undefined }), ['5m', '5m', '5m'], 'no part that repeats');
  assert.deepEqual(await kept({ tools: [] }), ['5m'], 'no tools');
  const before = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = 'http://gateway.test';
  try {
    await createAgentMessage({ ...anthropic, messages, resolved: { ...anthropic.resolved, baseUrl: undefined } });
    assert.deepEqual(marks(requests.at(-1)).map((block: any) => block.cache_control.ttl ?? '5m'), ['5m', '5m', '5m'], 'another address from the environment');
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = before;
  }
});
