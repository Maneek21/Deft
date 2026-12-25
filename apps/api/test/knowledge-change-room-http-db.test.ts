/**
 * What people listening in a chat's room receive when Knowledge changes (170).
 * Another member, a guest and a direct-message participant each hear only
 * { id, space_id, source_message_id }: never a title, slug, content or author,
 * for a page they can open or not. Covered: Save to Knowledge in a channel and
 * in a DM, a delete, and a private page (or another room's page) announced the
 * way the capture paths announce it: the room hears nothing of it, not even its
 * id. Its author is told only when the author may open the page and read the
 * chat the notice names; otherwise nobody is (lib/knowledge-events.ts).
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
import { humanWikiUpsert } from '../src/lib/mcp-tools/human/domains/knowledge.js';
import { executeWikiUpdate } from '../src/lib/mcp-tools/wiki-create.js';
import { knowledgeRoutes } from '../src/routes/knowledge.js';
import { wikiRoutes } from '../src/routes/wiki.js';
import { getIO, setupSocket } from '../src/socket.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
let dm: string;
let dm2: string;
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
  fx = await setupDrivesFixture('knowledge-room', { routes: [{ path: '/api/spaces', app: knowledgeRoutes }, { path: '/api/wiki', app: wikiRoutes }] });
  dm = randomUUID();
  await fx.client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'member, member2', 'dm', $3)", [dm, fx.orgId, fx.people.member]);
  for (const user of [fx.people.member, fx.people.member2]) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), dm, user]);
  }
  // A DM the member is not in.
  dm2 = randomUUID();
  await fx.client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'member2, owner', 'dm', $3)", [dm2, fx.orgId, fx.people.member2]);
  for (const user of [fx.people.member2, fx.people.owner]) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), dm2, user]);
  }
  rooms = await listen({
    [fx.people.member]: [fx.spaces.team, dm],
    [fx.people.member2]: [fx.spaces.team, dm, dm2],
    [fx.people.guest]: [fx.spaces.team],
  });
});

after(async () => {
  if (skip) return;
  await rooms?.close();
  if (fx) {
    await fx.client.query('DELETE FROM wiki_citations WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM wiki_ops_log WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)', [fx.orgId]);
    await fx.client.query('DELETE FROM wiki_pages WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM messages WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [[dm, dm2]]);
    await fx.client.query('DELETE FROM spaces WHERE id = ANY($1::text[])', [[dm, dm2]]);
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

test('an edit names the source message only when it came from this room', { skip }, async () => {
  const source = await message(fx.spaces.team, fx.people.member, 'Standups move to 10.');
  const res = await fx.request(fx.people.member, 'POST', `/api/spaces/${fx.spaces.team}/knowledge`,
    { type: 'decision', title: 'Standups at 10', content: 'Standups move to 10.', source_message_id: source });
  assert.equal(res.status, 201);
  const page = await res.json();
  const edited = await fx.request(fx.people.member, 'PATCH', `/api/spaces/${fx.spaces.team}/knowledge/${page.id}`, { content: 'Standups move to 10:15.' });
  assert.equal(edited.status, 200);
  await waitUntil(() => rooms!.heard(fx.people.guest).some((h) => h.event === 'knowledge:updated' && h.data.id === page.id), 'the guest heard the first edit');
  assert.equal(rooms!.heard(fx.people.guest).find((h) => h.event === 'knowledge:updated' && h.data.id === page.id)!.data.source_message_id, source);

  // Its newest citation is now a message of a DM the guest is not in.
  const dmSource = await message(dm, fx.people.member, 'Standups: 10:30 suits us better.');
  await fx.client.query(`INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id, source_space_id, created_at)
    VALUES ($1, $2, $3, 'message', $4, $5, now() + interval '1 minute')`, [randomUUID(), fx.orgId, page.id, dmSource, dm]);
  const again = await fx.request(fx.people.member, 'PATCH', `/api/spaces/${fx.spaces.team}/knowledge/${page.id}`, { content: 'Standups move to 10:30.' });
  assert.equal(again.status, 200);
  for (const person of [fx.people.member2, fx.people.guest]) {
    await waitUntil(() => rooms!.heard(person).filter((h) => h.event === 'knowledge:updated' && h.data.id === page.id).length === 2, `${person} heard the second edit`);
    const last = rooms!.heard(person).filter((h) => h.event === 'knowledge:updated' && h.data.id === page.id)[1]!;
    assert.deepEqual(last.data, { id: page.id, space_id: fx.spaces.team, source_message_id: null }, `${person} is not told of the DM's message`);
    assert.ok(!JSON.stringify(rooms!.heard(person)).includes(dmSource), `${person} never hears the DM message id`);
  }

  // A recorded room and the message's own room that disagree: either way, no message is named.
  const cases = [
    // The DM's message, recorded as this room's.
    { messageId: await message(dm, fx.people.member, 'Standups: 10:45 then.'), recorded: fx.spaces.team },
    // This room's message, recorded as the DM's.
    { messageId: await message(fx.spaces.team, fx.people.member, 'Standups: 11 it is.'), recorded: dm },
  ];
  for (const [i, { messageId, recorded }] of cases.entries()) {
    await fx.client.query(`INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id, source_space_id, created_at)
      VALUES ($1, $2, $3, 'message', $4, $5, now() + make_interval(mins => $6))`, [randomUUID(), fx.orgId, page.id, messageId, recorded, 2 + i]);
    const res = await fx.request(fx.people.member, 'PATCH', `/api/spaces/${fx.spaces.team}/knowledge/${page.id}`, { content: `Standups, take ${3 + i}.` });
    assert.equal(res.status, 200);
    for (const person of [fx.people.member2, fx.people.guest]) {
      await waitUntil(() => rooms!.heard(person).filter((h) => h.event === 'knowledge:updated' && h.data.id === page.id).length === 3 + i, `${person} heard edit ${3 + i}`);
      const last = rooms!.heard(person).filter((h) => h.event === 'knowledge:updated' && h.data.id === page.id)[2 + i]!;
      assert.equal(last.data.source_message_id, null, `${person}: edit ${3 + i} names no message when the rooms disagree`);
    }
  }
});

test('a page saved from a person\'s own app, changed by an agent, and deleted in Knowledge: the room of its message hears at once', { skip }, async () => {
  const source = await message(fx.spaces.team, fx.people.member, 'Invoices go out on the first.');
  const ctx = { org_id: fx.orgId, user_id: fx.people.member, role: 'member' as const, scopes: ['write:wiki', 'read:wiki', 'read:chat'] };
  const save = async (content: string) => {
    const result = await humanWikiUpsert({ title: 'Invoice day', content, source_message_id: source }, ctx);
    assert.ok(!result.isError, JSON.stringify(result));
    return JSON.parse((result.content[0] as { text: string }).text) as { id: string; slug: string; operation: string };
  };
  const heard = (person: string, event: string, id: string) => rooms!.heard(person).filter((h) => h.event === event && h.data.id === id).map((h) => h.data);
  const everyoneHeard = async (event: string, id: string, times: number, named: string | null) => {
    for (const person of [fx.people.member2, fx.people.guest]) {
      await waitUntil(() => heard(person, event, id).length === times, `${person} heard ${event}`);
      assert.deepEqual(heard(person, event, id).at(-1), { id, space_id: fx.spaces.team, source_message_id: named });
    }
  };
  const page = await save('Invoices go out on the first.');
  assert.equal(page.operation, 'created');
  await everyoneHeard('knowledge:created', page.id, 1, source);
  assert.equal((await save('Invoices go out on the second.')).operation, 'updated');
  await everyoneHeard('knowledge:updated', page.id, 1, source);

  const { rows: [employee] } = await fx.client.query('SELECT id, slug FROM agent_employees WHERE user_id = $1', [fx.people.agentUser]);
  const agent = { org_id: fx.orgId, employee_id: employee.id, employee_slug: employee.slug, trust_level: 'autonomous' } as Parameters<typeof executeWikiUpdate>[1];
  const changed = await executeWikiUpdate({ caller_employee_slug: employee.slug, page_id: page.id, source_message_id: source, patch: { content: 'Invoices go out on the third.' } } as Parameters<typeof executeWikiUpdate>[0], agent, { skipReceipt: true });
  assert.ok(!changed.isError, JSON.stringify(changed));
  await everyoneHeard('knowledge:updated', page.id, 2, source);

  assert.equal((await fx.request(fx.people.member, 'DELETE', `/api/wiki/${page.slug}`)).status, 200);
  await everyoneHeard('knowledge:deleted', page.id, 1, null);
  onlyNotices(rooms!.heard(fx.people.guest), ['Invoice', page.slug]);
});

test('a private page announced by a capture path: its author is told; the room hears nothing of it', { skip }, async () => {
  const source = await message(fx.spaces.team, fx.people.member, 'Note to self about the reorg.');
  const id = randomUUID();
  const { rows: [page] } = await fx.client.query(`INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content, origin_message_id, origin_space_id)
    VALUES ($1, $2, 'user', $3, 'fact', 'Reorg notes', $4, 'Team B moves to Lisbon', $5, $6) RETURNING *`,
  [id, fx.orgId, fx.people.member, `reorg-notes-${id.slice(0, 8)}`, source, fx.spaces.team]);
  // The capture paths (memory extraction, the MCP wiki tool) hand the whole stored page to the sender.
  await emitKnowledgeChange('knowledge:created', fx.spaces.team, page, source);
  await waitUntil(() => rooms!.heard(fx.people.member).some((h) => h.data.id === id), 'the author heard about the private page');
  onlyNotices(rooms!.heard(fx.people.member), ['Reorg', 'Lisbon', page.slug]);
  // A save the room may hear, sent after, arrives: so by then the private one would have too.
  const later = await message(fx.spaces.team, fx.people.member, 'Public rule: retro every other Friday.');
  const res = await fx.request(fx.people.member, 'POST', `/api/spaces/${fx.spaces.team}/knowledge`,
    { type: 'decision', title: 'Retro every other Friday', content: 'Retro every other Friday.', source_message_id: later });
  const laterPage = await res.json();
  for (const person of [fx.people.member2, fx.people.guest]) {
    await waitUntil(() => rooms!.heard(person).some((h) => h.data.id === laterPage.id), `${person} heard the later save`);
    assert.ok(!rooms!.heard(person).some((h) => h.data.id === id), `${person} heard nothing of the private page`);
  }
});

test('the author is not told of a page they cannot open, nor of a chat they cannot read', { skip }, async () => {
  const source = await message(fx.spaces.team, fx.people.member, 'Hiring talk.');
  // A page of the private chat `other`, which the member (its author) is not in.
  const elsewhere = randomUUID();
  const { rows: [otherRoomPage] } = await fx.client.query(`INSERT INTO wiki_pages (id, org_id, scope, space_id, user_id, type, title, slug, content, origin_message_id, origin_space_id)
    VALUES ($1, $2, 'space', $3, $4, 'fact', 'Hiring plan', $5, 'Two hires in Q1', $6, $7) RETURNING *`,
  [elsewhere, fx.orgId, fx.spaces.other, fx.people.member, `hiring-plan-${elsewhere.slice(0, 8)}`, source, fx.spaces.team]);
  // The member's own private page, announced from a DM the member is not in.
  const dmSource = await message(dm2, fx.people.member2, 'Between us: the budget is frozen.');
  const mine = randomUUID();
  const { rows: [minePage] } = await fx.client.query(`INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content, origin_message_id, origin_space_id)
    VALUES ($1, $2, 'user', $3, 'fact', 'Budget freeze', $4, 'The budget is frozen', $5, $6) RETURNING *`,
  [mine, fx.orgId, fx.people.member, `budget-freeze-${mine.slice(0, 8)}`, dmSource, dm2]);
  await emitKnowledgeChange('knowledge:updated', fx.spaces.team, otherRoomPage, source);
  await emitKnowledgeChange('knowledge:created', dm2, minePage, dmSource);
  // A save everyone here may hear, sent after, arrives: so by then the others would have too.
  const later = await message(fx.spaces.team, fx.people.member, 'Public rule: demo on Thursdays.');
  const res = await fx.request(fx.people.member, 'POST', `/api/spaces/${fx.spaces.team}/knowledge`,
    { type: 'decision', title: 'Demo on Thursdays', content: 'Demo on Thursdays.', source_message_id: later });
  assert.equal(res.status, 201);
  const laterPage = await res.json();
  for (const person of [fx.people.member, fx.people.member2, fx.people.guest]) {
    await waitUntil(() => rooms!.heard(person).some((h) => h.data.id === laterPage.id), `${person} heard the later save`);
    assert.ok(!rooms!.heard(person).some((h) => h.data.id === elsewhere || h.data.id === mine), `${person} heard nothing of the other chat's page or the DM's`);
  }
});

test('a page that came out of a room, saved from a person\'s own app without naming a message: the room hears of a workspace page, only the author of a private one', { skip }, async () => {
  const ctx = { org_id: fx.orgId, user_id: fx.people.member, role: 'member' as const, scopes: ['write:wiki', 'read:wiki', 'read:chat'] };
  const save = async (args: Parameters<typeof humanWikiUpsert>[0], operation: string) => {
    const result = await humanWikiUpsert(args, ctx);
    assert.ok(!result.isError, JSON.stringify(result));
    const page = JSON.parse((result.content[0] as { text: string }).text) as { id: string; operation: string };
    assert.equal(page.operation, operation);
    return page.id;
  };
  const heard = (person: string, event: string, id: string) => rooms!.heard(person).filter((h) => h.event === event && h.data.id === id).map((h) => h.data);
  const team = fx.spaces.team;
  const everyone = [fx.people.member, fx.people.member2, fx.people.guest];

  // The private page first: once the room hears of the later ones, it would have heard of this one too.
  const source = await message(team, fx.people.member, 'Parking is behind the depot.');
  const mine = await save({ title: 'My parking', content: 'Behind the depot.', scope: 'user', source_message_id: source }, 'created');
  assert.equal(await save({ title: 'My parking', content: 'Behind the depot, bay 4.', scope: 'user' }, 'updated'), mine);
  await waitUntil(() => heard(fx.people.member, 'knowledge:updated', mine).length === 1, 'the author heard the private update');
  assert.deepEqual(heard(fx.people.member, 'knowledge:updated', mine), [{ id: mine, space_id: team, source_message_id: null }]);

  // Made with a message, updated without one by its address: a title alone does not name the page of a room.
  const shared = await save({ title: 'Depot parking', content: 'Behind the depot.', source_message_id: source }, 'created');
  assert.equal(await save({ title: 'Depot parking', slug: 'depot-parking', content: 'Behind the depot, left side.' }, 'updated'), shared);
  // Made for the room without a message.
  const made = await save({ title: 'Depot hours', content: 'Seven to five.', space_id: team }, 'created');
  for (const person of everyone) {
    for (const [event, id] of [['knowledge:updated', shared], ['knowledge:created', made]] as const) {
      await waitUntil(() => heard(person, event, id).length === 1, `${person} heard ${event}`);
      assert.deepEqual(heard(person, event, id), [{ id, space_id: team, source_message_id: null }]);
    }
  }
  for (const person of [fx.people.member2, fx.people.guest]) {
    assert.ok(!rooms!.heard(person).some((h) => h.data.id === mine), `${person} heard nothing of the private page`);
  }
  onlyNotices(rooms!.heard(fx.people.guest), ['parking', 'Depot', 'depot']);
});

test('a workspace page that also holds text of another room: the members in its room hear of each change, the guest of none', { skip }, async () => {
  const ctx = { org_id: fx.orgId, user_id: fx.people.member, role: 'member' as const, scopes: ['write:wiki', 'read:wiki', 'read:chat'] };
  const save = async (args: Parameters<typeof humanWikiUpsert>[0]) => {
    const result = await humanWikiUpsert(args, ctx);
    assert.ok(!result.isError, JSON.stringify(result));
    return JSON.parse((result.content[0] as { text: string }).text) as { id: string; slug: string };
  };
  const team = fx.spaces.team;
  const heard = (person: string, id: string) => rooms!.heard(person).filter((h) => h.data.id === id).map((h) => h.event);
  const page = await save({ title: 'Loading bay', content: 'Bay 2.', space_id: team });
  await waitUntil(() => heard(fx.people.guest, page.id).length === 1, 'the guest heard of the new page');

  // The owner's chat with member2 is not the guest's.
  await fx.client.query("INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details) VALUES ($1, $2, 'update', $3, $4)",
    [randomUUID(), fx.orgId, page.id, { changed_fields: ['content'], source_space_id: dm2 }]);
  await save({ title: 'Loading bay', slug: page.slug, content: 'Bay 2, and what it costs.' });
  assert.equal((await fx.request(fx.people.member, 'DELETE', `/api/wiki/${page.slug}`)).status, 200);
  for (const person of [fx.people.member, fx.people.member2]) {
    await waitUntil(() => heard(person, page.id).length === 3, `${person} heard of each change`);
    assert.deepEqual(heard(person, page.id), ['knowledge:created', 'knowledge:updated', 'knowledge:deleted']);
  }
  // One the guest may hear of, sent after: so by then the others would have arrived too.
  const later = await save({ title: 'Loading ramp', content: 'Ramp 1.', space_id: team });
  await waitUntil(() => heard(fx.people.guest, later.id).length === 1, 'the guest heard of the later page');
  assert.deepEqual(heard(fx.people.guest, page.id), ['knowledge:created']);
});
