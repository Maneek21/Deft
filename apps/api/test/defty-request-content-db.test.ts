/**
 * What Defty sends to the model with each request: the instructions, in an
 * order the provider's prompt cache can reuse, and the tools offered.
 *
 * The provider's HTTP call is a stub; the runner and the database are real.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/defty-request-content-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import pg from 'pg';

let provider: 'anthropic' | 'openai' = 'anthropic';
let progress: string[] = [];
const actualAiConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualAiConfig,
  resolveReasonProvider: async () => ({ provider, model: 'test-model', apiKey: 'test-key' }),
} });
const actualSocket = await import('../src/socket.js');
mock.module(new URL('../src/socket.ts', import.meta.url).href, { namedExports: {
  ...actualSocket, emitTaskAgentProgress: (_org: string, payload: { step_description: string }) => { progress.push(payload.step_description); },
} });
const { runAgentQuery } = await import('../src/lib/agent-runner.js');
const { closeDb } = await import('../src/lib/db.js');

type Step = { tools?: string[]; input?: Record<string, unknown>; text?: string };
type Sent = { system: Array<{ text: string; cache_control?: unknown }>; tools: Array<{ name: string; description?: string }>; messages: any[] };
let script: Step[] = [];
let sent: Sent[] = [];
mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
  sent.push(JSON.parse(String(init.body)));
  const step = script[sent.length - 1] ?? { text: 'Done.' };
  if (provider === 'openai') {
    return Response.json({ choices: [{ message: { role: 'assistant', content: step.text }, finish_reason: 'stop' }] });
  }
  return Response.json({
    id: 'reply', type: 'message', role: 'assistant', model: 'test-model', usage: { input_tokens: 1, output_tokens: 1 },
    content: step.tools
      ? step.tools.map((name, i) => ({ type: 'tool_use', id: `call-${sent.length}-${i}`, name, input: step.input ?? {} }))
      : [{ type: 'text', text: step.text }],
    stop_reason: step.tools ? 'tool_use' : 'end_turn',
  });
});

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), asker = randomUUID();

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@request-content.test',$1)`, [asker]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), org, asker]);
});

after(async () => {
  await c.query('DELETE FROM module_installations WHERE org_id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM app_installations WHERE org_id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM org_members WHERE org_id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=$1', [asker]).catch(() => undefined);
  await c.end();
  await closeDb();
});

async function ask(content: string, steps: Step[], place: 'room' | 'dm', more: Partial<Parameters<typeof runAgentQuery>[0]> = {}) {
  script = steps;
  sent = [];
  progress = [];
  const shared = place === 'room';
  return runAgentQuery({
    orgId: org, orgName: 'Request content', userId: asker, content, mode: 'chat_mention', skipVerification: true, conversationId: place,
    audience: { orgId: org, conversationId: place, askerId: asker, shared,
      readerIds: shared ? [asker, 'reader'] : [asker], narrowReaderIds: [], agentProjectScopes: [] },
    spaceContext: { type: shared ? 'public' : 'dm', name: place },
    ...more,
  });
}

const offered = (request = sent[0]!) => request.tools.map((tool) => tool.name);

for (const place of ['room', 'dm'] as const) {
  test(`${place}: the current time comes last, after the part marked for the prompt cache`, async () => {
    await ask('Hello there', [{ text: 'Hello.' }], place);
    const first = sent[0]!.system;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await ask('Hello there', [{ text: 'Hello.' }], place);
    const second = sent[0]!.system;
    assert.equal(first.length, 2);
    assert.ok(first[0]!.cache_control, 'the marker ends the stable part');
    assert.equal(first[1]!.cache_control, undefined);
    assert.equal(first[0]!.text, second[0]!.text, 'the stable part is the same on the next turn');
    assert.match(first[1]!.text, /^\nCurrent time: \S+Z\. User\/workspace timezone: \S+\. Resolve relative dates and times in this timezone unless the user explicitly supplies another one\.$/);
    assert.notEqual(first[1]!.text, second[1]!.text);
  });
}

const { ACTION_TOOLS, AGENT_TOOLS, CALENDAR_READ_TOOLS } = await import('../src/lib/agent-tools.js');
const { SHARED_CONVERSATION_REFUSAL, SHARED_CONVERSATION_TOOLS } = await import('../src/lib/defty-audience.js');
const ASK_TOOL = 'ask_in_direct_message';
const instructions = () => sent[0]!.system.map((block) => block.text).join('');

test('room: only tools that can run there are offered, and the instructions point to a direct message for the rest', async () => {
  await ask('Hello there', [{ text: 'Hello.' }], 'room');
  assert.deepEqual(offered().filter((name) => !ACTION_TOOLS.has(name) && !SHARED_CONVERSATION_TOOLS.has(name)), [ASK_TOOL]);
  // A plan is written in the answer, here and in a direct message.
  for (const name of SHARED_CONVERSATION_TOOLS) assert.equal(offered().includes(name), name !== 'create_plan', name);
  for (const name of ['create_task', 'assign_task', 'post_message', 'edit_document']) assert.ok(offered().includes(name), `${name} is still offered`);
  assert.match(instructions(), /are not offered here: if the request needs one, call ask_in_direct_message\./);
});

test('room: summing up the conversation itself is done here, not in a direct message', async () => {
  await ask('Sum up the day in here', [{ text: 'Quiet.' }], 'room');
  assert.match(instructions(), /For a summary of this conversation or its day, call search_messages without a query and with limit 50/);
  await ask('Sum up the day', [{ text: 'Quiet.' }], 'dm');
  assert.doesNotMatch(instructions(), /For a summary of this conversation/);
});

test('direct message: every lookup is offered, with no line about the ones left out of rooms', async () => {
  await ask('Hello there', [{ text: 'Hello.' }], 'dm');
  for (const name of ['search_members', 'get_team_workload', 'recall', 'check_calendar', 'read_sheet_range']) assert.ok(offered().includes(name), name);
  assert.doesNotMatch(instructions(), /not offered here/);
  assert.ok(!offered().includes(ASK_TOOL));
  assert.doesNotMatch(instructions(), /ask_in_direct_message/);
});

test('ask_in_direct_message is only offered in a shared conversation: not in a run without tools, nor in the general tool lists', async () => {
  assert.ok(![...AGENT_TOOLS, ...CALENDAR_READ_TOOLS].some((tool) => tool.name === ASK_TOOL), 'MCP and plans are built from these');
  assert.ok(!ACTION_TOOLS.has(ASK_TOOL) && !SHARED_CONVERSATION_TOOLS.has(ASK_TOOL));
  await ask('Hello there', [{ text: 'Hello.' }], 'room', { toolPolicy: 'none' });
  assert.deepEqual(sent[0]!.tools ?? [], []);
  assert.doesNotMatch(instructions(), /ask_in_direct_message/);
});

test('room: a request that needs a lookup not offered there is answered with the fixed refusal', async () => {
  const words = 'I can\'t look that up here. Please ask me in a direct message.';
  for (const content of ['Find the contact record for Acme', 'Who is busy this week?', 'Only tell me who is busy this week, do not change anything']) {
    const result = await ask(content, [{ tools: [ASK_TOOL] }, { text: words }, { text: words }], 'room');
    for (const request of sent) assert.ok(offered(request).includes(ASK_TOOL), content);
    const refused = JSON.parse(sent[1]!.messages.at(-1).content[0].content);
    assert.equal(refused.code, 'SHARED_CONVERSATION_READ_UNAVAILABLE', content);
    assert.equal(result.text, SHARED_CONVERSATION_REFUSAL);
    assert.equal(result.sharedConversationRefused, true);
    assert.deepEqual(result.citations, []);
  }
});

test('room: the reply\'s own words do not decide the refusal, only a call does', async () => {
  const words = 'I can\'t look that up here. Please ask me in a direct message.';
  const result = await ask('Find the contact record for Acme', [{ text: words }, { text: words }], 'room');
  assert.match(result.text, /^I could not verify the workspace facts/);
  assert.equal(result.sharedConversationRefused, undefined);
});

test('room: the live progress line does not show the tool name', async () => {
  await ask('Who is busy this week?', [{ tools: [ASK_TOOL] }, { tools: [ASK_TOOL, 'search_tasks'] }, { text: 'Nobody.' }], 'room', { taskId: 'task' });
  assert.ok(progress.includes('Checking what can be answered here'));
  assert.ok(progress.includes('Using search_tasks'), progress.join(' | '));
  assert.ok(!progress.some((line) => line.includes(ASK_TOOL)));
});

test('room: a question about App actions is answered with the fixed refusal', async () => {
  const result = await ask('Which App actions can you run?', [{ text: 'None that I know of.' }], 'room');
  assert.equal(result.text, SHARED_CONVERSATION_REFUSAL);
});

test('room: a request that needs records and got no lookup still says it could not verify', async () => {
  const result = await ask('Find the task for the renewal', [{ text: 'It is done.' }, { text: 'It is done.' }], 'room');
  assert.match(result.text, /^I could not verify the workspace facts/);
});

test('room: a tool that was not offered is still refused when the model calls it, also for a read-only request', async () => {
  for (const content of ['Who is busy this week?', 'Only tell me who is busy this week, do not change anything']) {
    const result = await ask(content, [{ tools: ['get_team_workload'] }, { text: 'Rui is busy.' }], 'room');
    const answer = sent[1]!.messages.at(-1).content[0];
    assert.equal(answer.is_error, true);
    assert.equal(JSON.parse(answer.content).code, 'SHARED_CONVERSATION_READ_UNAVAILABLE', content);
    assert.equal(result.text, SHARED_CONVERSATION_REFUSAL);
  }
});

const { APP_TOOL_NAMES } = await import('../src/lib/agent-tools.js');
const offeredAppTools = () => offered().filter((name) => APP_TOOL_NAMES.has(name));

test('App tools are offered only once the workspace has an App', async () => {
  assert.ok(APP_TOOL_NAMES.has('app_runtime_action_request'));
  for (const place of ['room', 'dm'] as const) {
    await ask('Hello there', [{ text: 'Hello.' }], place);
    assert.deepEqual(offeredAppTools(), [], place);
    // Runs of connected tools exist without an App, so app_run_get stays where it can run.
    assert.deepEqual(offered().filter((name) => /^(?:app|module|capability)_/.test(name)), place === 'dm' ? ['app_run_get'] : [], place);
  }
  assert.match(JSON.stringify(sent[0]!.messages), /\\"modules\\":\[\]/, 'the model is still told that no App is installed');

  await c.query(`INSERT INTO module_installations(id,org_id,module_id,slug,source,installed_by_actor_type,installed_by_actor_id,updated_by_actor_type,updated_by_actor_id)
    VALUES($1,$2,'test.app','test-app','sideloaded','user',$3,'user',$3)`, [randomUUID(), org, asker]);
  await ask('Hello there', [{ text: 'Hello.' }], 'dm');
  assert.deepEqual(new Set(offeredAppTools()), APP_TOOL_NAMES, 'on the next request, all of them');
  await ask('Hello there', [{ text: 'Hello.' }], 'room');
  assert.ok(offeredAppTools().includes('module_record_create'), 'a room offers the App changes that can be proposed there');

  await c.query(`UPDATE module_installations SET is_deleted=true, deleted_at=now(), deleted_by_actor_type='user', deleted_by_actor_id=$2 WHERE org_id=$1`, [org, asker]);
  await ask('Hello there', [{ text: 'Hello.' }], 'dm');
  assert.deepEqual(offeredAppTools(), [], 'gone again once the App is removed');
});

test('direct message without an App: a question about App actions can still be checked', async () => {
  await ask('Which App actions can you run?', [{ tools: ['app_runtime_action_list'] }, { text: 'There are no App actions here.' }], 'dm');
  assert.ok(offered().includes('app_runtime_action_list'));
});

test('direct message without an App: a request for a record can still search, and is answered from the empty search', async () => {
  const content = 'Find the contact record for Acme';
  const answer = 'I found no contact record for Acme.';
  const result = await ask(content, [{ tools: ['module_record_search'], input: { query: 'Acme' } }, { text: answer }], 'dm');
  assert.deepEqual(new Set(offeredAppTools()), APP_TOOL_NAMES);
  assert.notEqual(sent[1]!.messages.at(-1).content[0].is_error, true, 'the search ran');
  assert.equal(result.text, answer);
  await ask(content, [{ tools: [ASK_TOOL] }, { text: answer }], 'room');
  assert.deepEqual(offeredAppTools(), [], 'a room cannot search records, so its request stays small');
});

test('App tools follow the state of an installed App: offered when active or disabled, not when staged or failed', async () => {
  const id = randomUUID();
  const install = async (state: string) => {
    await c.query('BEGIN');
    // Only the state matters here, so the version it points at is not made.
    await c.query("SET LOCAL session_replication_role = 'replica'");
    await c.query('DELETE FROM app_installations WHERE org_id=$1', [org]);
    await c.query(`INSERT INTO app_installations(id,org_id,app_id,lineage_key,lineage_authority_type,lineage_authority_id,source,state,active_version_id,disabled_at,
        installed_by_actor_type,installed_by_actor_id,updated_by_actor_type,updated_by_actor_id)
      VALUES($1,$2,'test.state','test.state','local_user',$3,'local',$4,$5,$6,'human',$3,'human',$3)`,
    [id, org, asker, state, ['active', 'disabled'].includes(state) ? randomUUID() : null, state === 'disabled' ? new Date() : null]);
    await c.query('COMMIT');
  };
  for (const [state, expected] of [['staged', false], ['active', true], ['failed', false], ['disabled', true]] as const) {
    await install(state);
    await ask('Hello there', [{ text: 'Hello.' }], 'dm');
    assert.deepEqual(new Set(offeredAppTools()), expected ? APP_TOOL_NAMES : new Set(), state);
  }
  await c.query('DELETE FROM app_installations WHERE org_id=$1', [org]);
});

const {
  NATIVE_MENTION_AGENT_GUIDANCE,
  NATIVE_MENTION_AGENT_TOOL_SCHEMAS,
  NATIVE_MENTION_CONTENT_GUIDANCE,
  NATIVE_MENTION_PERSON_GUIDANCE,
} = await import('../src/lib/native-mention-agent-contract.js');
const { toolSchemas: mcpToolSchemas } = await import('../src/lib/mcp-tools/index.js');

test('the instructions name the calendar, App record and mention tools only when they are offered', async () => {
  const says = () => ({
    calendar: instructions().includes('check_calendar'),
    records: /module_record_\w+/.test(instructions()),
    mentions: instructions().includes(NATIVE_MENTION_PERSON_GUIDANCE),
  });
  const mentionsBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  try {
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
    await ask('Hello there', [{ text: 'Hello.' }], 'dm');
    assert.deepEqual(says(), { calendar: true, records: false, mentions: true }, 'direct message without an App');
    assert.doesNotMatch(JSON.stringify(sent[0]!.messages), /module_schema_get/);
    await ask('Find the contact record for Acme', [{ text: 'None.' }], 'dm');
    assert.deepEqual(says(), { calendar: true, records: true, mentions: true }, 'direct message with the App tools');
    assert.match(JSON.stringify(sent[0]!.messages), /call module_schema_get before reading records/);
    await ask('Hello there', [{ text: 'Hello.' }], 'room');
    assert.deepEqual(says(), { calendar: false, records: false, mentions: false }, 'room');
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'false';
    await ask('Hello there', [{ text: 'Hello.' }], 'dm');
    assert.equal(says().mentions, false, 'mentions switched off');
  } finally {
    if (mentionsBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = mentionsBefore;
  }
});

test('native mention rules appear once per request whenever native_mentions_search is offered, while MCP schemas stay unchanged', async (t) => {
  const mentionsBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  const agentUserId = randomUUID();
  const employeeId = randomUUID();
  const projectId = randomUUID();
  t.after(async () => {
    if (mentionsBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = mentionsBefore;
    await c.query('DELETE FROM agent_employees WHERE id=$1', [employeeId]).catch(() => undefined);
    await c.query('DELETE FROM org_members WHERE org_id=$1 AND user_id=$2', [org, agentUserId]).catch(() => undefined);
    await c.query('DELETE FROM users WHERE id=$1', [agentUserId]).catch(() => undefined);
    await c.query('DELETE FROM projects WHERE id=$1', [projectId]).catch(() => undefined);
  });

  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  await c.query(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$1||'@agent.test','Scoped Agent','agent',true)`, [agentUserId]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), org, agentUserId]);
  await c.query(`INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Scoped Project','SCP',$3)`, [projectId, org, asker]);
  await c.query(
    `INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,created_by,is_byoa,runtime_kind,project_ids,disabled_tools)
     VALUES($1,$2,$3,'Scoped Agent',$4,'custom','Scoped agent prompt.',$5,false,'custom_mcp',$6,$7)`,
    [employeeId, org, agentUserId, `scoped-${employeeId}`, asker, [projectId], []],
  );

  const guidanceMarker = 'Required workflow before writing or proposing referenced content:';
  const countInRequest = (request = sent[0]!) => JSON.stringify(request).split(guidanceMarker).length - 1;

  // An ordinary direct message: the rules are in the request once.
  await ask('Hello there', [{ text: 'Hello.' }], 'dm');
  assert.ok(offered().includes('native_mentions_search'));
  assert.ok(instructions().includes(NATIVE_MENTION_PERSON_GUIDANCE));
  assert.equal(countInRequest(), 1, 'native mention guidance appears once across instructions and tool definitions');

  const searchTool = sent[0]!.tools.find((tool) => tool.name === 'native_mentions_search');
  assert.ok(searchTool?.description);
  assert.ok(searchTool.description.startsWith('Find authorized people, agents, tasks and wikis. Copy the exact returned token into existing governed content writes; never invent IDs or use display labels as identity.'));
  assert.ok(!searchTool.description.includes(NATIVE_MENTION_PERSON_GUIDANCE));
  assert.ok(!searchTool.description.includes(NATIVE_MENTION_AGENT_GUIDANCE));
  assert.ok(!searchTool.description.includes('read:workspace'));
  assert.match(searchTool.description, /instructions/i);

  // A search's result comes back without a second copy.
  await ask('Hello there', [{ tools: ['native_mentions_search'], input: { query: '' } }, { text: 'Hello.' }], 'dm');
  assert.equal(sent.length, 2);
  assert.match(JSON.stringify(sent[1]!.messages.at(-1)), /enabled/);
  assert.equal(countInRequest(sent[1]!), 1, 'the request after a search sends guidance once');

  // Every run variant that offers native_mentions_search must include the guidance once.
  await ask('Only list my open tasks, do not change anything', [{ text: 'None.' }], 'dm');
  assert.ok(offered().includes('native_mentions_search'), 'read-only DM offers search');
  assert.ok(instructions().includes(NATIVE_MENTION_PERSON_GUIDANCE), 'read-only DM includes guidance');
  assert.equal(countInRequest(), 1, 'read-only DM sends guidance once');

  await ask('Check wiki details', [{ text: 'Checked.' }], 'dm', { mode: 'background', systemPromptOverride: 'Answer briefly.' });
  assert.ok(offered().includes('native_mentions_search'), 'background workflow run offers search');
  assert.ok(instructions().includes(NATIVE_MENTION_PERSON_GUIDANCE), 'background workflow run includes guidance');
  assert.equal(countInRequest(), 1, 'background workflow run sends guidance once');

  await ask('Hello there', [{ text: 'Hello.' }], 'dm', { agentEmployeeId: employeeId });
  assert.ok(offered().includes('native_mentions_search'), 'project-scoped agent offers search');
  assert.ok(instructions().includes(NATIVE_MENTION_PERSON_GUIDANCE), 'project-scoped agent includes guidance');
  assert.equal(countInRequest(), 1, 'project-scoped agent sends guidance once');

  // Disabling only native_mentions_resolve still offers native_mentions_search, so instructions must still hold the rules.
  await c.query('UPDATE agent_employees SET disabled_tools=$2 WHERE id=$1', [employeeId, ['native_mentions_resolve']]);
  await ask('Hello there', [{ text: 'Hello.' }], 'dm', { agentEmployeeId: employeeId });
  assert.ok(offered().includes('native_mentions_search'), 'employee with resolve disabled still offers search');
  assert.ok(!offered().includes('native_mentions_resolve'));
  assert.ok(instructions().includes(NATIVE_MENTION_PERSON_GUIDANCE), 'instructions still include guidance when only search is offered');
  assert.equal(countInRequest(), 1, 'single-tool employee run sends guidance once');

  // Disabling native_mentions_search omits both the tool and the guidance.
  await c.query('UPDATE agent_employees SET disabled_tools=$2 WHERE id=$1', [employeeId, ['native_mentions_search']]);
  await ask('Hello there', [{ text: 'Hello.' }], 'dm', { agentEmployeeId: employeeId });
  assert.ok(!offered().includes('native_mentions_search'));
  assert.ok(!instructions().includes(NATIVE_MENTION_PERSON_GUIDANCE));
  assert.equal(countInRequest(), 0);

  // MCP clients continue to receive the exported schemas unchanged, with full agent guidance and scopes.
  for (const expected of NATIVE_MENTION_AGENT_TOOL_SCHEMAS) {
    const actual = mcpToolSchemas.find((tool) => tool.name === expected.name);
    assert.deepEqual(actual, expected, `MCP schema for ${expected.name} is unchanged`);
  }
  const mcpSearch = mcpToolSchemas.find((tool) => tool.name === 'native_mentions_search');
  assert.ok(mcpSearch?.description.includes(NATIVE_MENTION_AGENT_GUIDANCE));
  assert.ok(mcpSearch?.description.includes('Requires read:workspace plus read:tasks/read:wiki for those types.'));
  const postMessageProps = AGENT_TOOLS.find((tool) => tool.name === 'post_message')!.input_schema.properties as Record<string, { description?: string }>;
  assert.ok(postMessageProps.content?.description?.includes(NATIVE_MENTION_CONTENT_GUIDANCE));
});

test('a workflow\'s own instructions go before the time, which stays last and outside the cached part', async () => {
  await ask('Hello there', [{ text: 'Hello.' }], 'dm', { systemPromptOverride: 'Answer as the standup writer.' });
  const [stable, time, ...rest] = sent[0]!.system;
  assert.deepEqual(rest, []);
  assert.ok(stable!.cache_control);
  assert.match(stable!.text, /Answer as the standup writer\./);
  assert.match(time!.text, /^\nCurrent time: /);
  assert.equal(time!.cache_control, undefined);
});

test('another provider receives the whole instructions, the time included', async () => {
  await ask('Hello there', [{ text: 'Hello.' }], 'dm');
  const [stable] = sent[0]!.system;
  provider = 'openai';
  try {
    await ask('Hello there', [{ text: 'Hello.' }], 'dm');
    const { role, content: whole } = sent[0]!.messages[0];
    assert.equal(role, 'system');
    assert.ok(whole.startsWith(stable!.text));
    assert.match(whole.slice(stable!.text.length), /^\nCurrent time: \S+Z\. User\/workspace timezone: \S+\. Resolve relative dates .* another one\.$/);
  } finally {
    provider = 'anthropic';
  }
});

test('every further call of an answer starts with the whole call before it, and marks its own end', async () => {
  await ask('Which tasks are open?', [
    { tools: ['search_tasks', 'search_messages'], input: { query: 'open' } }, { tools: ['list_projects'] }, { tools: ['search_documents'], input: { query: 'open' } }, { text: 'Nothing is open.' },
  ], 'dm');
  assert.equal(sent.length, 4);
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value, (key, item) => key === 'cache_control' ? undefined
    : key === 'content' && typeof item === 'string' ? [{ type: 'text', text: item }] : item)) as Sent;
  sent.forEach((request, i) => {
    assert.ok(request.messages.at(-1).content.at(-1).cache_control, 'the end is marked');
    assert.equal(JSON.stringify(request).split('"cache_control"').length - 1, 3);
    if (i === 0) return;
    const previous = plain(sent[i - 1]), current = plain(request);
    assert.deepEqual([current.tools, current.system, current.messages.slice(0, previous.messages.length)], [previous.tools, previous.system, previous.messages]);
  });
  // What the answer costs in input, as characters / 4 at the uncached price: five-minute writes 1.25, reads 0.05 (Claude Sonnet 5.5).
  const size = (value: unknown) => JSON.stringify(value).length / 4;
  const fixed = size(sent[0]!.tools) + size(sent[0]!.system[0]);
  const conversation = sent.map((request) => size(request.messages) + size(request.system[1]));
  const before = conversation.reduce((sum, tokens) => sum + tokens, 0);
  const now = conversation.reduce((sum, tokens, i) => sum + 1.25 * (tokens - (conversation[i - 1] ?? 0)) + 0.05 * (conversation[i - 1] ?? 0), 0);
  console.log(`fixed part ${Math.round(fixed)} tokens; conversation over ${sent.length} calls ${Math.round(before)} -> ${Math.round(now)}`);
  assert.ok(now < before);
});
