/**
 * A forwarded message says where it came from only as far as everyone who can
 * read the target may know it: a room not all of them can open is "a private
 * room", a direct message "a private conversation", and an author one of them
 * may not see is not named. A forward of a forward says only its own.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/message-forward-private-source-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { eq, inArray } from 'drizzle-orm';
import { messages, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { nativeChatForwardBroadcast } from '../src/lib/native-chat-forward.js';

const run = randomUUID().slice(0, 8);
const orgId = randomUUID();
const maya = randomUUID(), omar = randomUUID(), gail = randomUUID();
const secretRoom = randomUUID(), teamRoom = randomUUID(), clientRoom = randomUUID(), privateChat = randomUUID();
const secretName = `acquisition-${run}`, omarName = `Omar ${run}`, mayaName = `Maya ${run}`;
const people = [maya, omar, gail];
const rooms = [secretRoom, teamRoom, clientRoom, privateChat];
let app: Hono;

before(async () => {
  await db.insert(orgs).values({ id: orgId, name: 'Forward labels', slug: `fwd-label-${orgId}` });
  for (const [id, name, role] of [[maya, mayaName, 'owner'], [omar, omarName, 'member'], [gail, `Gail ${run}`, 'guest']] as const) {
    await db.insert(users).values({ id, name, email: `${id}@test.local`, kind: 'human', is_agent: false, email_verified: true });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: id, role });
  }
  for (const [id, name, type, members] of [
    [secretRoom, secretName, 'private', [maya, omar]], [teamRoom, `team-${run}`, 'private', [maya, omar]],
    [clientRoom, `client-${run}`, 'private', [maya, gail]], [privateChat, `chat-${run}`, 'dm', [maya, omar]],
  ] as const) {
    await db.insert(spaces).values({ id, org_id: orgId, name, type, created_by: maya });
    await db.insert(spaceMembers).values(members.map((user_id) => ({ space_id: id, user_id })));
  }
  const { messageRoutes } = await import('../src/routes/messages.js');
  app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: maya, org_id: orgId, email: `${maya}@test.local`, role: 'owner' } as any);
    await next();
  });
  app.route('/messages', messageRoutes);
});

after(async () => {
  await db.delete(messages).where(inArray(messages.space_id, rooms));
  await db.delete(spaceMembers).where(inArray(spaceMembers.space_id, rooms));
  await db.delete(spaces).where(inArray(spaces.id, rooms));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
  await db.delete(users).where(inArray(users.id, people));
  await db.delete(orgs).where(eq(orgs.id, orgId));
});

const say = async (space_id: string, user_id: string, content: string, metadata: Record<string, unknown> = {}) =>
  (await db.insert(messages).values({ org_id: orgId, space_id, user_id, content, metadata }).returning())[0]!.id;

/** Forwards `messageId` and returns the new message's text, after checking the live event says the same and no more. */
async function forward(messageId: string, target: string): Promise<{ id: string; content: string }> {
  const response = await app.request('/messages/forward', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message_id: messageId, target_space_id: target }),
  });
  const body = await response.json() as { id: string; content: string };
  assert.equal(response.status, 201, JSON.stringify(body));
  const live = await nativeChatForwardBroadcast(db, body.id);
  for (const text of [JSON.stringify(body), JSON.stringify(live)]) {
    assert.ok(!text.includes(messageId), 'no id of the source message');
    for (const room of rooms) if (room !== target) assert.ok(!text.includes(room), 'no id of the source room');
  }
  assert.equal(live!.content, body.content);
  return body;
}

test('to a room with a guest: the private room and the person the guest may not see are not named', async () => {
  const { content } = await forward(await say(secretRoom, omar, 'the figures'), clientRoom);
  assert.equal(content, '<blockquote>the figures</blockquote><p><em>Forwarded from a private room</em></p>');
});

test('the author is named when everyone in the target may see them', async () => {
  const { content } = await forward(await say(secretRoom, maya, 'mine'), clientRoom);
  assert.equal(content, `<blockquote>mine</blockquote><p><em>Forwarded from a private room by ${mayaName}</em></p>`);
});

test('from a direct message it says a private conversation', async () => {
  const { content } = await forward(await say(privateChat, omar, 'between us'), clientRoom);
  assert.equal(content, '<blockquote>between us</blockquote><p><em>Forwarded from a private conversation</em></p>');
});

test('when everyone in the target can open the source, it is named as before', async () => {
  const { content } = await forward(await say(secretRoom, omar, 'for the team'), teamRoom);
  assert.equal(content, `<blockquote>for the team</blockquote><p><em>Forwarded from #${secretName} by ${omarName}</em></p>`);
});

test('a forward of a forward leaves the earlier line behind, from an old forward too', async () => {
  const first = await forward(await say(secretRoom, omar, 'twice'), teamRoom);
  const second = await forward(first.id, clientRoom);
  assert.equal(second.content, `<blockquote><blockquote>twice</blockquote></blockquote><p><em>Forwarded from a private room by ${mayaName}</em></p>`);

  const old = await say(teamRoom, maya, `<blockquote>old</blockquote><p><em>Forwarded from #${secretName} by ${omarName}</em></p>`,
    { forwarded_from: { message_id: 'gone', space_id: 'gone', space_name: secretName } });
  const again = await forward(old, clientRoom);
  assert.ok(!again.content.includes(secretName) && !again.content.includes(omarName), again.content);
  assert.ok(again.content.includes('old'));

  // A person's own words that look like that line are theirs.
  const own = await forward(await say(teamRoom, maya, '<p><em>Forwarded from my notes</em></p>'), clientRoom);
  assert.ok(own.content.includes('Forwarded from my notes'));
});
