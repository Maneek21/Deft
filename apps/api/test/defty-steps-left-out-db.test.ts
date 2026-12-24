import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, mock } from 'node:test';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// A request with several steps: each step gets its own card, or the reply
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
  await client?.end();
  await closeDb();
});

const THREE = 'Set the priority of Test C to p1, move it to To do, then post a summary in #random';
const priority = { name: 'set_priority', input: { task_identifier: 'BCN-17', priority: 'p1' } };
const status = { name: 'update_task_status', input: { task_identifier: 'BCN-17', new_status: 'todo' } };
const post = { name: 'post_message', input: { space_name: 'random', content: 'Test C is up next.' } };
const NOTE = /not on a card yet/;

async function ask(content: string, script: typeof turns): Promise<{ text: string; cards: Array<{ action: string; approval_status: string }> }> {
  turns = script;
  asked = 0;
  const messageId = randomUUID();
  await client.query('INSERT INTO messages (id,org_id,space_id,user_id,content) VALUES ($1,$2,$3,$4,$5)', [messageId, orgId, dmId, ownerId, content]);
  await handleAgentReply({ id: randomUUID(), name: 'agent-reply', attempts: 0, data: { orgId, spaceId: dmId, messageId, userId: ownerId, content } }, { io: null });
  const { rows } = await client.query("SELECT id, content FROM messages WHERE space_id = $1 AND metadata->>'reply_to_message_id' = $2", [dmId, messageId]);
  assert.equal(rows.length, 1);
  const cards = (await client.query('SELECT action, approval_status FROM agent_actions WHERE message_id = $1 ORDER BY action', [rows[0].id])).rows;
  const task = (await client.query('SELECT status, priority FROM tasks WHERE id = $1', [taskId])).rows[0];
  assert.deepEqual([task.status, cards.every((card) => card.approval_status === 'pending')], ['backlog', true], 'nothing runs before it is approved');
  assert.equal((await client.query('SELECT count(*)::int AS n FROM messages WHERE space_id = $1', [roomId])).rows[0].n, 0, 'nothing is posted');
  return { text: String(rows[0].content), cards };
}
const text = 'I set that up. The approval card is below this message.';

test('three steps asked, one card: the other two are named, with how to go on', skip, async () => {
  const { text: reply, cards } = await ask(THREE, [{ calls: [priority] }, { text }]);
  assert.deepEqual(cards.map((card) => card.action), ['set_priority']);
  assert.ok(reply.endsWith('These steps are not on a card yet:\n- move it to To do\n- post a summary in #random\n\nAsk me for them again, one at a time.'), reply);
});

test('three steps asked, two cards: the third is named', skip, async () => {
  const { text: reply, cards } = await ask(THREE, [{ calls: [priority, status] }, { text }]);
  assert.deepEqual(cards.map((card) => card.action), ['set_priority', 'update_task_status']);
  assert.ok(reply.endsWith('This step is not on a card yet:\n- post a summary in #random\n\nAsk me for it again on its own.'), reply);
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
  assert.match(reply, /This step is not on a card yet:\n- post a summary in #nowhere\n/);
});

test('one plain step is answered as before', skip, async () => {
  const { text: reply, cards } = await ask('Move BCN-17 to To do', [{ calls: [status] }, { text }]);
  assert.deepEqual(cards.map((card) => card.action), ['update_task_status']);
  assert.equal(reply, 'Drafted for approval: BCN-17 "Test C" → To do.');
});
