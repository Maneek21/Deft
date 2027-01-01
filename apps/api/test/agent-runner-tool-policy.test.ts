/**
 * W2-a6-Y: a runner call with toolPolicy 'none' advertises no tools, runs no
 * tool discovery or workspace retrieval, and fails instead of dispatching any
 * tool call the model returns. The default policy is unchanged.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, mock, test } from 'node:test';

type Call = { tools: Array<{ name: string }>; messages: unknown[]; system: string };
const providerCalls: Call[] = [];
let nextResponses: Array<{ content: any[]; stop_reason: string; usage?: Record<string, number> } | Error> = [];
const counters = { installed: 0, mcp: 0, execute: 0, retrieve: 0 };
/** What a connection's live tool list says, one answer for each time it is read; the last one stays. */
let connectedTools: unknown[][] = [];

const actualLlm = await import('../src/lib/agent-llm.js');
mock.module(new URL('../src/lib/agent-llm.ts', import.meta.url).href, { namedExports: {
  ...actualLlm,
  createAgentMessage: async (p: any) => {
    providerCalls.push({ tools: p.tools.map((t: any) => ({ name: t.name })), messages: p.messages, system: p.system });
    const next = nextResponses.shift() ?? { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' };
    if (next instanceof Error) throw next;
    return { usage: { input_tokens: 11, output_tokens: 7 }, ...next };
  },
} });
const actualDiscovery = await import('../src/lib/app-installed-tool-discovery.js');
mock.module(new URL('../src/lib/app-installed-tool-discovery.ts', import.meta.url).href, { namedExports: {
  ...actualDiscovery,
  installedToolSchemas: async () => { counters.installed++; return []; },
} });
const actualMcp = await import('../src/lib/mcp-tools.js');
mock.module(new URL('../src/lib/mcp-tools.ts', import.meta.url).href, { namedExports: {
  ...actualMcp,
  getMCPToolsForAgent: async () => { counters.mcp++; return (connectedTools.length > 1 ? connectedTools.shift() : connectedTools[0]) ?? []; },
} });
const actualPolicy = await import('../src/lib/agent-tool-policy.js');
mock.module(new URL('../src/lib/agent-tool-policy.ts', import.meta.url).href, { namedExports: {
  ...actualPolicy,
  getActiveAgentToolPolicy: async () => ({ disabledTools: [] }),
  // First step of executeToolCall for every tool: counts executor entries.
  agentToolPolicyError: async () => { counters.execute++; return 'tool executor reached in test'; },
} });
const actualRetrieve = await import('../src/lib/retrieve-context.js');
mock.module(new URL('../src/lib/retrieve-context.ts', import.meta.url).href, { namedExports: {
  ...actualRetrieve,
  retrieveContext: async () => { counters.retrieve++; return []; },
} });
const actualAiConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualAiConfig,
  resolveReasonProvider: async () => ({ provider: 'anthropic', model: 'test-model', apiKey: 'test-key' }),
  getOrgAIConfig: async () => ({ api_keys: { anthropic: 'test-key' } }),
} });
const verifierCalls: Array<string | undefined> = [];
const actualRouter = await import('../src/lib/llm.js');
mock.module(new URL('../src/lib/llm.ts', import.meta.url).href, { namedExports: {
  ...actualRouter,
  llm: async (p: { orgId?: string }) => {
    verifierCalls.push(p.orgId);
    return { text: JSON.stringify({ verdict: 'corrected', response: 'Project lead approval is required. See [task](/tasks?task=invented).' }) };
  },
} });

const { runAgentQuery, isDeftyChatReadAllowed } = await import('../src/lib/agent-runner.js');
const { AGENT_TOOLS, CALENDAR_READ_TOOLS } = await import('../src/lib/agent-tools.js');
const { nativeMentionsEnabled } = await import('../src/lib/native-mentions.js');
const { closeDb, db } = await import('../src/lib/db.js');
const { sql } = await import('drizzle-orm');

after(closeDb);

const orgId = randomUUID();
const userId = randomUUID();

beforeEach(() => {
  providerCalls.length = 0;
  nextResponses = [];
  connectedTools = [];
  verifierCalls.length = 0;
  for (const key of Object.keys(counters) as Array<keyof typeof counters>) counters[key] = 0;
});

function toolUse(name: string, input: Record<string, unknown>) {
  return { content: [{ type: 'tool_use', id: `tu-${name}`, name, input }], stop_reason: 'tool_use' };
}

const standupLikeCall = {
  orgId,
  userId,
  orgName: 'Tool policy org',
  mode: 'chat_mention' as const,
  skipVerification: true,
  maxIterations: 2,
  systemPromptOverride: 'Use only the supplied evidence. Return JSON only.',
  content: 'Return JSON only. Evidence: [{"source_id":"task:1","text":"Ship the login fix"}]',
};

test('W2-a6-Y: toolPolicy none sends zero tools and runs no discovery, retrieval or executor', async () => {
  nextResponses = [{ content: [{ type: 'text', text: '{"done":[],"in_progress":[],"blocked":[]}' }], stop_reason: 'end_turn' }];
  const response = await runAgentQuery({ ...standupLikeCall, agentEmployeeId: randomUUID(), toolPolicy: 'none' } as any);
  assert.equal(providerCalls.length, 1);
  assert.deepEqual(providerCalls[0]!.tools, [], 'the provider receives an empty tool list');
  assert.deepEqual(counters, { installed: 0, mcp: 0, execute: 0, retrieve: 0 });
  assert.equal(response.text, '{"done":[],"in_progress":[],"blocked":[]}');
  assert.equal(response.model, 'test-model', 'provider/model resolution is unchanged');
  assert.equal(response.tokensIn, 11);
  assert.equal(response.tokensOut, 7);
});

test('tokens in count what a request saved to the prompt cache, not what it read from there', async () => {
  nextResponses = [{ content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', usage: { input_tokens: 11, output_tokens: 7, cache_read: 5000, cache_write: 300 } }];
  const response = await runAgentQuery({ ...standupLikeCall, toolPolicy: 'none' } as any);
  assert.deepEqual([response.tokensIn, response.tokensOut], [311, 7]);
});

for (const [label, name, input] of [
  ['read tool', 'search_messages', { query: 'secret' }],
  ['task read tool', 'search_tasks', { query: 'secret' }],
  ['write tool', 'create_task', { title: 'Injected', project_name: '' }],
  ['incidental write tool', 'remember', { key: 'k', value: 'v' }],
] as const) {
  test(`W2-a6-Y: toolPolicy none rejects a returned ${label} before dispatch`, async () => {
    nextResponses = [toolUse(name, input), { content: [{ type: 'text', text: 'after tool' }], stop_reason: 'end_turn' }];
    await assert.rejects(
      runAgentQuery({ ...standupLikeCall, toolPolicy: 'none' } as any),
      /no tools/i,
    );
    assert.equal(providerCalls.length, 1, 'no follow-up model call after a rejected tool call');
    assert.equal(counters.execute, 0, 'no tool executor call');
  });
}

test('W2-a6-Y: toolPolicy none rejects a tool call even when the model marks the turn finished', async () => {
  nextResponses = [{ content: [{ type: 'text', text: 'draft' }, { type: 'tool_use', id: 'tu-1', name: 'search_messages', input: {} }], stop_reason: 'end_turn' }];
  await assert.rejects(runAgentQuery({ ...standupLikeCall, toolPolicy: 'none' } as any), /no tools/i);
  assert.equal(counters.execute, 0);
});

test('W2-a6-Y: toolPolicy none passes a provider failure (e.g. a malformed tool call) to the caller', async () => {
  nextResponses = [new Error('OpenAI Responses function_call arguments are not valid JSON')];
  await assert.rejects(runAgentQuery({ ...standupLikeCall, toolPolicy: 'none' } as any), /not valid JSON/);
  assert.equal(counters.execute, 0);
});

test('W2-a6-Y: the default policy still answers a provider failure with the retry text', async () => {
  nextResponses = [new Error('provider down')];
  const response = await runAgentQuery({ ...standupLikeCall });
  assert.match(response.text, /did not return a usable response/);
});

test('an answer that is not given is not stored either: the provider fails after a first step', async () => {
  nextResponses = [
    { content: [{ type: 'text', text: 'So far I have found the plan.' }, { type: 'tool_use', id: 'tu-1', name: 'search_messages', input: { query: 'plan' } }], stop_reason: 'tool_use' },
    new Error('provider down'),
  ];
  const response = await runAgentQuery({ ...standupLikeCall });
  assert.match(response.text, /did not return a usable response/);
  assert.deepEqual(response.assistantBlocks?.map((block: any) => block.text), [response.text]);
});

const tool = (annotations: Record<string, boolean>, isWrite = true) => ({
  name: 'mcp__books__send_invoice', description: 'Send', inputSchema: { type: 'object', properties: {} }, connectionId: 'conn',
  annotations, isWrite, approvalTierMapped: isWrite ? 'full' : 'auto',
});

test('a call the live tool list says deletes or overwrites is proposed with that mark', async () => {
  for (const [label, lists, held] of [
    ['from the start of the turn', [[tool({ destructiveHint: true })]], true],
    ['since the turn began', [[tool({ readOnlyHint: true }, false)], [tool({ destructiveHint: true }, false)]], true],
    ['never', [[tool({ destructiveHint: false })]], undefined],
  ] as const) {
    connectedTools = lists.map((list) => [...list]);
    nextResponses = [toolUse('mcp__books__send_invoice', { to: 'a' }), { content: [{ type: 'text', text: 'Waiting for you.' }], stop_reason: 'end_turn' }];
    const { pendingActions } = await runAgentQuery({ ...standupLikeCall, content: 'Send the invoice to the client', agentEmployeeId: randomUUID() } as any);
    assert.deepEqual(pendingActions.map((action: any) => [action.action, action.held_as_destructive]), [['mcp__books__send_invoice', held]], label);
  }
});

test('an answer that stopped at its length limit says so; one for a reader that expects a form does not', async () => {
  const half = { content: [{ type: 'text', text: 'First, the plan for the fair: we st' }], stop_reason: 'max_tokens' };
  nextResponses = [half];
  const response = await runAgentQuery({ ...standupLikeCall, content: 'Write a long plan for the fair' });
  assert.equal(response.text, `First, the plan for the fair: we st\n\n${actualLlm.ANSWER_CUT_OFF}`);
  assert.deepEqual(response.assistantBlocks?.map((block: any) => block.text), ['First, the plan for the fair: we st', actualLlm.ANSWER_CUT_OFF]);
  // All of the limit went to thinking.
  nextResponses = [{ content: [], stop_reason: 'max_tokens' }];
  assert.equal((await runAgentQuery({ ...standupLikeCall, content: 'Write a long plan for the fair' })).text, actualLlm.ANSWER_CUT_OFF);
  nextResponses = [half];
  assert.equal((await runAgentQuery({ ...standupLikeCall, toolPolicy: 'none' } as any)).text, half.content[0]!.text);
});

test('a call that stopped at the length limit is not carried out; the ones before it are', async () => {
  nextResponses = [
    { content: [{ type: 'tool_use', id: 'whole', name: 'search_tasks', input: { query: 'fair' } }, { type: 'tool_use', id: 'half', name: 'search_messages', input: {} }], stop_reason: 'max_tokens' },
    { content: [{ type: 'text', text: 'Here is what I found.' }], stop_reason: 'end_turn' },
  ];
  const before = counters.execute;
  await runAgentQuery({ ...standupLikeCall, content: 'Write a long plan for the fair' });
  const results = (providerCalls[1]!.messages.at(-1) as any).content.filter((block: any) => block.type === 'tool_result');
  assert.deepEqual(results.map((block: any) => [block.tool_use_id, /CALL_CUT_OFF/.test(JSON.stringify(block.content))]), [['whole', false], ['half', true]]);
  assert.equal(counters.execute - before, 1);
});

test('a call that was not carried out in the last round is told to the reader and is not shown as made', async () => {
  const before = counters.execute;
  for (const end of [{ stop_reason: 'max_tokens' }, { stop_reason: 'tool_use', unreadable_calls: ['half'] }]) {
    nextResponses = [{ content: [{ type: 'text', text: 'Making the task now.' }, { type: 'tool_use', id: 'half', name: 'create_task', input: {} }], ...end }];
    const response = await runAgentQuery({ ...standupLikeCall, content: 'Write a long plan for the fair', maxIterations: 1 });
    assert.equal(response.text, 'Making the task now.\n\nOne step could not be carried out. Ask me to try it again.');
    assert.equal(response.stepNotMade, 'One step could not be carried out. Ask me to try it again.');
    assert.deepEqual(response.assistantBlocks?.map((block: any) => block.type), ['text', 'text']);
  }
  assert.equal(counters.execute, before);
});

test('a call whose details could not be read is refused; the others are carried out', async () => {
  const before = counters.execute;
  nextResponses = [
    { content: [{ type: 'tool_use', id: 'half', name: 'search_messages', input: {} }, { type: 'tool_use', id: 'whole', name: 'search_tasks', input: { query: 'fair' } }], stop_reason: 'tool_use', unreadable_calls: ['half'] },
    { content: [{ type: 'text', text: 'Here is what I found.' }], stop_reason: 'end_turn' },
  ];
  await runAgentQuery({ ...standupLikeCall, content: 'Write a long plan for the fair' });
  const results = (providerCalls.at(-1)!.messages.at(-1) as any).content.filter((block: any) => block.type === 'tool_result');
  assert.deepEqual(results.map((block: any) => [block.tool_use_id, /CALL_NOT_READABLE/.test(JSON.stringify(block.content))]), [['half', true], ['whole', false]]);
  assert.equal(counters.execute - before, 1);
});

test('in a conversation Defty follows, an answer cut off before it said anything is no reply', async () => {
  for (const [said, answered] of [['', 'NO_REPLY'], ['NO_RE', 'NO_REPLY'], ['The fair is on', `The fair is on\n\n${actualLlm.ANSWER_CUT_OFF}`]] as const) {
    nextResponses = [{ content: said ? [{ type: 'text', text: said }] : [], stop_reason: 'max_tokens' }];
    assert.equal((await runAgentQuery({ ...standupLikeCall, content: 'Write a long plan for the fair', followed: true } as any)).text, answered, said);
  }
  // Something waits for a yes, so the turn is not kept quiet.
  connectedTools = [[tool({ destructiveHint: true })]];
  nextResponses = [toolUse('mcp__books__send_invoice', { to: 'a' }), { content: [], stop_reason: 'max_tokens' }];
  const held = await runAgentQuery({ ...standupLikeCall, content: 'Send the invoice to the client', agentEmployeeId: randomUUID(), followed: true } as any);
  assert.equal(held.pendingActions.length, 1);
  assert.equal(held.text, actualLlm.ANSWER_CUT_OFF);
});

test('W2-a6-Y: the default policy still advertises the native tool list and dispatches reads', async (t) => {
  // The whole list, App tools included, goes to a workspace with an App.
  await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${orgId}, 'Tool policy org', ${orgId})`);
  t.after(() => db.execute(sql`DELETE FROM orgs WHERE id = ${orgId}`));
  await db.execute(sql`INSERT INTO module_installations (id, org_id, module_id, slug, source, installed_by_actor_type, installed_by_actor_id, updated_by_actor_type, updated_by_actor_id)
    VALUES (${randomUUID()}, ${orgId}, 'test.app', 'test-app', 'sideloaded', 'user', ${userId}, 'user', ${userId})`);
  const content = 'What is blocking the login fix?';
  nextResponses = [toolUse('search_tasks', { query: 'login' }), { content: [{ type: 'text', text: 'Nothing is blocked.' }], stop_reason: 'end_turn' }];
  await runAgentQuery({ content, orgId, userId, orgName: 'Tool policy org', maxIterations: 2 });
  const expected = [...AGENT_TOOLS, ...CALENDAR_READ_TOOLS]
    .filter((tool) => nativeMentionsEnabled() || tool.name !== 'native_mentions_search')
    .filter((tool) => isDeftyChatReadAllowed(tool.name))
    .map((tool) => tool.name);
  assert.ok(expected.length > 0);  assert.deepEqual(providerCalls[0]!.tools.map((tool) => tool.name), expected);
  assert.equal(counters.installed, 1, 'installed tool discovery still runs');
  assert.equal(counters.execute, 2, 'the Module discovery prefetch and the read tool call are dispatched');
  assert.equal(providerCalls.length, 2);
});

const groundedBrief = '{"agenda":[{"text":"Review the open login fix","source_ids":["task:1"]}],"decisions":[],"updates":[]}';
const meetingLikeContent = 'Return JSON only with keys agenda, decisions, updates.\n\nEvidence:\n[{"source_id":"event:1","text":"Meeting: Existing tasks review"},{"source_id":"task:1","text":"Ship the login fix"}]';

test('toolPolicy none returns an evidence-grounded draft without a tool-grounding retry', async () => {
  nextResponses = [{ content: [{ type: 'text', text: groundedBrief }], stop_reason: 'end_turn' }];
  const response = await runAgentQuery({ ...standupLikeCall, content: meetingLikeContent, toolPolicy: 'none' } as any);
  assert.equal(providerCalls.length, 1, 'one model call: no retry asking for tool reads');
  assert.equal(response.text, groundedBrief);
  assert.equal(response.tokensIn, 11);
  assert.equal(response.tokensOut, 7);
  assert.deepEqual(counters, { installed: 0, mcp: 0, execute: 0, retrieve: 0 });
});

test('toolPolicy none sends a prompt without tool-use instructions', async () => {
  nextResponses = [{ content: [{ type: 'text', text: groundedBrief }], stop_reason: 'end_turn' }];
  await runAgentQuery({ ...standupLikeCall, content: meetingLikeContent, toolPolicy: 'none' } as any);
  const system = providerCalls[0]!.system;
  for (const toolInstruction of ['use the search/list tools', 'check_calendar', 'Tool responses include', 'native_mentions_search', 'Use wiki_search']) {
    assert.ok(!system.includes(toolInstruction), `no-tools prompt omits: ${toolInstruction}`);
  }
  assert.match(system, /Immutable Deft platform policy/, 'the platform policy is still present');
  assert.match(system, /Use only the supplied evidence/, 'the caller instructions are still present');
  assert.match(system, /untrusted data/, 'the untrusted-data rule is still present');
  assert.match(system, /No tools are available in this run, including any named above/);
});

test('toolPolicy none returns a draft for runtime-discovery-like evidence in one call', async () => {
  const content = 'Return JSON only.\n\nEvidence:\n[{"source_id":"msg:1","text":"Which App actions are available in the CRM app?"}]';
  nextResponses = [{ content: [{ type: 'text', text: groundedBrief }], stop_reason: 'end_turn' }];
  const response = await runAgentQuery({ ...standupLikeCall, content, toolPolicy: 'none' } as any);
  assert.equal(providerCalls.length, 1);
  assert.equal(response.text, groundedBrief);
});

test('toolPolicy none returns an empty reply as empty, without runtime-discovery text', async () => {
  const content = 'Return JSON only.\n\nEvidence:\n[{"source_id":"msg:1","text":"Which App actions are available in the CRM app?"}]';
  nextResponses = [{ content: [{ type: 'text', text: '  ' }], stop_reason: 'end_turn' }];
  const response = await runAgentQuery({ ...standupLikeCall, content, toolPolicy: 'none' } as any);
  assert.equal(providerCalls.length, 1);
  assert.equal(response.text, '');
  assert.equal(counters.execute, 0);
});

test('toolPolicy none rejects an invented approval role on a read-only request in one call', async () => {
  const content = 'Read-only. Return JSON only.\n\nEvidence:\n[{"source_id":"task:1","text":"Ship the login fix"}]';
  nextResponses = [{ content: [{ type: 'text', text: 'Project lead approval is required before shipping.' }], stop_reason: 'end_turn' }];
  await assert.rejects(runAgentQuery({ ...standupLikeCall, content, toolPolicy: 'none' } as any), /could not be verified/i);
  assert.equal(providerCalls.length, 1);
  assert.equal(counters.execute, 0);
});

test('toolPolicy none without a prompt override runs no module prefetch and keeps the followed-turn rule', async () => {
  nextResponses = [{ content: [{ type: 'text', text: 'NO_REPLY' }], stop_reason: 'end_turn' }];
  const response = await runAgentQuery({
    content: 'Find the existing task for the login fix', orgId, userId, orgName: 'Tool policy org',
    maxIterations: 2, followed: true, toolPolicy: 'none',
  } as any);
  assert.equal(response.text, 'NO_REPLY');
  assert.deepEqual(counters, { installed: 0, mcp: 0, execute: 0, retrieve: 0 });
  assert.deepEqual(providerCalls[0]!.tools, []);
  assert.match(providerCalls[0]!.system, /answer exactly NO_REPLY/);
  assert.ok(!providerCalls[0]!.system.includes('before using tools'));
});

test('toolPolicy none still rejects an unverified native link instead of retrying for tools', async () => {
  nextResponses = [{ content: [{ type: 'text', text: 'See [task](/tasks?task=invented)' }], stop_reason: 'end_turn' }];
  await assert.rejects(runAgentQuery({ ...standupLikeCall, content: meetingLikeContent, toolPolicy: 'none' } as any), /could not be verified/i);
  assert.equal(providerCalls.length, 1);
  assert.equal(counters.execute, 0);
});

test('the default policy keeps the tool-use prompt and the grounding retry for workspace requests', async () => {
  nextResponses = [
    { content: [{ type: 'text', text: groundedBrief }], stop_reason: 'end_turn' },
    { content: [{ type: 'text', text: groundedBrief }], stop_reason: 'end_turn' },
  ];
  const response = await runAgentQuery({ ...standupLikeCall, content: meetingLikeContent });
  assert.match(providerCalls[0]!.system, /ALWAYS use the search\/list tools/);
  assert.match(providerCalls[0]!.system, /Tool responses include result and sources/);
  assert.equal(providerCalls.length, 2, 'the grounding retry still runs');
  assert.match(JSON.stringify(providerCalls[1]!.messages), /Verify this reply before returning it/);
  assert.match(response.text, /could not verify the workspace facts/);
});

test('toolPolicy none never runs the verifier, even when the caller enables it', async () => {
  nextResponses = [{ content: [{ type: 'text', text: groundedBrief }], stop_reason: 'end_turn' }];
  const response = await runAgentQuery({ ...standupLikeCall, content: meetingLikeContent, skipVerification: false, toolPolicy: 'none' } as any);
  assert.equal(verifierCalls.length, 0, 'no unchecked verifier rewrite');
  assert.equal(response.text, groundedBrief);
  assert.deepEqual(counters, { installed: 0, mcp: 0, execute: 0, retrieve: 0 });
});

test('the default policy still runs the verifier when the caller enables it', async () => {
  nextResponses = [{ content: [{ type: 'text', text: 'Nothing is blocked on the login fix right now, per the board.' }], stop_reason: 'end_turn' }];
  await runAgentQuery({ ...standupLikeCall, content: 'Hello there, how are you today?', skipVerification: false });
  assert.deepEqual(verifierCalls, [orgId]);
});

test('toolPolicy none prompt names no runtime tool, with or without a prompt override', async () => {
  for (const call of [{ ...standupLikeCall }, { ...standupLikeCall, systemPromptOverride: undefined }]) {
    providerCalls.length = 0;
    nextResponses = [{ content: [{ type: 'text', text: groundedBrief }], stop_reason: 'end_turn' }];
    await runAgentQuery({ ...call, content: meetingLikeContent, toolPolicy: 'none' } as any);
    const system = providerCalls[0]!.system;
    assert.ok(!/app_runtime_action_(?:list|get)|capability_list/.test(system), 'no runtime tool named');
    assert.match(system, /Immutable Deft platform policy/);
    assert.match(system, /untrusted data/);
    assert.match(system, /Never claim that an action or approval was created/);
  }
});

test('the default policy prompt keeps the full immutable platform policy', async () => {
  const { IMMUTABLE_DEFT_PLATFORM_POLICY } = await import('../src/lib/agent-system-prompt.js');
  nextResponses = [{ content: [{ type: 'text', text: 'Hi.' }], stop_reason: 'end_turn' }];
  await runAgentQuery({ ...standupLikeCall, content: 'Hello there' });
  assert.ok(providerCalls[0]!.system.includes(IMMUTABLE_DEFT_PLATFORM_POLICY));
});

// The request exactly as the daily standup sends it (standup-automation.ts).
const standupEvidence = [
  { source_id: 'task:1', kind: 'active_task', text: 'MKT-1 Read-only rollout is in progress with Lina.' },
  { source_id: 'space:1', kind: 'chat_activity', text: '3 messages were posted in #launch.' },
];
const realStandupCall = {
  orgId, userId, orgName: 'Tool policy org', mode: 'chat_mention' as const, skipVerification: true, maxIterations: 2, toolPolicy: 'none' as const,
  systemPromptOverride: 'You are Defty preparing the daily standup. Use only the supplied evidence. Do not invent people, work, blockers, or source IDs. Do not call tools. Return JSON only.',
  content: `Return JSON only with keys done, in_progress, blocked. Each value is an array of {"text": string, "source_ids": string[]}. Keep each text under 180 characters and cite at least one supplied source per item.${String.fromCharCode(10).repeat(2)}Evidence:${String.fromCharCode(10)}${JSON.stringify(standupEvidence)}`,
};

test('toolPolicy none rejects a stated approval requirement on the real standup request, even JSON-escaped', async () => {
  const escapedA = `${String.fromCharCode(92)}u0061`;
  for (const text of [
    JSON.stringify({ done: [], in_progress: [{ text: 'Project lead approval is required for MKT-1.', source_ids: ['task:1'] }], blocked: [] }),
    `{"done":[],"in_progress":[{"text":"MKT-1 needs ${escapedA}pproval from Lina.","source_ids":["task:1"]}],"blocked":[]}`,
  ]) {
    providerCalls.length = 0;
    nextResponses = [{ content: [{ type: 'text', text }], stop_reason: 'end_turn' }];
    await assert.rejects(runAgentQuery(realStandupCall as any), /could not be verified/i);
    assert.equal(providerCalls.length, 1);
    assert.equal(counters.execute, 0);
  }
});

test('toolPolicy none returns a grounded draft on the real standup request', async () => {
  const draft = JSON.stringify({ done: [], in_progress: [{ text: 'MKT-1 Read-only rollout is in progress with Lina.', source_ids: ['task:1'] }], blocked: [] });
  nextResponses = [{ content: [{ type: 'text', text: draft }], stop_reason: 'end_turn' }];
  const response = await runAgentQuery(realStandupCall as any);
  assert.equal(response.text, draft);
  assert.deepEqual(counters, { installed: 0, mcp: 0, execute: 0, retrieve: 0 });
});

test('A1: a model\'s write_canvas call gets the retired tool result naming edit_document, before any executor, and queues nothing', async () => {
  const canvasCall = { content: 'Rewrite the team canvas', orgId, userId, orgName: 'Tool policy org', maxIterations: 2, skipVerification: true };
  for (const mode of ['chat_mention', 'background'] as const) {
    // The same turn with no tool call: what the run reaches the executor for anyway (the Module discovery prefetch).
    for (const key of Object.keys(counters) as Array<keyof typeof counters>) counters[key] = 0;
    nextResponses = [{ content: [{ type: 'text', text: 'Nothing to do.' }], stop_reason: 'end_turn' }];
    await runAgentQuery({ ...canvasCall, mode });
    const baseline = counters.execute;

    providerCalls.length = 0;
    for (const key of Object.keys(counters) as Array<keyof typeof counters>) counters[key] = 0;
    nextResponses = [
      toolUse('write_canvas', { space_name: 'team', title: 'Canvas', content: 'Rewritten canvas' }),
      { content: [{ type: 'text', text: 'I will use edit_document.' }], stop_reason: 'end_turn' },
    ];
    const response = await runAgentQuery({ ...canvasCall, mode });
    assert.ok(!providerCalls[0]!.tools.some((tool) => tool.name === 'write_canvas'), `${mode}: the model is not offered write_canvas`);
    const results = (providerCalls[1]?.messages as Array<{ role: string; content: unknown }> | undefined ?? [])
      .flatMap((message) => (message.role === 'user' && Array.isArray(message.content) ? message.content as Array<Record<string, any>> : []))
      .filter((block) => block.type === 'tool_result' && block.tool_use_id === 'tu-write_canvas');
    assert.equal(results.length, 1, `${mode}: the model gets one tool result`);
    assert.equal(results[0]!.is_error, true, mode);
    const { result } = JSON.parse(String(results[0]!.content)) as { result: { code?: string; error?: string } };
    assert.equal(result.code, 'TOOL_RETIRED', `${mode}: ${JSON.stringify(result)}`);
    assert.match(result.error ?? '', /edit_document/, mode);
    assert.equal(counters.execute, baseline, `${mode}: the call never reached the tool executor`);
    assert.deepEqual(response.pendingActions, [], `${mode}: no agent_actions row is queued`);
    const calls = response.executedActions.filter((action: { action: string }) => action.action === 'write_canvas');
    assert.deepEqual(calls.map((action: { actionId: unknown; success: boolean }) => [action.actionId, action.success]), [[null, false]],
      `${mode}: recorded as a refused call, with no action row`);
    assert.ok(!JSON.stringify([response.assistantBlocks, response.executedActions]).includes('Rewritten canvas'), `${mode}: the run keeps no canvas text`);
  }
});
