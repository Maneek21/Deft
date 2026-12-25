/**
 * "This room" is the conversation it is said in: a message proposed for it
 * goes there, and a summary of it reads its own messages, also where other
 * people can read the answer. A guest hears who approves what they asked for.
 *
 *   pnpm --filter @deft/api test test/defty-this-room-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const actualAiConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualAiConfig, resolveReasonProvider: async () => ({ provider: 'anthropic', model: 'test-model', apiKey: 'test-key' }),
} });
const { runAgentQuery, scopeDeftyMessageSearch } = await import('../src/lib/agent-runner.js');
const { resolvePendingActionTargets } = await import('../src/workers/handlers/agent-reply.js');
const { deftyConversationAudience } = await import('../src/lib/defty-audience.js');
const { meansThisRoom } = await import('../src/lib/resolve-space-target.js');
const { closeDb } = await import('../src/lib/db.js');

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
let roomName: string;
let sent: any[] = [];
let script: any[] = [];
mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
  sent.push(JSON.parse(String(init.body)));
  const content = script[sent.length - 1] ?? [{ type: 'text', text: 'Done.' }];
  return Response.json({ id: 'reply', type: 'message', role: 'assistant', model: 'test-model', usage: { input_tokens: 1, output_tokens: 1 }, content,
    stop_reason: content[0].type === 'tool_use' ? 'tool_use' : 'end_turn' });
});

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('thisroom', {});
  roomName = (await fx.client.query('SELECT name FROM spaces WHERE id = $1', [fx.spaces.team])).rows[0].name;
  for (const [space, user, content] of [[fx.spaces.team, fx.people.member, 'The pier is booked'], [fx.spaces.other, fx.people.member2, 'ELSEWHERE']]) {
    await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), fx.orgId, space, user, content]);
  }
});

after(async () => {
  if (skip) return;
  for (const table of ['agent_session_turns', 'messages']) await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]).catch(() => undefined);
  await fx.teardown();
  await closeDb();
});

test('the words for this conversation are told apart from the names of rooms', () => {
  for (const said of ['this room', 'This Room', 'this-room', 'this channel', 'here', 'in this chat', 'the current channel', 'this']) assert.equal(meansThisRoom(said), true, said);
  for (const name of ['#here', '#this-room', 'general', 'this week', 'hereford', 'the room', 'room', '', null]) assert.equal(meansThisRoom(name), false, String(name));
});

test('a message for "this room" goes to the conversation it was asked in, for a guest too', { skip }, async () => {
  for (const asker of [fx.people.member, fx.people.guest]) {
    const audience = await deftyConversationAudience(fx.orgId, fx.spaces.team, asker);
    assert.equal(audience.shared, true);
    for (const said of ['this room', 'here']) {
      const { actions, warnings } = await resolvePendingActionTargets(fx.orgId, asker, fx.spaces.team,
        [{ action: 'post_message', params: { space_name: said, content: 'Hello' } }], '', audience);
      assert.deepEqual(warnings, []);
      assert.equal(actions[0].params.space_id, fx.spaces.team);
      assert.equal(actions[0].params.space_name, roomName);
      assert.equal(actions[0].params.requested_space_name, undefined);
    }
  }
  // Someone who cannot read the conversation posts nothing there.
  const outside = await deftyConversationAudience(fx.orgId, fx.spaces.other, fx.people.guest);
  const refused = await resolvePendingActionTargets(fx.orgId, fx.people.guest, fx.spaces.other,
    [{ action: 'post_message', params: { space_name: 'this room', content: 'Hello' } }], '', outside);
  assert.deepEqual(refused.actions, []);
});

test('a summary of the room reads the messages of the room', { skip }, async () => {
  const surface = { type: 'public', name: roomName };
  assert.deepEqual(scopeDeftyMessageSearch({ space_name: 'this room' }, 'What happened in this room today?', surface, fx.spaces.team), { space_id: fx.spaces.team });
  sent = [];
  script = [
    [{ type: 'tool_use', id: 'call', name: 'search_messages', input: { space_name: 'this room', limit: 50 } }],
    [{ type: 'text', text: 'The pier is booked.' }],
  ];
  const result = await runAgentQuery({ orgId: fx.orgId, orgName: 'Harbour', userId: fx.people.member, content: 'Sum up what happened in this room today', mode: 'chat_mention',
    skipVerification: true, conversationId: fx.spaces.team, spaceContext: surface } as any);
  assert.equal(result.text, 'The pier is booked.');
  const read = JSON.stringify(sent[1].messages);
  assert.match(read, /The pier is booked/);
  assert.doesNotMatch(read, /ELSEWHERE/);
});

test('a guest\'s proposal is described as waiting for an owner or admin, a member\'s as waiting for the member', { skip }, async () => {
  for (const [asker, forGuest] of [[fx.people.guest, true], [fx.people.member, false]] as const) {
    sent = [];
    script = [[{ type: 'tool_use', id: 'call', name: 'post_message', input: { space_name: 'this room', content: 'Hello' } }], [{ type: 'text', text: 'Drafted.' }]];
    const result = await runAgentQuery({ orgId: fx.orgId, orgName: 'Harbour', userId: asker, content: 'Post Hello in this room', mode: 'chat_mention',
      skipVerification: true, conversationId: fx.spaces.team, spaceContext: { type: 'public', name: roomName } } as any);
    assert.equal(result.pendingActions.length, 1);
    const told = JSON.stringify(sent[1]);
    assert.equal(/The person asking is a guest/.test(told), forGuest);
    assert.equal(/queued for an owner or admin of this workspace/.test(told), forGuest);
    assert.equal(/Approve\/Reject card will appear inline on this message/.test(told), !forGuest);
  }
});
