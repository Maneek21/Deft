import test from 'node:test';
import assert from 'node:assert/strict';
import { getModelConfig, llm } from '../src/lib/llm.ts';
import { buildDeterministicTaskTitle } from '../src/workers/handlers/task-extract.ts';

test('llm defaults extract to OpenAI when only an org OpenAI key is configured', () => {
  const config = getModelConfig('extract', {
    api_keys: { openai: 'sk-test' },
  });

  assert.equal(config.provider, 'openai');
  assert.equal(config.model, 'gpt-6-luna');
});

test('llm defaults extract to Ollama when only an org Ollama URL is configured', () => {
  const config = getModelConfig('extract', {
    ollama_url: 'http://localhost:11434',
  });

  assert.equal(config.provider, 'ollama');
  assert.equal(config.model, 'llama3.1');
  assert.equal(config.baseUrl, 'http://localhost:11434');
});

test('llm keeps explicit org task routes authoritative', () => {
  const config = getModelConfig('extract', {
    api_keys: { openai: 'sk-test' },
    ai_models: {
      extract: { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
    },
  });

  assert.equal(config.provider, 'anthropic');
  assert.equal(config.model, 'claude-haiku-4-5-20251001');
});

test('deterministic task fallback builds a concise title from chat wording', () => {
  assert.equal(
    buildDeterministicTaskTitle('Please create a task: ask Priya to prep tasting table signage before Friday.'),
    'ask Priya to prep tasting table signage before Friday',
  );

  assert.equal(
    buildDeterministicTaskTitle('Track this as a ticket: move crates from the north dock.'),
    'move crates from the north dock',
  );
});

test('a key without the small model does the small jobs with the main one; a saved model is called as it is', async (t) => {
  const replies = [404, 200, 400, 200, 403, 503, 503, 404, 404];
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).model);
    const status = replies.shift()!;
    return status === 200
      ? Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] })
      : Response.json({ error: { message: 'x'.repeat(600), code: 'model_not_found' } }, { status });
  });
  const ask = (task: 'summarize' | 'extract' | 'reason', ai_models?: Record<string, unknown>) =>
    llm({ task, messages: [{ role: 'user', content: 'hi' }], orgConfig: { api_keys: { openai: 'key' }, ai_models } });
  assert.equal((await ask('summarize')).model, 'gpt-6.3-astra');
  assert.equal((await ask('summarize')).model, 'gpt-6.3-astra'); // the code after a long message
  await assert.rejects(ask('extract'), /503/); // refused, then the main one is not there either
  await assert.rejects(ask('extract'), /503/); // not a refusal: no second call
  await assert.rejects(ask('extract', { extract: { provider: 'openai', model: 'gpt-6-luna' } }), /404/);
  await assert.rejects(ask('reason'), /404/);
  assert.deepEqual(sent, ['gpt-6-luna', 'gpt-6.3-astra', 'gpt-6-luna', 'gpt-6.3-astra', 'gpt-6-luna', 'gpt-6.3-astra', 'gpt-6-luna', 'gpt-6-luna', 'gpt-6.3-astra']);
});

test('OpenAI answers with Astra and does the small jobs with Luna, while provider precedence and explicit routes remain authoritative', () => {
  for (const task of ['classify', 'summarize', 'reason', 'extract'] as const) {
    const route = getModelConfig(task, { api_keys: { openai: 'key' } });
    assert.equal(route.provider, 'openai'); assert.equal(route.model, task === 'reason' ? 'gpt-6.3-astra' : 'gpt-6-luna');
  }
  const explicitExtract = { provider: 'openai' as const, model: 'gpt-4.1-mini', reasoning_effort: 'low', baseUrl: 'https://api.openai.com/v1' };
  assert.strictEqual(getModelConfig('extract', { api_keys: { openai: 'key' }, ai_models: { extract: explicitExtract } }), explicitExtract, 'Explicit org Extract model, effort and endpoint remain unchanged');
  const cfg = { api_keys: { openai: 'key', anthropic: 'other' } };
  assert.equal(getModelConfig('reason', cfg).model, 'gpt-6.3-astra');
  assert.equal(getModelConfig('classify', cfg).provider, 'anthropic');
  assert.equal(getModelConfig('extract', { api_keys: { openai: 'key' } }).model, 'gpt-6-luna');
  assert.equal(getModelConfig('reason', { ...cfg, ai_models: { reason: { provider: 'anthropic', model: 'pinned' } } }).model, 'pinned');
});

test('OpenRouter defaults name no model OpenAI retires in January 2027, and ask each for thinking it accepts', async (t) => {
  const sent: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  });
  const messages = [{ role: 'user' as const, content: 'hi' }];
  const orgConfig = { api_keys: { openrouter: 'or-key' } };
  const tasks = ['classify', 'summarize', 'reason', 'extract'] as const;
  for (const task of tasks) await llm({ task, messages, maxTokens: 256, orgConfig });
  assert.deepEqual(sent.map(({ model, max_tokens, reasoning }) => [model, max_tokens, reasoning]), [
    ['openai/gpt-6-luna', 256, { effort: 'none' }],
    ['openai/gpt-6-luna', 256, { effort: 'none' }],
    // This one always thinks and refuses `none`; its thinking gets room of its own beside the answer.
    ['openai/gpt-6.2-sol', 256 + 4_096, { effort: 'low' }],
    ['openai/gpt-6-luna', 256, { effort: 'none' }],
  ]);

  // A route the workspace saved is sent as before: its own model, and no effort added to it.
  sent.length = 0;
  for (const route of [{ model: 'mistralai/mistral-large' }, { model: 'openai/gpt-5.4-mini', reasoning_effort: 'low' }]) {
    await llm({ task: 'extract', messages, orgConfig: { ...orgConfig, ai_models: { extract: { provider: 'openrouter', ...route } } } });
  }
  assert.deepEqual(sent.map(({ model, reasoning }) => [model, reasoning ?? null]), [['mistralai/mistral-large', null], ['openai/gpt-5.4-mini', null]]);
});

test('an answer that used up its length before the first word is a failure, not an empty answer', async (t) => {
  let message: object = { content: null };
  let finish_reason = 'length';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message, finish_reason }] }));
  const ask = () => llm({ task: 'reason', messages: [{ role: 'user', content: 'hi' }], maxTokens: 256, orgConfig: { api_keys: { openrouter: 'or-key' } } });
  await assert.rejects(ask(), /incomplete/);
  message = { content: 'The first half' };
  assert.equal((await ask()).text, 'The first half', 'words that did come are kept');
  message = { content: '' }; finish_reason = 'stop';
  assert.equal((await ask()).text, '', 'an answer that ended by itself is given on as it is');
});
