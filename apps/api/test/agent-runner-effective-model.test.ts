import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

// Defty records the model a turn was sent to (message metadata model, trace,
// cost), not a retired id still saved as the reason route. The provider call
// is the real adapter over a mocked fetch; the database and tools are stubbed.
const query: any = new Proxy(() => query, { get: (_target, key) => key === 'then'
  ? (resolve: any) => resolve([]) : () => query });
const actualDb = await import('../src/lib/db.js');
mock.module(new URL('../src/lib/db.ts', import.meta.url).href, { namedExports: { ...actualDb, db: query } });
mock.module(new URL('../src/lib/agent-context.ts', import.meta.url).href, { namedExports: {
  buildModuleReadActor: async () => ({}), executeToolCall: async () => ({ result: {}, citations: [] }),
} });
let saved = { provider: 'anthropic', model: 'claude-sonnet-4-20250514', apiKey: 'org-key' } as Record<string, string>;
const actualConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: { ...actualConfig,
  resolveReasonProvider: async () => saved,
  getOrgAIConfig: async () => ({ api_keys: {} }),
} });
const discovery = await import('../src/lib/app-installed-tool-discovery.js');
mock.module(new URL('../src/lib/app-installed-tool-discovery.ts', import.meta.url).href, { namedExports: {
  ...discovery, installedToolSchemas: async () => [],
} });
const retrieval = await import('../src/lib/retrieve-context.js');
mock.module(new URL('../src/lib/retrieve-context.ts', import.meta.url).href, { namedExports: {
  ...retrieval, retrieveContext: async () => [],
} });
const { runAgentQuery } = await import('../src/lib/agent-runner.js');

async function turn(t: any, provider: string, model: string) {
  saved = { provider, model, apiKey: 'org-key' };
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push(body.model);
    return body.max_tokens !== undefined && provider === 'anthropic'
      ? Response.json({ id: 'msg_test', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 1 } })
      : Response.json({ choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1 } });
  });
  const result = await runAgentQuery({ orgId: 'org', userId: 'owner', orgName: 'Test', conversationId: 'room',
    audience: { orgId: 'org', conversationId: 'room', askerId: 'owner', shared: false,
      readerIds: ['owner'], narrowReaderIds: [], agentProjectScopes: [] },
    content: 'Say done', mode: 'chat_mention', skipVerification: true, maxIterations: 1, systemPromptOverride: 'Test.' });
  return { result, sent, savedModel: saved.model };
}

test('a saved retired Sonnet id records the model it called, claude-sonnet-5-5', async (t) => {
  const { result, sent, savedModel } = await turn(t, 'anthropic', 'claude-sonnet-4-20250514');
  assert.deepEqual(sent, ['claude-sonnet-5-5']);
  assert.equal(result.model, 'claude-sonnet-5-5');
  assert.equal(savedModel, 'claude-sonnet-4-20250514', 'the saved route is not rewritten');
});

test('a saved retired OpenRouter slug records the slug it called', async (t) => {
  const { result, sent } = await turn(t, 'openrouter', 'anthropic/claude-sonnet-4');
  assert.deepEqual(sent, ['anthropic/claude-sonnet-5.5']);
  assert.equal(result.model, 'anthropic/claude-sonnet-5.5');
});

test('a model that is not remapped is recorded as configured', async (t) => {
  const { result, sent } = await turn(t, 'anthropic', 'claude-haiku-4-5-20251001');
  assert.deepEqual(sent, ['claude-haiku-4-5-20251001']);
  assert.equal(result.model, 'claude-haiku-4-5-20251001');
});
