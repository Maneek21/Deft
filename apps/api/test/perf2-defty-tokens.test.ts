import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  AGENT_TOOLS,
  APP_TOOL_NAMES,
  compactJsonSchemaForLlm,
} from '../src/lib/agent-tools.js';
import {
  getActionCompilerToolsForPrompt,
} from '../src/lib/agent-action-proposals.js';
import { createAgentMessage } from '../src/lib/agent-llm.js';
import { getModelConfig, llm } from '../src/lib/llm.js';
import {
  NATIVE_MENTION_AGENT_GUIDANCE,
  NATIVE_MENTION_AGENT_TOOL_SCHEMAS,
  NATIVE_MENTION_PERSON_GUIDANCE,
  NATIVE_MENTION_SEARCH_USAGE_HINT,
} from '../src/lib/native-mention-agent-contract.js';
import {
  createModuleNextReadsResolver,
  nativeAgentToolResult,
} from '../src/lib/agent-module-next-reads.js';
import { parseDeftModuleManifest, type ModuleOperationName } from '@deft/shared/modules';

const { hasExplicitRegisteredWriteIntent } = await import('../src/workers/handlers/agent-reply.js');

test('hasExplicitRegisteredWriteIntent suppresses everyday read questions and adjectival/nominal uses', () => {
  const reads = [
    'What are the open tasks for the launch?',
    'Which tickets are overdue?',
    'When is the latest update due?',
    'Where is the link to the task?',
    'Why is the task stalled?',
    'How close is DEFT-5 to done?',
    'Did someone share the link in chat?',
    'Has the label been reviewed?',
    'Have we seen any comment on the task?',
    'Is the launch task on track?',
    'Are there open tickets assigned to Maya?',
    'Show me the open tasks',
    'List all open tickets',
    'Find the latest update on the task',
    'Give me the latest update on the task',
    'Summarize the open tasks',
    'Explain the comment on DEFT-2',
    'Open tasks for the launch',
    'Latest update on the launch task',
    'The link in the wiki page is broken',
    'The label on the ticket is wrong',
    'The comment on the task was helpful',
    'Can you show me the open tasks?',
  ];
  for (const prompt of reads) {
    assert.equal(hasExplicitRegisteredWriteIntent(prompt), false, `expected read: ${prompt}`);
  }

  const writes = [
    'What are the open tasks? Then close DEFT-5.',
    'Show me the latest update and assign DEFT-5 to Maya.',
    'Post an update to #marketing.',
    'Add a label to DEFT-5.',
    'Create a task for the launch.',
    'Update the launch wiki page with the final date.',
    'Link this decision to MKT-18.',
    'Mark DEFT-5 done.',
  ];
  for (const prompt of writes) {
    assert.equal(hasExplicitRegisteredWriteIntent(prompt), true, `expected write: ${prompt}`);
  }
});

test('getActionCompilerToolsForPrompt omits App write tools when workspace has no Apps', () => {
  const withoutApps = getActionCompilerToolsForPrompt('Create a task for the launch.', undefined, { hasApps: false });
  const withoutNames = new Set(withoutApps.map((t) => t.name));
  for (const appTool of APP_TOOL_NAMES) {
    assert.equal(withoutNames.has(appTool), false, `expected ${appTool} omitted when hasApps=false`);
  }
  assert.ok(withoutNames.has('create_task'));
  assert.ok(withoutNames.has('request_action_clarification'));

  const reminderWithoutApps = getActionCompilerToolsForPrompt('Set a reminder for tomorrow.', undefined, { hasApps: false });
  assert.deepEqual(reminderWithoutApps.map((t) => t.name), ['create_reminder']);

  const withApps = getActionCompilerToolsForPrompt('Set a reminder for tomorrow.', undefined, { hasApps: true });
  assert.deepEqual(withApps.map((t) => t.name).sort(), ['app_reminder_propose', 'create_reminder']);
});

test('OpenAI small-task defaults set reasoning_effort none and pass exact output limit to Responses API', async (t) => {
  for (const task of ['classify', 'summarize', 'extract'] as const) {
    const config = getModelConfig(task, { api_keys: { openai: 'sk-test' } });
    assert.equal(config.reasoning_effort, 'none', `${task} should default to reasoning_effort: 'none'`);
  }
  assert.equal(getModelConfig('reason', { api_keys: { openai: 'sk-test' } }).reasoning_effort, undefined);

  let capturedBody: any;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    capturedBody = JSON.parse(String(init.body));
    return Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: { input_tokens: 10, output_tokens: 2 },
    });
  });
  await llm({
    task: 'extract',
    maxTokens: 512,
    messages: [{ role: 'user', content: 'extract' }],
    orgConfig: { api_keys: { openai: 'sk-test' } },
  });
  assert.equal(capturedBody.max_output_tokens, 512);
  assert.deepEqual(capturedBody.reasoning, { effort: 'none' });
});

test('Anthropic llm() marks last tool with ephemeral cache_control without mutating caller tools', async (t) => {
  let capturedBody: any;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    capturedBody = JSON.parse(String(init.body));
    return Response.json({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-4-5-20251001',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 1 },
    });
  });
  const callerTools = [
    { name: 'tool_a', description: 'A', input_schema: { type: 'object', properties: {} } },
    { name: 'tool_b', description: 'B', input_schema: { type: 'object', properties: {} } },
  ];
  await llm({
    task: 'extract',
    maxTokens: 64,
    tools: callerTools,
    messages: [{ role: 'user', content: 'hi' }],
    orgConfig: { api_keys: { anthropic: 'sk-ant-test' } },
  });
  assert.equal(capturedBody.tools[0].cache_control, undefined);
  assert.deepEqual(capturedBody.tools[1].cache_control, { type: 'ephemeral' });
  assert.equal((callerTools[1] as any).cache_control, undefined);
});

test('agent-llm splits stableSystem in Responses API, honors cacheTtlOverride 5m and reasoningEffortOverride low', async (t) => {
  const requests: any[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push({ url: String(url), body });
    if (String(url).includes('/responses')) {
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 5, output_tokens: 1 },
      });
    }
    return Response.json({
      id: 'msg_2',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 1 },
    });
  });

  await createAgentMessage({
    resolved: { provider: 'openai', model: 'gpt-6.3-astra', apiKey: 'test-key' },
    system: 'Stable instructions.\nCurrent time: 2026-12-31T15:00:00Z.',
    stableSystem: 'Stable instructions.',
    messages: [{ role: 'user', content: 'List my tasks' }],
    tools: [],
    maxTokens: 256,
  });
  assert.equal(requests[0].body.instructions, 'Stable instructions.');
  assert.equal(requests[0].body.input[0].content, 'Current time: 2026-12-31T15:00:00Z.\n\nList my tasks');

  await createAgentMessage({
    resolved: { provider: 'anthropic', model: 'claude-sonnet-5-5', apiKey: 'test-key', baseUrl: 'https://api.anthropic.com' },
    system: 'Stable rules.\nCurrent time: now',
    stableSystem: 'Stable rules.',
    cacheTtlOverride: '5m',
    reasoningEffortOverride: 'low',
    messages: [{ role: 'user', content: 'Hello' }],
    tools: [{ name: 't1', input_schema: { type: 'object' as const } }],
    maxTokens: 64,
  });
  assert.deepEqual(requests[1].body.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(requests[1].body.tools[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(requests[1].body.output_config, { effort: 'low' });
});

test('compactJsonSchemaForLlm strips Zod noise while preserving real bounds and property names', () => {
  const schema = {
    type: 'object',
    properties: {
      pattern: { type: 'string', pattern: '^[a-z]+$', minLength: 1, maxLength: 64 },
      count: { type: 'integer', minimum: 1, maximum: 50 },
      big: { type: 'integer', minimum: -9007199254740991, maximum: 9007199254740991 },
      meta: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: true },
    },
    required: ['pattern'],
    additionalProperties: false,
  };
  assert.deepEqual(compactJsonSchemaForLlm(schema), {
    type: 'object',
    properties: {
      pattern: { type: 'string' },
      count: { type: 'integer', minimum: 1, maximum: 50 },
      big: { type: 'integer' },
      meta: { type: 'object', additionalProperties: true },
    },
    required: ['pattern'],
    additionalProperties: false,
  });

  const searchTool = AGENT_TOOLS.find((tool) => tool.name === 'native_mentions_search')!;
  const resolveTool = AGENT_TOOLS.find((tool) => tool.name === 'native_mentions_resolve')!;
  assert.ok((searchTool.description ?? '').length < 400);
  assert.match(searchTool.description ?? '', /native_mentions_resolve/);
  assert.equal((resolveTool.input_schema as any).properties.refs.items.anyOf, undefined);
  assert.equal((resolveTool.input_schema as any).properties.refs.items.type, 'object');
  assert.ok(NATIVE_MENTION_AGENT_GUIDANCE.length > 500);
  assert.ok(NATIVE_MENTION_PERSON_GUIDANCE.length > 500);
  assert.ok(NATIVE_MENTION_AGENT_TOOL_SCHEMAS.some((t) => t.name === 'native_mentions_search'));
  assert.ok(NATIVE_MENTION_SEARCH_USAGE_HINT.length <= 100);
});

test('nativeAgentToolResult deduplicates boundary and already-executed suggestions while keeping continuations', async () => {
  const MODULE_ID = 'com.deft.contacts';
  const DIGEST = `sha256:${'a'.repeat(64)}`;
  const manifest = parseDeftModuleManifest(JSON.parse(readFileSync(
    new URL('../../../modules/bundled/contacts/deft.module.json', import.meta.url),
    'utf8',
  )));
  const collectionContracts = manifest.collections.map((collection) => ({
    collection_key: collection.key,
    relation_fields: collection.fields.flatMap((field) => field.type === 'relation'
      ? [{
          field_key: field.key,
          target_collection: field.target_collection,
          cardinality: field.multiple ? 'many' as const : 'one' as const,
          required: field.required,
          request_value_shape: 'record_id[]' as const,
        }]
      : []),
    examples: { create: {}, update: {} },
  }));
  const company = {
    resource_id: 'module_record:company-01',
    id: 'company-01',
    installation_id: 'installation-1',
    module_id: MODULE_ID,
    collection_key: 'companies',
    manifest_digest: DIGEST,
    data: { name: 'Company 01' },
    relations: [],
    members: [],
    revision: 1,
    created_at: '2026-09-17T00:00:00.000Z',
    updated_at: '2026-09-17T00:00:00.000Z',
    archived_at: null,
  };
  const resolver = createModuleNextReadsResolver({
    availableToolNames: ['module_record_search', 'module_schema_get', 'module_record_get', 'module_record_incoming', 'module_record_task_links'],
    executeRead: async (operation: ModuleOperationName, input: Record<string, unknown>) => {
      if (operation === 'module_schema_get') {
        return {
          result: {
            installation_id: 'installation-1',
            enabled: true,
            manifest_digest: DIGEST,
            manifest,
            operation_contracts: { module_record_create: { input_schema: {} }, module_record_update: { input_schema: {} } },
            collection_contracts: collectionContracts,
          },
          sources: [],
        };
      }
      if (operation === 'module_record_get') {
        return { result: { record: company }, sources: [] };
      }
      if (operation === 'module_record_task_links') {
        return { result: { resource_id: String(input.resource_id), tasks: [], count: 0, next_offset: null }, sources: [] };
      }
      if (operation === 'module_record_incoming') {
        return { result: { items: [], next_cursor: null }, sources: [] };
      }
      throw new Error(`Unexpected op ${operation}`);
    },
  });

  const formatted = await nativeAgentToolResult({
    resolver,
    operation: 'module_record_search',
    input: { query: 'Company 01', module_id: MODULE_ID, collection_key: 'companies', limit: 10 },
    result: {
      items: [{
        resource_id: 'module_record:company-01',
        record_id: 'company-01',
        installation_id: 'installation-1',
        module_id: MODULE_ID,
        module_slug: 'contacts',
        module_name: 'Contacts',
        collection_key: 'companies',
        collection_name: 'companies',
        title: 'Company 01',
        subtitle: null,
        snippet: null,
        url: '/modules/contacts/companies/company-01',
        score: 1,
        updated_at: '2026-09-17T00:00:00.000Z',
      }],
      next_cursor: null,
    },
    sources: [],
  });
  const payload = JSON.parse(formatted.content);
  assert.equal(payload.next_reads.boundary, undefined);
  assert.match(payload.relationship_context.boundary, /untrusted data/);
  assert.equal(payload.next_reads.suggestions.length, 0);
});

test('observe-chat-message skips LLM in public channels for agent mentions, social chatter, and social task jokes', async () => {
  const { safeTestDatabaseUrl } = await import('./fixtures/safe-test-database.js');
  if (!safeTestDatabaseUrl()) return;
  const { randomUUID } = await import('node:crypto');
  const { eq } = await import('drizzle-orm');
  const { messageClassifications, messageObservations, messages, orgMembers, orgs, spaceMembers, spaces, users } = await import('@deft/db/schema');
  const { closeDb, db } = await import('../src/lib/db.js');
  const { _deps } = await import('../src/lib/classifier.js');
  const { handleObserveChatMessage } = await import('../src/workers/handlers/observe-chat-message.js');

  const orgId = randomUUID();
  const userId = randomUUID();
  const spaceId = randomUUID();
  const original = { ..._deps };
  let llmCalls = 0;
  try {
    await db.insert(orgs).values({ id: orgId, name: 'Perf2 Observe', slug: `perf2-obs-${orgId.slice(0, 8)}` });
    await db.insert(users).values({ id: userId, name: 'Alex Perf2', email: `${userId}@example.test` });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: userId, role: 'member' });
    await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: `pub-${spaceId.slice(0, 8)}`, type: 'public', created_by: userId });
    await db.insert(spaceMembers).values({ space_id: spaceId, user_id: userId });
    _deps.hasAnyAIProvider = async () => true;
    _deps.getOrgAIConfig = async () => null as never;
    _deps.llm = (async () => {
      llmCalls += 1;
      return { text: JSON.stringify({ intent: 'discussion', confidence: 0.9 }), model: 'stub' };
    }) as never;

    const samples = [
      '@Defty what tasks are open?',
      'Pizza for lunch today, thin crust or deep dish?',
      'Create a task to ban pineapple from pizza drama haha just joking',
    ];
    for (const content of samples) {
      const msgId = randomUUID();
      await db.insert(messages).values({ id: msgId, org_id: orgId, space_id: spaceId, user_id: userId, content });
      await db.insert(messageObservations).values({ org_id: orgId, message_id: msgId, space_id: spaceId, user_id: userId, observation_version: 1, status: 'queued' });
      await handleObserveChatMessage({ data: { messageId: msgId, spaceId, orgId, userId } } as any);
      const [row] = await db.select().from(messageClassifications).where(eq(messageClassifications.message_id, msgId));
      assert.ok(row, `expected local classification row for: ${content}`);
    }
    assert.equal(llmCalls, 0, 'public-channel agent mentions, social chatter, and social task jokes should skip LLM');

    const workMsgId = randomUUID();
    await db.insert(messages).values({ id: workMsgId, org_id: orgId, space_id: spaceId, user_id: userId, content: 'The Q4 release freeze moves to Wednesday at noon.' });
    await db.insert(messageObservations).values({ org_id: orgId, message_id: workMsgId, space_id: spaceId, user_id: userId, observation_version: 1, status: 'queued' });
    await handleObserveChatMessage({ data: { messageId: workMsgId, spaceId, orgId, userId } } as any);
    assert.equal(llmCalls, 1, 'ordinary public work message should still use LLM classification');
  } finally {
    Object.assign(_deps, original);
    for (const table of [messageClassifications, messageObservations, messages]) {
      await db.delete(table).where(eq(table.org_id, orgId)).catch(() => undefined);
    }
    await db.delete(spaceMembers).where(eq(spaceMembers.space_id, spaceId)).catch(() => undefined);
    await db.delete(spaces).where(eq(spaces.org_id, orgId)).catch(() => undefined);
    await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId)).catch(() => undefined);
    await db.delete(orgs).where(eq(orgs.id, orgId)).catch(() => undefined);
    await db.delete(users).where(eq(users.id, userId)).catch(() => undefined);
    await closeDb();
  }
});
