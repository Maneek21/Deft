/**
 * A message to one's own id goes to the chat with oneself, which has one seat; one to somebody else goes to the chat of
 * the two. For a person's own app, for an agent, for a message that waited for approval, whatever chat was kept with it,
 * and for a document an agent sends, which refuses its sender.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/message-to-oneself-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { approveAction } from '../src/lib/agent-approval-resolver.js';
import { closeDb } from '../src/lib/db.js';
import { executeDocumentSend } from '../src/lib/document-send.js';
import { localFileStore } from '../src/lib/file-store.js';
import { humanSendMessage } from '../src/lib/mcp-tools/human.js';
import { sendMessage } from '../src/lib/mcp-tools/writes.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let fx: Awaited<ReturnType<typeof setupDrivesFixture>>;
/** The chat of two people, by the two ids. */
const chats = new Map<string, string>();
const pair = (a: string, b: string) => [a, b].sort().join(' ');
const files: string[] = [];

type Send = (to: string, content: string) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>;
const fromApp: Send = (to, content) => humanSendMessage({ user_id: to, content },
  { org_id: fx.orgId, user_id: fx.people.member2, role: 'member', scopes: ['read:messages', 'write:messages'] });
const agentSends = async (args: Record<string, unknown>, trust: 'autonomous' | 'conservative') => {
  const { rows: [agent] } = await fx.client.query('SELECT id, slug FROM agent_employees WHERE user_id = $1', [fx.people.agentUser]);
  return sendMessage({ caller_employee_slug: agent.slug, ...args } as Parameters<typeof sendMessage>[0], { org_id: fx.orgId, employee_id: agent.id, employee_slug: agent.slug, trust_level: trust });
};
const fromAgent: Send = (to, content) => agentSends({ user_id: to, content }, 'autonomous');
/** A message of the agent that waits for approval, with `kept` as the chat kept with it. An argument the tool does not know makes it wait. */
const waiting = async (args: Record<string, unknown>, kept: string) => {
  const queued = JSON.parse((await agentSends({ ...args, why: 'Asked to' }, 'conservative')).content[0]!.text!);
  assert.equal(queued.status, 'queued_for_approval');
  await fx.client.query("UPDATE agent_actions SET params = jsonb_set(params, '{resolved_space_id}', to_jsonb($2::text)) WHERE id = $1", [queued.approval_id, kept]);
  return queued.approval_id as string;
};
/** The room of a message, and who has a seat there. */
const roomOf = async (content: string) => (await fx.client.query<{ id: string; people: string[] }>(
  `SELECT m.space_id AS id, (SELECT array_agg(s.user_id) FROM space_members s WHERE s.space_id = m.space_id) AS people
   FROM messages m WHERE m.org_id = $1 AND m.content = $2`, [fx.orgId, content])).rows;
const directChats = async () => (await fx.client.query<{ id: string; messages: number }>(
  `SELECT s.id, (SELECT count(*)::int FROM messages m WHERE m.space_id = s.id) AS messages
   FROM spaces s WHERE s.org_id = $1 AND s.type = 'dm' ORDER BY s.created_at, s.id`, [fx.orgId])).rows;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('oneself');
  const { member2, agentUser, member, owner, admin } = fx.people;
  // Each sender has several chats of two, from a year ago until today.
  for (const [days, a, b] of [[365, member2, owner], [200, agentUser, owner], [90, member2, agentUser], [30, member2, member], [7, agentUser, member], [0, admin, member2], [0, admin, agentUser]] as const) {
    const id = randomUUID();
    chats.set(pair(a, b), id);
    await fx.client.query("INSERT INTO spaces (id, org_id, name, type, created_by, created_at) VALUES ($1, $2, 'Two', 'dm', $3, now() - make_interval(days => $4))", [id, fx.orgId, a, days]);
    for (const person of [a, b]) await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, person]);
  }
});

after(async () => {
  if (skip) return;
  for (const file of files) await localFileStore.delete(file);
  if (fx) {
    for (const table of ['action_receipts', 'agent_actions', 'attachment_derivatives', 'message_attachments', 'files', 'messages']) await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

for (const [name, send, sender] of [["a person's own app", fromApp, () => fx.people.member2], ['an agent', fromAgent, () => fx.people.agentUser]] as const) {
  test(`a message ${name} sends to its own id goes to the chat with oneself, the next one to the same chat`, { skip, timeout: 60_000 }, async () => {
    const before = await directChats();
    const rooms: string[] = [];
    // There is no such chat before the first one.
    for (const text of [randomUUID(), randomUUID()]) {
      const answer = await send(sender(), text);
      assert.ok(!answer.isError, answer.content[0]?.text);
      const [room, ...more] = await roomOf(text);
      assert.deepEqual([room?.people, more], [[sender()], []]);
      rooms.push(room!.id);
    }
    assert.equal(rooms[0], rooms[1]);
    const now = await directChats();
    assert.equal(now.find((chat) => chat.id === rooms[0])?.messages, 2, 'a direct chat, with both');
    assert.deepEqual(now.filter((chat) => chat.id !== rooms[0]), before, 'the others are as they were');
  });

  test(`a message ${name} sends to somebody else goes to the chat the two have`, { skip, timeout: 60_000 }, async () => {
    const before = await directChats();
    for (const to of [fx.people.owner, fx.people.member, fx.people.admin]) {
      const text = randomUUID();
      const answer = await send(to, text);
      assert.ok(!answer.isError, answer.content[0]?.text);
      assert.deepEqual((await roomOf(text)).map((room) => room.id), [chats.get(pair(sender(), to))]);
    }
    assert.equal((await directChats()).length, before.length, 'no new chat');
  });
}

test('a message that waited goes to the person it names, whatever chat was kept with it', { skip, timeout: 60_000 }, async () => {
  const { agentUser, owner, member } = fx.people;
  const withOwner = chats.get(pair(agentUser, owner))!;
  for (const [to, kept] of [[agentUser, withOwner], [member, withOwner], [member, chats.get(pair(agentUser, member))!]] as const) {
    for (const named of [{ user_id: to }, { target: { user_id: to } }]) {
      const text = randomUUID();
      const done = await approveAction(await waiting({ ...named, content: text }, kept), owner);
      assert.equal(done.status, 'approved', JSON.stringify(done));
      assert.deepEqual((await roomOf(text)).map((room) => room.people.sort()), [[...new Set([agentUser, to])].sort()]);
    }
  }
});

test('a message that waited goes to the chat it names when it names no person', { skip, timeout: 60_000 }, async () => {
  const chat = chats.get(pair(fx.people.agentUser, fx.people.owner))!;
  const text = randomUUID();
  const done = await approveAction(await waiting({ space_id: chat, content: text }, chat), fx.people.owner);
  assert.equal(done.status, 'approved', JSON.stringify(done));
  assert.deepEqual((await roomOf(text)).map((room) => room.id), [chat]);
});

test('a message that waited is not sent when the person it names has left', { skip, timeout: 60_000 }, async () => {
  const { agentUser, owner, admin } = fx.people;
  const text = randomUUID();
  const id = await waiting({ user_id: admin, content: text }, chats.get(pair(agentUser, admin))!);
  const before = await directChats();
  await fx.client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, admin]);
  try {
    const done = await approveAction(id, owner);
    assert.match(JSON.stringify(done), /not an active member of this workspace/);
    assert.deepEqual([await roomOf(text), await directChats()], [[], before]);
  } finally {
    await fx.client.query('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [fx.orgId, admin]);
  }
});

test('a message that waited makes no chat when its text names somebody who has left', { skip, timeout: 60_000 }, async () => {
  const { owner, guest } = fx.people;
  const mentions = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  try {
    const named = await fx.addPerson();
    const text = `Ask [[deft:person:${named}]] ${randomUUID()}`;
    // The agent has no chat with the guest. Asking for approval makes one, so this card names it only afterwards.
    const id = await waiting({ user_id: owner, content: text }, chats.get(pair(fx.people.agentUser, owner))!);
    await fx.client.query("UPDATE agent_actions SET params = jsonb_set(params, '{user_id}', to_jsonb($2::text)) WHERE id = $1", [id, guest]);
    await fx.client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, named]);
    const before = await directChats();
    assert.match(JSON.stringify(await approveAction(id, owner)), /references are unavailable/i);
    assert.deepEqual([await roomOf(text), await directChats()], [[], before]);
  } finally {
    if (mentions === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = mentions;
  }
});

test('a document goes to the chat the two have, and is refused for its sender', { skip, timeout: 60_000 }, async () => {
  const { agentUser, member2, member } = fx.people;
  const source = randomUUID();
  await fx.client.query("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'Please write it down.')", [source, fx.orgId, fx.spaces.team, member2]);
  const send = async (to: string, caption: string) => {
    const params = { source_message_id: source, target: { user_id: to }, filename: 'notes.txt', mime_type: 'text/plain', content: 'Notes', caption, idempotency_key: caption };
    const actionId = randomUUID();
    await fx.client.query(`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status)
      VALUES ($1, $2, $3, 'native', 'document_send', $4::jsonb, 'full', 'approved')`, [actionId, fx.orgId, member2, JSON.stringify(params)]);
    const sent = await executeDocumentSend({ actionId, actionParams: params, orgId: fx.orgId, actorUserId: agentUser });
    files.push(`${sent.file_id}-notes.txt`);
  };
  const before = await directChats();
  await assert.rejects(send(agentUser, randomUUID()), { message: 'Document target cannot be the sending agent itself' });
  assert.deepEqual(await directChats(), before);
  const caption = randomUUID();
  await send(member, caption);
  assert.deepEqual((await roomOf(caption)).map((room) => room.id), [chats.get(pair(agentUser, member))]);
  assert.equal((await directChats()).length, before.length, 'no new chat');
});
