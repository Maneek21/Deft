/**
 * An agent in a room uses only what everyone in that room can see
 * (lib/mcp-tools/room-reads.ts).
 *
 * Every kind of record comes twice: one a guest in the room may not see and a
 * twin the guest may. Each name carries a marker, so a pass proves both that
 * the hidden one is missing and that the visible one is there. The calls go
 * through the real routes an agent uses, JSON-RPC and the older sub-path.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-room-reads-db.test.ts
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { nativeMentionRef } from '@deft/shared';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const options = { skip: !url };
process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
process.env.DEFT_SHEETS_ENABLED = 'true';

const run = randomUUID().replace(/-/g, '').slice(0, 8);
const word = `budget${run}`;
const KINDS = ['message', 'task', 'person', 'project', 'team', 'document', 'page'] as const;
type Kind = typeof KINDS[number];
/** `budget<run> hidden-task-<run>`: what a guest may not see; `visible` is its twin. */
const marker = (kind: Kind, side: 'hidden' | 'visible') => `${side}-${kind}-${run}`;

const orgId = randomUUID(), employeeId = randomUUID();
const maya = randomUUID(), sam = randomUUID(), gail = randomUUID(), omar = randomUUID(), agent = randomUUID();
const guestRoom = randomUUID(), openRoom = randomUUID(), membersRoom = randomUUID(), publicRoom = randomUUID(), ownerDm = randomUUID(), samDm = randomUUID();
const record = Object.fromEntries((['hidden', 'visible'] as const).map((side) => [side, {
  message: randomUUID(), task: randomUUID(), project: randomUUID(), team: randomUUID(), document: randomUUID(), page: randomUUID(), drive: randomUUID(),
}])) as Record<'hidden' | 'visible', Record<'message' | 'task' | 'project' | 'team' | 'document' | 'page' | 'drive', string>>;

const app = new Hono();
let bearer = '';
let db: typeof import('../src/lib/db.js')['db'];
let rpcId = 0;

type Answer = { isError: boolean; text: string; extra: string[] };
type EntryPoint = 'rpc' | 'legacy';

async function call(name: string, args: Record<string, unknown> = {}, over: EntryPoint = 'rpc', headers: Record<string, string> = {}): Promise<Answer> {
  const response = await app.request(over === 'rpc' ? '/api/mcp/v1' : '/api/mcp/v1/tools/call', {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(over === 'rpc'
      ? { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }
      : { name, arguments: args }),
  });
  const body = await response.json() as any;
  const result = over === 'rpc' ? body.result : body;
  assert.ok(result?.content, `${name} over ${over}: ${response.status} ${JSON.stringify(body)}`);
  return { isError: result.isError === true, text: result.content[0].text, extra: result.content.slice(1).map((item: { text: string }) => item.text) };
}

/** The lookups that list or search, and the kinds of record each one shows. */
const LOOKUPS: Array<[string, Record<string, unknown>, Kind[]]> = [
  ['platform_context', {}, ['person', 'project', 'team', 'page']],
  ['memory_recall', { query: word, limit: 25 }, ['page']],
  ['memory_list', { limit: 100 }, ['page']],
  ['task_query', { limit: 100 }, ['task', 'project']],
  ['messages_search', { query: word, limit: 50 }, ['message']],
  ['member_list', {}, ['person']],
  ['document_search', { query: word }, ['document']],
  ['native_mentions_search', { query: word }, ['person', 'task', 'document', 'page']],
];
/** The lookups that open one record by its id or name. */
const OPENS: Array<[string, (side: 'hidden' | 'visible') => Record<string, unknown>, Kind]> = [
  ['task_detail', (side) => ({ task_identifier: record[side].task }), 'task'],
  ['project_progress', (side) => ({ project_id: record[side].project }), 'project'],
  ['thread_fetch', (side) => ({ parent_message_id: record[side].message }), 'message'],
  ['document_get', (side) => ({ document_id: record[side].document }), 'document'],
  ['drive_list', (side) => ({ drive_id: record[side].drive }), 'document'],
  ['space_memory_get', (side) => ({ space_id: side === 'hidden' ? membersRoom : openRoom, key: 'note' }), 'message'],
  ['native_mentions_resolve', (side) => ({ refs: [nativeMentionRef('task', record[side].task)] }), 'task'],
];
/** Said in the client's room, where Sam and Omar are not. */
const aside = `aside${run}`;
/** Lookups that can't be held to a guest. */
const REFUSED = ['team_list', 'team_get', 'team_context', 'team_workload', 'events_query', 'module_list', 'mention_attention_list', 'capability_list'];

/** Guests see no teams. Other lookups show the visible twin and, only when `hidden`, the other one. */
async function assertReads(label: string, hidden: boolean, over: EntryPoint = 'rpc', headers: Record<string, string> = {}) {
  for (const [name, args, kinds] of LOOKUPS) {
    const answer = await call(name, args, over, headers);
    assert.equal(answer.isError, false, `${label}: ${name} ${answer.text}`);
    for (const kind of kinds) {
      if (!hidden && kind === 'team') {
        assert.ok(!answer.text.includes(marker(kind, 'visible')), `${label}: a guest sees no teams`);
        continue;
      }
      assert.ok(answer.text.includes(marker(kind, 'visible')), `${label}: ${name} shows the visible ${kind}`);
      assert.equal(answer.text.includes(marker(kind, 'hidden')), hidden, `${label}: ${name} ${hidden ? 'shows' : 'leaves out'} the hidden ${kind}`);
    }
    if (!hidden) for (const kind of KINDS) assert.ok(!answer.text.includes(marker(kind, 'hidden')), `${label}: ${name} names no hidden ${kind}`);
  }
  for (const [name, args, kind] of OPENS) {
    const visible = await call(name, args('visible'), over, headers);
    assert.ok(!visible.isError && visible.text.includes(marker(kind, 'visible')), `${label}: ${name} opens the visible one: ${visible.text}`);
    const other = await call(name, args('hidden'), over, headers);
    assert.equal(other.text.includes(marker(kind, 'hidden')), hidden, `${label}: ${name} ${hidden ? 'opens' : 'keeps back'} the hidden one: ${other.text}`);
  }
}

async function assertGuestSafe(label: string, over: EntryPoint = 'rpc', headers: Record<string, string> = {}) {
  await assertReads(label, false, over, headers);
  const { ROOM_LOOKUP_REFUSAL, ROOM_GUEST_REFUSAL } = await import('../src/lib/mcp-tools/room-reads.js');
  for (const name of REFUSED) {
    const answer = await call(name, {}, over, headers);
    assert.ok(answer.isError, `${label}: ${name} is refused`);
    const forMembers = ['team_list', 'module_list', 'capability_list'].includes(name);
    assert.equal(answer.text, forMembers ? ROOM_GUEST_REFUSAL : ROOM_LOOKUP_REFUSAL, `${label}: ${name} says why`);
  }
  const members = await call('member_list', {}, over, headers);
  assert.ok(!members.text.includes('@room-reads.test'), `${label}: no email address`);
}

async function say(spaceId: string, userId: string, content: string, id = randomUUID()) {
  await db.execute(sql`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES (${id}, ${orgId}, ${spaceId}, ${userId}, ${content})`);
  return id;
}

type Request = { room?: string; sourceMessage?: string; task?: string; kind?: string; key?: boolean; state?: 'claimed' | 'accepted' | 'expired'; payload?: object };
/** A request being worked on now, as the channel or a polling agent holds it. */
async function request({ room, sourceMessage, task, kind, key = false, state = 'claimed', payload = {} }: Request): Promise<string> {
  const id = randomUUID();
  const asker = room === samDm ? sam : (task || room ? maya : null);
  const source = task ?? sourceMessage ?? (room ? await say(room, asker ?? maya, 'a question') : null);
  const claimed = state !== 'accepted';
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, payload, idempotency_key,
      status, claim_owner, claim_token, claimed_at, lease_expires_at, delivered_at, acked_at)
    VALUES (${id}, ${orgId}, ${employeeId}, ${kind ?? (task ? 'task.assigned' : 'message.created')}, ${task ? 'task' : room ? 'message' : 'heartbeat'},
      ${source}, ${room ?? null}, ${asker}, ${JSON.stringify(payload)}::jsonb, ${`room-reads-${id}`}, ${claimed ? 'delivered' : 'acknowledged'},
      ${claimed ? 'worker' : null}, ${claimed ? randomUUID() : null}, ${claimed ? sql`now()` : null},
      ${claimed ? (state === 'expired' ? sql`now() - interval '1 minute'` : sql`now() + interval '5 minutes'`) : null}, now(), ${claimed ? null : sql`now()`})`);
  if (key) {
    await db.execute(sql`INSERT INTO agent_channel_delivery_attempts (id, org_id, agent_employee_id, event_id, direction, idempotency_key, status)
      VALUES (${randomUUID()}, ${orgId}, ${employeeId}, ${id}, 'outbound_runtime', ${`run-${id}`}, 'started')`);
  }
  return id;
}

/** Everything the agent had in hand is finished. */
async function settle() {
  await db.execute(sql`DELETE FROM agent_channel_delivery_attempts WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM action_receipts WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM agent_actions WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM agent_channel_events WHERE org_id = ${orgId}`);
}

before(async () => {
  if (!url) return;
  ({ db } = await import('../src/lib/db.js'));
  const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');
  const { issueScopedEmployeeMcpToken } = await import('../src/lib/mcp-token.js');
  app.route('/api/mcp/v1', mcpServerV1Routes);
  await db.execute(sql`INSERT INTO orgs (id, name, slug, timezone) VALUES (${orgId}, 'Room reads', ${`room-reads-${run}`}, 'UTC')`);
  for (const [id, name, kind, role] of [
    [maya, `Maya ${word} ${marker('person', 'visible')}`, 'human', 'owner'], [sam, 'Sam', 'human', 'member'], [gail, 'Gail', 'human', 'guest'],
    [omar, `Omar ${word} ${marker('person', 'hidden')}`, 'human', 'member'], [agent, 'Claude', 'agent', 'member'],
  ] as const) {
    await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES (${id}, ${`${id}@room-reads.test`}, ${name}, ${kind}, ${kind === 'agent'}, true)`);
    await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${orgId}, ${id}, ${role}, true)`);
  }
  await db.execute(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by, max_daily_actions)
    VALUES (${employeeId}, ${orgId}, ${agent}, 'Claude', ${`claude-${run}`}, 'custom', 'test', true, true, ${maya}, 500)`);
  await db.execute(sql`UPDATE users SET agent_employee_id = ${employeeId} WHERE id = ${agent}`);
  for (const [id, name, type, members] of [
    // Everyone in the workspace can read the open room, the guest too: the visible twins live there.
    [openRoom, 'open', 'public', [maya, gail, agent]],
    [guestRoom, 'client', 'private', [maya, gail, agent]], [membersRoom, 'team', 'private', [maya, sam, agent]], [publicRoom, 'general', 'public', [maya, agent]],
    [ownerDm, 'dm', 'dm', [maya, agent]], [samDm, 'dm', 'dm', [sam, agent]],
  ] as const) {
    await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${id}, ${orgId}, ${`${name}-${run}`}, ${type}, ${maya})`);
    for (const user of members) await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${id}, ${user})`);
  }
  for (const [index, side] of (['hidden', 'visible'] as const).entries()) {
    const ids = record[side];
    const room = side === 'hidden' ? membersRoom : openRoom;
    const text = (kind: Kind) => `${word} ${marker(kind, side)}`;
    await say(room, maya, text('message'), ids.message);
    await db.execute(sql`INSERT INTO space_memory (id, org_id, space_id, key, value) VALUES (${randomUUID()}, ${orgId}, ${room}, 'note', ${JSON.stringify(text('message'))}::jsonb)`);
    await db.execute(sql`INSERT INTO projects (id, org_id, name, prefix) VALUES (${ids.project}, ${orgId}, ${text('project')}, ${`RR${index}`})`);
    if (side === 'visible') await db.execute(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${ids.project}, ${guestRoom})`);
    await db.execute(sql`INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES (${ids.task}, ${orgId}, ${ids.project}, 1, ${text('task')}, ${maya})`);
    // Both teams are the agent's own, so it reads both outside any request.
    await db.execute(sql`INSERT INTO teams (id, org_id, name, handle, visibility, lead_user_id) VALUES (${ids.team}, ${orgId}, ${text('team')}, ${`${side}-${run}`}, ${side === 'hidden' ? 'private' : 'org'}, ${omar})`);
    await db.execute(sql`INSERT INTO team_members (id, org_id, team_id, user_id) VALUES (${randomUUID()}, ${orgId}, ${ids.team}, ${agent})`);
    await db.execute(sql`INSERT INTO drives (id, org_id, name, kind, created_by) VALUES (${ids.drive}, ${orgId}, ${`${side} drive`}, 'private', ${maya})`);
    for (const user of side === 'hidden' ? [maya, agent] : [maya, agent, gail, sam, omar]) {
      await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role) VALUES (${randomUUID()}, ${orgId}, ${ids.drive}, 'user', ${user}, 'view')`);
    }
    await db.execute(sql`INSERT INTO documents (id, org_id, drive_id, title, content_json, created_by)
      VALUES (${ids.document}, ${orgId}, ${ids.drive}, ${text('document')}, '{"type":"doc","content":[{"type":"paragraph"}]}', ${maya})`);
    await db.execute(sql`INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, summary, content, confidence, origin_space_id, created_via, search_vector)
      VALUES (${ids.page}, ${orgId}, 'org', 'fact', ${text('page')}, ${`${side}-page-${run}`}, 'About it', ${text('page')}, 0.9,
        ${side === 'visible' ? guestRoom : null}, 'manual', to_tsvector('english', ${text('page')}))`);
  }
  await say(guestRoom, maya, `${aside} from the client`);
  bearer = (await issueScopedEmployeeMcpToken({
    orgId, employeeId, createdBy: maya, bcryptRounds: 4, resourceScopes: ['read:workspace', 'read:tasks', 'read:wiki', 'write:tasks', 'write:workspace'], scopes: ['read:apps'],
  })).raw;
});

after(async () => {
  if (!url) return;
  await settle();
  for (const table of [
    'attachment_derivatives', 'message_attachments', 'files', 'notifications', 'attention_items', 'job_queue', 'agent_cooperative_log', 'agent_mcp_call_audit', 'mcp_tokens', 'space_memory', 'wiki_citations', 'wiki_memory_syncs', 'wiki_ops_log', 'wiki_pages', 'documents', 'drive_members', 'drives',
    'team_members', 'teams', 'task_activity', 'tasks', 'messages',
  ]) await db.execute(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = ${orgId})`);
  await db.execute(sql`DELETE FROM projects WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ${orgId})`);
  await db.execute(sql`DELETE FROM spaces WHERE org_id = ${orgId}`);
  await db.execute(sql`UPDATE users SET agent_employee_id = NULL WHERE id = ${agent}`);
  await db.execute(sql`DELETE FROM agent_employees WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM org_members WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM users WHERE id IN (${maya}, ${sam}, ${gail}, ${omar}, ${agent})`);
  await db.execute(sql`DELETE FROM orgs WHERE id = ${orgId}`);
  const { closeDb } = await import('../src/lib/db.js');
  await closeDb();
});

const fresh = async () => {
  await settle();
  (await import('../src/lib/mcp-tools/context.js'))._clearPlatformContextCache();
};

test('outside any request the agent keeps its normal access', options, async () => {
  await fresh();
  await assertReads('no request', true);
  assert.equal((await call('team_list')).isError, false);
  assert.ok((await call('member_list')).text.includes('@room-reads.test'), 'with email addresses');
});

for (const over of ['rpc', 'legacy'] as const) {
  test(`a request from a room with a guest: only what the guest may see (${over})`, options, async () => {
    await fresh();
    await request({ room: guestRoom, key: true });
    await assertGuestSafe('guest room', over);
    assert.ok((await call('messages_search', { query: aside, limit: 50 }, over)).text.includes('from the client'), 'the room itself is read');
  });
}

test('the owner\'s direct message gets the full answer, and every lookup', options, async () => {
  await fresh();
  await request({ room: ownerDm, key: true });
  await assertReads('owner', true);
  for (const name of ['team_list', 'team_workload', 'events_query', 'module_list']) {
    const answer = await call(name);
    assert.equal(answer.isError, false, `${name}: ${answer.text}`);
  }
  const text = (await call('team_get', { team_id: record.hidden.team })).text;
  assert.ok(text.includes(marker('team', 'hidden')), text);
});

test('a public room with members only: everything a member may see, no private room or document', options, async () => {
  await fresh();
  await request({ room: publicRoom, key: true });
  const people = await call('member_list');
  assert.ok(people.text.includes(marker('person', 'hidden')) && people.text.includes('@room-reads.test'));
  const tasks = await call('task_query', { limit: 100 });
  assert.ok(tasks.text.includes(marker('task', 'hidden')) && tasks.text.includes(marker('task', 'visible')));
  const pages = await call('memory_recall', { query: word, limit: 25 });
  assert.ok(pages.text.includes(marker('page', 'hidden')));
  const messages = await call('messages_search', { query: word, limit: 50 });
  assert.ok(!messages.text.includes(marker('message', 'hidden')), 'Omar is not in the private room');
  const documents = await call('document_search', { query: word });
  assert.ok(!documents.text.includes(marker('document', 'hidden')));
  const teams = await call('team_list');
  assert.equal(teams.isError, false, teams.text);
  assert.ok(teams.text.includes(marker('team', 'visible')) && !teams.text.includes(marker('team', 'hidden')));
  assert.equal((await call('module_list')).isError, false, 'every member may read an app');
  assert.equal((await call('team_workload')).isError, true, 'it can\'t be held to the readers');
});

test('a member\'s direct message holds the agent to what that member may see', options, async () => {
  await fresh();
  await request({ room: samDm, key: true });
  assert.ok((await call('messages_search', { query: word, limit: 50 })).text.includes(marker('message', 'hidden')), 'Sam is in the private room');
  assert.ok(!(await call('document_search', { query: word })).text.includes(marker('document', 'hidden')), 'Sam can\'t open the document');
  assert.ok(!(await call('messages_search', { query: aside, limit: 50 })).text.includes('from the client'), 'nor read the client room');
});

for (const over of ['rpc', 'legacy'] as const) {
  test(`two requests at once, one of them the owner's: held to the guest whichever came first (${over})`, options, async () => {
    for (const [first, second] of [[ownerDm, guestRoom], [guestRoom, ownerDm]] as const) {
      await fresh();
      // Only one request at a time has a run on record, so the second one's calls carry the first one's key.
      await request({ room: first, key: true });
      await request({ room: second });
      await assertGuestSafe('two requests', over);
    }
  });

  test(`a request without a key: after a restart, or accepted by a runtime that answers later (${over})`, options, async () => {
    await fresh();
    await request({ room: guestRoom });
    await assertGuestSafe('no key', over);

    await fresh();
    await request({ room: guestRoom, key: true });
    await db.execute(sql`UPDATE agent_channel_delivery_attempts SET status = 'failed' WHERE org_id = ${orgId}`);
    await assertGuestSafe('restarted', over);

    await fresh();
    await request({ room: guestRoom, state: 'accepted' });
    await assertGuestSafe('accepted', over);
  });

  test(`a call that says which request it is for is held to that one (${over})`, options, async () => {
    const { REQUEST_HEADER } = await import('../src/lib/mcp-tools/room-reads.js');
    await fresh();
    const fromOwner = await request({ room: ownerDm, key: true });
    const fromGuestRoom = await request({ room: guestRoom });
    await assertReads('for the owner', true, over, { [REQUEST_HEADER]: fromOwner });
    await assertGuestSafe('for the guest room', over, { [REQUEST_HEADER]: fromGuestRoom });
    // A name that is not one of its requests in hand switches nothing off.
    await assertGuestSafe('unknown', over, { [REQUEST_HEADER]: randomUUID() });
    await db.execute(sql`UPDATE agent_channel_events SET status = 'completed', completed_at = now(), claim_token = NULL, claim_owner = NULL, claimed_at = NULL, lease_expires_at = NULL WHERE id = ${fromOwner}`);
    await assertGuestSafe('finished', over, { [REQUEST_HEADER]: fromOwner });
  });
}

test('private app tools honor a verified request header on both entry points', options, async () => {
  await fresh();
  const owner = await request({ room: ownerDm });
  const guest = await request({ room: guestRoom });
  const { ROOM_LOOKUP_REFUSAL } = await import('../src/lib/mcp-tools/room-reads.js');
  for (const over of ['rpc', 'legacy'] as const) {
    const read = async (id: string) => (await call('app_private_resource_read', {}, over, { 'X-Deft-Channel-Event': id })).text;
    assert.equal(await read(guest), ROOM_LOOKUP_REFUSAL);
    assert.equal(await read(randomUUID()), ROOM_LOOKUP_REFUSAL);
    assert.notEqual(await read(owner), ROOM_LOOKUP_REFUSAL, 'the normal private tool checks run for the owner');
  }
});

test('a fetched request still counts for one hour after its lease ends', options, async () => {
  await fresh();
  const event = await request({ room: guestRoom, state: 'expired' });
  assert.equal((await call('team_list')).isError, true, 'still held after one minute');
  await db.execute(sql`UPDATE agent_channel_events SET lease_expires_at = now() - interval '61 minutes' WHERE id = ${event}`);
  assert.equal((await call('team_list')).isError, false);
});

test('an unanswered accepted request closes after six hours', options, async () => {
  await fresh();
  const event = await request({ room: guestRoom, state: 'accepted' });
  await db.execute(sql`UPDATE agent_channel_events SET acked_at = now() - interval '6 hours' WHERE id = ${event}`);
  assert.equal((await call('team_list')).isError, false);
  const { rows } = await db.execute(sql`SELECT status, completed_at FROM agent_channel_events WHERE id = ${event}`);
  assert.equal(rows[0]?.status, 'cancelled');
  assert.ok(rows[0]?.completed_at);
});

test('a document comment answers to everyone who can open the document', options, async () => {
  await fresh();
  const event = await request({ kind: 'document.commented', payload: { document_id: record.visible.document } });
  await db.execute(sql`UPDATE agent_channel_events SET source_kind = 'document_comment', source_id = ${randomUUID()} WHERE id = ${event}`);
  assert.equal((await call('team_list')).isError, true, 'the guest can read the document');
  await db.execute(sql`DELETE FROM drive_members WHERE drive_id = ${record.visible.drive} AND principal_id = ${gail}`);
  try {
    assert.equal((await call('team_list')).isError, false);
    assert.equal((await call('team_workload')).isError, true, 'Sam can still read the document');
  } finally {
    await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role)
      VALUES (${randomUUID()}, ${orgId}, ${record.visible.drive}, 'user', ${gail}, 'view')`);
  }
});

for (const tool of ['fetch_unread', 'poll_pending_work']) {
  test(`${tool} holds both claimed work and skipped counts to the named request`, options, async () => {
    await fresh();
    const header = { 'X-Deft-Channel-Event': await request({ room: guestRoom }) };
    const other = await request({ room: membersRoom });
    const action = randomUUID();
    await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, channel_event_id, action, params, approval_tier, approval_status)
      SELECT ${action}, org_id, ${agent}, agent_employee_id, source_id, id, 'chat_mention', '{}', 'auto', 'pending' FROM agent_channel_events WHERE id = ${other}`);
    const get = async () => JSON.parse((await call(tool, {}, 'rpc', header)).text);
    const before = await get();
    await db.execute(sql`UPDATE agent_channel_events SET claim_owner = ${`mcp-manual:${employeeId}`} WHERE id = ${other}`);
    const after = await get();
    assert.ok(!JSON.stringify(after).includes(action), 'only the named request and readable work');
    assert.equal(before.skipped_active_leases, after.skipped_active_leases, 'no count of other rooms');
  });
}

test('checking for work: check-ins and work everyone in the room can see come at once, the rest once the request is done', options, async () => {
  const queue = async (action: string, room: string | null, params: object = {}) => {
    const id = randomUUID();
    const message = room ? await say(room, maya, `work ${id}`) : null;
    await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, channel_event_id, action, params, approval_tier, approval_status)
      VALUES (${id}, ${orgId}, ${agent}, ${employeeId}, ${message}, NULL, ${action}, ${JSON.stringify(params)}::jsonb, 'auto', 'pending')`);
    return id;
  };
  for (const tool of ['fetch_unread', 'poll_pending_work']) {
    await fresh();
    const checkIn = await queue('heartbeat_tick', null);
    const here = await queue('chat_mention', guestRoom), elsewhere = await queue('chat_mention', membersRoom);
    const all = await call(tool);
    for (const id of [checkIn, here, elsewhere]) assert.ok(all.text.includes(id), `${tool} with nothing in hand: ${all.text}`);
    const held = await request({ room: guestRoom });
    const some = await call(tool);
    assert.ok(some.text.includes(checkIn) && some.text.includes(here), `${tool}: ${some.text}`);
    assert.ok(!some.text.includes(elsewhere) && !some.text.includes(marker('message', 'hidden')), `${tool}: ${some.text}`);
    await db.execute(sql`UPDATE agent_channel_events SET status = 'completed', completed_at = now() WHERE id = ${held}`);
    assert.ok((await call(tool)).text.includes(elsewhere), `${tool}: offered again`);
  }
});

test('unnamed concurrent claims include only work shared by both conversations', options, async () => {
  await fresh();
  const ids: string[] = [];
  for (const room of [guestRoom, ownerDm]) {
    const message = await say(room, maya, 'a question');
    const event = randomUUID(), action = randomUUID();
    await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, payload, idempotency_key, status)
      VALUES (${event}, ${orgId}, ${employeeId}, 'message.created', 'message', ${message}, ${room}, ${maya}, ${JSON.stringify({ pending_action_id: action })}::jsonb, ${`pull-${event}`}, 'pending')`);
    await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, channel_event_id, action, params, approval_tier, approval_status)
      VALUES (${action}, ${orgId}, ${agent}, ${employeeId}, ${message}, ${event}, 'chat_mention', '{}'::jsonb, 'auto', 'pending')`);
    ids.push(action);
  }
  for (const time of ['first', 'second']) {
    const answer = JSON.parse((await call('fetch_unread')).text);
    const expected = time === 'first' ? [...ids].sort() : [ids[0]];
    assert.deepEqual(answer.pending_actions.map((row: { id: string }) => row.id).sort(), expected, `the ${time} time`);
    assert.ok(answer.pending_actions.every((row: { claim_token?: string }) => row.claim_token), 'each one claimed');
  }
  for (const tool of ['fetch_unread', 'poll_pending_work']) {
    const result = await call(tool, {}, 'rpc', { 'X-Deft-Channel-Event': randomUUID() });
    assert.ok(result.text.includes(ids[0]!) && !result.text.includes(ids[1]!), tool);
  }
  await assertGuestSafe('both in hand');
  const [row] = JSON.parse((await call('fetch_unread')).text).pending_actions;
  const renewed = await call('renew_work_lease', { event_id: row.channel_event_id, claim_token: row.claim_token });
  assert.equal(renewed.isError, false, renewed.text);
});

test('answering, and asking for an approval, work as before while others read', options, async () => {
  await fresh();
  await request({ room: guestRoom, key: true });
  const sent = await call('send_message', { target: { space_id: guestRoom }, content: 'Here you go' });
  assert.equal(sent.isError, false, sent.text);
  const proposed = await call('task_create', { title: 'Follow up', project_id: record.visible.project });
  assert.equal(proposed.isError, false, proposed.text);
  assert.equal((await call('ping_alive')).isError, false);
});

for (const over of ['rpc', 'legacy'] as const) {
  test(`a guest who joins between two calls: nothing wider comes out of an earlier answer (${over})`, options, async () => {
    await fresh();
    // Read once with nothing in hand and once with members only, so anything kept is the wide answer.
    await call('platform_context', {}, over);
    await request({ room: publicRoom, key: true });
    for (const [name, args] of LOOKUPS) await call(name, args, over);
    assert.ok((await call('platform_context', {}, over)).text.includes(marker('project', 'hidden')), 'members only so far');
    await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${publicRoom}, ${gail})`);
    try {
      await assertGuestSafe('Gail joined', over);
    } finally {
      await db.execute(sql`DELETE FROM space_members WHERE space_id = ${publicRoom} AND user_id = ${gail}`);
    }
  });
}

test('a request on a task is held to everyone who can see the task', options, async () => {
  await fresh();
  // Gail sees the visible project, so she reads the task and what is written on it.
  await request({ task: record.visible.task, key: true });
  await assertGuestSafe('a task Gail sees');

  await fresh();
  await request({ task: record.visible.task, kind: 'task.commented', payload: { task_id: record.visible.task } });
  await assertGuestSafe('a comment on it');

  await fresh();
  await request({ task: record.hidden.task });
  const members = await call('member_list');
  assert.ok(members.text.includes(marker('person', 'hidden')) && members.text.includes('@room-reads.test'), 'no guest sees this task');
  assert.ok((await call('task_query', { limit: 100 })).text.includes(marker('task', 'hidden')));
  assert.ok(!(await call('messages_search', { query: word, limit: 50 })).text.includes(marker('message', 'hidden')), 'nor is every member in the private room');

  // Restricted to its creator, the agent's owner, and the agent.
  await fresh();
  await db.execute(sql`UPDATE tasks SET metadata = ${JSON.stringify({ visibility: 'restricted', visible_user_ids: [agent] })}::jsonb WHERE id = ${record.hidden.task}`);
  try {
    await request({ task: record.hidden.task });
    await assertReads('only the owner', true);
  } finally {
    await db.execute(sql`UPDATE tasks SET metadata = '{}'::jsonb WHERE id = ${record.hidden.task}`);
  }

  // A task and a room at once: the readers of both.
  await fresh();
  await request({ room: ownerDm, key: true });
  await request({ task: record.visible.task });
  await assertGuestSafe('the owner and a task');
});

test('a shared task names the people on it, to the agent and to the guest: the name only, no email address or profile', options, async () => {
  await fresh();
  const { taskRoutes } = await import('../src/routes/tasks.js');
  const { memberRoutes } = await import('../src/routes/members.js');
  const asGail = new Hono();
  asGail.use('*', async (c, next) => { c.set('user' as never, { id: gail, org_id: orgId, email: `${gail}@room-reads.test`, role: 'guest' } as never); await next(); });
  asGail.route('/api/tasks', taskRoutes);
  asGail.route('/api/members', memberRoutes);
  const id = randomUUID();
  await db.execute(sql`INSERT INTO tasks (id, org_id, project_id, number, title, assignee_id, created_by) VALUES (${id}, ${orgId}, ${record.visible.project}, 2, 'Shared with the client', ${omar}, ${omar})`);
  await db.execute(sql`INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES (${randomUUID()}, ${orgId}, ${id}, ${omar}, 'On it')`);
  try {
    await request({ room: guestRoom, key: true });
    const answers = [
      (await call('task_detail', { task_identifier: id })).text, (await call('task_query', { limit: 100 })).text,
      await (await asGail.request(`/api/tasks/${id}`)).text(), await (await asGail.request(`/api/tasks/${id}/comments`)).text(),
    ];
    for (const [index, text] of answers.entries()) {
      assert.ok(text.includes(marker('person', 'hidden')), `${index}: the name is there: ${text}`);
      assert.ok(!text.includes('@room-reads.test'), `${index}: no email address`);
    }
    assert.equal((await asGail.request(`/api/members/${omar}`)).status, 404, 'no profile');
    assert.ok(!(await call('member_list')).text.includes(marker('person', 'hidden')));
  } finally {
    await db.execute(sql`DELETE FROM task_comments WHERE task_id = ${id}`);
    await db.execute(sql`DELETE FROM tasks WHERE id = ${id}`);
  }
});

test('an agent note follows the readers of its origin on every lookup', options, async () => {
  await fresh();
  const save = async (label: string) => {
    const answer = await call('memory_write', { title: label, body: label, type: 'fact', idempotency_key: randomUUID() });
    assert.equal(answer.isError, false, answer.text);
  };
  const unknown = `unknown${run}`, personal = `personal${run}`, shared = `shared${run}`;
  await save(unknown);
  await request({ room: ownerDm });
  await save(personal);
  await fresh();
  await request({ room: openRoom });
  await save(shared);
  await fresh();
  await request({ room: guestRoom });
  for (const tool of ['memory_list', 'platform_context', 'memory_recall']) {
    for (const label of [shared, personal, unknown]) {
      const answer = await call(tool, tool === 'memory_recall' ? { query: label } : {});
      assert.equal(answer.isError, false, answer.text);
      assert.equal(answer.text.includes(label), label === shared, `${tool} for ${label}`);
    }
  }
  await fresh();
  await request({ room: ownerDm });
  const answer = await call('memory_list');
  assert.ok(answer.text.includes(unknown) && answer.text.includes(personal), answer.text);
});

for (const [tool, args] of [
  ['task_update', { task_id: record.hidden.task, patch: { status: 'in_progress' } }],
  ['task_create', { project_id: record.hidden.project, title: 'Follow up' }],
  ['wiki_update', { page_id: record.hidden.page, patch: { confidence: 0.8 } }],
  ['memory_update', { slug: `hidden-page-${run}`, patch: { confidence: 0.8 } }],
  ['task_create', { project_id: record.visible.project, title: 'Follow up', assignee_id: omar }],
  ['task_create', { project_id: record.visible.project, title: 'Follow up', subtasks: [{ title: 'First', assignee_id: omar }] }],
  ['send_message', { target: { space_id: membersRoom }, content: 'Other room' }],
  ['send_message', { target: { thread_id: record.hidden.message }, content: 'Other thread' }],
  ['workspace_plan_import', { message_id: record.hidden.message }],
  ['document_send', { source_message_id: record.visible.message, target: { space_id: membersRoom }, filename: 'note.txt', mime_type: 'text/plain', content: 'Other room' }],
  ['space_memory_set', { space_id: membersRoom, key: 'note', value: 'Changed' }],
  ['work_record_upsert', { anchor_kind: 'space', anchor_id: membersRoom, goal: 'Other room' }],
] as const) {
  test(`${tool} cannot act on a target outside the readers' view (${('target' in args ? Object.keys(args.target) : Object.keys(args)).join(', ')})`, options, async () => {
    await fresh();
    await request({ room: guestRoom });
    const answer = await call(tool, args);
    assert.ok(answer.isError, `${tool} must refuse before a write or proposal`);
    assert.equal((await db.execute(sql`SELECT id FROM agent_actions WHERE org_id = ${orgId}`)).rows.length, 0);
  });
}

test('a work item cannot authorize a document edit outside the room', options, async () => {
  await fresh();
  const event = await request({ room: guestRoom });
  const workItem = randomUUID();
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, channel_event_id, action, params, approval_tier, approval_status)
    SELECT ${workItem}, org_id, ${maya}, agent_employee_id, source_id, id, 'chat_mention', '{}', 'auto', 'pending' FROM agent_channel_events WHERE id = ${event}`);
  for (const tool of ['document_edit', 'sheet_write_cells']) {
    const edit = (document_id: string) => call(tool, {
      work_item_id: workItem, document_id, summary: 'Add a note', ops: [{ op: 'append', markdown: 'New note' }],
    });
    const hidden = await edit(record.hidden.document);
    assert.ok(hidden.isError && !hidden.text.includes(marker('document', 'hidden')), tool);
    assert.deepEqual(hidden, await edit(randomUUID()));
  }
  await db.execute(sql`UPDATE agent_actions SET message_id = ${record.hidden.message}, channel_event_id = NULL WHERE id = ${workItem}`);
  assert.ok((await call('work_item_close', { work_item_id: workItem })).isError);
});

test('send_message explains the accepted target shapes for malformed destinations', options, async () => {
  await fresh();
  const expected = 'send_message: target must be an object like { space_id }, { thread_id }, or { user_id }';
  for (const target of ['a room', null, [], {}]) {
    for (const destination of [{ space_id: openRoom }, {}]) {
      const reply = await call('send_message', { target, ...destination, content: 'Hello' });
      assert.ok(reply.isError, 'an invalid target cannot fall back to a top-level destination');
      assert.equal(reply.text, expected);
    }
  }
  const flat = await call('send_message', { space_id: openRoom, content: 'Hello' });
  assert.equal(flat.isError, false, flat.text);
});

test('a message can go to another room every reader knows or be sent from the owner DM', options, async () => {
  await fresh();
  await request({ room: guestRoom });
  assert.equal((await call('send_message', { target: { space_id: openRoom }, content: 'Public reply' })).isError, false);
  await fresh();
  await request({ room: ownerDm });
  assert.equal((await call('send_message', { target: { space_id: membersRoom }, content: 'Team reply' })).isError, false);
});

test('an agent helping a guest needs a shared project, even when the guest has a task there', options, async () => {
  await fresh();
  const event = await request({ room: guestRoom });
  await db.execute(sql`UPDATE agent_channel_events SET actor_user_id = ${gail} WHERE id = ${event}`);
  await db.execute(sql`UPDATE tasks SET assignee_id = ${gail} WHERE id = ${record.hidden.task}`);
  try {
    const add = (project_id: string) => call('task_create', { title: 'Another task', project_id });
    assert.equal((await add(record.hidden.project)).isError, true);
    assert.equal((await add(record.visible.project)).isError, false);
  } finally {
    await db.execute(sql`UPDATE tasks SET assignee_id = NULL WHERE id = ${record.hidden.task}`);
  }
});

test('uploading a plan checks project sharing at preview and again at approval', options, async () => {
  await fresh();
  const { compileMessageWorkspacePlanImport, executeWorkspacePlanImport } = await import('../src/lib/workspace-plan-import.js');
  const messageId = await say(guestRoom, gail, 'Import this project plan');
  const fileId = randomUUID();
  const csv = `Project,Task\n${word} ${marker('project', 'visible')},Plan task\n`;
  await db.execute(sql`INSERT INTO files (id,org_id,uploaded_by,filename,mime_type,detected_mime_type,size_bytes,
    storage_key,attachment_kind,processing_status,content_sha256,processed_at)
    VALUES (${fileId},${orgId},${gail},'tasks.csv','text/csv','text/csv',${csv.length},${randomUUID()},'spreadsheet','ready',${`sha256:${'d'.repeat(64)}`},now())`);
  await db.execute(sql`INSERT INTO message_attachments (org_id,message_id,file_id,position) VALUES (${orgId},${messageId},${fileId},0)`);
  await db.execute(sql`INSERT INTO attachment_derivatives (org_id,file_id,kind,mime_type,content,size_bytes)
    VALUES (${orgId},${fileId},'text','text/plain',${csv},${csv.length})`);
  const preview = () => compileMessageWorkspacePlanImport({ orgId, actorUserId: gail, messageId, promptContent: 'Import this project plan', force: true });
  const draft = await preview();
  assert.ok(draft?.actions[0], draft?.clarification);
  const actionParams = draft.actions[0].params, actionId = randomUUID();
  await db.execute(sql`INSERT INTO agent_actions (id,org_id,user_id,message_id,action,params,approval_tier,approval_status)
    VALUES (${actionId},${orgId},${gail},${messageId},'workspace_plan_import',${JSON.stringify(actionParams)}::jsonb,'full','approved')`);
  await db.execute(sql`UPDATE tasks SET assignee_id = ${gail} WHERE id = ${record.visible.task}`);
  await db.execute(sql`DELETE FROM project_spaces WHERE project_id = ${record.visible.project}`);
  try {
    const after = await preview();
    const viaAgent = await compileMessageWorkspacePlanImport({
      orgId, actorUserId: agent, employeeId, messageId, promptContent: 'Import this project plan', force: true,
    });
    assert.equal(viaAgent?.actions.length, 0);
    await assert.rejects(executeWorkspacePlanImport({
      orgId, userId: agent, agentEmployeeId: employeeId, actionParams, actionId,
    }), /no longer matches/);
    await assert.rejects(executeWorkspacePlanImport({ orgId, userId: gail, actionParams, actionId }), /no longer matches/);
    assert.equal(after?.actions.length, 0);
  } finally {
    await db.execute(sql`UPDATE tasks SET assignee_id = NULL WHERE id = ${record.visible.task}`);
    await db.execute(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${record.visible.project}, ${guestRoom})`);
  }
});

for (const [tool, field, hidden] of [
  ['document_get', 'document_id', record.hidden.document],
  ['sheet_read_range', 'document_id', record.hidden.document],
  ['drive_list', 'drive_id', record.hidden.drive],
  ['project_progress', 'project_id', record.hidden.project],
  ['thread_fetch', 'parent_message_id', record.hidden.message],
  ['messages_search', 'author_name', omar],
] as const) {
  test(`${tool} answers alike for a missing and a hidden target`, options, async () => {
    await fresh();
    await request({ room: guestRoom });
    const ask = (value: string) => call(tool, { [field]: value, ...(tool === 'messages_search' ? { query: word } : {}) });
    const missing = await ask(randomUUID());
    assert.deepEqual(await ask(hidden), missing);
    if (tool === 'sheet_read_range') assert.match((await ask(record.visible.document)).text, /WRONG_DOCUMENT_KIND/);
  });
}

test('a visible message does not name an author the readers cannot see', options, async () => {
  await fresh();
  const query = `former${run}`;
  await say(openRoom, omar, query);
  await request({ room: guestRoom });
  const found = await call('messages_search', { query });
  assert.ok(found.text.includes(query) && !found.text.includes(marker('person', 'hidden')), found.text);
});

test('a document search omits hidden hits from both the page and the count', options, async () => {
  await fresh();
  await request({ room: guestRoom });
  const result = await call('document_search', { query: word });
  assert.equal(result.isError, false, result.text);
  const hits = JSON.parse(result.text);
  assert.deepEqual(hits.documents.map((row: { id: string }) => row.id), [record.visible.document]);
  assert.equal(hits.count, 1);
  assert.ok(!result.text.includes('withheld'));
});

test('a trigger supplied by the agent has to match the request it is answering', options, async () => {
  await fresh();
  const event = await request({ room: guestRoom });
  for (const otherRoom of [membersRoom, randomUUID()]) {
    const headers = { 'X-Deft-Channel-Event': event };
    for (const tool of ['platform_context', 'memory_list', 'memory_recall']) {
      const args = tool === 'platform_context'
        ? { trigger: { kind: 'mention', space_id: otherRoom, triggering_message_id: record.hidden.message } }
        : { space_id: otherRoom, query: word };
      const answer = await call(tool, args, 'rpc', headers);
      assert.ok(answer.isError && !answer.text.includes(otherRoom), tool);
    }
  }
  const different = await say(guestRoom, maya, 'Another question');
  assert.ok((await call('platform_context', { trigger: { kind: 'mention', triggering_message_id: different } })).isError);
});

test('the same plain notice accompanies every held lookup, even with no results', options, async () => {
  await fresh();
  assert.deepEqual((await call('member_list')).extra, []);
  await request({ room: guestRoom });
  for (const query of [word, randomUUID()]) {
    const result = await call('document_search', { query });
    assert.ok(Array.isArray(JSON.parse(result.text).documents));
    assert.deepEqual(result.extra, ['This answer uses only what everyone in this conversation can see.']);
  }
  await fresh();
  await request({ room: ownerDm });
  assert.deepEqual((await call('member_list')).extra, []);
});

test('room approvals check the normalized action and references before queueing', options, async () => {
  await fresh();
  await request({ room: guestRoom });
  const propose = (action: string, params: object) => call('request_human_approval', { action, params, summary: 'Please review' });
  for (const [action, params] of [
    ['task_update', { task_id: record.hidden.task, patch: { status: 'done' } }],
    ['add_task_comment', { task_id: record.hidden.task, comment: 'Update' }],
    ['task_create', { title: 'Follow up', project_id: record.visible.project, subtasks: [{ title: 'A', assignee_id: omar }] }],
    ['task_create', { title: 'Follow up', source_message_id: record.hidden.message }],
    ['wiki_update', { page_id: record.hidden.page, patch: { content: 'Updated' } }],
    ['wiki_create', { title: 'Note', content: 'Body', scope: 'space', space_id: membersRoom }],
    ['memory_update', { slug: `hidden-page-${run}`, patch: { confidence: 0.7 } }],
    ['send_message', { target: { space_id: membersRoom }, content: 'Update' }],
    ['message_post', { space_id: membersRoom, content: 'Update' }],
  ] as const) {
    assert.ok((await propose(action, params)).isError, action);
  }
  const update = (task_id: string) => propose('task_update', { task_id, patch: { status: 'done' } });
  assert.deepEqual(await update(record.hidden.task), await update(randomUUID()));
  assert.equal((await db.execute(sql`SELECT id FROM agent_actions WHERE org_id = ${orgId}`)).rows.length, 0);
  const shared = await update(record.visible.task);
  assert.equal(shared.isError, false, shared.text);
});

test('a public page keeps its private origin out of shared memory results', options, async () => {
  await fresh();
  const message = await say(ownerDm, maya, word);
  await db.execute(sql`UPDATE wiki_pages SET origin_space_id = ${ownerDm}, origin_message_id = ${message}
    WHERE org_id = ${orgId} AND id = ${record.hidden.page}`);
  try {
    await request({ room: samDm });
    for (const tool of ['platform_context', 'memory_recall']) {
      const result = await call(tool, tool === 'memory_recall' ? { query: word, limit: 25 } : {});
      assert.ok(result.text.includes(marker('page', 'hidden')), tool);
      assert.ok(!result.text.includes(ownerDm) && !result.text.includes(message), tool);
    }
  } finally {
    await db.execute(sql`UPDATE wiki_pages SET origin_space_id = NULL, origin_message_id = NULL WHERE id = ${record.hidden.page}`);
  }
});

test('wiki metadata cannot supply or replace an employee note origin', options, async () => {
  await fresh();
  const { executeWikiCreate, executeWikiUpdate } = await import('../src/lib/mcp-tools/wiki-create.js');
  const ctx = { org_id: orgId, employee_id: employeeId, employee_slug: `claude-${run}`, trust_level: 'standard' as const };
  const title = `Note ${run}`, metadata = { memory_origin: { task_id: record.visible.task }, other: 'kept' };
  const created = await executeWikiCreate({ caller_employee_slug: ctx.employee_slug, title, scope: 'user', content: 'Details', metadata }, ctx, { skipReceipt: true });
  assert.ok(!created.isError, created.content[0]?.text);
  const [page] = (await db.execute(sql`SELECT id, metadata FROM wiki_pages WHERE org_id = ${orgId} AND title = ${title}`)).rows as any[];
  assert.equal(page.metadata.memory_origin, undefined);
  assert.equal(page.metadata.other, 'kept');
  const origin = { task_id: record.hidden.task };
  await db.execute(sql`UPDATE wiki_pages SET metadata = ${JSON.stringify({ memory_origin: origin })}::jsonb WHERE id = ${page.id}`);
  const edited = await executeWikiUpdate({ caller_employee_slug: ctx.employee_slug, page_id: page.id, patch: { metadata } }, ctx, { skipReceipt: true });
  assert.ok(!edited.isError, edited.content[0]?.text);
  const [stored] = (await db.execute(sql`SELECT metadata FROM wiki_pages WHERE id = ${page.id}`)).rows as any[];
  assert.deepEqual(stored.metadata.memory_origin, origin);
  assert.equal(stored.metadata.other, 'kept');
});

test('deleted tasks do not authorize waiting work', options, async () => {
  await fresh();
  const { loadRoomReads, workSourceVisibleSql } = await import('../src/lib/mcp-tools/room-reads.js');
  await request({ room: guestRoom });
  const room = await loadRoomReads({ org_id: orgId, employee_id: employeeId });
  const id = randomUUID();
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, params, approval_tier, approval_status)
    VALUES (${id}, ${orgId}, ${agent}, ${employeeId}, 'task_assigned', ${JSON.stringify({ task_id: record.visible.task })}::jsonb, 'auto', 'pending')`);
  const visible = async () => (await db.execute(sql`SELECT id FROM agent_actions WHERE id = ${id} AND ${workSourceVisibleSql({ room })}`)).rows.length;
  assert.equal(await visible(), 1);
  try {
    await db.execute(sql`UPDATE tasks SET is_deleted = true WHERE id = ${record.visible.task}`);
    assert.equal(await visible(), 0);
  } finally {
    await db.execute(sql`UPDATE tasks SET is_deleted = false WHERE id = ${record.visible.task}`);
  }
});

test('thread and unread answers hide former authors and ignore replies from other rooms', options, async () => {
  await fresh();
  const parent = await say(openRoom, omar, `former-author-${run}`);
  const other = await say(membersRoom, omar, `different-room-${run}`);
  await db.execute(sql`UPDATE messages SET parent_id = ${parent} WHERE id = ${other}`);
  await request({ room: guestRoom });
  for (const tool of ['thread_fetch', 'fetch_unread']) {
    const { text } = await call(tool, tool === 'thread_fetch' ? { parent_message_id: parent } : {});
    assert.ok(text.includes(parent) && text.includes('Someone'), tool);
    assert.ok(!text.includes(omar) && !text.includes(marker('person', 'hidden')) && !text.includes(other), tool);
  }
});

test('visible documents and folders give useful guidance about kind and location', options, async () => {
  await fresh();
  await request({ room: guestRoom });
  const id = randomUUID();
  await db.execute(sql`INSERT INTO documents (id, org_id, drive_id, title, kind, content_json, created_by)
    VALUES (${id}, ${orgId}, ${record.visible.drive}, 'Prices', 'spreadsheet', '{"type":"doc","content":[]}', ${maya})`);
  assert.match((await call('document_get', { document_id: id })).text, /sheet_read_range/);
  const folder_id = randomUUID();
  const list = async (drive_id: string) => (await call('drive_list', { drive_id, folder_id })).text;
  assert.match(await list(record.visible.drive), /FOLDER_NOT_FOUND/);
  assert.equal(await list(record.hidden.drive), await list(randomUUID()));
});

test('owner messages retain normal document and posting targets', options, async () => {
  await fresh();
  await request({ room: ownerDm });
  const { roomWriteRefusal } = await import('../src/lib/mcp-tools/room-writes.js');
  const { loadRoomReads } = await import('../src/lib/mcp-tools/room-reads.js');
  const ctx = { org_id: orgId, employee_id: employeeId, employee_slug: `claude-${run}`, trust_level: 'standard' as const };
  const room = await loadRoomReads(ctx);
  assert.equal(room?.lookups, 'all');
  for (const [name, args] of [
    ['document_create', { title: 'Notes' }], ['document_send', { target: { user_id: sam } }],
    ['message_post', { space_id: samDm, content: 'Hello' }],
  ] as const) assert.equal(await roomWriteRefusal(name, args, { ...ctx, room }), null, name);
});

test('a shared document chooses the sole suitable drive or names only available choices', options, async () => {
  await fresh();
  await request({ room: guestRoom });
  const { roomWriteRefusal } = await import('../src/lib/mcp-tools/room-writes.js');
  const { loadRoomReads } = await import('../src/lib/mcp-tools/room-reads.js');
  const ctx = { org_id: orgId, employee_id: employeeId, employee_slug: `claude-${run}`, trust_level: 'standard' as const };
  const room = await loadRoomReads(ctx);
  const args: Record<string, unknown> = { title: 'Draft' };
  const second = randomUUID();
  try {
    await db.execute(sql`UPDATE drive_members SET role = 'edit' WHERE org_id = ${orgId} AND principal_id = ${agent}`);
    assert.equal(await roomWriteRefusal('document_create', args, { ...ctx, room }), null);
    assert.equal(args.drive_id, record.visible.drive);
    await db.execute(sql`INSERT INTO drives (id, org_id, name, kind, created_by) VALUES (${second}, ${orgId}, 'Reports', 'private', ${maya})`);
    await db.execute(sql`INSERT INTO drive_members (id,org_id,drive_id,principal_type,principal_id,role)
      SELECT gen_random_uuid()::text, org_id, ${second}, principal_type, principal_id, role FROM drive_members WHERE drive_id = ${record.visible.drive}`);
    const choice = await roomWriteRefusal('document_create', {}, { ...ctx, room });
    assert.ok(choice?.includes('Reports') && choice.includes('visible drive') && !choice.includes('hidden drive'));
  } finally {
    await db.execute(sql`DELETE FROM drive_members WHERE drive_id = ${second}`);
    await db.execute(sql`DELETE FROM drives WHERE id = ${second}`);
    await db.execute(sql`UPDATE drive_members SET role = 'view' WHERE org_id = ${orgId} AND principal_id = ${agent}`);
  }
});

test('drive and mention limits count only visible candidates', options, async () => {
  await fresh();
  await request({ room: guestRoom });
  await db.execute(sql`INSERT INTO drives (id, org_id, name, kind, created_by)
    SELECT gen_random_uuid()::text, ${orgId}, 'A private drive ' || n, 'private', ${maya} FROM generate_series(1, 101) n`);
  await db.execute(sql`INSERT INTO drive_members (id,org_id,drive_id,principal_type,principal_id,role)
    SELECT gen_random_uuid()::text, org_id, id, 'user', ${agent}, 'view' FROM drives WHERE org_id = ${orgId} AND name LIKE 'A private drive %'`);
  const list = JSON.parse((await call('drive_list')).text);
  assert.equal(list.truncated, false);
  assert.deepEqual(list.drives.map((drive: { id: string }) => drive.id), [record.visible.drive]);
  await db.execute(sql`INSERT INTO tasks (id, org_id, project_id, number, title, created_by)
    SELECT gen_random_uuid()::text, ${orgId}, ${record.hidden.project}, n, ${word}, ${maya} FROM generate_series(100, 108) n`);
  await db.execute(sql`INSERT INTO documents (id, org_id, drive_id, title, content_json, created_by)
    SELECT gen_random_uuid()::text, ${orgId}, ${record.hidden.drive}, ${word}, '{"type":"doc","content":[]}', ${maya} FROM generate_series(1, 9)`);
  const result = await call('native_mentions_search', { query: word });
  assert.ok(result.text.includes(record.visible.task) && result.text.includes(record.visible.document), result.text);
});

test('unreadable work sources are checked before ownership', options, async () => {
  await fresh();
  const { upsertWorkRecord } = await import('../src/lib/agent-work-records.js');
  const input = { work_record_id: randomUUID(), anchor_kind: 'space' as const, anchor_id: openRoom, goal: 'Report' };
  await upsertWorkRecord({ ...input, org_id: orgId, owner_kind: 'human', owner_id: maya,
    log_employee_id: employeeId, permitted_sources: [{ kind: 'space', id: membersRoom }] });
  await request({ room: guestRoom });
  const answer = await call('work_record_upsert', input);
  assert.equal(answer.text, 'Work record not found');
});

test('memory retries are local to the origin, including concurrent saves and length checks', options, async () => {
  await fresh();
  const idempotency_key = randomUUID();
  const save = (body: string) => call('memory_write', { title: 'Saved idea', type: 'fact', body, idempotency_key });
  await request({ room: ownerDm });
  const first = JSON.parse((await save('Personal note')).text);
  await db.execute(sql`UPDATE wiki_pages SET content = repeat('a', 500010) WHERE id = ${first.page_id}`);
  await fresh();
  await request({ room: guestRoom });
  const long = await save('a'.repeat(500001));
  assert.match(long.text, /Page is too long/);
  const results = await Promise.all([save('Shared note'), save('Shared note')]);
  for (const result of results) assert.equal(result.isError, false, result.text);
  const [a, b] = results.map(result => JSON.parse(result.text));
  assert.notEqual(a.page_id, first.page_id);
  assert.equal(a.page_id, b.page_id);
  assert.notEqual(a.replayed, b.replayed);
});

test('progress and attention respect the readers of the request', options, async () => {
  await fresh();
  await request({ room: guestRoom });
  await request({ task: record.hidden.task, state: 'accepted' });
  const { ROOM_LOOKUP_REFUSAL } = await import('../src/lib/mcp-tools/room-reads.js');
  const attention = await call('mention_attention_acknowledge', { attention_id: randomUUID() });
  assert.equal(attention.text, ROOM_LOOKUP_REFUSAL);
  for (const task_id of [record.hidden.task, randomUUID()]) {
    const progress = await call('record_progress', { task_id, summary: 'In progress', idempotency_key: randomUUID() });
    assert.equal(progress.text, 'Task not found');
  }
});

test('housekeeping skips reader lookups while targeted calls still check the room', options, async t => {
  await fresh();
  await request({ room: guestRoom });
  const { default: pg } = await import('pg');
  const original = pg.Client.prototype.query;
  let count = 0, audienceChecks = 0;
  pg.Client.prototype.query = function (this: InstanceType<typeof pg.Client>, ...args: any[]) {
    const statement = String(args[0]?.text ?? args[0]);
    if (statement !== 'SET jit = off') count++;
    if (statement.includes(' AS project_scopes')) audienceChecks++;
    return Reflect.apply(original, this, args);
  } as typeof original;
  try {
    const checks: Record<string, number> = {};
    for (const [tool, args] of [
      ['ping_alive', {}], ['record_conversation_turn', { summary: 'Reading a question' }],
      ['member_list', {}], ['task_create', { title: 'Follow up', project_id: record.visible.project }],
    ] as const) {
      count = audienceChecks = 0;
      const result = await call(tool, args);
      assert.equal(result.isError, false, result.text);
      checks[tool] = audienceChecks;
      t.diagnostic(`${tool} issued ${count} statements, ${audienceChecks} reader queries`);
    }
    assert.deepEqual(checks, { ping_alive: 0, record_conversation_turn: 0, member_list: 1, task_create: 1 });
  } finally {
    pg.Client.prototype.query = original;
  }
});

test('migrated notes use current document access and errors omit the reader notice', options, async () => {
  await fresh();
  await request({ room: guestRoom });
  const missing = await call('document_get', { document_id: randomUUID() });
  assert.ok(missing.isError);
  assert.deepEqual(missing.extra, []);
  for (const side of ['visible', 'hidden'] as const) {
    const oldId = randomUUID();
    try {
      await db.execute(sql`INSERT INTO note_document_map (id, org_id, source_type, source_id, target_type, target_id)
        VALUES (${randomUUID()}, ${orgId}, 'note', ${oldId}, 'document', ${record[side].document})`);
      const migrated = await call('document_get', { document_id: oldId });
      assert.equal(migrated.isError, side === 'hidden');
      if (side === 'hidden') assert.deepEqual(migrated, missing);
      else {
        const doc = JSON.parse(migrated.text);
        assert.equal(doc.id, record.visible.document);
        assert.ok(doc.title.includes(marker('document', 'visible')));
      }
    } finally {
      await db.execute(sql`DELETE FROM note_document_map WHERE org_id = ${orgId} AND source_id = ${oldId}`);
    }
  }
});

test('resolved message destinations must be readable even beside a visible target', options, async () => {
  await fresh();
  await request({ room: guestRoom });
  const target = { space_id: guestRoom };
  const params = { target, content: 'Hello', resolved_space_id: membersRoom };
  const { roomWriteRefusal } = await import('../src/lib/mcp-tools/room-writes.js');
  const { loadRoomReads } = await import('../src/lib/mcp-tools/room-reads.js');
  const ctx = { org_id: orgId, employee_id: employeeId, employee_slug: `claude-${run}`, trust_level: 'standard' as const };
  assert.equal(await roomWriteRefusal('send_message', params, { ...ctx, room: await loadRoomReads(ctx) }), 'Room not found');
  const answer = await call('request_human_approval', { action: 'send_message', summary: 'Post here', params });
  assert.equal(answer.isError, false, answer.text);
  const [queued] = (await db.execute(sql`SELECT params FROM agent_actions WHERE org_id = ${orgId} AND id = ${JSON.parse(answer.text).action_id}`)).rows;
  assert.ok(queued);
  assert.deepEqual((queued.params as typeof params).target, target);
  assert.ok(!JSON.stringify(queued.params).includes(membersRoom));
});

test('document creation retries stay in the conversation and recheck the created document', options, async () => {
  await fresh();
  const { REQUEST_HEADER } = await import('../src/lib/mcp-tools/room-reads.js');
  const key = randomUUID();
  const create = async (drive_id: string, event?: string) => {
    const answer = await call('document_create', { title: 'Draft', drive_id, idempotency_key: key }, 'rpc', event ? { [REQUEST_HEADER]: event } : {});
    assert.equal(answer.isError, false, answer.text);
    return JSON.parse(answer.text);
  };
  const original = await create(record.hidden.drive);
  assert.ok(original.approval_id, 'the conservative employee queues document creation');
  const oldKey = createHash('sha256').update([orgId, employeeId, key].join('\u0000')).digest('hex');
  const [stored] = (await db.execute(sql`SELECT runtime_request_key FROM agent_actions WHERE org_id = ${orgId} AND id = ${original.approval_id}`)).rows;
  assert.equal(stored?.runtime_request_key, `document-create:${oldKey}`);
  const owner = await request({ room: ownerDm });
  const guest = await request({ room: guestRoom });
  const privateDraft = await create(record.hidden.drive, owner);
  const shared = await create(record.visible.drive, guest);
  assert.ok(shared.approval_id && privateDraft.approval_id);
  assert.notEqual(privateDraft.approval_id, shared.approval_id);
  assert.notEqual(original.approval_id, privateDraft.approval_id);
  assert.deepEqual(await create(record.visible.drive, guest), shared);
  // The document was approved, then moved away from the shared drive.
  await db.execute(sql`UPDATE agent_actions SET approval_status = 'approved', approved_at = now(), executed_at = now(), error = NULL,
    result = ${JSON.stringify({ document_id: record.visible.document })}::jsonb WHERE org_id = ${orgId} AND id = ${shared.approval_id}`);
  const replay = await create(record.visible.drive, guest);
  assert.equal(replay.document_id, record.visible.document);
  assert.equal(replay.replayed, true);
  try {
    await db.execute(sql`UPDATE documents SET drive_id = ${record.hidden.drive} WHERE id = ${record.visible.document}`);
    const hidden = await call('document_create', { title: 'Draft', drive_id: record.visible.drive, idempotency_key: key },
      'rpc', { [REQUEST_HEADER]: guest });
    assert.ok(hidden.isError && !hidden.text.includes(record.visible.document) && !hidden.text.includes(shared.approval_id));
  } finally {
    await db.execute(sql`UPDATE documents SET drive_id = ${record.visible.drive} WHERE id = ${record.visible.document}`);
  }
});

test('document send retries follow the current conversation and its readable source', options, async () => {
  await fresh();
  const { REQUEST_HEADER } = await import('../src/lib/mcp-tools/room-reads.js');
  const key = randomUUID();
  const source = await say(ownerDm, maya, 'Write the report');
  const send = (source_message_id: string, event?: string) => call('document_send', {
    source_message_id, filename: 'report.txt', mime_type: 'text/plain', content: 'Report', idempotency_key: key,
  }, 'rpc', event ? { [REQUEST_HEADER]: event } : {});
  const first = await send(source);
  assert.equal(first.isError, false, first.text);
  const original = JSON.parse(first.text);
  assert.equal(original.preview.idempotency_key, key);
  assert.equal(JSON.parse((await send(source)).text).action_id, original.action_id);
  const owner = await request({ room: ownerDm, sourceMessage: source });
  const guestSource = await say(guestRoom, maya, 'Write the report');
  const guest = await request({ room: guestRoom, sourceMessage: guestSource });
  const privateSend = await send(source, owner);
  assert.equal(privateSend.isError, false, privateSend.text);
  const shared = await send(guestSource, guest);
  assert.equal(shared.isError, false, shared.text);
  assert.notEqual(JSON.parse(privateSend.text).action_id, original.action_id);
  assert.notEqual(JSON.parse(privateSend.text).action_id, JSON.parse(shared.text).action_id);
  const replay = JSON.parse((await send(guestSource, guest)).text);
  assert.equal(replay.action_id, JSON.parse(shared.text).action_id);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.preview.idempotency_key, key);
  const mismatch = await send(await say(ownerDm, maya, 'Another question'), owner);
  assert.ok(mismatch.isError);
  assert.equal(mismatch.text, 'document_send: cited message is not the delivery being handled');
  assert.ok((await send(source, guest)).isError);
});

test('guest app discovery explains the guest restriction and team discovery follows the same rule', options, async t => {
  await fresh();
  const { teams } = await import('@deft/db/schema');
  const select = t.mock.method(db, 'select');
  const readTeams = () => select.mock.calls.some(({ arguments: [fields] }) => fields?.id === teams.id);
  const { REQUEST_HEADER } = await import('../src/lib/mcp-tools/room-reads.js');
  const context = async (room: string) => {
    const event = await request({ room });
    const reply = await call('platform_context', {}, 'rpc', { [REQUEST_HEADER]: event });
    assert.equal(reply.isError, false, reply.text);
    return JSON.parse(reply.text);
  };
  const members = await context(publicRoom);
  assert.deepEqual(members.teams.map((team: { id: string }) => team.id), [record.visible.team]);
  assert.ok(readTeams(), 'the member request reads the teams');
  select.mock.resetCalls();
  const guest = await context(guestRoom);
  assert.equal(guest.module_discovery.message, 'Not available in a conversation with a guest.');
  assert.deepEqual(guest.teams, []);
  assert.equal(readTeams(), false, 'the guest request skips the team query');
});

test('unnamed note retries match the same readers only, in either request order', options, async () => {
  const key = randomUUID();
  const save = async () => {
    const result = await call('memory_write', { title: 'Shared summary', type: 'fact', body: 'Record the meeting', idempotency_key: key });
    assert.equal(result.isError, false, result.text);
    return JSON.parse(result.text);
  };
  await fresh();
  await request({ room: ownerDm });
  await request({ room: guestRoom });
  const first = await save();
  assert.equal(first.replayed, false);
  await fresh();
  await request({ room: guestRoom });
  await request({ room: ownerDm });
  const retry = await save();
  assert.equal(retry.replayed, true);
  assert.equal(retry.page_id, first.page_id);
  // An exact retry is allowed even though an unknown origin still excludes
  // the note from ordinary shared lookups.
  assert.ok(!(await call('memory_list')).text.includes(first.page_id));
  await fresh();
  await request({ room: samDm });
  await request({ room: membersRoom });
  const [other, repeated] = await Promise.all([save(), save()]);
  assert.notEqual(other.page_id, first.page_id);
  assert.equal(repeated.page_id, other.page_id);
  assert.notEqual(repeated.replayed, other.replayed);
});

test('with two requests at once a task without a project is not made, and the answer does not choose one', options, async () => {
  const tasks = async () => (await db.execute(sql`SELECT project_id FROM tasks WHERE org_id = ${orgId} AND title = 'Raise the prices'`)).rows;
  const { rows: names } = await db.execute(sql`SELECT id, name FROM projects WHERE org_id = ${orgId}`) as { rows: Array<{ id: string; name: string }> };
  for (const [first, second] of [[ownerDm, guestRoom], [guestRoom, ownerDm]] as const) {
    await fresh();
    await request({ room: first });
    await request({ room: second });
    for (const asked of [{}, { project_name: names.find((one) => one.id === record.hidden.project)!.name }]) {
      const answer = await call('task_create', { title: 'Raise the prices', ...asked });
      assert.equal(answer.isError, true, answer.text);
      assert.match(answer.text, /No task was made.+If the project of the request is not in this list, do not choose another one/);
      assert.ok(answer.text.includes(record.visible.project), answer.text);
      assert.ok(!answer.text.includes(record.hidden.project), answer.text);
      assert.ok(!answer.text.includes(names.find((one) => one.id === record.hidden.project)!.name), answer.text);
    }
    assert.deepEqual(await tasks(), []);
  }
});

test('owner sends still check their source and explicit document locations', options, async () => {
  await fresh();
  await request({ room: ownerDm });
  const { roomWriteRefusal } = await import('../src/lib/mcp-tools/room-writes.js');
  const { loadRoomReads } = await import('../src/lib/mcp-tools/room-reads.js');
  const who = { org_id: orgId, employee_id: employeeId, employee_slug: `claude-${run}`, trust_level: 'standard' as const };
  const ctx = { ...who, room: await loadRoomReads(who) };
  const source_message_id = await say(samDm, sam, 'Private question');
  for (const tool of ['message_post', 'send_message', 'document_send']) {
    assert.equal(await roomWriteRefusal(tool, { source_message_id, space_id: samDm }, ctx), 'Source message not found', tool);
    assert.equal(await roomWriteRefusal(tool, { source_message_id: record.visible.message, space_id: samDm }, ctx), null);
  }
  const drive_id = randomUUID(), parent_document_id = randomUUID();
  await db.execute(sql`INSERT INTO drives (id, org_id, name, kind, created_by) VALUES (${drive_id}, ${orgId}, 'Sam only', 'private', ${sam})`);
  for (const user of [sam, agent]) {
    await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role)
      VALUES (${randomUUID()}, ${orgId}, ${drive_id}, 'user', ${user}, 'edit')`);
  }
  await db.execute(sql`INSERT INTO documents (id, org_id, drive_id, title, content_json, created_by)
    VALUES (${parent_document_id}, ${orgId}, ${drive_id}, 'Private', '{"type":"doc","content":[]}', ${sam})`);
  assert.equal(await roomWriteRefusal('document_create', { drive_id }, ctx), 'Drive not found');
  assert.equal(await roomWriteRefusal('document_create', { parent_document_id }, ctx), 'Document not found');
  assert.equal(await roomWriteRefusal('document_create', { title: 'Draft' }, ctx), null);
});

test('ambiguous assignees name only the matches every reader can see', options, async () => {
  await fresh();
  await request({ room: guestRoom });
  try {
    await db.execute(sql`UPDATE users SET name = ${`Gail ${word}`} WHERE id = ${gail}`);
    for (const [tool, args] of [
      ['task_create', { title: 'Follow up', project_id: record.visible.project, assignee_name: word }],
      ['task_update', { task_id: record.visible.task, patch: { assignee_name: word } }],
    ] as const) {
      const answer = await call(tool, args);
      assert.ok(answer.isError && answer.text.includes('Gail') && answer.text.includes('Maya'), answer.text);
      assert.ok(!answer.text.includes('Omar'));
    }
  } finally {
    await db.execute(sql`UPDATE users SET name = 'Gail' WHERE id = ${gail}`);
  }
});

test('team room sends suggest a permitted way to reply privately', options, async () => {
  await fresh();
  await request({ room: membersRoom });
  const target = { user_id: sam };
  for (const tool of ['send_message', 'document_send']) {
    const answer = await call(tool, { target, content: 'Hello', source_message_id: record.visible.message });
    assert.ok(answer.isError && answer.text.includes('reply here') && answer.text.includes('direct message with my owner'), answer.text);
  }
});

test('missing shared drive access explains how to allow document creation', options, async () => {
  await fresh();
  await request({ room: membersRoom });
  const answer = await call('document_create', { title: 'Notes' });
  assert.ok(answer.isError && answer.text.includes('edit access') && answer.text.includes('shared drive'), answer.text);
});
