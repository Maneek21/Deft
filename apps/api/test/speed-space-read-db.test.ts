/**
 * POST /api/spaces/:id/read moves the read marker in one statement that also tests the membership, then has the
 * mentions read there seen in the Inbox. The answers and the marker's rules are the ones it had with more.
 *
 * Run: pnpm --filter @deft/api test test/speed-space-read-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { closeDb } from '../src/lib/db.js';
import { spaceRoutes } from '../src/routes/spaces.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().slice(0, 8);
const org = `read-${run}`, otherOrg = `read-other-${run}`, reader = `reader-${run}`, sender = `sender-${run}`;
const room = `room-${run}`, empty = `empty-${run}`, notMine = `not-mine-${run}`, elsewhere = `elsewhere-${run}`;
const at = (micros: string) => `2026-05-01 09:00:00.${micros}`;
const besides = `besides-${run}`, removed = `m6-${run}`, besideMessage = `m7-${run}`;
const earlier = `m1-${run}`, middle = `m2-${run}`, newest = `m3-${run}`, reply = `m4-${run}`, foreign = `m5-${run}`;
let client: pg.Client;

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user' as never, { id: reader, org_id: org, role: 'member', email: `${reader}@example.test` } as never);
  await next();
});
app.route('/api/spaces', spaceRoutes);

const statements: string[] = [];
/** Runs once, after the app's next statement that updates the person's row and before the app has its answer. */
let afterUpdate: (() => Promise<unknown>) | undefined;
const realQuery = pg.Pool.prototype.query as (...args: any[]) => any;
pg.Pool.prototype.query = function (this: pg.Pool, ...args: any[]) {
  const text: string = args[0]?.text ?? args[0];
  statements.push(text);
  const answer = realQuery.apply(this, args);
  if (!afterUpdate || !text.startsWith('update "space_members"')) return answer;
  const then = afterUpdate;
  afterUpdate = undefined;
  return answer.then(async (result: unknown) => { await then(); return result; });
} as typeof pg.Pool.prototype.query;

async function read(space: string, body?: string) {
  statements.length = 0;
  const response = await app.request(`/api/spaces/${space}/read`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body }),
  });
  return { status: response.status, body: await response.json() as any, statements: [...statements] };
}
const marker = async (space: string) => (await client.query(
  'SELECT last_read_at::text AS at, last_read_message_id AS message FROM space_members WHERE space_id=$1 AND user_id=$2', [space, reader])).rows[0];
const setMarker = (space: string, time: string | null, message: string | null = null) => client.query(
  'UPDATE space_members SET last_read_at=$3::timestamp, last_read_message_id=$4 WHERE space_id=$1 AND user_id=$2', [space, reader, time, message]);

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1),($2,$2,$2)', [org, otherOrg]);
  for (const id of [reader, sender]) {
    await client.query("INSERT INTO users(id,email,name) VALUES($1::text,$1::text||'@example.test',$1::text)", [id]);
    for (const at of [org, otherOrg]) await client.query("INSERT INTO org_members(id,org_id,user_id,role) VALUES(gen_random_uuid()::text,$1,$2,'member')", [at, id]);
  }
  for (const [id, of] of [[room, org], [empty, org], [notMine, org], [besides, org], [elsewhere, otherOrg]]) {
    await client.query("INSERT INTO spaces(id,org_id,name,type) VALUES($1::text,$2,$1::text,'public')", [id, of]);
    await client.query('INSERT INTO space_members(id,space_id,user_id) VALUES(gen_random_uuid()::text,$1,$2)', [id, sender]);
    if (id !== notMine) await client.query('INSERT INTO space_members(id,space_id,user_id) VALUES(gen_random_uuid()::text,$1,$2)', [id, reader]);
  }
  const message = (id: string, space: string, time: string, parent: string | null = null) => client.query(
    `INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at) SELECT $1, s.org_id, s.id, $3, 'hello', $4, $5::timestamp FROM spaces s WHERE s.id=$2`,
    [id, space, sender, parent, time]);
  await message(earlier, room, at('123455'));
  await message(middle, room, at('123456'));
  await message(newest, room, at('123457'));
  await message(reply, room, '2026-05-01 10:00:00', earlier);
  await message(foreign, elsewhere, at('5'));
  await message(besideMessage, besides, at('5'));
  await message(removed, room, at('123458'));
  await client.query('UPDATE messages SET is_deleted=true WHERE id=$1', [removed]);
});

after(async () => {
  if (skip) return;
  try {
    const rooms = [[room, empty, notMine, besides, elsewhere]];
    await client.query('DELETE FROM messages WHERE space_id = ANY($1::text[])', rooms);
    await client.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', rooms);
    await client.query('DELETE FROM spaces WHERE id = ANY($1::text[])', rooms);
    await client.query('DELETE FROM org_members WHERE org_id = ANY($1::text[])', [[org, otherOrg]]);
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[reader, sender]]);
    await client.query('DELETE FROM orgs WHERE id = ANY($1::text[])', [[org, otherOrg]]);
  } finally {
    await client.end();
    await closeDb();
  }
});

/** One statement for the read, then the one that looks for mentions. */
function assertTwo(sent: string[]) {
  assert.equal(sent.length, 2, sent.join('\n'));
  assert.match(sent[0]!, /^update "space_members"/);
  assert.match(sent[1]!, /attention_items/);
}

test('reading up to a message moves the marker to its exact time, never back', { skip }, async () => {
  await setMarker(room, null);
  const first = await read(room, JSON.stringify({ through: middle }));
  assert.deepEqual([first.status, first.body], [200, { success: true }]);
  assertTwo(first.statements);
  assert.deepEqual(await marker(room), { at: at('123456'), message: middle });

  // One microsecond earlier: the marker and its message stay.
  assertTwo((await read(room, JSON.stringify({ through: earlier }))).statements);
  assert.deepEqual(await marker(room), { at: at('123456'), message: middle });
  // One later: both move.
  assertTwo((await read(room, JSON.stringify({ through: newest }))).statements);
  assert.deepEqual(await marker(room), { at: at('123457'), message: newest });
  // The same time names the message shown, as before.
  await setMarker(room, at('123456'), 'another');
  await read(room, JSON.stringify({ through: middle }));
  assert.deepEqual(await marker(room), { at: at('123456'), message: middle });
});

test('reading the whole room names its latest top-level message, not a reply or deleted row, and is read as of now', { skip }, async () => {
  for (const body of [undefined, '{}', 'null', 'not json']) {
    await setMarker(room, at('123456'), middle);
    const from = Date.now();
    const answer = await read(room, body);
    assert.deepEqual([answer.status, answer.body], [200, { success: true, read_before: '2026-05-01T09:00:00.123Z' }], String(body));
    assertTwo(answer.statements);
    const { at: time, message } = await marker(room);
    assert.equal(message, newest);
    const moved = Date.parse(`${time.replace(' ', 'T')}Z`);
    assert.ok(moved >= from && moved <= Date.now(), time);
  }
});

test('a room read in the very moment its latest message was written is read up to that message', { skip }, async () => {
  // The message's time has microseconds and the app's clock has not, so the message can seem to be later than the read.
  const { rows: [ahead] } = await client.query(
    "UPDATE messages SET created_at=(now() AT TIME ZONE 'UTC') + interval '5 seconds' WHERE id=$1 RETURNING created_at::text AS at", [besideMessage]);
  try {
    await setMarker(besides, null);
    assert.equal((await read(besides)).status, 200);
    assert.deepEqual(await marker(besides), { at: ahead.at, message: besideMessage });
  } finally {
    await client.query('UPDATE messages SET created_at=$2::timestamp WHERE id=$1', [besideMessage, at('5')]);
  }
});

test('a room without messages keeps the message its marker named', { skip }, async () => {
  await setMarker(empty, null, 'gone');
  assert.equal((await read(empty)).status, 200);
  const { at: time, message } = await marker(empty);
  assert.ok(time);
  assert.equal(message, 'gone');
});

test('someone who is not a member of the room, in this workspace, is refused whatever they send', { skip }, async () => {
  const refused = { error: 'Not a member of this space', code: 'FORBIDDEN' };
  await setMarker(elsewhere, null);
  for (const space of [notMine, elsewhere, 'no-such-room']) {
    for (const body of [undefined, JSON.stringify({ through: middle }), JSON.stringify({ through: foreign }), JSON.stringify({ through: 7 })]) {
      const answer = await read(space, body);
      assert.deepEqual([answer.status, answer.body], [403, refused], `${space} ${body}`);
      assert.ok(!answer.statements.some((text) => /attention_items/.test(text)));
    }
  }
  assert.deepEqual(await marker(elsewhere), { at: null, message: null });
});

test('a message id that is none, or not one of the room\'s own top-level messages, moves nothing', { skip }, async () => {
  await setMarker(room, at('123455'), earlier);
  for (const through of [7, null, {}, ['x']]) {
    const answer = await read(room, JSON.stringify({ through }));
    assert.deepEqual([answer.status, answer.body], [400, { error: 'through must be a message id', code: 'VALIDATION_ERROR' }]);
  }
  for (const through of ['no-such-message', reply, foreign, '']) {
    const answer = await read(room, JSON.stringify({ through }));
    assert.deepEqual([answer.status, answer.body], [404, { error: 'Message not found', code: 'NOT_FOUND' }], through);
  }
  assert.deepEqual(await marker(room), { at: at('123455'), message: earlier });
});

test('a deleted top-level message still says how far the room was read', { skip }, async () => {
  await setMarker(room, at('123455'), earlier);
  const answer = await read(room, JSON.stringify({ through: removed }));
  assert.deepEqual([answer.status, answer.body], [200, { success: true }]);
  assertTwo(answer.statements);
  assert.deepEqual(await marker(room), { at: at('123458'), message: removed });
});

test('a message of another room of the same workspace, joined too, moves neither marker', { skip }, async () => {
  await setMarker(room, at('123455'), earlier);
  await setMarker(besides, null);
  const answer = await read(room, JSON.stringify({ through: besideMessage }));
  assert.deepEqual([answer.status, answer.body], [404, { error: 'Message not found', code: 'NOT_FOUND' }]);
  assert.deepEqual(await marker(room), { at: at('123455'), message: earlier });
  assert.deepEqual(await marker(besides), { at: null, message: null });
});

test('someone added to the room while they read it has their marker moved', { skip }, async () => {
  const leave = () => client.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, reader]);
  const join = () => client.query('INSERT INTO space_members(id,space_id,user_id) VALUES(gen_random_uuid()::text,$1,$2)', [room, reader]);
  try {
    await leave();
    afterUpdate = join;
    const answer = await read(room, JSON.stringify({ through: middle }));
    assert.deepEqual([answer.status, answer.body], [200, { success: true }]);
    assert.deepEqual(await marker(room), { at: at('123456'), message: middle });
    // The update, the membership, the update again, then the mentions.
    assert.equal(answer.statements.length, 4, answer.statements.join('\n'));

    // Once more only: a message that is not there stays not found.
    await leave();
    afterUpdate = join;
    const none = await read(room, JSON.stringify({ through: 'no-such-message' }));
    assert.deepEqual([none.status, none.body], [404, { error: 'Message not found', code: 'NOT_FOUND' }]);
    assert.equal(none.statements.length, 3, none.statements.join('\n'));
    assert.deepEqual(await marker(room), { at: null, message: null });
  } finally {
    afterUpdate = undefined;
    await leave();
    await join();
  }
});

test('two reads at once leave the later message', { skip }, async () => {
  for (let round = 0; round < 10; round += 1) {
    await setMarker(room, null);
    await Promise.all([newest, earlier, middle].map((through) => read(room, JSON.stringify({ through }))));
    assert.deepEqual(await marker(room), { at: at('123457'), message: newest });
  }
});
