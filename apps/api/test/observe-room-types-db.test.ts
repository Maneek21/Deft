/**
 * Sorting of chat messages: the AI provider sorts public channels only.
 * Private channels, direct messages and agent conversations are sorted by
 * Deft's own rules.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, test } from 'node:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { jobQueue, messageClassifications, messageObservations, messages, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { _deps } from '../src/lib/classifier.js';
import { enqueueChatObservation, enqueueMissingChatObservations } from '../src/lib/chat-observation.js';
import { handleObserveChatMessage } from '../src/workers/handlers/observe-chat-message.js';

const target = process.env.DEFT_TEST_DATABASE_URL;
const safe = Boolean(target && target === process.env.DATABASE_URL && /test/i.test(new URL(target).pathname));
const skip = !safe;

const run = randomUUID().slice(0, 8);
const orgId = `sort-org-${run}`;
const otherOrgId = `sort-other-${run}`;
const nadia = `sort-nadia-${run}`;
const omar = `sort-omar-${run}`;
const room = (type: string) => `sort-${type}-${run}`;
const TYPES = ['public', 'private', 'dm', 'group_dm', 'agent_conversation'] as const;

const real = { ..._deps };
const asked: string[] = [];

before(async () => {
  if (skip) return;
  await db.insert(orgs).values([orgId, otherOrgId].map((id) => ({ id, name: id, slug: id })));
  await db.insert(users).values([nadia, omar].map((id) => ({ id, name: id, email: `${id}@example.test` })));
  await db.insert(orgMembers).values([nadia, omar].map((user_id) => ({ org_id: orgId, user_id, role: 'member' as const })));
  await db.insert(spaces).values(TYPES.map((type) => ({ id: room(type), org_id: orgId, name: room(type), type })));
  await db.insert(spaceMembers).values(TYPES.flatMap((type) => [nadia, omar].map((user_id) => ({ space_id: room(type), user_id }))));
  _deps.hasAnyAIProvider = async () => true;
  _deps.getOrgAIConfig = async () => null as any;
  _deps.llm = (async (input: { messages: Array<{ content: string }> }) => {
    asked.push(input.messages[0]!.content);
    return { text: JSON.stringify({ intent: 'discussion', confidence: 0.9 }) };
  }) as any;
});

afterEach(() => { asked.length = 0; });

after(async () => {
  Object.assign(_deps, real);
  if (!skip) {
    await db.delete(jobQueue).where(sql`${jobQueue.data}->>'orgId' = ${orgId}`);
    for (const table of [messageClassifications, messageObservations, messages]) await db.delete(table).where(eq(table.org_id, orgId));
    await db.delete(spaceMembers).where(inArray(spaceMembers.user_id, [nadia, omar]));
    await db.delete(spaces).where(inArray(spaces.org_id, [orgId, otherOrgId]));
    await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
    await db.delete(orgs).where(inArray(orgs.id, [orgId, otherOrgId]));
    await db.delete(users).where(inArray(users.id, [nadia, omar]));
  }
  await closeDb();
});

async function say(type: string, content: string, minutesAgo = 0) {
  const [row] = await db.insert(messages).values({
    org_id: orgId, space_id: room(type), user_id: nadia, content, created_at: new Date(Date.now() - minutesAgo * 60_000),
  }).returning();
  return row!;
}

const observe = (message: { id: string; space_id: string }) =>
  handleObserveChatMessage({ data: { messageId: message.id, spaceId: message.space_id, orgId, userId: nadia } } as any);

async function sorted(message: { id: string; space_id: string }) {
  await enqueueChatObservation({ orgId, messageId: message.id, spaceId: message.space_id, userId: nadia });
  await observe(message);
  const [observation] = await db.select().from(messageObservations).where(eq(messageObservations.message_id, message.id));
  const rows = await db.select().from(messageClassifications).where(eq(messageClassifications.message_id, message.id));
  assert.equal(rows.length, 1, 'one classification row');
  return { observation: observation!, row: rows[0]! };
}

const alertsFor = (messageId: string) => db.select().from(jobQueue)
  .where(and(eq(jobQueue.name, 'blocked-alert'), sql`${jobQueue.data}->>'messageId' = ${messageId}`));

test('a message in a public channel is sorted once, with the earlier messages', { skip }, async () => {
  await say('public', 'The first printer order went out on Monday', 5);
  const { observation, row } = await sorted(await say('public', 'The second printer arrives on Thursday morning'));
  assert.equal(asked.length, 1);
  assert.match(asked[0]!, /The second printer arrives/);
  assert.match(asked[0]!, /The first printer order went out/);
  assert.equal(row.confidence, 0.9, 'the answer is used');
  assert.ok(observation.completed_at);
});

for (const type of ['private', 'dm', 'group_dm', 'agent_conversation'] as const) {
  test(`a message in a ${type} room is sorted by Deft's own rules`, { skip }, async () => {
    await say(type, 'The printer order went out on Monday', 5);
    const { observation, row } = await sorted(await say(type, 'Please look at BCN-17 before Thursday, thank you'));
    assert.equal(asked.length, 0);
    assert.equal(row.intent, 'actionable');
    assert.deepEqual(row.task_references, ['BCN-17']);
    assert.ok(observation.completed_at);
    assert.notEqual(observation.status, 'ignored');
  });
}

for (const type of ['private', 'dm'] as const) {
  test(`a blocked message in a ${type} room still raises its alert`, { skip }, async () => {
    const message = await say(type, "I'm blocked by the missing customs form and can't continue");
    const { observation, row } = await sorted(message);
    assert.equal(asked.length, 0);
    assert.equal(row.blocked, true);
    assert.equal(observation.status, 'captured');
    assert.equal((await alertsFor(message.id)).length, 1);
  });
}

test('a direct message that is caught up later is sorted the same way', { skip }, async () => {
  const message = await say('dm', 'The invoices from November are in the shared folder now');
  await enqueueMissingChatObservations({ orgId });
  const [job] = await db.select().from(jobQueue)
    .where(and(eq(jobQueue.name, 'observe-chat-message'), sql`${jobQueue.data}->>'messageId' = ${message.id}`));
  assert.ok(job, 'the catch-up queued it');
  await handleObserveChatMessage({ data: job.data } as any);
  assert.equal(asked.length, 0);
  const [observation] = await db.select().from(messageObservations).where(eq(messageObservations.message_id, message.id));
  assert.ok(observation!.completed_at);
});

test("a message whose room is not found in its workspace is sorted by Deft's own rules", { skip }, async () => {
  const elsewhere = `sort-elsewhere-${run}`;
  await db.insert(spaces).values({ id: elsewhere, org_id: otherOrgId, name: elsewhere, type: 'public' });
  const [message] = await db.insert(messages)
    .values({ org_id: orgId, space_id: elsewhere, user_id: nadia, content: 'The second printer arrives on Thursday morning' }).returning();
  await sorted(message!);
  assert.equal(asked.length, 0);
});
