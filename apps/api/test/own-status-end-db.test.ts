/**
 * A status with an end time: the person sees it end when others do, and hears when it ends.
 *
 * Run: pnpm --filter @deft/api test test/own-status-end-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { users } from '@deft/db/schema';

const heard: Array<Record<string, unknown>> = [];
const socket = await import('../src/socket.js');
mock.module('../src/socket.js', { namedExports: { ...socket, emitToVisiblePeople: (_org: string, _user: string, event: string, data: Record<string, unknown>) => { heard.push({ event, ...data }); } } });
const { db, closeDb } = await import('../src/lib/db.js');
const { authRoutes } = await import('../src/routes/auth.js');
const { memberRoutes } = await import('../src/routes/members.js');
const { spaceRoutes } = await import('../src/routes/spaces.js');
const { userStatusRoutes } = await import('../src/routes/user-status.js');
const { createWebSession } = await import('../src/lib/web-sessions.js');

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID();
const person = randomUUID();
const colleague = randomUUID();
const room = randomUUID();
let token = '';

const app = new Hono();
app.route('/auth', authRoutes);
for (const path of ['/users/*', '/members', '/members/*', '/spaces/*']) {
  app.use(path, async (context, next) => {
    const actor = context.req.header('x-test-user') ?? person;
    context.set('user', { id: actor, org_id: org, role: 'member' } as never);
    await next();
  });
}
app.route('/users', userStatusRoutes);
app.route('/members', memberRoutes);
app.route('/spaces', spaceRoutes);

const own = async (method = 'GET', body?: unknown) => {
  const response = await app.request('/auth/me', { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  assert.equal(response.status, 200);
  const { user } = await response.json() as { user: Record<string, string | null> };
  return [user.status_emoji, user.status_text, user.status_expires_at];
};
const store = (end: string | null) => c.query("UPDATE users SET status_emoji='🍜', status_text='Lunch', status_expires_at=$2::timestamp WHERE id=$1", [person, end]);
const storedStatus = async (userId = person) => {
  const [row] = await db
    .select({
      status_emoji: users.status_emoji,
      status_text: users.status_text,
      status_expires_at: users.status_expires_at,
    })
    .from(users)
    .where(eq(users.id, userId));
  assert.ok(row, 'user row exists');
  return [row.status_emoji, row.status_text, row.status_expires_at?.toISOString() ?? null];
};
const memberRowAs = async (actorId: string, targetId = person) => {
  const response = await app.request('/members', { headers: { 'x-test-user': actorId } });
  assert.equal(response.status, 200);
  const rows = await response.json() as Array<Record<string, unknown>>;
  const found = rows.find((row) => row.id === targetId);
  assert.ok(found, 'target member is visible in GET /members');
  return found;
};

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await c.query("INSERT INTO users(id,email,name) VALUES($1,$1||'@status.test','Person'),($2,$2||'@status.test','Colleague')", [person, colleague]);
  await c.query("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true),($4,$2,$5,'member',true)", [randomUUID(), org, person, randomUUID(), colleague]);
  await c.query("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'status','public',$3)", [room, org, person]);
  await c.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3),($4,$2,$5)', [randomUUID(), room, person, randomUUID(), colleague]);
  ({ accessToken: token } = await createWebSession({ id: person, email: `${person}@status.test`, org_id: org }));
});

after(async () => {
  try {
    await c.query('DELETE FROM space_members WHERE space_id=$1', [room]).catch(() => undefined);
    await c.query('DELETE FROM spaces WHERE id=$1', [room]).catch(() => undefined);
    await c.query('DELETE FROM org_members WHERE org_id=$1', [org]).catch(() => undefined);
    await c.query('DELETE FROM web_sessions WHERE user_id IN ($1,$2)', [person, colleague]).catch(() => undefined);
    await c.query('DELETE FROM users WHERE id IN ($1,$2)', [person, colleague]).catch(() => undefined);
    await c.query('DELETE FROM orgs WHERE id=$1', [org]).catch(() => undefined);
  } finally {
    await c.end().catch(() => undefined);
    await closeDb().catch(() => undefined);
  }
});

test('the person\'s own account shows a status until its end, then none', async () => {
  const later = new Date(Date.now() + 60_000).toISOString();
  await store(later.slice(0, -1));
  assert.deepEqual(await own(), ['🍜', 'Lunch', later]);
  await store(null);
  assert.deepEqual(await own(), ['🍜', 'Lunch', null]);
  await store(new Date(Date.now() - 1000).toISOString().slice(0, -1));
  assert.deepEqual(await own(), [null, null, null]);
  assert.deepEqual(await own('PATCH', { title: 'Baker' }), [null, null, null], 'nor in the answer to a save');
});

test('a live change says when the status ends', async () => {
  const end = new Date(Date.now() + 30 * 60_000).toISOString();
  const response = await app.request('/users/status', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ emoji: '👩‍💻', text: 'Coding', expires_at: end }) });
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(heard.at(-1))), { event: 'user:status_changed', user_id: person, status_emoji: '👩‍💻', status_text: 'Coding', status_expires_at: end });
});

test('a person\'s card and the people in a room show no status that has ended', async () => {
  const read = async (path: string) => { const response = await app.request(path); assert.equal(response.status, 200); return response.json() as Promise<any>; };
  const shown = async () => [
    await read(`/members/${person}`),
    (await read(`/spaces/${room}/members`)).find((row: { id: string }) => row.id === person),
  ].map((row) => [row.id, row.status_emoji, row.status_text]);
  await store(new Date(Date.now() + 60_000).toISOString().slice(0, -1));
  assert.deepEqual(await shown(), Array(2).fill([person, '🍜', 'Lunch']));
  await store(new Date(Date.now() - 1000).toISOString().slice(0, -1));
  assert.deepEqual(await shown(), Array(2).fill([person, null, null]));
});

test('timed Do Not Disturb round-trips its expiry and GET /members never writes to the database', async () => {
  // 1. Person sets timed DND via PATCH /users/status -> exact ISO round-trip + socket event.
  const futureIso = new Date(Date.now() + 60 * 60_000).toISOString();
  const setResponse = await app.request('/users/status', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'x-test-user': person },
    body: JSON.stringify({ emoji: '🌙', text: 'Do Not Disturb', expires_at: futureIso }),
  });
  assert.equal(setResponse.status, 200);
  assert.deepEqual(await own(), ['🌙', 'Do Not Disturb', futureIso]);
  assert.deepEqual(await storedStatus(person), ['🌙', 'Do Not Disturb', futureIso]);
  assert.deepEqual(JSON.parse(JSON.stringify(heard.at(-1))), {
    event: 'user:status_changed',
    user_id: person,
    status_emoji: '🌙',
    status_text: 'Do Not Disturb',
    status_expires_at: futureIso,
  });

  // 2. Colleague reading GET /members while DND is active sees it and never clears the DB row.
  const activeMember = await memberRowAs(colleague, person);
  assert.deepEqual(
    [activeMember.status_emoji, activeMember.status_text, activeMember.status_expires_at],
    ['🌙', 'Do Not Disturb', futureIso],
  );
  assert.deepEqual(await storedStatus(person), ['🌙', 'Do Not Disturb', futureIso]);

  // 3. Colleague reading GET /members after status has expired masks it without writing to DB.
  const expiredIso = new Date(Date.now() - 5_000).toISOString();
  await c.query(
    "UPDATE users SET status_emoji='🌙', status_text='Do Not Disturb', status_expires_at=$2::timestamp WHERE id=$1",
    [person, expiredIso.slice(0, -1)],
  );
  const expiredMember = await memberRowAs(colleague, person);
  assert.deepEqual(
    [expiredMember.status_emoji, expiredMember.status_text, expiredMember.status_expires_at],
    [null, null, null],
  );
  assert.deepEqual(
    await storedStatus(person),
    ['🌙', 'Do Not Disturb', expiredIso],
    'GET /members must not mutate users.status_* on read',
  );

  // 4. Overlapping colleague GET /members reads with PATCH /users/status replacement never clear or revert the new expiry.
  const laterIso = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
  const [readDuring1, replaceResponse, readDuring2, readDuring3] = await Promise.all([
    memberRowAs(colleague, person),
    app.request('/users/status', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': person },
      body: JSON.stringify({ emoji: '🌙', text: 'Do Not Disturb', expires_at: laterIso }),
    }),
    memberRowAs(colleague, person),
    memberRowAs(colleague, person),
  ]);
  assert.equal(replaceResponse.status, 200);
  for (const row of [readDuring1, readDuring2, readDuring3]) {
    const tuple = [row.status_emoji, row.status_text, row.status_expires_at];
    assert.ok(
      (tuple[0] === null && tuple[1] === null && tuple[2] === null)
      || (tuple[0] === '🌙' && tuple[1] === 'Do Not Disturb' && tuple[2] === laterIso),
      `overlapping GET /members saw unexpected state: ${JSON.stringify(tuple)}`,
    );
  }
  assert.deepEqual(await storedStatus(person), ['🌙', 'Do Not Disturb', laterIso]);
  assert.deepEqual(JSON.parse(JSON.stringify(heard.at(-1))), {
    event: 'user:status_changed',
    user_id: person,
    status_emoji: '🌙',
    status_text: 'Do Not Disturb',
    status_expires_at: laterIso,
  });
  const replacedMember = await memberRowAs(colleague, person);
  assert.deepEqual(
    [replacedMember.status_emoji, replacedMember.status_text, replacedMember.status_expires_at],
    ['🌙', 'Do Not Disturb', laterIso],
  );
  assert.deepEqual(await storedStatus(person), ['🌙', 'Do Not Disturb', laterIso]);

  // 5. Replacing active timed DND with a later expiry updates DB + GET /members cleanly.
  const evenLaterIso = new Date(Date.now() + 6 * 60 * 60_000).toISOString();
  const extendResponse = await app.request('/users/status', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'x-test-user': person },
    body: JSON.stringify({ emoji: '🌙', text: 'Do Not Disturb', expires_at: evenLaterIso }),
  });
  assert.equal(extendResponse.status, 200);
  assert.deepEqual(await storedStatus(person), ['🌙', 'Do Not Disturb', evenLaterIso]);
  const extendedMember = await memberRowAs(colleague, person);
  assert.deepEqual(
    [extendedMember.status_emoji, extendedMember.status_text, extendedMember.status_expires_at],
    ['🌙', 'Do Not Disturb', evenLaterIso],
  );
});

test('PATCH /users/dnd requires a boolean enabled value before updating status or emitting events', async () => {
  const futureIso = new Date(Date.now() + 30 * 60_000).toISOString();
  await store(futureIso.slice(0, -1));
  const baseline = await storedStatus(person);
  assert.equal(baseline[0], '🍜');
  assert.equal(baseline[1], 'Lunch');
  assert.ok(baseline[2]);

  const invalidBodies: Array<[string, string | undefined]> = [
    ['string false', JSON.stringify({ enabled: 'false' })],
    ['string true', JSON.stringify({ enabled: 'true' })],
    ['number 1', JSON.stringify({ enabled: 1 })],
    ['number 0', JSON.stringify({ enabled: 0 })],
    ['null enabled', JSON.stringify({ enabled: null })],
    ['missing enabled', JSON.stringify({})],
    ['json null', 'null'],
    ['json array', '[]'],
    ['malformed json', '{"enabled":'],
    ['empty body', ''],
  ];

  for (const [label, body] of invalidBodies) {
    const heardBefore = heard.length;
    const response = await app.request('/users/dnd', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': person },
      body,
    });
    assert.equal(response.status, 400, label);
    const json = await response.json() as { error: string; code: string };
    assert.equal(json.code, 'VALIDATION_ERROR', label);
    assert.equal(typeof json.error, 'string', label);
    assert.deepEqual(await storedStatus(person), baseline, `${label}: database unchanged`);
    assert.equal(heard.length, heardBefore, `${label}: no socket event emitted`);
  }

  const heardBeforeOn = heard.length;
  const onRes = await app.request('/users/dnd', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'x-test-user': person },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(onRes.status, 200);
  assert.deepEqual(await onRes.json(), { success: true, dnd: true });
  assert.deepEqual(await storedStatus(person), ['🌙', 'Do Not Disturb', null]);
  assert.equal(heard.length, heardBeforeOn + 1);
  assert.deepEqual(heard.at(-1), {
    event: 'user:status_changed',
    user_id: person,
    status_emoji: '🌙',
    status_text: 'Do Not Disturb',
    dnd: true,
  });

  for (const [label, body] of [['missing while active', '{}'], ['string false while active', '{"enabled":"false"}']] as const) {
    const heardBefore = heard.length;
    const response = await app.request('/users/dnd', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': person },
      body,
    });
    assert.equal(response.status, 400, label);
    assert.deepEqual(await storedStatus(person), ['🌙', 'Do Not Disturb', null], `${label}: DND kept`);
    assert.equal(heard.length, heardBefore, `${label}: no socket event`);
  }

  const heardBeforeOff = heard.length;
  const offRes = await app.request('/users/dnd', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'x-test-user': person },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(offRes.status, 200);
  assert.deepEqual(await offRes.json(), { success: true, dnd: false });
  assert.deepEqual(await storedStatus(person), [null, null, null]);
  assert.equal(heard.length, heardBeforeOff + 1);
  assert.deepEqual(heard.at(-1), {
    event: 'user:status_changed',
    user_id: person,
    status_emoji: null,
    status_text: null,
    dnd: false,
  });
});
