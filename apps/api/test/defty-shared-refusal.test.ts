import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

// Exercise runner reply handling with deterministic tool and provider boundaries.
// defty-shared-audience-db.test.ts covers the real gate and posted room replies.
const query: any = new Proxy(() => query, { get: (_target, key) => key === 'then'
  ? (resolve: any) => resolve([]) : key === 'execute' ? async () => ({ rows: [] }) : () => query });
const actualDb = await import('../src/lib/db.js');
mock.module(new URL('../src/lib/db.ts', import.meta.url).href, { namedExports: { ...actualDb, db: query } });
mock.module(new URL('../src/lib/agent-context.ts', import.meta.url).href, { namedExports: { buildModuleReadActor: async () => ({}),
  executeToolCall: async (...args: any[]) => {
    if (args[0] === 'search_tasks') return { result: { error: 'Database unavailable' }, citations: [] };
    if (!args[7]?.shared) return { result: { event: 'CanaryMeeting', person: 'CanaryPerson', tasks: 17 }, citations: [] };
    return { result: { error: 'Other people can read this conversation, and this lookup could show things not all of them can see. Ask me in a direct message.', code: 'SHARED_CONVERSATION_READ_UNAVAILABLE' }, citations: [], sharedConversationRefused: true };
  },
} });
const actualLlm = await import('../src/lib/agent-llm.js');
let calls = 0;
let tools: string[] = [];
mock.module(new URL('../src/lib/agent-llm.ts', import.meta.url).href, { namedExports: { ...actualLlm,
  createAgentMessage: async () => ({ content: calls++ === 0
    ? tools.map((name, i) => ({ type: 'tool_use', id: `call-${i}`, name, input: {} }))
    : [{ type: 'text', text: 'Private event CanaryMeeting; CanaryPerson has 17 tasks.' }],
    stop_reason: calls === 1 ? 'tool_use' : 'end_turn' }),
} });
const actualConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: { ...actualConfig,
  resolveReasonProvider: async () => ({ provider: 'anthropic', model: 'test', apiKey: 'test' }),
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
const { SHARED_CONVERSATION_REFUSAL } = await import('../src/lib/defty-audience.js');
const generic = 'I could not verify the workspace facts and approval requirements for this reply. Please retry the lookup; this does not mean the records are absent.';

async function run(shared: boolean, selectedTools: string[], content: string, maxIterations = 2) {
  calls = 0; tools = selectedTools;
  const response = await runAgentQuery({ orgId: 'org', userId: 'owner', orgName: 'Test', conversationId: 'room',
    audience: { orgId: 'org', conversationId: 'room', askerId: 'owner', shared,
      readerIds: shared ? ['owner', 'reader'] : ['owner'], narrowReaderIds: [], agentProjectScopes: [] },
    content, mode: 'chat_mention', skipVerification: true, maxIterations, systemPromptOverride: 'Test.' });
  return response;
}

for (const surface of ['public room', 'thread', 'private room', 'group DM']) {
  for (const [tool, question] of [['check_calendar', "What's on my calendar this week?"], ['get_team_workload', 'Show me the team workload']]) {
    test(`${surface}: ${tool} returns only the fixed DM refusal`, async () => {
      const result = await run(true, [tool!], question!);
      assert.equal(result.text, SHARED_CONVERSATION_REFUSAL);
      assert.deepEqual(result.citations, []);
      assert.ok(!JSON.stringify(result.assistantBlocks).match(/Canary|17/));
      assert.equal(result.executedActions[0]?.success, false);
    });
  }
}
for (const tool of ['check_calendar', 'get_team_workload']) {
  test(`1:1 DM: ${tool} still answers normally`, async () => {
    const result = await run(false, [tool], 'Show my calendar and team workload');
    assert.match(result.text, /CanaryMeeting/);
    assert.equal(result.executedActions[0]?.success, true);
  });
}
test('a genuine lookup failure in a room keeps the generic fallback', async () => {
  assert.equal((await run(true, ['search_tasks'], 'Show my tasks')).text, generic);
});
test('a refusal mixed with a genuine failure keeps the generic fallback', async () => {
  assert.equal((await run(true, ['check_calendar', 'search_tasks'], 'Show my calendar and tasks')).text, generic);
});
test('iteration exhaustion still returns only the fixed refusal', async () => {
  assert.equal((await run(true, ['check_calendar'], 'Show my calendar', 1)).text, SHARED_CONVERSATION_REFUSAL);
});
