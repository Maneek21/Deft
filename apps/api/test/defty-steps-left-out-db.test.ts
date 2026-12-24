import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, mock } from 'node:test';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// A request with several steps: each write gets its own card, or the reply
// names it. The handler, the runner and the database are real; the model is not.
type Call = { name: string; input: Record<string, unknown> };
let turns: Array<{ calls?: Call[]; text?: string }> = [];
let asked = 0;
const actualLlm = await import('../src/lib/agent-llm.js');
mock.module(new URL('../src/lib/agent-llm.ts', import.meta.url).href, { namedExports: { ...actualLlm,
  createAgentMessage: async () => {
    const turn = turns[asked++] ?? { text: 'Done.' };
    return turn.calls
      ? { content: turn.calls.map((call, index) => ({ type: 'tool_use', id: `call-${asked}-${index}`, ...call })), stop_reason: 'tool_use' }
      : { content: [{ type: 'text', text: turn.text ?? '' }], stop_reason: 'end_turn' };
  },
} });
const { closeDb } = await import('../src/lib/db.js');
const { ensureDeftyMembership } = await import('../src/lib/ensure-defty-membership.js');
const { handleAgentReply } = await import('../src/workers/handlers/agent-reply.js');

const url = safeTestDatabaseUrl();
const skip = { skip: !url };
const s = randomUUID().slice(0, 8);
const orgId = randomUUID(), ownerId = randomUUID(), projectId = randomUUID(), taskId = randomUUID(), roomId = randomUUID(), dmId = randomUUID();
let client: pg.Client;

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$2,$3)', [orgId, 'Made-up studio', `steps-${s}`]);
  await client.query("INSERT INTO users (id,name,email,kind,is_agent) VALUES ($1,'Made-up owner',$2,'human',false)", [ownerId, `steps-${s}@example.test`]);
  await client.query("INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'owner',true)", [randomUUID(), orgId, ownerId]);
  const agentId = await ensureDeftyMembership(orgId);
  await client.query("INSERT INTO spaces (id,org_id,name,type,created_by) VALUES ($1,$2,'random','public',$3), ($4,$2,'Defty','dm',$3)", [roomId, orgId, ownerId, dmId]);
  for (const [space, person] of [[roomId, ownerId], [dmId, ownerId], [dmId, agentId]]) await client.query('INSERT INTO space_members (id,space_id,user_id) VALUES ($1,$2,$3)', [randomUUID(), space, person]);
  await client.query("INSERT INTO projects (id,org_id,name,prefix,lead_id,task_counter) VALUES ($1,$2,'Beacon','BCN',$3,17)", [projectId, orgId, ownerId]);
  await client.query("INSERT INTO tasks (id,org_id,project_id,number,title,created_by,status) VALUES ($1,$2,$3,17,'Test C',$4,'backlog')", [taskId, orgId, projectId, ownerId]);
});

after(async () => {
  if (client) {
    // The workspace of this file goes, whatever the handler wrote in it.
    await client.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [[roomId, dmId]]);
    const { rows } = await client.query("SELECT c.table_name AS name FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name) WHERE c.table_schema = 'public' AND c.column_name = 'org_id' AND t.table_type = 'BASE TABLE'");
    let left: string[] = rows.map((row) => row.name);
    // One table can hold what another points at, so those that refuse are tried again.
    for (let before = -1; left.length && left.length !== before;) {
      before = left.length;
      const refused: string[] = [];
      for (const table of left) await client.query(`DELETE FROM "${table}" WHERE org_id = $1`, [orgId]).catch(() => { refused.push(table); });
      left = refused;
    }
    await client.query('DELETE FROM orgs WHERE id = $1', [orgId]);
    await client.query('DELETE FROM users WHERE id = $1', [ownerId]);
    await client.end();
  }
  await closeDb();
});

const THREE = 'Set the priority of Test C to p1, move it to To do, then post a summary in #random';
const priority = { name: 'set_priority', input: { task_identifier: 'BCN-17', priority: 'p1' } };
const status = { name: 'update_task_status', input: { task_identifier: 'BCN-17', new_status: 'todo' } };
const post = { name: 'post_message', input: { space_name: 'random', content: 'Test C is up next.' } };
const NOTE = /on a card yet/;
const named = (step: string) => `This step is not on a card yet:\n- ${step}\n\nAsk me for it again on its own.`;

type Run = (requestId: string) => Promise<Record<string, unknown>>;
async function ask(content: string, script: typeof turns, run?: Run): Promise<{ text: string; cards: Array<{ action: string; approval_status: string }> }> {
  turns = script;
  asked = 0;
  const messageId = randomUUID();
  await client.query('INSERT INTO messages (id,org_id,space_id,user_id,content) VALUES ($1,$2,$3,$4,$5)', [messageId, orgId, dmId, ownerId, content]);
  await handleAgentReply({ id: randomUUID(), name: 'agent-reply', attempts: 0, data: { orgId, spaceId: dmId, messageId, userId: ownerId, content } }, { io: null, ...(run ? { runQuery: (async () => run(messageId)) as never } : {}) });
  const { rows } = await client.query("SELECT id, content FROM messages WHERE space_id = $1 AND metadata->>'reply_to_message_id' = $2", [dmId, messageId]);
  assert.equal(rows.length, 1);
  const cards = (await client.query('SELECT action, approval_status FROM agent_actions WHERE message_id = $1 ORDER BY action', [rows[0].id])).rows;
  const task = (await client.query('SELECT status, priority FROM tasks WHERE id = $1', [taskId])).rows[0];
  assert.deepEqual([task.status, cards.every((card) => card.approval_status === 'pending')], ['backlog', true], 'nothing runs before it is approved');
  assert.equal((await client.query('SELECT count(*)::int AS n FROM messages WHERE space_id = $1', [roomId])).rows[0].n, 0, 'nothing is posted');
  return { text: String(rows[0].content), cards };
}
const text = 'I set that up. The approval card is below this message.';

test('fewer cards than steps, and nothing turned down: nothing is added', skip, async () => {
  for (const calls of [[priority], [priority, status]]) {
    const { text: reply, cards } = await ask(THREE, [{ calls }, { text }]);
    assert.equal(cards.length, calls.length);
    assert.doesNotMatch(reply, NOTE);
  }
});

test('three steps asked, three cards: nothing is added', skip, async () => {
  const { text: reply, cards } = await ask(THREE, [{ calls: [priority] }, { calls: [status, post] }, { text }]);
  assert.deepEqual(cards.map((card) => card.action), ['post_message', 'set_priority', 'update_task_status']);
  assert.doesNotMatch(reply, NOTE);
});

test('a step that a rule refuses is named, with the reason', skip, async () => {
  const lost = { name: 'post_message', input: { space_name: 'nowhere', content: 'Test C is up next.' } };
  const { text: reply, cards } = await ask('Set the priority of Test C to p1 and post a summary in #nowhere', [{ calls: [priority, lost] }, { text }]);
  assert.deepEqual(cards.map((card) => card.action), ['set_priority']);
  assert.match(reply, /nowhere" was not found/);
  assert.ok(reply.endsWith(named('post message (#nowhere)')), reply);
});

test('one plain step is answered as before', skip, async () => {
  const { text: reply, cards } = await ask('Move BCN-17 to To do', [{ calls: [status] }, { text }]);
  assert.deepEqual(cards.map((card) => card.action), ['update_task_status']);
  assert.equal(reply, 'Drafted for approval: BCN-17 "Test C" → To do.');
});

test('a refused write is named beside a card of the same action, whichever was asked first', skip, async () => {
  const lost = { name: 'post_message', input: { space_name: 'nowhere', content: 'Test C is up next.' } };
  for (const calls of [[post, lost], [lost, post]]) {
    const { text: reply, cards } = await ask('Post a summary in #random and #nowhere', [{ calls }, { text }]);
    assert.deepEqual(cards.map((card) => card.action), ['post_message']);
    assert.ok(reply.endsWith(named('post message (#nowhere)')), reply);
  }
});

test('a write that the runner turns down is named with the task it was about', skip, async (t) => {
  const comment = (key: string, content: string) => ({ name: 'comment_on_task', input: { task_identifier: key, content } });
  const lost = comment('BCN-18', `[[deft:person:${randomUUID()}]] it is next`);
  const before = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  t.after(() => { if (before === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = before; });
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  const { text: reply, cards } = await ask('Say on BCN-17 and BCN-18 that it is next', [{ calls: [comment('BCN-17', 'It is next.'), lost] }, { text }]);
  assert.deepEqual(cards.map((card) => card.action), ['comment_on_task']);
  assert.ok(reply.endsWith('This step is not on a card yet:\n- comment on task (BCN-18)\n\nAsk me for it again on its own.'), reply);
});

test('a write that waits on its card is not named, one that failed without a card is', skip, async () => {
  const actionId = randomUUID();
  const { text: reply, cards } = await ask('Sort out BCN-17 and tell the team', [], async () => {
    const params = { task_identifier: 'BCN-17', priority: 'p1' };
    await client.query("INSERT INTO agent_actions (id,org_id,user_id,conversation_id,action,params,approval_tier,approval_status) VALUES ($1,$2,$3,$4,'set_priority',$5,'quick','pending')", [actionId, orgId, ownerId, dmId, JSON.stringify(params)]);
    return {
      text, assistantBlocks: [], model: 'made-up', tokensIn: 0, tokensOut: 0, citations: [], metrics: { total_ms: 0, retrieval_ms: 0, reasoning_ms: 0, iterations: 1 },
      pendingActions: [{ action: 'set_priority', params, approval_tier: 'quick', existing_action_id: actionId }],
      // What a run keeps of a call can say less than the card.
      executedActions: [{ actionId, action: 'set_priority', params: {}, success: false }, { actionId: randomUUID(), action: 'set_due_date', params: { task_identifier: 'BCN-17' }, success: false, error: 'x' }],
    };
  });
  assert.deepEqual(cards.map((card) => card.action), ['set_priority']);
  assert.ok(reply.endsWith('This step is not on a card yet:\n- set due date (BCN-17)\n\nAsk me for it again on its own.'), reply);
});

const page = randomUUID(), oldTask = randomUUID();
// A stray key on the write that has its card would show in the note if that one were named.
const stray = { task_identifier: 'BCN-17' };
const TWO: Array<[what: string, request: string, valid: Call, lost: Call, name: string, before?: () => Promise<unknown>]> = [
  ['tasks by id', 'Move BCN-17 and BCN-99', { name: 'update_task_status', input: { task_identifier: taskId, new_status: 'todo' } }, { name: 'update_task_status', input: { task_identifier: 'BCN-99', new_status: 'todo' } }, 'update task status (BCN-99)'],
  ['a page by a title in other letters', 'Write up BCN-17', { name: 'wiki_write', input: { title: 'LAUNCH plan', content: 'New words.', ...stray } }, { name: 'wiki_write', input: { slug: 'no-such-page', content: 'New words.' } }, 'wiki write',
    () => client.query("INSERT INTO wiki_pages (id,org_id,slug,title,content,type,scope,user_id) VALUES ($1,$2,$3,'Launch plan','Old words.','concept','user',$4)", [page, orgId, `launch-plan-${s}`, ownerId])],
  ['a room by id', 'Post about BCN-17', { name: 'post_message', input: { space_id: roomId, space_name: 'the big room', content: 'It is next.', ...stray } }, { name: 'post_message', input: { space_name: 'nowhere', content: 'It is next.' } }, 'post message'],
  ['a task by id in an archived project', 'Move BCN-99 and the old one', { name: 'update_task_status', input: { task_identifier: oldTask, new_status: 'todo' } }, { name: 'update_task_status', input: { task_identifier: 'BCN-99', new_status: 'todo' } }, 'update task status (BCN-99)', async () => {
    const old = randomUUID();
    await client.query("INSERT INTO projects (id,org_id,name,prefix,lead_id,task_counter,is_archived) VALUES ($1,$2,'Old fair','OLD',$3,1,true)", [old, orgId, ownerId]);
    await client.query("INSERT INTO tasks (id,org_id,project_id,number,title,created_by,status) VALUES ($1,$2,$3,1,'Old one',$4,'backlog')", [oldTask, orgId, old, ownerId]);
  }],
  ['new tasks with one title', 'Create the task Book the crane in Beacon and in Harbour', { name: 'create_task', input: { title: 'Book the crane', project_name: 'Beacon' } }, { name: 'create_task', input: { title: 'Book the crane', project_name: 'Harbour' } }, 'create task'],
];
for (const [what, request, valid, lost, name, prepare] of TWO) test(`two writes of one kind, ${what}: only the one that was turned down is named`, skip, async () => {
  await prepare?.();
  for (const calls of [[valid, lost], [lost, valid]]) {
    const { text: reply, cards } = await ask(request, [{ calls }, { text }]);
    assert.deepEqual(cards.map((card) => card.action), [valid.name]);
    assert.ok(reply.endsWith(named(name)), reply);
  }
});

test('more writes than fit in one reply, after one that is done: each is named once', skip, async () => {
  const comments = ['BCN-17', 'BCN-18', 'BCN-19', 'BCN-20'].map((key) => ({ name: 'comment_on_task', input: { task_identifier: key, content: 'Next.' } }));
  const { text: reply, cards } = await ask('Remember it, and comment on BCN-17, BCN-18, BCN-19 and BCN-20', [], async () => ({
    text, assistantBlocks: [], model: 'made-up', tokensIn: 0, tokensOut: 0, citations: [], metrics: { total_ms: 0, retrieval_ms: 0, reasoning_ms: 0, iterations: 1 },
    pendingActions: comments.map((call) => ({ action: call.name, params: call.input, approval_tier: 'quick' })),
    executedActions: [{ actionId: null, action: 'app_action_batch_propose', params: {}, success: true, readOnly: false }],
  }));
  assert.deepEqual(cards, []);
  assert.ok(reply.endsWith(`These steps are not on a card yet:\n${comments.map((call) => `- comment on task (${call.input.task_identifier})`).join('\n')}\n\nAsk me for them again, one at a time.`), reply);
});

test('a write that the runner turned down is named unless the same target is proposed before or after it', skip, async (t) => {
  const before = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  t.after(() => { if (before === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = before; });
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  const comment = (key: string, content: string) => ({ name: 'comment_on_task', input: { task_identifier: key, content } });
  const bad = `[[deft:person:${randomUUID()}]] it is next`;
  const cases: Array<[Call, Call, string | null]> = [
    [comment('BCN-17', bad), comment('BCN-17', 'It is next.'), null],
    [comment('BCN-17', 'It is next.'), comment('BCN-17', bad), null],
    [comment('BCN-17', bad), comment(taskId, 'It is next.'), null],
    [comment('BCN-17', 'It is next.'), comment('BCN-18', bad), 'comment on task (BCN-18)'],
  ];
  for (const [first, second, name] of cases) for (const script of [[{ calls: [first, second] }, { text }], [{ calls: [first] }, { calls: [second] }, { text }]]) {
    const { text: reply, cards } = await ask('Say on BCN-17 and BCN-18 that it is next', script);
    assert.deepEqual(cards.map((card) => card.action), ['comment_on_task']);
    if (name) assert.ok(reply.endsWith(named(name)), reply);
    else assert.doesNotMatch(reply, NOTE);
  }
});

test('a write that the model repeats while it checks its answer keeps its card and is not named, another one is', skip, async () => {
  const unchecked = { text: `It is on [the task](/tasks?task=${randomUUID()}).` };
  const turned = { name: 'set_priority', input: { priority: 'p1', task_identifier: 'BCN-17' } };
  for (const [repeated, name] of [[priority, null], [turned, null], [{ name: 'set_priority', input: { task_identifier: 'BCN-18', priority: 'p1' } }, 'set priority (BCN-18)']] as const) {
    const { text: reply, cards } = await ask('Set BCN-17 and BCN-18 to p1', [{ calls: [priority] }, unchecked, { calls: [repeated] }, { text }]);
    assert.deepEqual([asked, cards.map((card) => card.action)], [4, ['set_priority']]);
    if (name) assert.ok(reply.endsWith(named(name)), reply);
    else assert.doesNotMatch(reply, NOTE);
  }
});

test('a room by name and then by id, or a page by slug and then by title, is one target', skip, async (t) => {
  const before = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  t.after(() => { if (before === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = before; });
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  const bad = `[[deft:person:${randomUUID()}]] it is next`;
  const slug = `opening-day-${s}`;
  await client.query("INSERT INTO wiki_pages (id,org_id,slug,title,content,type,scope,user_id) VALUES ($1,$2,$3,'Opening day','Old words.','concept','user',$4)", [randomUUID(), orgId, slug, ownerId]);
  const write = (name: string, input: Record<string, unknown>) => ({ name, input });
  const byId = write('post_message', { space_id: roomId, content: 'It is next.' });
  const cases: Array<[lost: Call, valid: Call, name: string | null]> = [
    [write('post_message', { space_name: 'random', content: bad }), byId, null],
    [write('wiki_write', { slug, content: bad }), write('wiki_write', { title: 'Opening day', content: 'It is next.' }), null],
    [write('post_message', { space_name: 'nowhere', content: bad }), post, 'post message (#nowhere)'],
  ];
  for (const [lost, valid, name] of cases) for (const calls of [[lost, valid], [valid, lost]]) {
    const { text: reply, cards } = await ask('Say in #random and #nowhere and on the page that it is next', [{ calls: [calls[0]!] }, { calls: [calls[1]!] }, { text }]);
    assert.deepEqual(cards.map((card) => card.action), [valid.name]);
    if (name) assert.ok(reply.endsWith(named(name)), reply);
    else assert.doesNotMatch(reply, NOTE);
  }
});

test('a plan that failed is named like any other write, unless one is made', skip, async () => {
  const plan = (success: boolean) => ({ actionId: null, action: 'create_plan', params: { title: 'Fair week', steps: [] }, success, readOnly: true });
  for (const [executedActions, name] of [[[plan(false)], 'create plan'], [[plan(false), plan(true)], null], [[{ ...plan(false), action: 'search_tasks' }], null]] as const) {
    const { text: reply } = await ask('Set BCN-17 to p1 and plan the fair week', [], async () => ({
      text, assistantBlocks: [], model: 'made-up', tokensIn: 0, tokensOut: 0, citations: [], metrics: { total_ms: 0, retrieval_ms: 0, reasoning_ms: 0, iterations: 1 },
      pendingActions: [{ action: priority.name, params: priority.input, approval_tier: 'quick' }], executedActions: [...executedActions],
    }));
    if (name) assert.ok(reply.endsWith(named(name)), reply);
    else assert.doesNotMatch(reply, NOTE);
  }
});

test('what is stored of a reply, its card and an unfinished draft holds only what was prepared', skip, async () => {
  const lost = { name: 'post_message', input: { space_name: 'nowhere', content: 'Test C is up next.' } };
  await ask('Post a summary in #random and #nowhere', [{ calls: [post, lost] }, { text }]);
  await ask('Post a summary in #nowhere', [{ calls: [lost] }, { text }]);
  const { rows: stored } = await client.query("SELECT metadata FROM messages WHERE space_id = $1 AND metadata ? 'is_agent_reply' ORDER BY created_at DESC LIMIT 2", [dmId]);
  const { rows: [card] } = await client.query('SELECT * FROM agent_actions WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1', [orgId]);
  const drafts = stored[0].metadata.defty_pending.draft.actions;
  assert.deepEqual([drafts.length, stored[1].metadata.pending_actions.length], [1, 1]);
  assert.deepEqual(Object.keys(drafts[0]).sort(), ['action', 'agent_employee_id', 'approval_tier', 'mcp_connection_id', 'params', 'tool_use_id']);
  assert.deepEqual(Object.keys(stored[1].metadata.pending_actions[0]).sort(), ['action', 'approval_tier', 'id', 'status']);
  assert.doesNotMatch(JSON.stringify([stored, card]), /prepared":|Symbol/);
});
