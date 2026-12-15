/**
 * What people listening in a chat's room receive when Knowledge changes (170).
 * Another member, a guest and a direct-message participant each hear only
 * { id, space_id, source_message_id }: never a title, slug, content or author,
 * for a page they can open or not. Covered: Save to Knowledge in a channel and
 * in a DM, a delete, and a private page (or another room's page) announced the
 * way the capture paths announce it: the room hears nothing of it, not even its
 * id, and only its author is told (lib/knowledge-events.ts).
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/knowledge-change-room-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { emitKnowledgeChange } from '../src/lib/knowledge-events.js';
import { knowledgeRoutes } from '../src/routes/knowledge.js';
import { getIO, setupSocket } from '../src/socket.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
let dm: string;
const NOTICE_KEYS = ['id', 'source_message_id', 'space_id'];
const EVENTS = ['knowledge:created', 'knowledge:updated', 'knowledge:deleted'];

type Heard = { event: string; data: Record<string, unknown> };
let rooms: { heard: (person: string) => Heard[]; close: () => Promise<void> } | null = null;

/** Socket clients for each person, joined to the rooms they belong to, recording every knowledge event. */
async function listen(members: Record<string, string[]>) {
  const server = createServer();
  const people = Object.keys(members);
  const sockets = setupSocket(server, {
    verifyAccess: async (token: string) => {
      const id = token.replace(/^token-/, '');
      if (!people.includes(id)) throw new Error('unknown token');
      return { id, email: `${id}@knowledge.test`, org_id: fx.orgId, sid: `sid-${id}`, exp: Math.floor(Date.now() / 1000) + 600 } as any;
    },
    getSpaceAccess: (async (spaceId: string, user: { id: string }) => (members[user.id]?.includes(spaceId) ? { user_name: user.id } : undefined)) as any,
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const clients: any[] = [];
  const heard = new Map<string, Heard[]>();
  for (const id of people) {
    const client = connectSocket(`http://127.0.0.1:${port}`, { auth: { token: `token-${id}` }, transports: ['websocket'], reconnection: false });
    clients.push(client);
    const list: Heard[] = [];
    heard.set(id, list);
    for (const event of EVENTS) client.on(event, (data: Record<string, unknown>) => list.push({ event, data }));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`presence:init timed out for ${id}`)), 5_000);
      client.once('presence:init', () => { clearTimeout(timer); resolve(); });
    });
    for (const spaceId of members[id]!) client.emit('space:join', spaceId);
  }
  const expected = new Map<string, number>();
  for (const spaceIds of Object.values(members)) for (const spaceId of spaceIds) expected.set(spaceId, (expected.get(spaceId) ?? 0) + 1);
  for (const [spaceId, count] of expected) {
    const deadline = Date.now() + 5_000;
    while ((await getIO()!.in(`space:${spaceId}`).fetchSockets()).length < count) {
      assert.ok(Date.now() < deadline, `everyone joined ${spaceId}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  return {
    heard: (person: string) => heard.get(person)!,
    close: async () => {
      for (const client of clients) client.close();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
    },
  };
}

async function waitUntil(cond: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), `timed out: ${label}`);
}

async function message(spaceId: string, userId: string, content: string): Promise<string> {
  const id = randomUUID();
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [id, fx.orgId, spaceId, userId, content]);
  return id;
}

/** Every notice is exactly the three fields; nothing of the page rides on it. */
function onlyNotices(list: Heard[], words: string[]) {
  for (const { event, data } of list) {
    assert.deepEqual(Object.keys(data).sort(), NOTICE_KEYS, `${event} carries only the notice`);
    for (const word of words) assert.ok(!JSON.stringify(data).includes(word), `${event} names no "${word}"`);
  }
}

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('knowledge-room', { routes: [{ path: '/api/spaces', app: knowledgeRoutes }] });
  dm = randomUUID();
  await fx.client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'member, member2', 'dm', $3)", [dm, fx.orgId, fx.people.member]);
  for (const user of [fx.people.member, fx.people.member2]) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), dm, user]);
  }
  rooms = await listen({
    [fx.people.member]: [fx.spaces.team, dm],
    [fx.people.member2]: [fx.spaces.team, dm],
    [fx.people.guest]: [fx.spaces.team],
  });
});

after(async () => {
  if (skip) return;
  await rooms?.close();
  if (fx) {
    await fx.client.query('DELETE FROM wiki_citations WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM wiki_pages WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM messages WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM space_members WHERE space_id = $1', [dm]);
    await fx.client.query('DELETE FROM spaces WHERE id = $1', [dm]);
    await fx.teardown();
  }
  await closeDb();
});

test('Save to Knowledge in a channel: another member and a guest hear which page, not the page', { skip }, async () => {
  const source = await message(fx.spaces.team, fx.people.member, 'Launch-room rule: ship on Fridays only.');
  const res = await fx.request(fx.people.member, 'POST', `/api/spaces/${fx.spaces.team}/knowledge`,
    { type: 'decision', title: 'Ship on Fridays only', content: 'Launch-room rule: ship on Fridays only.', source_message_id: source });
  assert.equal(res.status, 201);
  const page = await res.json();
  for (const person of [fx.people.member2, fx.people.guest]) {
    await waitUntil(() => rooms!.heard(person).some((h) => h.event === 'knowledge:created' && h.data.id === page.id), `${person} heard the save`);
    assert.deepEqual(rooms!.heard(person).find((h) => h.data.id === page.id)!.data, { id: page.id, space_id: fx.spaces.team, source_message_id: source });
    onlyNotices(rooms!.heard(person), ['Fridays', page.slug]);
  }

  const removed = await fx.request(fx.people.member, 'DELETE', `/api/spaces/${fx.spaces.team}/knowledge/${page.id}`);
  assert.equal(removed.status, 200);
  for (const person of [fx.people.member2, fx.people.guest]) {
    await waitUntil(() => rooms!.heard(person).some((h) => h.event === 'knowledge:deleted' && h.data.id === page.id), `${person} heard the delete`);
    onlyNotices(rooms!.heard(person), ['Fridays', page.slug]);
  }
});

test('Save to Knowledge in a direct message: the other participant hears only the notice', { skip }, async () => {
  const source = await message(dm, fx.people.member, 'Between us: the pricing floor is 40 a seat.');
  const res = await fx.request(fx.people.member, 'POST', `/api/spaces/${dm}/knowledge`,
    { type: 'fact', title: 'Pricing floor', content: 'The pricing floor is 40 a seat.', source_message_id: source });
  assert.equal(res.status, 201);
  const page = await res.json();
  await waitUntil(() => rooms!.heard(fx.people.member2).some((h) => h.data.id === page.id), 'the DM participant heard the save');
  onlyNotices(rooms!.heard(fx.people.member2), ['pricing', 'Pricing', page.slug]);
  assert.ok(!rooms!.heard(fx.people.guest).some((h) => h.data.id === page.id), 'the guest is not in the DM');
});

test('a private page, or another room\'s page, announced by a capture path: its author is told; the room hears nothing of it', { skip }, async () => {
  const source = await message(fx.spaces.team, fx.people.member, 'Note to self about the reorg.');
  const id = randomUUID();
  const { rows: [page] } = await fx.client.query(`INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content, origin_message_id, origin_space_id)
    VALUES ($1, $2, 'user', $3, 'fact', 'Reorg notes', $4, 'Team B moves to Lisbon', $5, $6) RETURNING *`,
  [id, fx.orgId, fx.people.member, `reorg-notes-${id.slice(0, 8)}`, source, fx.spaces.team]);
  const elsewhere = randomUUID();
  const { rows: [otherRoomPage] } = await fx.client.query(`INSERT INTO wiki_pages (id, org_id, scope, space_id, user_id, type, title, slug, content, origin_message_id, origin_space_id)
    VALUES ($1, $2, 'space', $3, $4, 'fact', 'Hiring plan', $5, 'Two hires in Q1', $6, $7) RETURNING *`,
  [elsewhere, fx.orgId, fx.spaces.other, fx.people.member, `hiring-plan-${elsewhere.slice(0, 8)}`, source, fx.spaces.team]);
  // The capture paths (memory extraction, the MCP wiki tool) hand the whole stored page to the sender.
  await emitKnowledgeChange('knowledge:created', fx.spaces.team, page, source);
  await emitKnowledgeChange('knowledge:updated', fx.spaces.team, otherRoomPage, source);
  await waitUntil(() => rooms!.heard(fx.people.member).some((h) => h.data.id === id), 'the author heard about the private page');
  await waitUntil(() => rooms!.heard(fx.people.member).some((h) => h.data.id === elsewhere), 'the author heard about the other room\'s page');
  onlyNotices(rooms!.heard(fx.people.member), ['Reorg', 'Lisbon', page.slug, 'Hiring', otherRoomPage.slug]);
  // A save the room may hear, sent after, arrives: so by then the private ones would have too.
  const later = await message(fx.spaces.team, fx.people.member, 'Public rule: retro every other Friday.');
  const res = await fx.request(fx.people.member, 'POST', `/api/spaces/${fx.spaces.team}/knowledge`,
    { type: 'decision', title: 'Retro every other Friday', content: 'Retro every other Friday.', source_message_id: later });
  const laterPage = await res.json();
  for (const person of [fx.people.member2, fx.people.guest]) {
    await waitUntil(() => rooms!.heard(person).some((h) => h.data.id === laterPage.id), `${person} heard the later save`);
    assert.ok(!rooms!.heard(person).some((h) => h.data.id === id || h.data.id === elsewhere), `${person} heard nothing of the private or other room's page`);
  }
});
