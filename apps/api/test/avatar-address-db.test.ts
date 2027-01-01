/**
 * An uploaded profile photo travels once. A client that asks for addresses
 * (Accept: ...;avatars=address) gets a short versioned one in lists, threads
 * and live messages and reads the picture from it; every other client gets the
 * stored value, as before.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/avatar-address-db.test.ts
 */
import assert from 'node:assert/strict';
import crypto, { createHash, createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import test, { after, before, mock } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { emitCurrentMessageToSpaceViewers } from '../src/lib/agent-message-run-details.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { io: connect } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');
const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const ACCEPT = 'application/json;avatars=address, */*';

const org = randomUUID(), otherOrg = randomUUID();
const viewer = randomUUID(), author = randomUUID(), removed = randomUUID(), linked = randomUUID(), drawn = randomUUID();
const guest = randomUUID(), outsider = randomUUID();
const room = randomUUID(), otherRoom = randomUUID(), project = randomUUID(), task = randomUUID(), group = randomUUID(), team = randomUUID();
const parent = randomUUID();
// Not members of anything: an agent employee, a channel webhook's sender and a system account, here and elsewhere.
const agent = randomUUID(), hook = randomUUID(), system = randomUUID();
const otherAgent = randomUUID(), otherHook = randomUUID(), otherSystem = randomUUID();
const people = [viewer, author, removed, linked, drawn, guest, outsider, agent, hook, system, otherAgent, otherHook, otherSystem];
const photo = (seed: string) => `data:image/png;base64,${createHash('sha512').update(seed).digest('base64')}`;
const SVG = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>';
const stored: Record<string, string> = {
  [author]: photo('author'), [removed]: photo('removed').replace('image/png', 'image/jpg'),
  [linked]: 'https://pictures.test/a.png', [drawn]: SVG,
  ...Object.fromEntries([agent, hook, system, otherAgent, otherHook, otherSystem].map((id) => [id, photo(id)])),
};
const elsewhere = new Set([outsider, otherAgent, otherHook, otherSystem]);
const addressOf = (id: string, value = stored[id]!, where = elsewhere.has(id) ? otherOrg : org) => {
  const key = createHmac('sha256', env.JWT_SECRET).update(`avatar-address:${where}`).digest('hex');
  return `/api/avatars/${id}/${createHash('sha256').update(`${key}${id}:${value}`).digest('hex')}`;
};

let client: pg.Client;
let app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> };
const tokens = new Map<string, string>();

async function get(path: string, as: string | null, accept?: string, init: RequestInit = {}) {
  return app.request(path, { ...init, headers: {
    ...(as ? { Authorization: `Bearer ${tokens.get(as)}` } : {}), ...(accept ? { Accept: accept } : {}),
    'Content-Type': 'application/json',
  } });
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  ({ app } = await import('../src/index.js') as any);
  await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1), ($2, $2, $2)', [org, otherOrg]);
  for (const [id, where, role, active] of [
    [viewer, org, 'member', true], [author, org, 'member', true], [removed, org, 'member', false],
    [linked, org, 'member', true], [drawn, org, 'member', true], [guest, org, 'guest', true], [outsider, otherOrg, 'member', true],
  ] as const) {
    await client.query('INSERT INTO users (id, email, name, email_verified, avatar_url) VALUES ($1, $2, $3, true, $4)', [id, `${id}@test.local`, `P-${id}`, stored[id] ?? null]);
    await client.query('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), where, id, role, active]);
    if (active) tokens.set(id, (await createWebSession({ id, email: `${id}@test.local`, org_id: where })).accessToken);
  }
  for (const [id, where, who] of [[room, org, viewer], [otherRoom, otherOrg, outsider]]) await client.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'photos', 'public', $3)`, [id, where, who]);
  for (const [id, where, kind] of [
    [agent, org, 'agent'], [otherAgent, otherOrg, 'agent'], [hook, org, 'system'], [otherHook, otherOrg, 'system'], [system, org, 'system'], [otherSystem, otherOrg, 'system'],
  ] as const) {
    await client.query('INSERT INTO users (id, email, name, kind, avatar_url) VALUES ($1, $2, $3, $4, $5)', [id, `${id}@test.local`, `P-${id}`, kind, stored[id]]);
    if (kind === 'agent') await client.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, created_by) VALUES ($1, $2, $3, 'A', $1, 'custom', 'x', $4)`, [randomUUID(), where, id, where === org ? viewer : outsider]);
    else if (id === hook || id === otherHook) await client.query(`INSERT INTO channel_hooks (id, org_id, space_id, name, sender_user_id, token_hash, token_last4, created_by) VALUES ($1, $2, $3, 'H', $4, $5, 'last', $6)`, [randomUUID(), where, where === org ? room : otherRoom, id, createHash('sha256').update(id).digest('hex'), where === org ? viewer : outsider]);
    else await client.query('INSERT INTO org_members (id, org_id, user_id, is_active) VALUES ($1, $2, $3, false)', [randomUUID(), where, id]);
  }
  for (const id of [viewer, author, linked, drawn, guest]) await client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), room, id]);
  await client.query(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'first')`, [parent, org, room, author]);
  // Everybody wrote more than once.
  for (const id of [author, author, removed, removed, linked, linked, drawn, viewer]) await client.query(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'more')`, [randomUUID(), org, room, id]);
  await client.query(`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id) VALUES ($1, $2, $3, $4, 'reply', $5), ($6, $2, $3, $7, 'reply', $5)`, [randomUUID(), org, room, removed, parent, randomUUID(), author]);
  await client.query('INSERT INTO pinned_messages (id, space_id, message_id, pinned_by) VALUES ($1, $2, $3, $4)', [randomUUID(), room, parent, viewer]);
  await client.query(`INSERT INTO pinned_messages (id, space_id, message_id, pinned_by) SELECT gen_random_uuid()::text, space_id, id, $2 FROM messages WHERE space_id = $1 AND parent_id IS NULL AND id <> $3`, [room, viewer, parent]);
  await client.query(`INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, 'P', 'PH')`, [project, org]);
  await client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, assignee_id, created_by) VALUES ($1, $2, $3, 1, 'T', $4, $5)`, [task, org, project, author, viewer]);
  for (const [at, assignee] of [author, linked, drawn, null].entries()) await client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, assignee_id, created_by, sort_order) VALUES ($1, $2, $3, $4::int, 'T', $5, $6, $4::int)`, [randomUUID(), org, project, at + 2, assignee, viewer]);
  for (const id of [author, author, linked]) await client.query(`INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES ($1, $2, $3, $4, 'c')`, [randomUUID(), org, task, id]);
  await client.query(`INSERT INTO user_groups (id, org_id, name, handle, created_by) VALUES ($1, $2, 'G', $3, $4)`, [group, org, `g-${group.slice(0, 8)}`, viewer]);
  await client.query('INSERT INTO user_group_members (id, group_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), group, author]);
  await client.query(`INSERT INTO teams (id, org_id, name, handle, created_by, lead_user_id) VALUES ($1, $2, 'T', $3, $4, $5)`, [team, org, `t-${team.slice(0, 8)}`, viewer, author]);
  for (const id of [author, viewer]) await client.query(`INSERT INTO team_members (id, org_id, team_id, user_id, role) VALUES ($1, $2, $3, $4, 'member')`, [randomUUID(), org, team, id]);
});

after(async () => {
  if (!skip && client) {
    for (const [table, column, value] of [
      ['team_members', 'org_id', [org]], ['teams', 'org_id', [org]], ['user_group_members', 'group_id', [group]], ['user_groups', 'org_id', [org]],
      ['task_comments', 'task_id', [task]], ['tasks', 'org_id', [org]], ['projects', 'org_id', [org]],
      ['pinned_messages', 'space_id', [room]],
    ] as const) await client.query(`DELETE FROM ${table} WHERE ${column} = ANY($1)`, [value]);
    await client.query('DELETE FROM messages WHERE org_id = $1 AND parent_id IS NOT NULL', [org]);
    for (const [table, column, value] of [
      ['messages', 'org_id', [org]], ['space_members', 'space_id', [room]], ['channel_hooks', 'org_id', [org, otherOrg]], ['spaces', 'org_id', [org, otherOrg]],
      ['notifications', 'org_id', [org]], ['web_sessions', 'user_id', people], ['org_members', 'user_id', people],
      ['agent_employees', 'org_id', [org, otherOrg]], ['users', 'id', people], ['orgs', 'id', [org, otherOrg]],
    ] as const) await client.query(`DELETE FROM ${table} WHERE ${column} = ANY($1)`, [value]);
    // What the posts queued.
    await client.query('DELETE FROM job_queue WHERE position($1 in data::text) > 0', [org]);
    await client.end();
  }
  await closeDb();
});

const repeating = [
  `/api/messages/${room}`, `/api/messages/${room}?around=${parent}`, `/api/messages/${parent}/thread`, `/api/spaces/${room}/pins`,
  `/api/projects/${project}/tasks`, `/api/tasks/project/${project}`, `/api/tasks/table?project_id=${project}`, `/api/tasks/${task}/comments`,
];
const lists = [
  ...repeating, `/api/messages/${room}/read-receipts`,
  '/api/members', '/api/members/directory', `/api/members/${author}`, `/api/members/${author}/detail`,
  `/api/spaces/${room}/members`, `/api/groups/${group}`, `/api/teams/${team}`,
];

test('lists and threads carry the short address for a client that asks, and the stored photo for any other', { skip }, async () => {
  for (const path of lists) {
    const short = await get(path, viewer, ACCEPT);
    const body = await short.text();
    assert.equal(short.status, 200, `${path}: ${body}`);
    assert.ok(body.includes(addressOf(author)), `${path} names the photo`);
    assert.ok(!body.includes('data:image/png') && !body.includes('data:image/jpg'), `${path} carries no photo`);
    for (const accept of [undefined, '*/*', 'application/json']) {
      const asBefore = await (await get(path, viewer, accept)).text();
      assert.ok(asBefore.includes(stored[author]!), `${path} answers ${accept} as stored`);
      assert.ok(!asBefore.includes('/api/avatars/'), `${path} answers ${accept} without an address`);
      assert.equal(body.replaceAll(addressOf(author), stored[author]!).replaceAll(addressOf(removed), stored[removed]!).replaceAll(addressOf(agent), stored[agent]!), asBefore, `${path} differs in nothing else`);
    }
  }
});

test('an answer that depends on Accept says so once, beside Origin, asked for addresses or not', { skip }, async () => {
  const varies = (response: Response) => (response.headers.get('vary') ?? '').split(',').map((name) => name.trim().toLowerCase()).sort();
  for (const accept of [ACCEPT, undefined]) {
    for (const path of lists) assert.deepEqual(varies(await get(path, viewer, accept)), ['accept', 'origin'], `${path}, ${accept}`);
    const posted = await get(`/api/messages/${room}`, author, accept, { method: 'POST', body: JSON.stringify({ content: 'varies' }) });
    assert.equal(posted.status, 201);
    assert.deepEqual(varies(posted), ['accept', 'origin'], `a post, ${accept}`);
  }
});

test('a list that repeats people reads their photos in one query, one row for each person', { skip }, async () => {
  for (const path of repeating) {
    const asked: { text: string; people: unknown[] }[] = [];
    const query = pg.Client.prototype.query;
    const spy = mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
      const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
      if (/"avatar_url"/.test(text)) asked.push({ text, people: (args[0].values ?? args[1] ?? []).filter((value: unknown) => people.includes(value as string)) });
      return (query as any).apply(this, args);
    });
    try {
      assert.equal((await get(path, viewer, ACCEPT)).status, 200);
    } finally {
      spy.mock.restore();
    }
    assert.equal(asked.length, 1, `${path}: ${asked.map((one) => one.text).join('\n')}`);
    assert.match(asked[0]!.text, /sha256\(/);
    assert.doesNotMatch(asked[0]!.text, /join/i, path);
    assert.ok(asked[0]!.people.includes(author), path);
    assert.equal(new Set(asked[0]!.people).size, asked[0]!.people.length, `${path} asks for each person once`);
  }
});

test('web addresses and drawings stay as they are', { skip }, async () => {
  const { messages } = await (await get(`/api/messages/${room}`, viewer, ACCEPT)).json() as any;
  const avatars = new Map(messages.map((m: any) => [m.user_id, m.user_avatar]));
  assert.equal(avatars.get(linked), stored[linked]);
  assert.equal(avatars.get(drawn), SVG);
  assert.equal(avatars.get(removed), addressOf(removed));
});

test('the address answers the picture, which no cache stores', { skip }, async () => {
  for (const [who, id, type] of [[viewer, author, 'image/png'], [guest, author, 'image/png'], [guest, removed, 'image/jpeg'], [viewer, removed, 'image/jpeg'],
    [viewer, agent, 'image/png'], [viewer, hook, 'image/png'], [viewer, system, 'image/png'], [outsider, otherAgent, 'image/png'], [outsider, otherHook, 'image/png']] as const) {
    const response = await get(addressOf(id), who);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), type);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'; sandbox/);
    assert.equal(Buffer.from(await response.arrayBuffer()).toString('base64'), stored[id]!.split(',')[1]);
  }
});

test('nobody else reads it: signed out, another workspace, a wrong version, a drawing or a web address', { skip }, async () => {
  assert.equal((await get(addressOf(author), null)).status, 401);
  const refusals = [
    await get(addressOf(author), outsider), await get(addressOf(author, photo('guess')), viewer),
    await get(addressOf(drawn), viewer), await get(addressOf(linked), viewer), await get(addressOf(randomUUID(), 'x'), viewer),
    await get(addressOf(otherAgent), viewer), await get(addressOf(otherHook), viewer), await get(addressOf(otherSystem), viewer),
    await get(addressOf(agent), outsider), await get(addressOf(hook), outsider), await get(addressOf(system), outsider),
  ];
  const bodies = new Set<string>();
  for (const response of refusals) {
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    bodies.add(await response.text());
  }
  assert.equal(bodies.size, 1);
});

test('an address works in its own workspace only, also for a person who is in both', { skip }, async () => {
  await client.query('INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)', [randomUUID(), otherOrg, author, 'member']);
  try {
    assert.equal((await get(addressOf(author, stored[author]!, otherOrg), outsider)).status, 200);
    // Neither the address from the other workspace nor the photo itself tells that the person is here.
    const fromPhoto = `/api/avatars/${author}/${createHash('sha256').update(stored[author]!).digest('hex')}`;
    const nobody = await (await get(addressOf(randomUUID(), 'x'), outsider)).text();
    for (const path of [addressOf(author), fromPhoto]) {
      const response = await get(path, outsider);
      assert.equal(response.status, 404);
      assert.equal(await response.text(), nobody);
    }
  } finally {
    await client.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [otherOrg, author]);
  }
});

test('two people with the same photo have an address each, and neither opens the other', { skip }, async () => {
  await client.query('UPDATE users SET avatar_url = $2 WHERE id = $1', [linked, stored[author]]);
  try {
    assert.equal((await get(addressOf(linked, stored[author]!), viewer)).status, 200);
    assert.equal((await get(addressOf(author).replace(author, linked), viewer)).status, 404);
  } finally {
    await client.query('UPDATE users SET avatar_url = $2 WHERE id = $1', [linked, stored[linked]]);
  }
});

test('a live message carries the address only to the pages that asked for it', { skip }, async () => {
  const server = createServer();
  const sockets = setupSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const open = async (as: string, query: object) => {
    const page = connect(`http://127.0.0.1:${(server.address() as { port: number }).port}`, { auth: { token: tokens.get(as) }, query, transports: ['websocket'], reconnection: false, forceNew: true });
    const got: any[] = [];
    page.on('message:new', (message: any) => got.push(message));
    await new Promise<void>((resolve, reject) => { page.once('presence:init', () => resolve()); page.once('connect_error', reject); });
    page.emit('space:join', room);
    return { page, got };
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const asked = await open(viewer, { avatars: 'address' });
  const alsoAsked = await open(linked, { avatars: 'address' });
  const older = await open(guest, {});
  try {
    await until(() => sockets.sockets.adapter.rooms.get(`space:${room}`)?.size === 3);
    let hashed = 0;
    const original = crypto.createHash;
    mock.method(crypto, 'createHash', (...args: Parameters<typeof original>) => {
      const hash = original(...args);
      const update = hash.update.bind(hash) as any;
      hash.update = ((value: unknown, ...rest: unknown[]) => { if (value === stored[author]) hashed += 1; return update(value, ...rest); }) as any;
      return hash;
    });
    syncBuiltinESMExports();
    // Without run details it is one broadcast; with them each page is sent its own copy.
    for (const metadata of [{}, { is_agent_reply: true, tool_calls: [{ id: 't', name: 'look', input: { q: 1 } }] }]) {
      asked.got.length = alsoAsked.got.length = older.got.length = hashed = 0;
      const id = randomUUID();
      await client.query(`INSERT INTO messages (id, org_id, space_id, user_id, content, metadata) VALUES ($1, $2, $3, $4, 'live', $5)`, [id, org, room, author, metadata]);
      await emitCurrentMessageToSpaceViewers(sockets, room, 'message:new', { id, user_avatar: stored[author] });
      await until(() => asked.got.length > 0 && alsoAsked.got.length > 0 && older.got.length > 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(hashed, 1, 'one message, one address, however many pages');
      assert.deepEqual(asked.got.map((m) => [m.id, m.user_avatar]), [[id, addressOf(author)]]);
      assert.deepEqual(alsoAsked.got.map((m) => [m.id, m.user_avatar]), [[id, addressOf(author)]]);
      assert.deepEqual(older.got.map((m) => [m.id, m.user_avatar]), [[id, stored[author]]]);
    }
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    asked.page.close(); alsoAsked.page.close(); older.page.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  }
});

test('the answer to a post carries the address; a changed photo has a new one at once and a removed one none', { skip }, async () => {
  const post = async (accept?: string) => (await get(`/api/messages/${room}`, author, accept, { method: 'POST', body: JSON.stringify({ content: 'mine' }) })).json() as any;
  assert.equal((await post(ACCEPT)).user_avatar, addressOf(author));
  assert.equal((await post()).user_avatar, stored[author]);
  const shown = async () => ((await (await get(`/api/members/${author}`, viewer, ACCEPT)).json()) as any).avatar_url;
  const next = photo('next');
  await get('/api/auth/me', author, undefined, { method: 'PATCH', body: JSON.stringify({ avatar_url: next }) });
  assert.equal(await shown(), addressOf(author, next));
  assert.equal((await get(addressOf(author), viewer)).status, 404);
  assert.equal((await get(addressOf(author, next), viewer)).status, 200);
  await get('/api/auth/me', author, undefined, { method: 'PATCH', body: JSON.stringify({ avatar_url: null }) });
  assert.equal(await shown(), null);
});

test('the signed-in person: the address when asked for, the stored photo otherwise, and saving the address keeps the photo', { skip }, async () => {
  const me = async (accept?: string) => {
    const response = await get('/api/auth/me', linked, accept);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Vary') ?? '', /(?:^|, *)accept(?:,|$)/i);
    return (await response.json() as any).user.avatar_url;
  };
  const save = (avatar_url: unknown) => get('/api/auth/me', linked, ACCEPT, { method: 'PATCH', body: JSON.stringify({ name: 'Saved', avatar_url }) });
  const inDatabase = async () => (await client.query('SELECT avatar_url FROM users WHERE id = $1', [linked])).rows[0].avatar_url;
  const before = await inDatabase();
  try {
    // A linked picture has no address of its own.
    assert.equal(await me(ACCEPT), before);
    const own = photo('own');
    assert.equal((await save(own)).status, 200);
    for (const accept of [undefined, '*/*', 'application/json']) assert.equal(await me(accept), own);
    const address = await me(ACCEPT);
    assert.equal(address, addressOf(linked, own));
    const shown = await get(address, linked);
    assert.deepEqual([shown.status, Buffer.from(await shown.arrayBuffer())], [200, Buffer.from(own.slice(own.indexOf(',') + 1), 'base64')]);

    assert.equal((await save(address)).status, 200);
    assert.equal(await inDatabase(), own, 'the photo stays');
    for (const other of [addressOf(author, own), `${address}x`, `/api/avatars/${linked}/`, '/api/avatars/../x']) {
      assert.equal((await save(other)).status, 400, other);
    }
    assert.equal(await inDatabase(), own);
    assert.equal((await save(null)).status, 200);
    assert.equal(await me(ACCEPT), null);
  } finally {
    await client.query('UPDATE users SET avatar_url = $2, name = $3 WHERE id = $1', [linked, before, `P-${linked}`]);
  }
});

test('task detail and activity load photo links once per list and shrink responses', { skip }, async () => {
  const varies = (response: Response) => (response.headers.get('vary') ?? '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean).sort();
  const assertTextEqual = (actual: string, expected: string, message: string) => {
    if (actual !== expected) {
      assert.fail(`${message} (actual ${Buffer.byteLength(actual, 'utf8')}B vs expected ${Buffer.byteLength(expected, 'utf8')}B)`);
    }
  };
  const syntheticPhoto = (index: number) => {
    const bytes = crypto.randomBytes(30_000);
    bytes.writeUInt32BE(index, 0);
    return `data:image/png;base64,${bytes.toString('base64')}`;
  };

  const photoUsers = Array.from({ length: 60 }, () => randomUUID());
  const photoByUser = new Map<string, string>(photoUsers.map((id, index) => [id, syntheticPhoto(index)]));
  assert.equal(new Set(photoByUser.values()).size, 60);
  const addressByUser = new Map<string, string>(photoUsers.map((id) => [id, addressOf(id, photoByUser.get(id)!, org)]));
  const storedByAddress = new Map<string, string>(photoUsers.map((id) => [addressByUser.get(id)!, photoByUser.get(id)!]));
  const expandAddresses = (body: string) => body.replace(/\/api\/avatars\/[A-Za-z0-9_-]+\/[0-9a-f]{64}/g, (match) => {
    const value = storedByAddress.get(match);
    if (value === undefined) assert.fail(`unexpected avatar address: ${match}`);
    return value;
  });

  const creatorId = photoUsers[0]!;
  const assigneeId = photoUsers[1]!;
  const sourceAuthorId = photoUsers[2]!;
  const sourceMsg = randomUUID();
  const detailTask = randomUUID();
  const activity100Task = randomUUID();
  const singleAuthorTask = randomUUID();

  const subtaskSpecs: Array<{ id: string; assignee: string | null; sortOrder: number; number: number }> = [
    creatorId, assigneeId, sourceAuthorId,
    creatorId, assigneeId, sourceAuthorId,
    photoUsers[3]!, photoUsers[4]!,
    viewer, null, linked, drawn,
  ].map((assignee, index) => ({
    id: randomUUID(),
    assignee,
    sortOrder: index + 1,
    number: 1010 + index,
  }));

  const smallActivitySpecs: Array<{ id: string; userId: string | null; createdAt: Date }> = [
    creatorId, assigneeId, creatorId, sourceAuthorId, photoUsers[3]!, viewer, null, linked,
  ].map((userId, index) => ({
    id: randomUUID(),
    userId,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
  }));
  const crossOrgActivityId = randomUUID();

  const largeActivitySpecs: Array<{ id: string; userId: string | null; createdAt: Date }> = Array.from({ length: 100 }, (_, index) => ({
    id: randomUUID(),
    userId: photoUsers[index % photoUsers.length]!,
    createdAt: new Date(Date.UTC(2026, 0, 2, 0, 0, index)),
  }));

  const unassignedId = randomUUID();
  const subtaskIds = [...subtaskSpecs.map((s) => s.id), unassignedId];
  const allFixtureTaskIds = [detailTask, activity100Task, singleAuthorTask];
  const oneAuthor = largeActivitySpecs.map(({ createdAt }) => ({ id: randomUUID(), createdAt, userId: creatorId }));

  try {
    await client.query(
      `INSERT INTO users (id, email, name, email_verified, avatar_url)
       SELECT id, id || '@test.local', 'Photo-' || ord, true, avatar
       FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS u(id, avatar, ord)`,
      [photoUsers, photoUsers.map((id) => photoByUser.get(id)!)],
    );
    await client.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       SELECT gen_random_uuid()::text, $1, id, 'member', true
       FROM unnest($2::text[]) AS u(id)`,
      [org, photoUsers],
    );
    await client.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'source message')`,
      [sourceMsg, org, room, sourceAuthorId],
    );
    await client.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, assignee_id, created_by, source_message_id, sort_order)
       VALUES ($1, $2, $3, 1001, 'Detail task', $4, $5, $6, 1001),
              ($7, $2, $3, 1002, 'Large activity task', NULL, $8, NULL, 1002),
              ($9, $2, $3, 1003, 'One author', NULL, $8, NULL, 1003)`,
      [detailTask, org, project, assigneeId, creatorId, sourceMsg, activity100Task, viewer, singleAuthorTask],
    );
    await client.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, assignee_id, created_by, parent_task_id, sort_order)
       SELECT id, $1, $2, num, 'Subtask ' || num, assignee, $3, $4, sort_ord
       FROM unnest($5::text[], $6::int[], $7::text[], $8::real[]) AS s(id, num, assignee, sort_ord)`,
      [
        org,
        project,
        creatorId,
        detailTask,
        subtaskSpecs.map((s) => s.id),
        subtaskSpecs.map((s) => s.number),
        subtaskSpecs.map((s) => s.assignee),
        subtaskSpecs.map((s) => s.sortOrder),
      ],
    );
    await client.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, parent_task_id)
       VALUES ($1, $2, $3, 1004, 'Unassigned', $4, $5)`,
      [unassignedId, org, project, viewer, activity100Task],
    );
    for (const [taskId, rows] of [
      [detailTask, smallActivitySpecs],
      [activity100Task, largeActivitySpecs],
      [singleAuthorTask, oneAuthor],
    ] as const) {
      await client.query(
        `INSERT INTO task_activity (id, org_id, task_id, user_id, action, created_at)
         SELECT id, $1, $2, user_id, 'status_changed', ts AT TIME ZONE 'UTC'
         FROM unnest($3::text[], $4::text[], $5::timestamptz[]) AS a(id, user_id, ts)`,
        [org, taskId, rows.map((a) => a.id), rows.map((a) => a.userId), rows.map((a) => a.createdAt)],
      );
    }
    await client.query(
      `INSERT INTO task_activity (id, org_id, task_id, user_id, action) VALUES ($1, $2, $3, $4, 'status_changed')`,
      [crossOrgActivityId, otherOrg, detailTask, outsider],
    );

    const detailPath = `/api/tasks/${detailTask}?include=sign_offs,time`;
    const smallActivityPath = `/api/tasks/${detailTask}/activity`;
    const singleAuthorPath = `/api/tasks/${singleAuthorTask}/activity`;
    const largeActivityPath = `/api/tasks/${activity100Task}/activity`;
    const unassignedPath = `/api/tasks/${activity100Task}`;
    const emptyActivityPath = `/api/tasks/${unassignedId}/activity`;
    const cases = [
      { label: 'task detail (?include=sign_offs,time)', path: detailPath },
      { label: 'task activity (small)', path: smallActivityPath },
      { label: 'task activity (100 rows, one author)', path: singleAuthorPath },
      { label: 'task activity (100 rows, 60 authors)', path: largeActivityPath },
      { label: 'task detail (no subtask assignees)', path: unassignedPath },
      { label: 'task activity (empty)', path: emptyActivityPath },
    ] as const;

    // Warm up pool connections and prepared statements before counting SQL statements.
    for (const { label, path } of cases) {
      for (const accept of [ACCEPT, 'application/json'] as const) {
        const response = await get(path, viewer, accept);
        const body = await response.text();
        assert.equal(response.status, 200, `${label} warmup (${accept}): status ${response.status}: ${body.slice(0, 200)}`);
      }
    }

    const measure = async (path: string, accept?: string) => {
      let sqlCount = 0;
      const query = pg.Client.prototype.query;
      const spy = mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
        sqlCount += 1;
        return (query as any).apply(this, args);
      });
      try {
        const response = await get(path, viewer, accept);
        const body = await response.text();
        return { response, body, bytes: Buffer.byteLength(body, 'utf8'), sqlCount };
      } finally {
        spy.mock.restore();
      }
    };

    const parsedOptIn = new Map<string, any>();
    for (const { label, path } of cases) {
      const optIn = await measure(path, ACCEPT);
      const jsonLegacy = await measure(path, 'application/json');
      const absentLegacy = await measure(path, undefined);

      for (const [variant, result] of [['opt-in', optIn], ['application/json', jsonLegacy], ['absent Accept', absentLegacy]] as const) {
        assert.equal(result.response.status, 200, `${label} (${variant}): status ${result.response.status}: ${result.body.slice(0, 200)}`);
        assert.deepEqual(varies(result.response), ['accept', 'origin'], `${label} (${variant}) Vary header`);
      }

      assertTextEqual(jsonLegacy.body, absentLegacy.body, `${label}: application/json and absent Accept must respond identically`);
      assert.ok(!optIn.body.includes('data:image/png;base64,'), `${label}: opt-in response leaked an uploaded photo`);
      assert.ok(!jsonLegacy.body.includes('/api/avatars/'), `${label}: legacy response included a short avatar address`);
      assertTextEqual(expandAddresses(optIn.body), jsonLegacy.body, `${label}: expanding short addresses must reconstruct legacy bytes`);

      const hasPeople = path !== unassignedPath && path !== emptyActivityPath;
      assert.ok(jsonLegacy.sqlCount > 0, `${label}: expected SQL queries`);
      assert.equal(absentLegacy.sqlCount, jsonLegacy.sqlCount, `${label}: legacy query counts`);
      assert.equal(optIn.sqlCount, jsonLegacy.sqlCount + (hasPeople ? 1 : 0), `${label}: one lookup per populated list`);
      if (hasPeople) assert.ok(optIn.bytes < jsonLegacy.bytes, `${label}: expected a smaller response`);
      else assert.equal(optIn.bytes, jsonLegacy.bytes, `${label}: no photos to replace`);

      console.log(`[avatar-address] ${label}: opt-in=${optIn.bytes}B (${optIn.sqlCount} SQL), application/json=${jsonLegacy.bytes}B (${jsonLegacy.sqlCount} SQL), absent=${absentLegacy.bytes}B (${absentLegacy.sqlCount} SQL)`);
      parsedOptIn.set(path, JSON.parse(optIn.body));
    }

    const expectedAvatar = (userId: string | null): string | null => {
      if (userId === null || userId === viewer) return null;
      if (userId === linked) return stored[linked]!;
      if (userId === drawn) return SVG;
      return addressByUser.get(userId) ?? null;
    };

    const detail = parsedOptIn.get(detailPath);
    assert.equal(detail.id, detailTask);
    assert.ok('sign_offs' in detail && detail.sign_offs !== null, 'detail includes sign_offs');
    assert.ok('time' in detail && detail.time !== null, 'detail includes time');
    assert.equal(detail.creator_avatar, addressByUser.get(creatorId));
    assert.equal(detail.creator?.avatar_url, addressByUser.get(creatorId));
    assert.equal(detail.assignee_avatar, addressByUser.get(assigneeId));
    assert.equal(detail.assignee?.avatar_url, addressByUser.get(assigneeId));
    assert.equal(detail.source_message?.id, sourceMsg);
    assert.equal(detail.source_message?.author_avatar, addressByUser.get(sourceAuthorId));
    assert.deepEqual(detail.subtasks.map((s: any) => s.id), subtaskSpecs.map((s) => s.id), 'subtask order');
    for (const [index, spec] of subtaskSpecs.entries()) {
      const row = detail.subtasks[index];
      assert.equal(row.assignee_id, spec.assignee, `subtask ${index} assignee_id`);
      assert.equal(row.assignee_avatar, expectedAvatar(spec.assignee), `subtask ${index} assignee_avatar`);
      if (spec.assignee === null) assert.equal(row.assignee_name, null, `subtask ${index} null assignee_name`);
    }

    assert.deepEqual(parsedOptIn.get(emptyActivityPath), []);
    const nullDetail = parsedOptIn.get(unassignedPath);
    assert.deepEqual(nullDetail.subtasks.map((s: any) => s.id), [unassignedId]);
    assert.equal(nullDetail.subtasks[0].assignee_avatar, null);
    assert.equal(nullDetail.creator_avatar, null);
    assert.equal(nullDetail.creator?.avatar_url, null);
    assert.equal(nullDetail.assignee_avatar, null);
    assert.equal(nullDetail.assignee, null);
    assert.equal(nullDetail.source_message, null);

    const smallActivity = parsedOptIn.get(smallActivityPath) as any[];
    const expectedSmall = [...smallActivitySpecs].reverse();
    assert.equal(smallActivity.length, expectedSmall.length, 'small activity excludes cross-org row');
    assert.deepEqual(smallActivity.map((r) => r.id), expectedSmall.map((r) => r.id), 'small activity order');
    for (const [index, spec] of expectedSmall.entries()) {
      const row = smallActivity[index];
      assert.equal(row.user_id, spec.userId, `small activity ${index} user_id`);
      assert.equal(row.user_avatar, expectedAvatar(spec.userId), `small activity ${index} user_avatar`);
      if (spec.userId === null) assert.equal(row.user_name, null, `small activity ${index} null user_name`);
    }

    const repeated = parsedOptIn.get(singleAuthorPath) as any[];
    assert.deepEqual(repeated.map((row) => row.id), oneAuthor.map((row) => row.id).reverse());
    for (const row of repeated) assert.equal(row.user_avatar, addressByUser.get(creatorId));

    const largeActivity = parsedOptIn.get(largeActivityPath) as any[];
    const expectedLarge = [...largeActivitySpecs].reverse();
    assert.equal(largeActivity.length, 100, 'large activity row count');
    assert.deepEqual(largeActivity.map((r) => r.id), expectedLarge.map((r) => r.id), 'large activity order');
    const seenPhotoLinks = new Set<string>();
    for (const [index, spec] of expectedLarge.entries()) {
      const row = largeActivity[index];
      assert.equal(row.user_id, spec.userId, `large activity ${index} user_id`);
      assert.equal(row.user_avatar, expectedAvatar(spec.userId), `large activity ${index} user_avatar`);
      if (spec.userId && addressByUser.has(spec.userId)) seenPhotoLinks.add(row.user_avatar);
    }
    assert.equal(seenPhotoLinks.size, 60, 'all 60 distinct photo addresses present in 100-row activity');

    for (const userId of [creatorId, assigneeId, sourceAuthorId, photoUsers[59]!]) {
      const link = addressByUser.get(userId)!;
      const fetched = await get(link, viewer);
      assert.equal(fetched.status, 200, `avatar link status for ${userId}`);
      assert.equal(fetched.headers.get('content-type'), 'image/png');
      const actualBytes = Buffer.from(await fetched.arrayBuffer());
      const expectedBytes = Buffer.from(photoByUser.get(userId)!.split(',')[1]!, 'base64');
      assert.ok(actualBytes.equals(expectedBytes), `avatar bytes mismatch for ${userId}`);
    }
  } finally {
    await client.query('DELETE FROM task_activity WHERE task_id = ANY($1)', [allFixtureTaskIds]);
    await client.query('DELETE FROM tasks WHERE id = ANY($1)', [subtaskIds]);
    await client.query('DELETE FROM tasks WHERE id = ANY($1)', [allFixtureTaskIds]);
    await client.query('DELETE FROM messages WHERE id = $1', [sourceMsg]);
    await client.query('DELETE FROM org_members WHERE user_id = ANY($1)', [photoUsers]);
    await client.query('DELETE FROM users WHERE id = ANY($1)', [photoUsers]);
  }
});
