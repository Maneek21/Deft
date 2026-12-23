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

const actualAiConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualAiConfig,
  resolveReasonProvider: async () => ({ provider: 'anthropic', model: 'test-model', apiKey: 'test-key' }),
} });
const { runAgentQuery } = await import('../src/lib/agent-runner.js');
const { closeDb } = await import('../src/lib/db.js');

type Step = { tools?: string[]; text?: string };
type Sent = { system: Array<{ text: string; cache_control?: unknown }>; tools: Array<{ name: string }>; messages: any[] };
let script: Step[] = [];
let sent: Sent[] = [];
mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
  sent.push(JSON.parse(String(init.body)));
  const step = script[sent.length - 1] ?? { text: 'Done.' };
  return Response.json({
    id: 'reply', type: 'message', role: 'assistant', model: 'test-model', usage: { input_tokens: 1, output_tokens: 1 },
    content: step.tools
      ? step.tools.map((name, i) => ({ type: 'tool_use', id: `call-${sent.length}-${i}`, name, input: {} }))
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
  await c.query('DELETE FROM org_members WHERE org_id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=$1', [asker]).catch(() => undefined);
  await c.end();
  await closeDb();
});

async function ask(content: string, steps: Step[], place: 'room' | 'dm') {
  script = steps;
  sent = [];
  const shared = place === 'room';
  return runAgentQuery({
    orgId: org, orgName: 'Request content', userId: asker, content, mode: 'chat_mention', skipVerification: true, conversationId: place,
    audience: { orgId: org, conversationId: place, askerId: asker, shared,
      readerIds: shared ? [asker, 'reader'] : [asker], narrowReaderIds: [], agentProjectScopes: [] },
    spaceContext: { type: shared ? 'public' : 'dm', name: place },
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

const { ACTION_TOOLS } = await import('../src/lib/agent-tools.js');
const { SHARED_CONVERSATION_REFUSAL, SHARED_CONVERSATION_TOOLS } = await import('../src/lib/defty-audience.js');
const instructions = () => sent[0]!.system.map((block) => block.text).join('');

test('room: only tools that can run there are offered, and the instructions point to a direct message for the rest', async () => {
  await ask('Hello there', [{ text: 'Hello.' }], 'room');
  assert.deepEqual(offered().filter((name) => !ACTION_TOOLS.has(name) && !SHARED_CONVERSATION_TOOLS.has(name)), []);
  for (const name of SHARED_CONVERSATION_TOOLS) assert.ok(offered().includes(name), `${name} is still offered`);
  for (const name of ['create_task', 'assign_task', 'post_message', 'edit_document']) assert.ok(offered().includes(name), `${name} is still offered`);
  assert.match(instructions(), /are not offered here: if the request needs one, tell the person to ask you in a direct message\./);
});

test('direct message: every lookup is offered, with no line about the ones left out of rooms', async () => {
  await ask('Hello there', [{ text: 'Hello.' }], 'dm');
  for (const name of ['search_members', 'get_team_workload', 'recall', 'check_calendar', 'read_sheet_range']) assert.ok(offered().includes(name), name);
  assert.doesNotMatch(instructions(), /not offered here/);
});

test('room: a request that needs a lookup not offered there is answered with the fixed refusal', async () => {
  const words = 'I can\'t look that up here. Please ask me in a direct message.';
  const result = await ask('Find the contact record for Acme', [{ text: words }, { text: words }], 'room');
  assert.equal(result.text, SHARED_CONVERSATION_REFUSAL);
  assert.equal(result.sharedConversationRefused, true);
  assert.deepEqual(result.citations, []);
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
  for (const place of ['room', 'dm'] as const) {
    await ask('Hello there', [{ text: 'Hello.' }], place);
    assert.deepEqual(offeredAppTools(), [], place);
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
