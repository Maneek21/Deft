/**
 * A chat message posted by a person's own app (`message_post`, `send_message`)
 * reaches the others exactly as one the same person types: the live message,
 * the unread signal, link previews, thread counts and every notice. Real
 * sockets and database; each case posts once on the web route and once through
 * the tools and compares what everybody was told.
 *
 * Made-up people only.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import test, { after, before, mock } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import * as linkPreview from '../src/lib/link-preview.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

mock.module(new URL('../src/lib/link-preview.ts', import.meta.url).href, { namedExports: {
  ...linkPreview,
  fetchLinkPreview: async (url: string) => ({ url, title: 'Example page' }),
} });
const { closeDb, db } = await import('../src/lib/db.js');
const { setupSocket } = await import('../src/socket.js');
const { messageRoutes } = await import('../src/routes/messages.js');
const { humanMessagePost, humanSendMessage } = await import('../src/lib/mcp-tools/human.js');
const { deliverNativeMention, handleNativeMentionPublication } = await import('../src/lib/native-mentions.js');
const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

const url = safeTestDatabaseUrl();
const unavailable = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const org = randomUUID();
const people: string[] = [];
let client: pg.Client;
let io: ReturnType<typeof setupSocket>;
let port = 0;
const q = (text: string, values: unknown[] = []) => client.query(text, values);
const nativeSetting = process.env.DEFT_NATIVE_MENTIONS_ENABLED;

type Event = { event: string; data: any };
type Page = { socket: any; events: Event[]; name: string };
const pages: Page[] = [];

async function person(name: string, { role = 'member', keywords = [] as string[] } = {}) {
  const id = randomUUID(); people.push(id);
  await q(`INSERT INTO users(id,email,name,kind,is_agent,notification_preferences) VALUES($1,$2,$3,'human',false,$4)`,
    [id, `${id}@example.test`, name, { keywords }]);
  await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)', [randomUUID(), org, id, role]);
  return id;
}
async function room(members: string[], type = 'private', archived = false) {
  const id = randomUUID();
  await q('INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,$3,$4,$5,$6)', [id, org, 'yard', type, ana, archived]);
  for (const user of members) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, user]);
  return id;
}
/** One open page of a person; `joined` rooms are open on it. */
async function open(user: string, name: string, joined: string[] = []) {
  const socket = connectSocket(`http://127.0.0.1:${port}`, { auth: { token: user }, transports: ['websocket'], reconnection: false });
  const page: Page = { socket, events: [], name };
  pages.push(page);
  socket.onAny((event: string, data: unknown) => page.events.push({ event, data }));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no presence:init')), 5_000);
    socket.once('presence:init', () => { clearTimeout(timer); resolve(); });
  });
  for (const id of joined) await new Promise((resolve) => socket.emit('space:join', id, resolve));
  return page;
}
/** The queued notices are sent, and everything has reached the open pages. */
const settle = async () => {
  await settleMessageAlerts(org);
  await new Promise((resolve) => setTimeout(resolve, 250));
};

const ctx = (user = ana, role = 'member') => ({
  org_id: org, user_id: user, role, principal_kind: 'human', token_id: 'announce-test',
  scopes: ['read:workspace', 'read:messages', 'write:messages'],
}) as Parameters<typeof humanMessagePost>[1];
type Posted = { id: string; space_id: string };
const answer = (result: Awaited<ReturnType<typeof humanMessagePost>>) => {
  assert.ok(!result.isError, result.content[0]?.text);
  return JSON.parse(result.content[0]!.text) as Posted;
};
type Post = { space: string; content: string; parent?: string; user?: string; role?: string };
const ways: Record<string, (post: Post) => Promise<Posted>> = {
  web: async ({ space, content, parent, user = ana, role = 'member' }) => {
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('user', { id: user, org_id: org, email: `${user}@example.test`, sid: 's', role } as never); await next(); });
    app.route('/api/messages', messageRoutes);
    const res = await app.request(`/api/messages/${space}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content, ...(parent ? { parent_id: parent } : {}) }),
    });
    assert.equal(res.status, 201);
    return await res.json() as Posted;
  },
  message_post: async ({ space, content, parent, user, role }) => answer(await humanMessagePost(
    { space_id: space, content, parent_id: parent, idempotency_key: randomUUID() }, ctx(user, role))),
  send_message: async ({ space, content, parent, user, role }) => answer(await humanSendMessage(
    { ...(parent ? { thread_id: parent } : { space_id: space }), content, idempotency_key: randomUUID() }, ctx(user, role))),
};

/** The notices about a message, by person, without what differs from post to post. */
async function notices(id: string) {
  const rows = (await q(`SELECT u.name, n.type, n.title, n.body, n.link, n.metadata FROM notifications n JOIN users u ON u.id = n.user_id
    WHERE n.org_id=$1 AND (n.metadata->>'message_id'=$2 OR n.link LIKE '%' || $2 || '%') ORDER BY u.name, n.title`, [org, id])).rows;
  return rows.map(({ name, type, title, body, link, metadata }) => {
    const { delivery_policy: policy, ...rest } = metadata;
    return { name, type, title, body, link: link.replaceAll(id, 'ID'), metadata: JSON.parse(JSON.stringify(rest).replaceAll(id, 'ID')), reason: policy?.reason };
  });
}
/** What each open page received about a message. */
function heard(id: string) {
  return Object.fromEntries(pages.map((page) => [page.name, page.events.flatMap(({ event, data }): string[] => {
    if (event === 'message:new' && data.id === id) return [`message:new parent=${data.parent_id} by=${data.user_name}/${data.user_kind} files=${data.files?.length} replies=${data.reply_count}`];
    if (event === 'message:unread' && data.message_id === id) return [`message:unread mention=${data.has_mention}`];
    if (event === 'message:link_previews' && data.message_id === id) return [`message:link_previews ${data.previews.length}`];
    if (event === 'notification:new' && JSON.stringify(data).includes(id)) return [`notification:new ${data.type}`];
    return [];
  }).sort()]));
}

let ana = '', ben = '', mia = '', gil = '', kay = '', lee = '', out = '', gone = '', nat = '';
let yard = '';

before(async () => {
  if (unavailable) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Announce', `announce-${org}`]);
  ana = await person('Ana Example');
  ben = await person('Ben Example');
  mia = await person('Mia Example'); // muted the room
  gil = await person('Gil Example', { role: 'guest' });
  kay = await person('Kay Example', { keywords: ['invoice'] });
  lee = await person('Lee Example'); // no page open
  nat = await person('Nat Example');
  out = await person('Out Example'); // not in the room
  gone = await person('Gone Example'); // removed from the room
  yard = await room([ana, ben, mia, gil, kay, lee, nat, gone]);
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [yard, gone]);
  await q('UPDATE space_members SET is_muted=true WHERE space_id=$1 AND user_id=$2', [yard, mia]);
  await q("UPDATE space_members SET notification_level='mentions' WHERE space_id=$1 AND user_id = ANY($2)", [yard, [ben, lee]]);
  const server = createServer();
  io = setupSocket(server, {
    verifyAccess: async (token: string) => ({ id: token, org_id: org, email: `${token}@example.test`, sid: token, exp: Math.floor(Date.now() / 1000) + 600 }) as any,
    requireMembership: async () => ({ role: 'member' }) as any,
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
  await open(ben, 'ben in room', [yard]);
  await open(ben, 'ben at home');
  await open(mia, 'mia at home');
  await open(gil, 'gil in room', [yard]);
  await open(kay, 'kay at home');
  await open(nat, 'nat at home');
  await open(out, 'out', [yard]);
  await open(gone, 'gone', [yard]);
});

after(async () => {
  if (nativeSetting === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = nativeSetting;
  for (const page of pages) page.socket.close();
  if (io) await new Promise<void>((resolve) => io.close(() => resolve()));
  if (client) {
    const quiet = (text: string) => q(text, [org]).catch(() => undefined);
    for (const table of ['job_queue', 'attention_deliveries', 'attention_events', 'attention_items', 'native_mention_deliveries', 'notifications', 'native_reference_states', 'message_observations', 'oauth_audit_events']) await quiet(`DELETE FROM ${table} WHERE org_id=$1`);
    await quiet('UPDATE messages SET parent_id=NULL WHERE org_id=$1');
    await quiet('DELETE FROM messages WHERE org_id=$1');
    await quiet('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)');
    await quiet('DELETE FROM spaces WHERE org_id=$1');
    await quiet('DELETE FROM org_members WHERE org_id=$1');
    await q('DELETE FROM users WHERE id = ANY($1)', [people]).catch(() => undefined);
    await quiet('DELETE FROM orgs WHERE id=$1');
    await client.end();
  }
  await closeDb();
});

const cases: Array<{ name: string; content: () => string; check: (heardBy: ReturnType<typeof heard>, told: Awaited<ReturnType<typeof notices>>) => void }> = [
  {
    name: 'an ordinary room message', content: () => 'The gate is open',
    check: (pagesHeard, told) => {
      assert.equal(pagesHeard['ben in room']!.filter((line) => line.startsWith('message:new')).length, 1);
      assert.deepEqual(pagesHeard['ben at home'], ['message:unread mention=false']);
      assert.deepEqual(pagesHeard['mia at home'], ['message:unread mention=false'], 'a muted member is counted, not notified');
      assert.deepEqual([pagesHeard.out, pagesHeard.gone], [[], []]);
      assert.deepEqual(told.map((row) => row.name), ['Gil Example', 'Kay Example', 'Nat Example']);
    },
  },
  {
    name: '@here', content: () => '@here the gate is open',
    check: (_pages, told) => {
      assert.deepEqual(told.filter((row) => row.type === 'mention').map((row) => row.name), ['Ben Example', 'Gil Example', 'Kay Example', 'Nat Example']);
      assert.ok(!told.some((row) => row.name === 'Lee Example'), 'an offline member who wants mentions only is not told');
    },
  },
  {
    name: 'a keyword', content: () => 'The invoice is ready',
    check: (_pages, told) => assert.deepEqual(told.filter((row) => row.name === 'Kay Example').map((row) => row.title), ['Ana Example said "invoice" in #yard']),
  },
  {
    name: 'a mention', content: () => `<@${ben}|Ben Example> look`,
    check: (pagesHeard, told) => {
      assert.ok(pagesHeard['ben at home']!.includes('message:unread mention=true'));
      assert.deepEqual(told.filter((row) => row.name === 'Ben Example').map((row) => row.title), ['Ana Example mentioned you']);
    },
  },
  {
    name: 'a link', content: () => 'See https://example.test/page',
    check: (pagesHeard) => assert.ok(pagesHeard['ben in room']!.includes('message:link_previews 1')),
  },
];
for (const item of cases) {
  test(`${item.name}: the same as when typed`, { skip: unavailable }, async () => {
    const typed = await ways.web!({ space: yard, content: item.content() });
    await settle();
    // Read before the next post: a room keeps one notice of its plain messages, which names the newest.
    const told = await notices(typed.id);
    item.check(heard(typed.id), told);
    for (const tool of ['message_post', 'send_message']) {
      const posted = await ways[tool]!({ space: yard, content: item.content() });
      await settle();
      assert.deepEqual(heard(posted.id), heard(typed.id), `${tool}: live events`);
      assert.deepEqual(await notices(posted.id), told, `${tool}: notices`);
    }
  });
}

test('a guest\'s @all from an app is plain text, as when typed', { skip: unavailable }, async () => {
  const typed = await ways.web!({ space: yard, content: '@all hello', user: gil, role: 'guest' });
  await settle();
  const before = await notices(typed.id);
  const posted = await ways.message_post!({ space: yard, content: '@all hello', user: gil, role: 'guest' });
  await settle();
  assert.deepEqual(heard(posted.id), heard(typed.id));
  const told = await notices(posted.id);
  assert.deepEqual(told, before);
  assert.ok(told.length > 0 && told.every((row) => row.type === 'message'));
});

test('a thread reply: the reply, the new count and the thread notices, once each', { skip: unavailable }, async () => {
  const results: Record<string, unknown> = {};
  for (const way of ['web', 'message_post', 'send_message']) {
    const { id: root } = await ways.web!({ space: yard, content: 'Root', user: ben });
    await ways.web!({ space: yard, content: 'Earlier reply', parent: root, user: nat });
    const reply = await ways[way]!({ space: yard, content: 'New reply', parent: root });
    await settle();
    const inRoom = pages.find((page) => page.name === 'ben in room')!;
    const updates = inRoom.events.filter(({ event, data }) => event === 'thread:updated' && data.parent_id === root).map(({ data }) => data.reply_count);
    assert.deepEqual(updates, [1, 2], way);
    assert.equal(inRoom.events.filter(({ event, data }) => event === 'message:new' && data.id === reply.id && data.parent_id === root).length, 1, way);
    assert.ok(!pages.some((page) => page.events.some(({ event, data }) => event === 'message:unread' && data.message_id === reply.id)), 'a reply is not an unread room message');
    const told = await notices(reply.id);
    assert.deepEqual(told.map((row) => row.name), ['Ben Example', 'Nat Example'], way);
    results[way] = JSON.parse(JSON.stringify([heard(reply.id), told]).replaceAll(root, 'ROOT'));
  }
  assert.deepEqual(results.message_post, results.web);
  assert.deepEqual(results.send_message, results.web);
});

test('a reply that mentions the author of its thread tells them once', { skip: unavailable }, async () => {
  const { id: root } = await ways.web!({ space: yard, content: 'Root', user: ben });
  const reply = await ways.send_message!({ space: yard, content: `<@${ben}|Ben Example> yes`, parent: root });
  await settle();
  assert.deepEqual((await notices(reply.id)).map((row) => row.title), ['Ana Example mentioned you']);
});

test('someone named by a typed mention gets the one notice of its publication', { skip: unavailable }, async () => {
  for (const way of ['web', 'message_post', 'send_message']) {
    const { id } = await ways[way]!({ space: yard, content: `[[deft:person:${nat}]] look` });
    await settle();
    assert.deepEqual((await notices(id)).filter((row) => row.name === 'Nat Example'), [], `${way}: nothing before the publication`);
    const [job] = (await q("SELECT data FROM job_queue WHERE org_id=$1 AND name='native-mention-publish' AND data->'source'->>'id'=$2", [org, id])).rows;
    await handleNativeMentionPublication(job.data);
    for (const row of (await q("SELECT id FROM native_mention_deliveries WHERE org_id=$1 AND status='pending'", [org])).rows) await deliverNativeMention(org, row.id);
    assert.equal((await notices(id)).filter((row) => row.name === 'Nat Example').length, 1, way);
  }
});

test('send_message to a person: a new room reaches their page, and the next message uses it', { skip: unavailable }, async () => {
  const kim = await person('Kim Example');
  const page = await open(kim, 'kim');
  // One at a time: the room's one notice names the message just told.
  const toldOf = async (id: string) => assert.deepEqual((await notices(id)).map((row) => [row.name, row.title, row.metadata.is_direct_message]), [['Kim Example', 'Ana Example sent you a message', true]]);
  const first = answer(await humanSendMessage({ user_id: kim, content: 'Hello Kim', idempotency_key: randomUUID() }, ctx()));
  await settle();
  await toldOf(first.id);
  // The signal names a room the page does not know, so it reads its rooms and numbers again.
  assert.deepEqual(page.events.filter(({ event }) => event === 'message:unread').map(({ data }) => data.space_id), [first.space_id]);
  assert.ok(!pages.find((other) => other.name === 'out')!.events.some(({ event, data }) => event === 'message:unread' && data.message_id === first.id));
  const second = answer(await humanSendMessage({ user_id: kim, content: 'Me again', idempotency_key: randomUUID() }, ctx()));
  await settle();
  await toldOf(second.id);
  assert.equal(second.space_id, first.space_id);
  const typed = await ways.web!({ space: first.space_id, content: 'Typed' });
  await settle();
  await toldOf(typed.id);
  for (const { id } of [first, second, typed]) {
    assert.deepEqual(heard(id).kim, ['message:unread mention=false', 'notification:new message']);
  }
});

test('a repeated or simultaneous request announces its message once', { skip: unavailable }, async () => {
  const kim = await person('Kit Example');
  const calls: Array<[string, () => Promise<Posted>]> = [
    ['message_post', async () => answer(await humanMessagePost({ space_id: yard, content: 'Once only', idempotency_key: 'announce-post' }, ctx()))],
    ['send_message', async () => answer(await humanSendMessage({ space_id: yard, content: 'Once only', idempotency_key: 'announce-send' }, ctx()))],
    ['send_message without a key', async () => answer(await humanSendMessage({ user_id: kim, content: 'Once only' }, ctx()))],
  ];
  for (const [name, call] of calls) {
    const both = await Promise.all([call(), call()]);
    both.push(await call());
    await settle();
    assert.equal(new Set(both.map(({ id }) => id)).size, 1, name);
    const told = await notices(both[0]!.id);
    assert.ok(told.length > 0, name);
    assert.equal(new Set(told.map((row) => row.name)).size, told.length, `${name}: one notice each`);
    for (const [page, events] of Object.entries(heard(both[0]!.id))) assert.equal(new Set(events).size, events.length, `${name}: ${page}`);
  }
});

test('a failure while announcing leaves the message saved and answered, and logs none of it', { skip: unavailable }, async (t) => {
  const secret = `SECRET-${randomUUID()}`;
  const logged: string[] = [];
  for (const level of ['error', 'warn', 'log'] as const) t.mock.method(console, level, (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  t.mock.method(io, 'to', () => { throw new Error(`refused ${secret}`); });
  const posts = [
    await ways.message_post!({ space: yard, content: `${secret} post` }),
    await ways.send_message!({ space: yard, content: `${secret} send` }),
    answer(await humanSendMessage({ user_id: await person('Kai Example'), content: `${secret} direct`, idempotency_key: randomUUID() }, ctx())),
  ];
  for (const { id } of posts) assert.equal((await q('SELECT 1 FROM messages WHERE id=$1 AND is_deleted=false', [id])).rowCount, 1);
  assert.equal(logged.filter((line) => line.includes('could not be announced')).length, 3);
  assert.ok(!logged.some((line) => line.includes(secret)));
});

test('nobody hears of a message in an archived room', { skip: unavailable }, async () => {
  await settle();
  const shed = await room([ana, ben], 'private', true);
  const before = pages.map((page) => page.events.length);
  const result = await humanMessagePost({ space_id: shed, content: 'Anyone?', idempotency_key: randomUUID() }, ctx());
  await settle();
  assert.deepEqual(pages.map((page) => page.events.length), before);
  assert.equal((await q("SELECT 1 FROM job_queue WHERE org_id=$1 AND name='message-alerts' AND data->>'spaceId'=$2", [org, shed])).rowCount, 0);
  assert.match(JSON.stringify(result), /message_post: this space is archived/);
  assert.equal((await q('SELECT 1 FROM messages WHERE space_id=$1', [shed])).rowCount, 0);
});

test('the notices of a message from an app are queued with it, and sent after the message shows', { skip: unavailable }, async (t) => {
  const order: string[] = [];
  const to = io.to.bind(io);
  t.mock.method(io, 'to', (target: string) => {
    const real = to(target);
    return new Proxy(real, { get: (all, key) => (key === 'emit' ? (event: string, data: unknown) => {
      if (event === 'message:new' || event === 'notification:new') order.push(event);
      return all.emit(event, data as never);
    } : Reflect.get(all, key).bind?.(all) ?? Reflect.get(all, key)) });
  });
  for (const tool of ['message_post', 'send_message']) {
    await settle();
    order.length = 0;
    const { id } = await ways[tool]!({ space: yard, content: 'The gate is shut' });
    const jobs = (await q("SELECT status FROM job_queue WHERE org_id=$1 AND name='message-alerts' AND data->>'messageId'=$2", [org, id])).rows;
    assert.deepEqual(jobs, [{ status: 'pending' }], tool);
    assert.deepEqual(await notices(id), [], `${tool}: answered before anybody is told`);
    await settle();
    assert.ok((await notices(id)).length > 0, tool);
    assert.equal(order[0], 'message:new', tool);
  }
});

test('a message from an app that could not be saved leaves no notice behind, and one whose notices could not be queued is not saved', { skip: unavailable }, async () => {
  const count = async () => (await q("SELECT (SELECT count(*) FROM messages WHERE org_id=$1)::int AS messages, (SELECT count(*) FROM job_queue WHERE org_id=$1 AND name='message-alerts')::int AS jobs", [org])).rows[0];
  const before = await count();
  await q(`CREATE FUNCTION refuse_alerts_${org.replaceAll('-', '')}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.name = 'message-alerts' AND NEW.org_id = '${org}' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
  await q(`CREATE TRIGGER refuse_alerts BEFORE INSERT ON job_queue FOR EACH ROW EXECUTE FUNCTION refuse_alerts_${org.replaceAll('-', '')}()`);
  try {
    const result = await humanMessagePost({ space_id: yard, content: 'Lost?', idempotency_key: randomUUID() }, ctx()).catch(() => ({ isError: true }));
    assert.equal(result.isError, true);
  } finally {
    await q('DROP TRIGGER refuse_alerts ON job_queue');
    await q(`DROP FUNCTION refuse_alerts_${org.replaceAll('-', '')}()`);
  }
  assert.deepEqual(await count(), before);
});

test('notices taken up while the message of an app is still being shown wait for it', { skip: unavailable }, async (t) => {
  await settle();
  const order: string[] = [];
  const to = io.to.bind(io);
  t.mock.method(io, 'to', (target: string) => {
    const real = to(target);
    const note = (event: string) => { if (event === 'message:new' || event === 'notification:new') order.push(event); };
    return new Proxy(real, { get: (all, key) => (key === 'emit'
      ? (event: string, data: unknown) => { note(event); return all.emit(event, data as never); }
      : typeof Reflect.get(all, key) === 'function' ? Reflect.get(all, key).bind(all) : Reflect.get(all, key)) });
  });
  // The room is looked at once more before the message shows: that takes a while here.
  const select = db.select.bind(db) as (...args: unknown[]) => unknown;
  let slow = 0;
  t.mock.method(db, 'select', (...args: unknown[]) => {
    if (Object.keys((args[0] as object) ?? {}).join() !== 'is_archived') return select(...args);
    slow += 1;
    return { from: () => ({ where: () => ({ limit: async () => { await new Promise((resolve) => setTimeout(resolve, 1_500)); return [{ is_archived: false }]; } }) }) };
  });
  const posting = ways.message_post!({ space: yard, content: 'The gate is open again' });
  // Taken up as soon as they are queued, before the message shows.
  const giveUp = Date.now() + 5_000;
  let handled = 0;
  while (handled === 0 && Date.now() < giveUp) handled = await settleMessageAlerts(org);
  const { id } = await posting;
  assert.equal(slow, 1);
  assert.ok((await notices(id)).length > 0);
  assert.equal(order[0], 'message:new');
});
