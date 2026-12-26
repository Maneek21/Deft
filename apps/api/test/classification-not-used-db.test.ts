/**
 * A chat message is sorted only where a result could be used: a public
 * channel's by the model, any other by Deft's own rules. The model is a stub;
 * the database is real.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { and, eq, inArray } from 'drizzle-orm';
import { attentionItems, jobQueue, messageClassifications, messageObservations, messages, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { _deps } from '../src/lib/classifier.js';
import { enqueueMissingChatObservations } from '../src/lib/chat-observation.js';
import { DEFTY_EMAIL } from '../src/lib/defty-identity.js';
import { closeDb, db } from '../src/lib/db.js';
import { handleObserveChatMessage } from '../src/workers/handlers/observe-chat-message.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const run = randomUUID().replace(/-/g, '').slice(0, 8);
const org = randomUUID(), ann = randomUUID(), mina = randomUUID(), gone = randomUUID(), bot = randomUUID();
const room = Object.fromEntries(['public', 'private', 'withDefty', 'pair', 'self', 'defty', 'left', 'agent'].map((name) => [name, randomUUID()])) as Record<string, string>;
let defty = '';
let calls = 0;
const original = { ..._deps };
const request = 'Mina, please review the launch copy before we send it.';
const plain = 'The copy for the launch page went out this morning.';

async function observe(space: string, content: string) {
  const id = randomUUID();
  await db.insert(messages).values({ id, org_id: org, space_id: room[space]!, user_id: ann, content });
  await db.insert(messageObservations).values({ org_id: org, message_id: id, space_id: room[space]!, user_id: ann, observation_version: 1, status: 'queued' });
  const before = calls;
  await handleObserveChatMessage({ data: { messageId: id, spaceId: room[space]!, orgId: org, userId: ann } } as any);
  const [observation] = await db.select().from(messageObservations).where(eq(messageObservations.message_id, id));
  const classified = await db.select().from(messageClassifications).where(eq(messageClassifications.message_id, id));
  const attention = await db.select().from(attentionItems).where(and(eq(attentionItems.org_id, org), eq(attentionItems.source_id, id)));
  return { called: calls - before === 1, observation: observation!, classified, attention };
}

describe('messages whose classification is not used', { skip: !safeTestDatabaseUrl() }, () => {
  before(async () => {
    const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, DEFTY_EMAIL)).limit(1);
    defty = existing?.id ?? randomUUID();
    if (!existing) await db.insert(users).values({ id: defty, name: 'Defty', email: DEFTY_EMAIL, kind: 'agent', is_agent: true });
    await db.insert(orgs).values({ id: org, name: 'Sorting', slug: `sorting-${run}` });
    await db.insert(users).values([[ann, 'Ann Example'], [mina, 'Mina Example'], [gone, 'Gone Example']].map(([id, name]) => ({ id: id!, name: name!, email: `${id}@example.test` })));
    await db.insert(users).values({ id: bot, name: 'Bot', email: `${bot}@example.test`, kind: 'agent', is_agent: true });
    await db.insert(orgMembers).values([{ org_id: org, user_id: ann, role: 'member' }, { org_id: org, user_id: mina, role: 'member' },
      { org_id: org, user_id: gone, role: 'member', is_active: false }, { org_id: org, user_id: bot, role: 'member' }]);
    const type: Record<string, 'public' | 'private' | 'dm' | 'agent_conversation'> = { public: 'public', private: 'private', withDefty: 'private', defty: 'agent_conversation' };
    await db.insert(spaces).values(Object.entries(room).map(([name, id]) => ({ id, org_id: org, name: `${name}-${run}`, type: type[name] ?? 'dm', created_by: ann })));
    const members: Record<string, string[]> = { public: [ann, mina], private: [ann, mina], withDefty: [ann, mina, defty], pair: [ann, mina], self: [ann], defty: [ann, defty], left: [ann, gone], agent: [ann, bot] };
    await db.insert(spaceMembers).values(Object.entries(members).flatMap(([name, ids]) => ids.map((user_id) => ({ space_id: room[name]!, user_id }))));
    _deps.hasAnyAIProvider = async () => true;
    _deps.getOrgAIConfig = async () => null as never;
    _deps.llm = (async () => {
      calls += 1;
      return { text: JSON.stringify({ intent: 'actionable', confidence: 0.95, agent_mentioned: false, blocked: true, task_refs: [], entities: {}, memorable_facts: ['A fact'],
        decision: null, is_request: true, requested_people: ['Mina'], requested_action: 'Review the launch copy', request_deadline: null }) };
    }) as never;
  });
  beforeEach(() => { calls = 0; });
  after(async () => {
    Object.assign(_deps, original);
    for (const table of [attentionItems, messageClassifications, messageObservations, jobQueue, messages]) await db.delete(table).where(eq(table.org_id, org)).catch(() => undefined);
    await db.delete(spaceMembers).where(inArray(spaceMembers.space_id, Object.values(room)));
    await db.delete(spaces).where(eq(spaces.org_id, org)).catch(() => undefined);
    await db.delete(orgMembers).where(eq(orgMembers.org_id, org));
    await db.delete(orgs).where(eq(orgs.id, org)).catch(() => undefined);
    await db.delete(users).where(inArray(users.id, [ann, mina, gone, bot])).catch(() => undefined);
    await closeDb();
  });

  const blocked = 'I am blocked by the missing copy.';
  const cases: Array<[string, string, boolean | 'rules', string]> = [
    ['public', plain, true, 'the Knowledge job reads public rooms'],
    ['public', `<@${mina}|Mina> ${plain}`, true, 'also with a mention'],
    ['withDefty', '@Defty what is open for the launch?', 'rules', 'and private rooms Defty is in'],
    ['private', request, 'rules', 'a private channel'],
    ['private', plain, 'rules', 'whatever it says'],
    ['pair', request, 'rules', 'a direct message'],
    ['pair', `<@${mina}|Mina> ${blocked}`, 'rules', 'a blocked alert can follow'],
    ['self', blocked, 'rules', 'also alone'],
    ['pair', `<@${mina}|Mina> please review the launch copy.`, false, 'the mention itself reaches Mina'],
    ['private', '@here please review the launch copy.', false, 'so does @here'],
    ['private', '@Defty please review the launch copy.', false, 'written to an agent'],
    ['pair', 'Pizza at noon, Mina wants thin crust.', false, 'chatter'],
    ['self', request, false, 'nobody else is there'],
    ['defty', request, false, 'only Defty is there'],
    ['agent', request, false, 'only another agent is there'],
    ['left', request, false, 'only somebody who left the workspace is there'],
  ];
  for (const [space, content, expected, why] of cases) test(`${space}: ${expected === 'rules' ? 'uses the own rules' : expected ? 'asks the model' : 'does not ask'} (${why})`, async () => {
    const { called, observation, classified, attention } = await observe(space, content);
    assert.equal(called, expected === true);
    assert.ok(observation.completed_at);
    if (expected) return assert.equal(classified.length, 1);
    assert.equal(observation.status, 'ignored');
    assert.equal(observation.ignored_reason, 'classification_not_used');
    assert.deepEqual([classified, attention], [[], []]);
  });

  test('a request in a public channel reaches the person asked; in a private channel only a mention does', async () => {
    assert.deepEqual((await observe('public', request)).attention.map((item) => item.user_id), [mina]);
    assert.deepEqual((await observe('private', request)).attention, []);
  });

  test('the catch-up does not queue a message again that was finished without the model', async () => {
    await db.delete(jobQueue).where(eq(jobQueue.org_id, org)).catch(() => undefined);
    assert.deepEqual(await enqueueMissingChatObservations({ orgId: org }), { queued: 0, more: false });
  });
});
