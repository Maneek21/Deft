/**
 * A person's own sections for their channels (upgrade 0.3.0-preview.172.10),
 * over HTTP with the real session middleware.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/space-sections-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after, before, beforeEach } from 'node:test';
import pg from 'pg';
import { oauthGrants } from '@deft/db/schema';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { closeDb, db } from '../src/lib/db.js';
import { resolveMcpPrincipal } from '../src/lib/mcp-token.js';
import { issueTokensForGrant, metadataUrls } from '../src/lib/oauth-mcp.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { mcpAccessRoutes } from '../src/routes/mcp-access.js';
import { spaceSectionRoutes } from '../src/routes/space-sections.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { setupSocket } from '../src/socket.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };

const app = new Hono();
app.use('/api/*', authMiddleware);
app.route('/api/space-sections', spaceSectionRoutes);
app.route('/api/spaces', spaceRoutes);
app.route('/api/mcp-access', mcpAccessRoutes);

let fx: DrivesFixture;
const tokens = new Map<string, string>();
type Section = { id: string; name: string; is_open: boolean; space_ids: string[] };

async function call(userId: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = userId ? { Authorization: `Bearer ${tokens.get(userId) ?? userId}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(`/api${path}`, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
const list = async (userId: string): Promise<Section[]> => {
  const res = await call(userId, 'GET', '/space-sections');
  assert.equal(res.status, 200);
  return res.body.sections;
};
const names = async (userId: string) => (await list(userId)).map((section) => section.name);
async function make(userId: string, name: string, space_id?: string): Promise<Section> {
  const res = await call(userId, 'POST', '/space-sections', { name, space_id });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.section;
}
const put = (userId: string, spaceId: string, sectionId: string | null) => call(userId, 'PUT', `/space-sections/channels/${spaceId}`, { section_id: sectionId });
async function channel(members: string[], type = 'public', archived = false, orgId = fx.orgId) {
  const id = randomUUID();
  await fx.client.query('INSERT INTO spaces (id, org_id, name, type, is_archived, created_by) VALUES ($1, $2, $3, $4, $5, $6)', [id, orgId, `c-${id.slice(0, 6)}`, type, archived, members[0]]);
  for (const user of members) await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  return id;
}

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('sections');
  for (const [name, id] of Object.entries(fx.people)) {
    if (name === 'agentUser') continue;
    const org = name === 'outsider' ? fx.otherOrgId : fx.orgId;
    tokens.set(id, (await createWebSession({ id, email: `${name}@sections.test`, org_id: org })).accessToken);
  }
});
beforeEach(async () => { if (url) await fx.client.query('DELETE FROM space_sections WHERE org_id = ANY($1::text[])', [[fx.orgId, fx.otherOrgId]]); });
after(async () => {
  if (fx) {
    await fx.client.query('DELETE FROM web_sessions WHERE org_id = ANY($1::text[])', [[fx.orgId, fx.otherOrgId]]);
    await fx.client.query('DELETE FROM mcp_tokens WHERE org_id = $1', [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

test('an owner, admin, member and guest each make, rename, open, order and delete sections of their own', opts, async () => {
  const { owner, admin, member, guest } = fx.people;
  for (const person of [owner, admin, member, guest]) {
    const space = await channel([person]);
    assert.deepEqual(await list(person), []);
    const one = await make(person, '  Client   work ', space);
    assert.deepEqual(one, { id: one.id, name: 'Client work', is_open: true, space_ids: [space] });
    const two = await make(person, 'Later');
    assert.deepEqual(await names(person), ['Client work', 'Later'], 'a new one goes last');
    assert.equal((await call(person, 'PATCH', `/space-sections/${one.id}`, { name: 'CLIENT work' })).status, 200, 'its own name in other capitals');
    assert.equal((await call(person, 'PATCH', `/space-sections/${one.id}`, { is_open: false })).status, 200);
    assert.equal((await call(person, 'PUT', '/space-sections/order', { ids: [two.id, one.id] })).status, 200);
    assert.deepEqual(await list(person), [
      { id: two.id, name: 'Later', is_open: true, space_ids: [] },
      { id: one.id, name: 'CLIENT work', is_open: false, space_ids: [space] },
    ]);
    assert.equal((await put(person, space, two.id)).status, 200, 'a channel moves: it is in one section at most');
    assert.deepEqual((await list(person)).map((section) => section.space_ids), [[space], []]);
    assert.equal((await put(person, space, null)).status, 200);
    assert.deepEqual((await list(person)).map((section) => section.space_ids), [[], []]);
    assert.equal((await put(person, space, null)).status, 200, 'again changes nothing');
    await put(person, space, one.id);
    assert.equal((await call(person, 'DELETE', `/space-sections/${one.id}`)).status, 200);
    assert.deepEqual(await names(person), ['Later']);
    const channels = await call(person, 'GET', '/spaces');
    assert.ok(channels.body.some((row: { id: string }) => row.id === space), 'deleting a section leaves its channel');
  }
});

test('nobody reads or changes the sections of somebody else, whatever their role or workspace', opts, async () => {
  const { owner, admin, member, member2, guest, outsider } = fx.people;
  const space = fx.spaces.team;
  const mine = await make(member, 'Private', space);
  for (const other of [owner, admin, member2, guest, outsider]) {
    assert.deepEqual(await list(other), []);
    const own = await make(other, 'Private');
    for (const [method, path, body] of [
      ['PATCH', `/space-sections/${mine.id}`, { name: 'Taken' }],
      ['PATCH', `/space-sections/${mine.id}`, { is_open: false }],
      ['DELETE', `/space-sections/${mine.id}`, undefined],
    ] as const) {
      const res = await call(other, method, path, body);
      assert.deepEqual([res.status, res.body.code], [404, 'NOT_FOUND'], `${method} ${path}`);
    }
    assert.equal((await call(other, 'PUT', '/space-sections/order', { ids: [mine.id, own.id] })).status, 409);
  }
  assert.deepEqual([(await put(member2, space, mine.id)).status, (await put(guest, space, mine.id)).status], [404, 404], 'nor puts a channel in one');
  assert.deepEqual(await list(member), [mine]);
});

test('only a channel the person is in, that is live and not a direct message, goes into a section', opts, async () => {
  const { member, member2, outsider } = fx.people;
  const section = await make(member, 'Work');
  const refused = [
    fx.spaces.other, await channel([member2]), await channel([outsider], 'public', false, fx.otherOrgId), randomUUID(),
    await channel([member], 'public', true), await channel([member, member2], 'dm'), await channel([member, member2], 'group_dm'), await channel([member], 'agent_conversation'),
  ];
  for (const space of refused) {
    const moved = await put(member, space, section.id);
    assert.deepEqual([moved.status, moved.body], [404, { error: 'Channel not found', code: 'NOT_FOUND' }]);
    assert.deepEqual(await put(member, space, null), moved);
    assert.equal((await call(member, 'POST', '/space-sections', { name: 'New', space_id: space })).status, 404);
  }
  assert.deepEqual(await names(member), ['Work'], 'a refused channel makes no section either');
  assert.equal((await put(member, fx.spaces.team, randomUUID())).status, 404);
  assert.equal((await put(member, 'a%00b', null)).status, 404);
  assert.equal((await call(member, 'DELETE', '/space-sections/a%00b')).status, 404);
});

test('a channel leaves the section when the person leaves it or it is archived', opts, async () => {
  const { member, member2 } = fx.people;
  const space = await channel([member, member2]);
  const mine = await make(member, 'Work', space);
  const theirs = await make(member2, 'Work', space);
  assert.equal((await call(member, 'DELETE', `/spaces/${space}/members/me`)).status, 200);
  assert.deepEqual(await put(member, space, null), await put(member, randomUUID(), null));
  assert.deepEqual(await list(member), [{ ...mine, space_ids: [] }]);
  assert.deepEqual(await list(member2), [theirs], "the other person's stays");
  await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), space, member]);
  assert.deepEqual((await list(member))[0]!.space_ids, [], 'back in the channel, it starts in Spaces');
  await fx.client.query('UPDATE spaces SET is_archived = true WHERE id = $1', [space]);
  assert.deepEqual((await list(member2))[0]!.space_ids, []);
});

test('names: 1 to 40 characters, one of each, and the list below keeps its own', opts, async () => {
  const { member } = fx.people;
  const post = (body: unknown) => call(member, 'POST', '/space-sections', body);
  const first = await make(member, 'Équipe');
  await make(member, 'x'.repeat(40));
  await make(member, '🌊'.repeat(40));
  for (const name of ['', '   ', 'y'.repeat(41), 'a\u0000b', 7, null]) {
    const res = await post({ name });
    assert.deepEqual([res.status, res.body.code], [400, 'VALIDATION_ERROR'], JSON.stringify(name));
  }
  for (const name of ['équipe', ' ÉQUIPE ', 'E\u0301quipe', 'spaces']) {
    const res = await post({ name });
    assert.deepEqual([res.status, res.body.code], [409, 'NAME_TAKEN'], name);
  }
  const other = await make(member, 'Other');
  assert.equal((await call(member, 'PATCH', `/space-sections/${other.id}`, { name: 'équipe' })).status, 409);
  for (const body of [{}, { name: '' }, { is_open: 'yes' }, { position: 1 }, '{', []]) {
    assert.equal((await call(member, 'PATCH', `/space-sections/${first.id}`, body)).status, 400, JSON.stringify(body));
  }
  for (const body of [{}, { section_id: 4 }, '{']) assert.equal((await call(member, 'PUT', `/space-sections/channels/${fx.spaces.team}`, body)).status, 400);
  for (const body of [{}, { ids: 'a' }, { ids: Array.from({ length: 21 }, randomUUID) }]) assert.equal((await call(member, 'PUT', '/space-sections/order', body)).status, 400);
});

test('at most 20, also when asked for at once, and the same name once', opts, async () => {
  const { member } = fx.people;
  const same = await Promise.all(Array.from({ length: 5 }, () => call(member, 'POST', '/space-sections', { name: 'Same' })));
  assert.deepEqual(same.map((res) => res.status).sort(), [201, 409, 409, 409, 409]);
  const all = await Promise.all(Array.from({ length: 24 }, (_, i) => call(member, 'POST', '/space-sections', { name: `S${i}` })));
  assert.equal(all.filter((res) => res.status === 201).length, 19);
  assert.ok(all.filter((res) => res.status !== 201).every((res) => res.status === 409 && res.body.code === 'TOO_MANY_SECTIONS'));
  assert.equal((await list(member)).length, 20);
});

test('an order names every section once, or nothing changes', opts, async () => {
  const { member } = fx.people;
  const [a, b, c] = [await make(member, 'A'), await make(member, 'B'), await make(member, 'C')];
  for (const ids of [[a.id, b.id], [a.id, a.id, b.id], [a.id, b.id, c.id, randomUUID()], []]) {
    const res = await call(member, 'PUT', '/space-sections/order', { ids });
    assert.deepEqual([res.status, res.body.code], [409, 'SECTIONS_CHANGED']);
  }
  assert.deepEqual(await names(member), ['A', 'B', 'C']);
  assert.equal((await call(member, 'PUT', '/space-sections/order', { ids: [c.id, a.id, b.id] })).status, 200);
  assert.deepEqual(await names(member), ['C', 'A', 'B']);
  const { rows: [written] } = await fx.client.query('SELECT count(DISTINCT cmin::text)::int AS statements FROM space_sections WHERE org_id = $1 AND user_id = $2', [fx.orgId, member]);
  assert.equal(written.statements, 1, 'the whole order is one statement');
});

test('the sections and their channels are read in one statement, 300 channels in 20 sections too', opts, async (t) => {
  const { member } = fx.people;
  const sections: Section[] = [];
  for (let i = 0; i < 20; i += 1) sections.push(await make(member, `S${i}`));
  const { rows } = await fx.client.query(`WITH made AS (
      INSERT INTO spaces (id, org_id, name, type, created_by) SELECT gen_random_uuid()::text, $1, 'many-' || n, 'public', $2 FROM generate_series(0, 299) n RETURNING id, name
    ), joined AS (INSERT INTO space_members (id, space_id, user_id) SELECT gen_random_uuid()::text, id, $2 FROM made)
    SELECT id FROM made ORDER BY id`, [fx.orgId, member]);
  const spaces = rows.map((row: { id: string }) => row.id);
  await fx.client.query(`INSERT INTO space_section_channels (org_id, user_id, space_id, section_id)
    SELECT $1, $2, space_id, ($4::text[])[1 + (n - 1) % 20] FROM unnest($3::text[]) WITH ORDINALITY AS s(space_id, n)`, [fx.orgId, member, spaces, sections.map((one) => one.id)]);
  const query = t.mock.method(pg.Client.prototype, 'query');
  const read = await list(member);
  const statements = query.mock.calls.filter((one) => /space_section/.test(JSON.stringify(one.arguments[0])));
  query.mock.restore();
  assert.equal(statements.length, 1);
  assert.deepEqual(read.map((one) => [one.name, [...one.space_ids].sort()]), sections.map((one, i) => [one.name, spaces.filter((_: string, at: number) => at % 20 === i).sort()]));
  await fx.client.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [spaces]);
  await fx.client.query('DELETE FROM spaces WHERE id = ANY($1::text[])', [spaces]);
});

test('a text far longer than a name, or a body over 16 KB, is refused', opts, async () => {
  const { member } = fx.people;
  assert.equal((await make(member, `${' '.repeat(200)}Work${' '.repeat(200)}`)).name, 'Work', 'spaces around a name are fine');
  const long = await call(member, 'POST', '/space-sections', { name: `${' '.repeat(5000)}Later` });
  assert.deepEqual([long.status, long.body.code], [400, 'VALIDATION_ERROR']);
  const big = { name: `${' '.repeat(17 * 1024)}Later` };
  for (const [method, path] of [['POST', '/space-sections'], ['PATCH', `/space-sections/${randomUUID()}`], ['PUT', '/space-sections/order'], ['PUT', `/space-sections/channels/${fx.spaces.team}`]] as const) {
    const res = await call(member, method, path, big);
    assert.deepEqual([res.status, res.body.code], [413, 'VALIDATION_ERROR'], `${method} ${path}`);
  }
  assert.deepEqual(await names(member), ['Work']);
});

test('a channel leaves the section when the person is removed from it or it is archived, through the API', opts, async () => {
  const { owner, member, member2 } = fx.people;
  const space = await channel([owner, member, member2]);
  const kept = await channel([member]);
  const mine = await make(member, 'Work', space);
  await put(member, kept, mine.id);
  const theirs = await make(member2, 'Work', space);
  assert.equal((await call(owner, 'DELETE', `/spaces/${space}/members/${member}`)).status, 200);
  assert.deepEqual(await list(member), [{ ...mine, space_ids: [kept] }]);
  assert.equal((await put(member, space, mine.id)).status, 404);
  assert.deepEqual(await list(member2), [theirs], "the other person's stays");
  assert.equal((await call(owner, 'POST', `/spaces/${space}/members`, { user_id: member })).status, 201);
  assert.deepEqual((await list(member))[0]!.space_ids, [kept], 'back in the channel, it starts in Spaces');
  assert.equal((await put(member, space, mine.id)).status, 200);
  assert.equal((await call(owner, 'DELETE', `/spaces/${space}`)).status, 200);
  assert.deepEqual([(await list(member))[0]!.space_ids, (await list(member2))[0]!.space_ids], [[kept], []]);
  assert.equal((await put(member2, space, theirs.id)).status, 404);
});

test("an agent's key, a personal AI connection's token, no session and a deactivated person are refused", opts, async () => {
  const { member, agentUser } = fx.people;
  const mine = await make(member, 'Work');
  const away = await fx.addPerson();
  tokens.set(away, (await createWebSession({ id: away, email: 'away@sections.test', org_id: fx.orgId })).accessToken);
  const kept = await make(away, 'Mine');
  await fx.client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, away]);
  const { rows: [employee] } = await fx.client.query('SELECT id FROM agent_employees WHERE user_id = $1', [agentUser]);
  const key = `deft_${randomBytes(24).toString('hex')}`;
  await fx.client.query('UPDATE agent_employees SET mcp_token_hash = $1 WHERE id = $2', [await bcrypt.hash(key, 4), employee.id]);
  const minted = await call(member, 'POST', '/mcp-access/tokens', { name: 'My assistant', scopes: ['read:workspace', 'write:workspace'] });
  assert.equal(minted.status, 201);
  const personal: string = minted.body.token;
  const [clientId, scopes] = [randomUUID(), ['read:workspace', 'write:workspace']];
  const [grant] = await db.insert(oauthGrants).values({ org_id: fx.orgId, user_id: member, client_id: clientId, app_name: 'My assistant', scopes }).returning();
  const connection = (await issueTokensForGrant(grant!.id, fx.orgId, member, clientId, metadataUrls().resource, scopes)).access_token;
  for (const token of [key, personal, connection]) assert.ok(await resolveMcpPrincipal(token), 'it works for the AI connection itself');
  for (const who of [null, key, connection, personal, away]) {
    for (const [method, path, body] of [
      ['GET', '/space-sections', undefined], ['POST', '/space-sections', { name: 'N' }], ['PATCH', `/space-sections/${mine.id}`, { name: 'N' }],
      ['PUT', '/space-sections/order', { ids: [mine.id] }], ['PUT', `/space-sections/channels/${fx.spaces.team}`, { section_id: null }], ['DELETE', `/space-sections/${who === away ? kept.id : mine.id}`, undefined],
    ] as const) {
      const res = await call(who, method, path, body);
      assert.ok(res.status === 401 || res.status === 403, `${method} ${path}: ${res.status}`);
    }
  }
  assert.deepEqual(await names(member), ['Work']);
});

test('the database keeps a section and its channels with one person in their workspace', opts, async () => {
  const { member, member2, outsider } = fx.people;
  const mine = await make(member, 'Work');
  const add = (user: string, space: string, org = fx.orgId) => fx.client.query('INSERT INTO space_section_channels (org_id, user_id, space_id, section_id) VALUES ($1, $2, $3, $4)', [org, user, space, mine.id]);
  await assert.rejects(add(member2, fx.spaces.team), /space_section_channels_section_fk/);
  await assert.rejects(add(member, fx.spaces.other), /space_section_channels_member_fk/);
  await assert.rejects(add(member, fx.spaces.team, fx.otherOrgId), /_fk/);
  await assert.rejects(fx.client.query("INSERT INTO space_sections (id, org_id, user_id, name, position) VALUES ($1, $2, $3, 'X', 1)", [randomUUID(), fx.orgId, outsider]), /is not in workspace/);
});

test('each change tells the open pages of the same person, and names only the workspace', opts, async () => {
  const io = setupSocket(createServer());
  const told: unknown[] = [];
  const to = io.to.bind(io);
  (io as unknown as { to: unknown }).to = (room: string) => ({ emit: (event: string, payload: unknown) => { told.push([room, event, payload]); return to(room).emit(event, payload); } });
  try {
    const { owner } = fx.people as Record<string, string>;
    const room = await channel([owner!]);
    const one = [[`org-user:${fx.orgId}:${owner}`, 'space_sections:changed', { org_id: fx.orgId }]];
    const tells = async (what: string, change: () => Promise<{ status: number }>, wanted: unknown[] = one) => {
      told.length = 0;
      const { status } = await change();
      assert.equal(status < 300, wanted.length > 0, `${what}: ${status}`);
      assert.deepEqual(told, wanted, what);
    };
    const first = await make(owner!, 'First'), second = await make(owner!, 'Second');
    let made = '';
    await tells('made', async () => { const res = await call(owner!, 'POST', '/space-sections', { name: 'Third' }); made = res.body.section.id; return res; });
    await tells('ordered', () => call(owner!, 'PUT', '/space-sections/order', { ids: [made, second.id, first.id] }));
    await tells('placed', () => put(owner!, room, first.id));
    await tells('renamed', () => call(owner!, 'PATCH', `/space-sections/${first.id}`, { name: 'Work' }));
    await tells('deleted', () => call(owner!, 'DELETE', `/space-sections/${made}`));
    await tells('refused', () => call(owner!, 'PATCH', `/space-sections/${randomUUID()}`, { name: 'Work' }), []);
    told.length = 0;
    assert.equal((await call(owner!, 'GET', '/space-sections')).body.live, true);
    assert.deepEqual(told, []);
  } finally { io.close(); }
});
