import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

// In a conversation other people can read, a tool outside the shared set is
// refused (agent-context.ts executeToolCall, unchanged). The refusal goes
// back to the model as a tool error naming the tools it can use there, and
// the turn goes on, so Defty can still answer with reads held to every
// reader. The fixed refusal is the reply only when nothing was read.
// defty-shared-audience-db.test.ts covers the real gate and posted replies.
const query: any = new Proxy(() => query, { get: (_target, key) => key === 'then'
  ? (resolve: any) => resolve([]) : key === 'execute' ? async () => ({ rows: [] }) : () => query });
const actualDb = await import('../src/lib/db.js');
mock.module(new URL('../src/lib/db.ts', import.meta.url).href, { namedExports: { ...actualDb, db: query } });

const REFUSAL = 'Other people can read this conversation, and this lookup could show things not all of them can see. Ask me in a direct message.';
const ALLOWED_HERE = new Set(['search_tasks', 'search_messages', 'remember', 'create_plan']);
let ran: string[] = [];
let citeReads = true;
let rememberFails = false;
let failTasks = false;
let editLands = false;
mock.module(new URL('../src/lib/agent-context.ts', import.meta.url).href, { namedExports: { buildModuleReadActor: async () => ({}),
  executeToolCall: async (name: string, _params: unknown, _org: string, _user: string, _conversation: string, _employee: unknown, _plan: unknown, audience: any) => {
    if (audience?.shared && !ALLOWED_HERE.has(name)) {
      return { result: { error: REFUSAL, code: 'SHARED_CONVERSATION_READ_UNAVAILABLE' }, citations: [], sharedConversationRefused: true };
    }
    ran.push(name);
    if (name === 'search_tasks' && failTasks) return { result: { error: 'Database unavailable' }, citations: [] };
    if (name === 'remember') return { result: rememberFails ? { error: 'Memory is full' } : { saved: true }, citations: [] };
    if (name === 'search_messages') {
      return { result: { messages: [{ content: 'CI: build 412 passed on main' }] },
        citations: citeReads ? [{ type: 'message', id: 'm1', title: 'CI post' }] : [] };
    }
    return { result: { tasks: [{ key: 'OPS-7', title: 'Status page DNS cutover', status: 'blocked', assignee: 'Rui' }] },
      citations: citeReads ? [{ type: 'task', id: 't7', title: 'OPS-7' }] : [] };
  },
} });

const EDIT_REFUSAL = 'Other people can read this conversation, and not all of them can open this document. Ask me in a direct message to edit it.';
const actualEdits = await import('../src/lib/agent-document-write-tools.js');
mock.module(new URL('../src/lib/agent-document-write-tools.ts', import.meta.url).href, { namedExports: { ...actualEdits,
  runDocumentEditCall: async () => (editLands
    ? { reply: { landing: 'direct' }, executed: { actionId: 'action-1', success: true } }
    : { reply: { error: EDIT_REFUSAL, code: 'SHARED_CONVERSATION_READ_UNAVAILABLE' },
      failed: true, executed: { actionId: null, success: false }, sharedConversationRefused: true }),
} });

type Step = { tools?: string[]; text?: string };
let script: Step[] = [];
let requests: any[] = [];
/** The tool names the model was offered in the last request. */
let offered: string[] = [];
const actualLlm = await import('../src/lib/agent-llm.js');
mock.module(new URL('../src/lib/agent-llm.ts', import.meta.url).href, { namedExports: { ...actualLlm,
  createAgentMessage: async (request: any) => {
    requests.push(JSON.parse(JSON.stringify(request.messages)));
    offered = (request.tools ?? []).map((tool: any) => String(tool.name));
    const step = script[requests.length - 1] ?? { text: 'Done.' };
    if (step.tools?.length) {
      return { content: step.tools.map((name, i) => ({ type: 'tool_use', id: `call-${requests.length}-${i}`, name, input: {} })),
        stop_reason: 'tool_use' };
    }
    return { content: [{ type: 'text', text: step.text ?? '' }], stop_reason: 'end_turn' };
  },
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

async function ask(content: string, steps: Step[], { shared = true, cite = true, maxIterations = 4, followed = false, failRemember = false, tasksFail = false, landEdit = false } = {}) {
  script = steps; requests = []; ran = []; citeReads = cite; rememberFails = failRemember; failTasks = tasksFail; editLands = landEdit;
  return runAgentQuery({ orgId: 'org', userId: 'owner', orgName: 'Test', conversationId: 'room',
    audience: { orgId: 'org', conversationId: 'room', askerId: 'owner', shared,
      readerIds: shared ? ['owner', 'reader'] : ['owner'], narrowReaderIds: [], agentProjectScopes: [] },
    content, mode: 'chat_mention', skipVerification: true, maxIterations, systemPromptOverride: 'Test.',
    ...(followed ? { followed: true } : {}) });
}

/** The tool results the model was given in request `index`, by tool_use id. */
function toolResults(index: number): Array<{ tool_use_id: string; content: string; is_error?: boolean }> {
  return (requests[index] ?? []).flatMap((message: any) => Array.isArray(message.content)
    ? message.content.filter((block: any) => block?.type === 'tool_result') : []);
}

const BLOCKERS = 'what is blocking the status page work, and who can unblock it?';
const CI_TODAY = 'sum up what CI posted here today';
const ANSWER_BLOCKERS = 'OPS-7, the status page DNS cutover, is blocked; Rui can unblock it.';
const ANSWER_CI = 'CI posted one result today: build 412 passed on main.';

test('blockers: a refused tool, then an allowed read: Defty answers', async () => {
  const result = await ask(BLOCKERS, [{ tools: ['find_expert'] }, { tools: ['search_tasks'] }, { text: ANSWER_BLOCKERS }]);
  assert.equal(result.text, ANSWER_BLOCKERS);
  assert.notEqual(result.text, SHARED_CONVERSATION_REFUSAL);
  assert.deepEqual(ran, ['search_tasks'], 'the refused tool never ran; the allowed read did');
  assert.equal(result.sharedConversationRefused, undefined);
  assert.ok(result.citations.length > 0, 'the answer keeps its sources');
});

test('CI summary: a refused tool, then this room\'s messages: Defty answers', async () => {
  const result = await ask(CI_TODAY, [{ tools: ['check_github_prs'] }, { tools: ['search_messages'] }, { text: ANSWER_CI }]);
  assert.equal(result.text, ANSWER_CI);
  assert.deepEqual(ran, ['search_messages']);
});

// The tools a model is likely to reach for on these two questions that are
// not in SHARED_CONVERSATION_TOOLS: people, workload and history lookups,
// and integrations. Each, refused, is followed by an allowed read.
for (const refusedTool of ['find_expert', 'search_members', 'get_team_workload', 'get_user_activity', 'search_decisions', 'recall', 'search_knowledge']) {
  test(`blockers: ${refusedTool} refused, then search_tasks: Defty answers`, async () => {
    const result = await ask(BLOCKERS, [{ tools: [refusedTool] }, { tools: ['search_tasks'] }, { text: ANSWER_BLOCKERS }]);
    assert.equal(result.text, ANSWER_BLOCKERS);
    assert.deepEqual(ran, ['search_tasks']);
  });
}
for (const refusedTool of ['check_github_prs', 'list_spaces', 'get_user_activity', 'search_knowledge', 'get_workspace_stats']) {
  test(`CI summary: ${refusedTool} refused, then search_messages: Defty answers`, async () => {
    const result = await ask(CI_TODAY, [{ tools: [refusedTool] }, { tools: ['search_messages'] }, { text: ANSWER_CI }]);
    assert.equal(result.text, ANSWER_CI);
    assert.deepEqual(ran, ['search_messages']);
  });
}

test('an allowed read first, then a refused tool: Defty still answers, with the read\'s sources', async () => {
  const result = await ask(CI_TODAY, [{ tools: ['search_messages'] }, { tools: ['check_github_prs'] }, { text: ANSWER_CI }]);
  assert.equal(result.text, ANSWER_CI);
  assert.deepEqual(ran, ['search_messages']);
  assert.ok(result.citations.length > 0);
});

test('the refused tool comes back to the model as an error that names the tools it can use here', async () => {
  await ask(BLOCKERS, [{ tools: ['find_expert'] }, { tools: ['search_tasks'] }, { text: ANSWER_BLOCKERS }]);
  const [refused] = toolResults(1);
  assert.ok(refused, 'the model is asked again, with the refusal as the tool result');
  assert.equal(refused.is_error, true);
  const body = JSON.parse(refused.content);
  assert.equal(body.code, 'SHARED_CONVERSATION_READ_UNAVAILABLE');
  assert.match(body.error, /find_expert/);
  assert.match(body.error, /isn.t available in this conversation/);
  assert.match(body.error, /Nothing was read/);
  assert.match(body.error, /\bsearch_tasks\b/);
  assert.match(body.error, /\bsearch_messages\b/);
  assert.doesNotMatch(body.error, /\bfind_expert,|\bcheck_calendar\b|\bget_team_workload\b/, 'refused tools are not offered as usable here');
});

test('a refused tool and an allowed read in one batch: Defty answers', async () => {
  const result = await ask(BLOCKERS, [{ tools: ['find_expert', 'search_tasks'] }, { text: ANSWER_BLOCKERS }]);
  assert.equal(result.text, ANSWER_BLOCKERS);
  assert.deepEqual(ran, ['search_tasks']);
});

test('a refusal does not count as a failed lookup: an allowed read with no sources still answers', async () => {
  const result = await ask(BLOCKERS, [{ tools: ['find_expert'] }, { tools: ['search_tasks'] }, { text: ANSWER_BLOCKERS }], { cite: false });
  assert.equal(result.text, ANSWER_BLOCKERS);
});

test('only refused tools, then words with nothing read: the fixed refusal', async () => {
  const result = await ask(BLOCKERS, [{ tools: ['find_expert'] }, { text: 'Rui is probably the expert here.' }]);
  assert.equal(result.text, SHARED_CONVERSATION_REFUSAL);
  assert.equal(result.sharedConversationRefused, true);
  assert.deepEqual(result.citations, []);
  assert.deepEqual(ran, []);
});

test('only refused tools until the turn runs out: the fixed refusal', async () => {
  const result = await ask(BLOCKERS, [{ tools: ['find_expert'] }, { tools: ['get_team_workload'] }], { maxIterations: 2 });
  assert.equal(result.text, SHARED_CONVERSATION_REFUSAL);
  assert.deepEqual(ran, []);
});

test('1:1 DM: nothing is refused and the tool runs', async () => {
  const result = await ask(BLOCKERS, [{ tools: ['find_expert'] }, { text: ANSWER_BLOCKERS }], { shared: false });
  assert.equal(result.text, ANSWER_BLOCKERS);
  assert.deepEqual(ran, ['find_expert']);
});

test('review 1: a followed turn that stays silent after a refusal posts nothing', async () => {
  const result = await ask('the status page is still blocked', [{ tools: ['find_expert'] }, { text: 'NO_REPLY' }], { followed: true });
  assert.equal(result.text, 'NO_REPLY', 'the model chose not to reply; no refusal is posted for it');
  assert.equal(result.sharedConversationRefused, undefined);
});

test('review 2: remember is not a read: a refused tool, remember, then words: the fixed refusal', async () => {
  const result = await ask(BLOCKERS, [{ tools: ['find_expert'] }, { tools: ['remember'] }, { text: 'Rui owns that.' }]);
  assert.deepEqual(ran, ['remember']);
  assert.equal(result.text, SHARED_CONVERSATION_REFUSAL);
});

test('blind 1: search_blockers runs as the held search_messages: after a refusal it counts as a read', async () => {
  const result = await ask(BLOCKERS, [{ tools: ['find_expert'] }, { tools: ['search_blockers'] }, { text: ANSWER_BLOCKERS }]);
  assert.deepEqual(ran, ['search_messages']);
  assert.equal(result.text, ANSWER_BLOCKERS);
  assert.ok(result.citations.length > 0);
});

test('blind 2: a refused edit, then a refused lookup in one batch: the lookup\'s words first, then the edit\'s', async () => {
  const result = await ask('tidy the plan and check my calendar, just do it', [{ tools: ['edit_document', 'check_calendar'] }, { text: 'CanaryAnswer' }]);
  assert.equal(result.text, `${SHARED_CONVERSATION_REFUSAL}\n\n${EDIT_REFUSAL}`);
});

test('blind 3: a failed remember is not a failed lookup: a refused tool, remember fails, then words: the fixed refusal', async () => {
  const result = await ask(BLOCKERS, [{ tools: ['find_expert'] }, { tools: ['remember'] }, { text: 'Rui owns that.' }], { failRemember: true });
  assert.equal(result.text, SHARED_CONVERSATION_REFUSAL);
});

test('delta 1: a refused lookup, then an edit that went in: the model\'s words are kept', async () => {
  const result = await ask('check my calendar and tidy the plan, just do it',
    [{ tools: ['check_calendar'] }, { tools: ['edit_document'] }, { text: 'I tidied the plan.' }], { landEdit: true });
  assert.equal(result.text, 'I tidied the plan.');
  assert.equal(result.sharedConversationRefused, undefined);
});

test('delta 2: during the grounding retry the usable list leaves out remember and create_plan', async () => {
  // A read outside the shared set is not offered here; calling one anyway,
  // also during the retry, is still answered with the shared refusal.
  const refusedTool = 'get_team_workload';
  await ask(BLOCKERS, [{ text: ANSWER_BLOCKERS }]);
  assert.ok(offered.includes('search_tasks'));
  assert.ok(!offered.includes(refusedTool), 'a read outside the shared set is not offered');
  assert.ok(offered.includes('ask_in_direct_message'), 'the retry still offers the tool that stands for them');
  await ask(BLOCKERS, [{ tools: ['search_tasks'] }, { text: 'Rui can unblock it.' }, { tools: [refusedTool] }, { text: 'Rui can unblock it.' }],
    { tasksFail: true });
  const refusals = requests.flatMap((_request, index) => toolResults(index))
    .filter((block) => String(block.content).includes('SHARED_CONVERSATION_READ_UNAVAILABLE'));
  assert.ok(refusals.length > 0, 'the refused tool came back during the retry');
  const message = JSON.parse(refusals.at(-1)!.content).error as string;
  assert.match(message, /\bsearch_tasks\b/);
  assert.doesNotMatch(message, /\bremember\b|\bcreate_plan\b/);
});

test('ask_in_direct_message alone: the fixed refusal; before or after a read: the answer', async () => {
  const asked = { tools: ['ask_in_direct_message'] };
  const alone = await ask(BLOCKERS, [asked, { text: 'Rui is probably the expert here.' }]);
  assert.equal(alone.text, SHARED_CONVERSATION_REFUSAL);
  assert.equal(alone.sharedConversationRefused, true);
  assert.deepEqual(alone.citations, []);
  assert.deepEqual(ran, []);
  for (const steps of [[asked, { tools: ['search_tasks'] }], [{ tools: ['search_tasks'] }, asked], [{ tools: ['ask_in_direct_message', 'search_tasks'] }]]) {
    const result = await ask(BLOCKERS, [...steps, { text: ANSWER_BLOCKERS }]);
    assert.equal(result.text, ANSWER_BLOCKERS);
    assert.deepEqual(ran, ['search_tasks']);
    assert.ok(result.citations.length > 0);
  }
});

test('ask_in_direct_message works in the grounding retry', async () => {
  const result = await ask('Find the contact record for Acme',
    [{ text: 'Acme is a customer.' }, { tools: ['ask_in_direct_message'] }, { text: 'Acme is a customer.' }]);
  assert.equal(requests.length, 3);
  assert.equal(JSON.parse(toolResults(2)[0]!.content).code, 'SHARED_CONVERSATION_READ_UNAVAILABLE');
  assert.equal(result.text, SHARED_CONVERSATION_REFUSAL);
});

test('ask_in_direct_message is not named to people: not in the refusal, the usable tools or the reply\'s tools', async () => {
  const result = await ask(BLOCKERS, [{ tools: ['search_tasks'] }, { tools: ['ask_in_direct_message', 'search_messages'] }], { maxIterations: 2 });
  await ask(BLOCKERS, [{ tools: ['ask_in_direct_message', 'find_expert'] }, { text: 'Done.' }]);
  for (const refused of toolResults(1)) {
    assert.match(refused.content, /Tools you can use here/);
    assert.doesNotMatch(refused.content, /ask_in_direct_message/);
  }
  assert.deepEqual(result.assistantBlocks?.map((block: any) => block.name), ['search_messages']);
});
