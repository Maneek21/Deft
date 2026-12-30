import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, mock, test } from 'node:test';
import pg from 'pg';
import { requiresAppRecordEvidence } from '../src/lib/agent-source-grounding.js';
import { AGENT_TOOLS, APP_TOOL_NAMES } from '../src/lib/agent-tools.js';
import { NATIVE_MENTION_AGENT_GUIDANCE } from '../src/lib/native-mention-agent-contract.js';

let mockProvider: 'openai' | 'anthropic' = 'openai';
let mockModel = 'gpt-5.6-sol';
let mockRetrieveCalls = 0;
let activeReads = 0;
let maxConcurrentReads = 0;
const readOrder: string[] = [];

const actualAiConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, {
  namedExports: {
    ...actualAiConfig,
    resolveReasonProvider: async () => ({
      provider: mockProvider,
      model: mockModel,
      apiKey: 'test-key',
      reasoningEffort: 'medium',
    }),
  },
});

const actualRetrieve = await import('../src/lib/retrieve-context.js');
mock.module(new URL('../src/lib/retrieve-context.ts', import.meta.url).href, {
  namedExports: {
    ...actualRetrieve,
    retrieveContext: async () => {
      mockRetrieveCalls += 1;
      return [];
    },
  },
});

const actualPolicy = await import('../src/lib/agent-tool-policy.js');
mock.module(new URL('../src/lib/agent-tool-policy.ts', import.meta.url).href, {
  namedExports: {
    ...actualPolicy,
    agentToolPolicyError: async (_orgId: string, _empId: string | undefined, toolName: string) => {
      if (toolName === 'module_list') return null;
      activeReads += 1;
      maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
      readOrder.push(toolName);
      await new Promise((resolve) => setTimeout(resolve, toolName === 'search_tasks' ? 50 : 25));
      activeReads -= 1;
      return null;
    },
  },
});

const { createAgentMessage, clearAnthropicClientCacheForTest } = await import('../src/lib/agent-llm.js');
const { llm } = await import('../src/lib/llm.js');
const { compactConversationHistory } = await import('../src/workers/handlers/agent-reply.js');
const { runAgentQuery } = await import('../src/lib/agent-runner.js');
const { closeDb } = await import('../src/lib/db.js');

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const orgId = randomUUID();
const userId = randomUUID();

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [orgId, 'Token Perf Org', `tok-${orgId}`]);
  await c.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $3)', [userId, `${userId}@tok.test`, 'Token Tester']);
  await c.query('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)', [randomUUID(), orgId, userId, 'member']);
});

after(async () => {
  await c.query('DELETE FROM org_members WHERE org_id = $1', [orgId]).catch(() => undefined);
  await c.query('DELETE FROM orgs WHERE id = $1', [orgId]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => undefined);
  await c.end();
  await closeDb();
});

beforeEach(() => {
  mockProvider = 'openai';
  mockModel = 'gpt-5.6-sol';
  mockRetrieveCalls = 0;
  activeReads = 0;
  maxConcurrentReads = 0;
  readOrder.length = 0;
  clearAnthropicClientCacheForTest();
});

test('requiresAppRecordEvidence skips pure native task queries while keeping App/Module record queries', () => {
  assert.equal(requiresAppRecordEvidence('Find my tasks'), false);
  assert.equal(requiresAppRecordEvidence('Look up the task for the renewal.'), false);
  assert.equal(requiresAppRecordEvidence('Search the current workspace tasks for rollout.'), false);
  assert.equal(requiresAppRecordEvidence('Find the contact record for Acme'), true);
  assert.equal(requiresAppRecordEvidence('Look up the current deal for Northstar'), true);
  assert.equal(requiresAppRecordEvidence('Summarize Acme Corp'), true);
});

test('AGENT_TOOLS deduplicates bloated native mention guidance while retaining all tool names', () => {
  const mentionSearch = AGENT_TOOLS.find((tool) => tool.name === 'native_mentions_search');
  assert.ok(mentionSearch);
  assert.ok(!mentionSearch.description?.includes(NATIVE_MENTION_AGENT_GUIDANCE));
  assert.ok(!mentionSearch.description?.includes('mention_attention_list'));
  assert.ok((mentionSearch.description?.length ?? 0) < 350);
  const serialized = JSON.stringify(AGENT_TOOLS);
  assert.ok(!serialized.includes('Plain names or Markdown links do not create native references or backlinks.'));
});

test('compactConversationHistory bounds entry and total sizes while keeping newest messages', () => {
  const entries = [
    { role: 'user', content: 'old message '.repeat(500) },
    { role: 'assistant', content: 'middle message '.repeat(500) },
    { role: 'user', content: 'newest short question' },
  ];
  const compacted = compactConversationHistory(entries, 1500, 3200);
  assert.equal(compacted.at(-1)?.content, 'newest short question');
  assert.ok(compacted.every((e) => e.content.length <= 1500));
  assert.ok(compacted.reduce((sum, e) => sum + e.content.length, 0) <= 3200);
});

test('agent-llm reports cache_read only when cached_tokens > 0 and honors reasoningEffortOverride', async (t) => {
  const seenBodies: any[] = [];
  let mode: 'responses-cached' | 'responses-zero' | 'chat-cached' | 'chat-zero' = 'responses-cached';
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    seenBodies.push(JSON.parse(String(init.body)));
    if (mode === 'responses-cached') {
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 80 } },
      });
    }
    if (mode === 'responses-zero') {
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } },
      });
    }
    if (mode === 'chat-cached') {
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 32 } },
      });
    }
    return Response.json({
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50, completion_tokens: 5 },
    });
  });

  const base = {
    system: 'Be concise.',
    messages: [{ role: 'user' as const, content: 'hi' }],
    tools: [],
    maxTokens: 64,
    reasoningEffortOverride: 'low' as const,
  };

  mode = 'responses-cached';
  const r1 = await createAgentMessage({ ...base, resolved: { provider: 'openai', model: 'gpt-5.6-sol', apiKey: 'k', reasoningEffort: 'medium' } });
  assert.deepEqual(r1.usage, { input_tokens: 100, output_tokens: 10, cache_read: 80 });
  assert.deepEqual(seenBodies[0].reasoning, { effort: 'low' });

  mode = 'responses-zero';
  const r2 = await createAgentMessage({ ...base, resolved: { provider: 'openai', model: 'gpt-5.6-sol', apiKey: 'k', reasoningEffort: 'medium' } });
  assert.deepEqual(r2.usage, { input_tokens: 100, output_tokens: 10 });
  assert.equal('cache_read' in r2.usage, false);

  mode = 'chat-cached';
  const r3 = await createAgentMessage({ ...base, resolved: { provider: 'openrouter', model: 'openai/gpt-5.6-sol', apiKey: 'k', reasoningEffort: 'medium', baseUrl: 'https://models.example.test/v1' } });
  assert.deepEqual(r3.usage, { input_tokens: 50, output_tokens: 5, cache_read: 32 });
  assert.equal(seenBodies[2].reasoning_effort, 'low');

  mode = 'chat-zero';
  const r4 = await createAgentMessage({ ...base, resolved: { provider: 'openrouter', model: 'openai/gpt-5.6-sol', apiKey: 'k', reasoningEffort: 'medium', baseUrl: 'https://models.example.test/v1' } });
  assert.deepEqual(r4.usage, { input_tokens: 50, output_tokens: 5 });
  assert.equal('cache_read' in r4.usage, false);
});

test('llm.ts attaches ephemeral cache_control on long Anthropic system prompts and keeps short ones plain', async (t) => {
  const seenBodies: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    seenBodies.push(JSON.parse(String(init.body)));
    return Response.json({
      id: 'm1',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-4-5-20251001',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 2 },
    });
  });

  const orgConfig = { api_keys: { anthropic: 'test-key' } };
  await llm({ task: 'classify', system: 'Short prompt.', messages: [{ role: 'user', content: 'hi' }], orgConfig });
  await llm({ task: 'classify', system: 'Long system prompt. '.repeat(250), messages: [{ role: 'user', content: 'hi' }], orgConfig });

  assert.equal(typeof seenBodies[0].system, 'string');
  assert.ok(Array.isArray(seenBodies[1].system));
  assert.deepEqual(seenBodies[1].system[0].cache_control, { type: 'ephemeral' });
});

test('agent-runner skips retrieveContext on trivial messages, drops App tools on task queries without Apps, lowers effort on followed turn 1, and parallelizes pure read batches', async (t) => {
  const seen: any[] = [];
  let scriptIndex = 0;
  let script: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    seen.push(body);
    const next = script[scriptIndex++] ?? {
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }],
      usage: { input_tokens: 10, output_tokens: 2 },
    };
    return Response.json(next);
  });

  const base = {
    orgId,
    userId,
    orgName: 'Token Perf Org',
    mode: 'chat_mention' as const,
    skipVerification: true,
    conversationId: 'dm-1',
    audience: { orgId, conversationId: 'dm-1', askerId: userId, shared: false, readerIds: [userId], narrowReaderIds: [], agentProjectScopes: [] },
    spaceContext: { type: 'dm' as const, name: 'dm-1' },
  };

  // 1. Trivial message skips wiki DB/embedding lookup
  seen.length = 0; scriptIndex = 0; script = []; mockRetrieveCalls = 0;
  await runAgentQuery({ ...base, content: 'hi' });
  assert.equal(mockRetrieveCalls, 0);

  // 2. Pure native task query omits App tools when workspace has no Apps
  seen.length = 0; scriptIndex = 0; script = [];
  await runAgentQuery({ ...base, content: 'Find my tasks' });
  const taskToolNames = (seen[0].tools ?? []).map((tool: any) => tool.name);
  assert.equal(taskToolNames.some((name: string) => APP_TOOL_NAMES.has(name)), false);

  // 3. Explicit App/record query keeps App tools even without installed Apps
  seen.length = 0; scriptIndex = 0; script = [];
  await runAgentQuery({ ...base, content: 'Find the contact record for Acme' });
  const recordToolNames = (seen[0].tools ?? []).map((tool: any) => tool.name);
  assert.equal(recordToolNames.some((name: string) => APP_TOOL_NAMES.has(name)), true);

  // 4. followed: true uses low reasoning effort on turn 1
  seen.length = 0; scriptIndex = 0;
  script = [{
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'NO_REPLY' }] }],
    usage: { input_tokens: 5, output_tokens: 1 },
  }];
  const followedResult = await runAgentQuery({ ...base, content: 'sounds good thanks', followed: true });
  assert.equal(followedResult.text, 'NO_REPLY');
  assert.deepEqual(seen[0].reasoning, { effort: 'low' });

  // 5. Pure native read-only tool batch runs concurrently and preserves result order
  seen.length = 0; scriptIndex = 0; maxConcurrentReads = 0; readOrder.length = 0;
  script = [
    {
      status: 'completed',
      output: [
        { type: 'function_call', call_id: 'call-1', name: 'search_tasks', arguments: JSON.stringify({ query: 'first' }) },
        { type: 'function_call', call_id: 'call-2', name: 'list_projects', arguments: JSON.stringify({}) },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    {
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Checked both.' }] }],
      usage: { input_tokens: 20, output_tokens: 5 },
    },
  ];
  const batchRes = await runAgentQuery({ ...base, content: 'Check tasks and projects' });
  assert.ok(maxConcurrentReads >= 2, `expected concurrent reads >= 2, got ${maxConcurrentReads}; readOrder=${JSON.stringify(readOrder)} executed=${JSON.stringify(batchRes.executedActions.map((a: any) => ({ action: a.action, success: a.success, result: a.result })))} seenLen=${seen.length}`);
  const toolOutputs = seen[1].input.filter((item: any) => item.type === 'function_call_output');
  assert.deepEqual(toolOutputs.map((item: any) => item.call_id), ['call-1', 'call-2']);
});
