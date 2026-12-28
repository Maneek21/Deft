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
/** What the model was offered last, and all it heard back from its tools. */
let offered: string[] = [], heard = '';
const actualLlm = await import('../src/lib/agent-llm.js');
mock.module(new URL('../src/lib/agent-llm.ts', import.meta.url).href, { namedExports: { ...actualLlm,
  createAgentMessage: async (request: { tools?: Array<{ name: string }>; messages?: unknown[] }) => {
    offered = (request.tools ?? []).map((tool) => tool.name);
    heard = JSON.stringify(request.messages ?? []);
    const turn = turns[asked++] ?? { text: 'Done.' };
    return turn.calls
      ? { content: turn.calls.map((call, index) => ({ type: 'tool_use', id: `call-${asked}-${index}`, ...call })), stop_reason: 'tool_use' }
      : { content: [{ type: 'text', text: turn.text ?? '' }], stop_reason: 'end_turn' };
  },
} });
const actualWrites = await import('../src/lib/agent-refused-writes.js');
let compared: unknown[] = [];
mock.module(new URL('../src/lib/agent-refused-writes.ts', import.meta.url).href, { namedExports: { ...actualWrites,
  sameTarget: (...args: Parameters<typeof actualWrites.sameTarget>) => { compared.push(args[1].action); return actualWrites.sameTarget(...args); },
} });
const { closeDb } = await import('../src/lib/db.js');
const { PLAN_ALONE_COPY, PLAN_APART_COPY } = await import('../src/lib/agent-plan-in-words.js');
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
  // Each request is a new one, not the answer to an unfinished draft.
  await client.query("UPDATE messages SET metadata = metadata - 'defty_pending' WHERE space_id = $1", [dmId]);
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

test('a dropped write is named beside a card of the same action, whichever was asked first', skip, async () => {
  const lost = { name: 'post_message', input: { space_name: 'nowhere', content: 'The fair is open.' } };
  for (const calls of [[post, lost], [lost, post]]) {
    const { text: reply, cards } = await ask('Post a summary in #random and #nowhere', [{ calls }, { text }]);
    assert.deepEqual(cards.map((card) => card.action), ['post_message']);
    assert.ok(reply.endsWith(named('post message (#nowhere)')), reply);
  }
});

const mentions = (t: { after: (fn: () => void) => void }) => {
  const before = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  t.after(() => { if (before === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = before; });
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
};
const bad = `[[deft:person:${randomUUID()}]] is next`;
const plan = (tool: string, params: Record<string, unknown>) => ({ name: 'create_plan', input: { title: 'Fair week', steps: [{ id: 'one', description: 'The first step', tool, params }] } });

test('a write that came back with an error is not named when it is tried again in other words', skip, async (t) => {
  mentions(t);
  const lost = { name: 'create_task', input: { title: 'Badges', description: bad, project_name: 'Beacon' } };
  const again = { name: 'create_task', input: { title: 'Order the name badges', project_name: 'Beacon' } };
  for (const [second, actions] of [[again, ['create_task']], [priority, ['set_priority']]] as const) {
    const { text: reply, cards } = await ask('Create the task Badges in Beacon and set BCN-17 to p1', [{ calls: [lost] }, { calls: [second] }, { text }]);
    assert.deepEqual([asked, cards.map((card) => card.action)], [3, actions]);
    assert.doesNotMatch(reply, NOTE);
  }
});

const PLAN = ['Here is the plan for the fair week:', '', '1. Get the poster ready for approval', '2. Call the caterer', '3. Set up the stalls'].join('\n');
const savedPlans = async () => (await client.query('SELECT count(*)::int AS n FROM agent_plans WHERE org_id = $1', [orgId])).rows[0].n;

test('a plan is written in the answer: none is offered or saved, and the model hears that nothing failed', skip, async () => {
  const { text: reply, cards } = await ask('Make a plan for the fair week', [{ calls: [plan(priority.name, priority.input)] }, { text: PLAN }]);
  assert.deepEqual([asked, cards, await savedPlans()], [2, [], 0]);
  assert.equal(reply, `${PLAN_ALONE_COPY}\n\n${PLAN}`);
  assert.ok(!offered.includes('create_plan') && offered.includes('create_task'));
  assert.match(heard, /Write the plan in your answer/);
  assert.doesNotMatch(heard, /TOOL_FAILED|Report the failure/);
});

test('a plan that says the changes asked for with it are drafted, when none is, says so and stays', skip, async () => {
  const { text: reply, cards } = await ask('Make a plan for the fair week and create the tasks', [{ text: `I have drafted the tasks for your approval.\n\n${PLAN}` }, { text: `I have drafted the tasks for your approval.\n\n${PLAN}` }]);
  assert.deepEqual(cards, []);
  assert.ok(reply.endsWith(`${PLAN_ALONE_COPY}\n\n${PLAN}`), reply);
  assert.doesNotMatch(reply, /I have drafted/);
});

test('cards that take the place of a plan asked for with them say how to get it', skip, async () => {
  const both = await ask('Make a plan for the fair week and move BCN-17 to todo', [{ calls: [status] }, { text: `${PLAN}\n\nThe approval card is below this message.` }]);
  assert.deepEqual(both.cards.map((card) => card.action), ['update_task_status']);
  assert.match(both.text, /^Drafted for approval: BCN-17/);
  assert.ok(both.text.includes(PLAN_APART_COPY) && !both.text.includes('Call the caterer'), both.text);
  const task = (title: string) => ({ name: 'create_task', input: { title, project_name: 'Beacon' } });
  const many = await ask('Make a plan for the fair week and create the tasks', [{ calls: ['Badges', 'Signs', 'Room', 'Chairs'].map(task) }, { text: PLAN }]);
  assert.deepEqual(many.cards, []);
  assert.match(many.text, /Ask me for the top 3 first, then for the next ones\./);
});

test('without a plan asked for, a claim in a list is still not passed on', skip, async () => {
  const { text: reply } = await ask('What about the fair?', [{ text: '- The poster is ready for approval\n- The caterer is drafted, approve the card' }]);
  assert.match(reply, /could not create a valid approval card/);
});

test('a step of a plan without a tool is not compared', skip, async () => {
  const steps = [{ description: 'Call them' }, { tool: '' }, { tool: 7 }, null, { tool: 'set_priority', params: priority.input }];
  compared = [];
  const { text: reply } = await ask('Move BCN-17 on and plan the fair week', [], async () => ({
    text, assistantBlocks: [], model: 'made-up', tokensIn: 0, tokensOut: 0, citations: [], metrics: { total_ms: 0, retrieval_ms: 0, reasoning_ms: 0, iterations: 1 },
    pendingActions: [{ action: 'update_task_status', params: { task_identifier: 'BCN-17', new_status: 'next' }, approval_tier: 'quick' }],
    executedActions: [{ actionId: null, action: 'create_plan', params: { title: 'Fair week', steps }, success: true, readOnly: false }],
  }));
  assert.deepEqual(compared, ['create_plan', 'set_priority']);
  assert.ok(reply.endsWith(named('update task status (BCN-17)')), reply);
});

// A stray key on the write that has its card would show in the note if that one were named.
const stray = { task_identifier: 'BCN-17' };
const page = randomUUID(), oldTask = randomUUID();
const launchPlan = () => client.query("INSERT INTO wiki_pages (id,org_id,slug,title,content,type,scope,user_id) VALUES ($1,$2,$3,'Launch plan','Old words.','concept','user',$4) ON CONFLICT (id) DO NOTHING", [page, orgId, `launch-plan-${s}`, ownerId]);
const TWO: Array<[what: string, request: string, valid: Call, lost: Call, name: string | null, before?: () => Promise<unknown>]> = [
  ['tasks by id', 'Move BCN-17 and BCN-99', { name: 'update_task_status', input: { task_identifier: taskId, new_status: 'todo' } }, { name: 'update_task_status', input: { task_identifier: 'BCN-99', new_status: 'todo' } }, 'update task status (BCN-99)'],
  ['a page by a title in other letters', 'Write up BCN-17', { name: 'wiki_write', input: { title: 'LAUNCH plan', content: 'New words.' } }, { name: 'wiki_write', input: { slug: 'no-such-page', content: 'New words.' } }, null, launchPlan],
  ['a page by a title in other letters, with another text', 'Write up BCN-17', { name: 'wiki_write', input: { title: 'LAUNCH plan', content: 'New words.', ...stray } }, { name: 'wiki_write', input: { slug: 'no-such-page', content: 'The fair is open.' } }, 'wiki write', launchPlan],
  ['a room by id with the same text', 'Post about BCN-17', { name: 'post_message', input: { space_id: roomId, content: 'It is next.' } }, { name: 'post_message', input: { space_name: 'nowhere', content: 'It is next.' } }, null],
  ['a room by id with another text', 'Post about BCN-17', { name: 'post_message', input: { space_id: roomId, content: 'It is next.', ...stray } }, { name: 'post_message', input: { space_name: 'nowhere', content: 'The fair is open.' } }, 'post message'],
  ['one task with a status that is not allowed', 'Move BCN-17 on', status, { name: 'update_task_status', input: { task_identifier: 'BCN-17', new_status: 'next' } }, null],
  ['a task by id in an archived project', 'Move BCN-99 and the old one', { name: 'update_task_status', input: { task_identifier: oldTask, new_status: 'todo' } }, { name: 'update_task_status', input: { task_identifier: 'BCN-99', new_status: 'todo' } }, 'update task status (BCN-99)', async () => {
    const old = randomUUID();
    await client.query("INSERT INTO projects (id,org_id,name,prefix,lead_id,task_counter,is_archived) VALUES ($1,$2,'Old fair','OLD',$3,1,true)", [old, orgId, ownerId]);
    await client.query("INSERT INTO tasks (id,org_id,project_id,number,title,created_by,status) VALUES ($1,$2,$3,1,'Old one',$4,'backlog')", [oldTask, orgId, old, ownerId]);
  }],
  ['new tasks with one title', 'Create the task Book the crane in Beacon and in Harbour', { name: 'create_task', input: { title: 'Book the crane', project_name: 'Beacon' } }, { name: 'create_task', input: { title: 'Book the crane', project_name: 'Harbour' } }, null],
];
for (const [what, request, valid, lost, name, prepare] of TWO) test(`two writes of one kind, ${what}: ${name ? 'the dropped one is named' : 'nothing is named'}`, skip, async () => {
  await prepare?.();
  for (const calls of [[valid, lost], [lost, valid]]) {
    const { text: reply, cards } = await ask(request, [{ calls }, { text }]);
    assert.deepEqual(cards.map((card) => card.action), [valid.name]);
    if (name) assert.ok(reply.endsWith(named(name)), reply);
    else assert.doesNotMatch(reply, NOTE);
  }
});

test('more writes than fit in one reply: the reply says so and names none, also after one that is done', skip, async () => {
  const comments = ['BCN-17', 'BCN-18', 'BCN-19', 'BCN-20'].map((key) => ({ name: 'comment_on_task', input: { task_identifier: key, content: `Next: ${key}.` } }));
  for (const executedActions of [[], [{ actionId: null, action: 'app_action_batch_propose', params: {}, success: true, readOnly: false }]]) {
    const { text: reply, cards } = await ask('Remember it, and comment on BCN-17, BCN-18, BCN-19 and BCN-20', [], async () => ({
      text, assistantBlocks: [], model: 'made-up', tokensIn: 0, tokensOut: 0, citations: [], metrics: { total_ms: 0, retrieval_ms: 0, reasoning_ms: 0, iterations: 1 },
      pendingActions: comments.map((call) => ({ action: call.name, params: call.input, approval_tier: 'quick' })), executedActions,
    }));
    assert.deepEqual(cards, []);
    assert.match(reply, /produced 4 separate write actions/);
    assert.doesNotMatch(reply, NOTE);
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
