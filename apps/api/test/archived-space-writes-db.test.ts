import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import {
  clips, jobQueue, messages, nativeCreateRequests, orgMembers, orgs,
  pinnedMessages, scheduledMessages, spaceMembers, spaces, users,
} from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { clipFiles } from '../src/lib/uploaded-media.js';
import { clipRoutes } from '../src/routes/clips.js';
import { messageRoutes } from '../src/routes/messages.js';
import { pinRoutes } from '../src/routes/pins.js';
import { scheduledRoutes } from '../src/routes/scheduled.js';

const ARCHIVED_BODY = { error: 'This space is archived', code: 'SPACE_ARCHIVED' };
const FORWARD_FORBIDDEN = { error: 'No access to target space', code: 'FORBIDDEN' };
const MEMBER_FORBIDDEN = { error: 'Not a member of this space', code: 'FORBIDDEN' };

const orgId = randomUUID();
const otherOrgId = randomUUID();
const people = {
  owner: randomUUID(),
  member: randomUUID(),
  guest: randomUUID(),
  outsider: randomUUID(),
  both: randomUUID(),
  otherOwner: randomUUID(),
};
const roles: Record<string, 'owner' | 'member' | 'guest'> = {
  [people.owner]: 'owner',
  [people.member]: 'member',
  [people.guest]: 'guest',
  [people.outsider]: 'member',
  [people.both]: 'member',
  [people.otherOwner]: 'owner',
};

const rooms = {
  source: randomUUID(),
  archived: randomUUID(),
  live: randomUUID(),
  idem: randomUUID(),
  race: randomUUID(),
  otherLive: randomUUID(),
  otherArchived: randomUUID(),
};

let sourceMsgId = '';
let archivedMsgId = '';
let liveMsgId = '';
let raceMsgId = '';
let otherLiveMsgId = '';
let otherArchivedMsgId = '';
let hand: pg.Client;
const createdClipKeys = new Set<string>();

function makeApp(actor: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', {
      id: actor,
      org_id: orgId,
      email: `${actor}@test.local`,
      role: roles[actor],
      sid: `arch-writes-${actor}`,
    } as never);
    await next();
  });
  app.route('/api/messages', messageRoutes);
  app.route('/api/scheduled-messages', scheduledRoutes);
  app.route('/api/spaces', pinRoutes);
  app.route('/api/clips', clipRoutes);
  return app;
}

async function postJson(
  actor: string,
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const response = await makeApp(actor).request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function postClip(actor: string, spaceId: string, fields: Record<string, string> = {}) {
  const form = new FormData();
  form.append('file', new File([Buffer.from('voice clip bytes')], 'clip.webm', { type: 'audio/webm' }));
  for (const [name, value] of Object.entries({
    context_type: 'space', context_id: spaceId, space_id: spaceId, duration: '3', ...fields,
  })) form.append(name, value);
  const response = await makeApp(actor).request('/api/clips', { method: 'POST', body: form });
  const body = await response.json() as Record<string, unknown>;
  if (response.status === 201 && typeof body.id === 'string') {
    const [row] = await db.select({ file_key: clips.file_key }).from(clips).where(eq(clips.id, body.id)).limit(1);
    if (row?.file_key) createdClipKeys.add(row.file_key);
  }
  return { status: response.status, body };
}

async function unpin(actor: string, spaceId: string, messageId: string) {
  const response = await makeApp(actor).request(`/api/spaces/${spaceId}/pins/${messageId}`, { method: 'DELETE' });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

const futureIso = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

async function clipDirEntries(): Promise<string[]> {
  await mkdir(clipFiles.rootDir, { recursive: true });
  return (await readdir(clipFiles.rootDir)).sort();
}

async function snapshot(spaceId: string, pinMessageId?: string) {
  const [msgs, sched, jobs, pins, clipRows, diskFiles] = await Promise.all([
    db.select({ id: messages.id }).from(messages).where(eq(messages.space_id, spaceId)),
    db.select({ id: scheduledMessages.id }).from(scheduledMessages).where(eq(scheduledMessages.org_id, orgId)),
    db.select({ id: jobQueue.id }).from(jobQueue).where(eq(jobQueue.org_id, orgId)),
    db.select({ id: pinnedMessages.id }).from(pinnedMessages).where(eq(pinnedMessages.space_id, spaceId)),
    db.select({ id: clips.id }).from(clips).where(eq(clips.org_id, orgId)),
    clipDirEntries(),
  ]);
  const [pinTarget] = pinMessageId
    ? await db.select({ is_pinned: messages.is_pinned }).from(messages).where(eq(messages.id, pinMessageId)).limit(1)
    : [];
  return {
    messages: msgs.length,
    scheduled: sched.length,
    jobs: jobs.length,
    pins: pins.length,
    clips: clipRows.length,
    isPinned: pinTarget?.is_pinned ?? false,
    diskFiles,
  };
}

before(async () => {
  await db.insert(orgs).values([
    { id: orgId, name: 'Archived writes', slug: `arch-w-${orgId}` },
    { id: otherOrgId, name: 'Other workspace', slug: `arch-o-${otherOrgId}` },
  ]);
  await db.insert(users).values(Object.entries(people).map(([name, id]) => ({
    id, name, email: `${id}@test.local`, kind: 'human', is_agent: false, email_verified: true,
  })));
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: people.owner, role: 'owner' },
    { org_id: orgId, user_id: people.member, role: 'member' },
    { org_id: orgId, user_id: people.guest, role: 'guest' },
    { org_id: orgId, user_id: people.outsider, role: 'member' },
    { org_id: orgId, user_id: people.both, role: 'member' },
    { org_id: otherOrgId, user_id: people.both, role: 'member' },
    { org_id: otherOrgId, user_id: people.otherOwner, role: 'owner' },
  ]);
  await db.insert(spaces).values([
    { id: rooms.source, org_id: orgId, name: 'source-room', type: 'private', created_by: people.owner },
    { id: rooms.archived, org_id: orgId, name: 'archived-room', type: 'private', created_by: people.owner, is_archived: true },
    { id: rooms.live, org_id: orgId, name: 'live-room', type: 'private', created_by: people.owner },
    { id: rooms.idem, org_id: orgId, name: 'idem-room', type: 'private', created_by: people.owner },
    { id: rooms.race, org_id: orgId, name: 'race-room', type: 'private', created_by: people.owner },
    { id: rooms.otherLive, org_id: otherOrgId, name: 'other-live', type: 'private', created_by: people.otherOwner },
    { id: rooms.otherArchived, org_id: otherOrgId, name: 'other-arch', type: 'private', created_by: people.otherOwner, is_archived: true },
  ]);
  await db.insert(spaceMembers).values([
    ...[people.owner, people.member, people.guest, people.outsider, people.both].map((user_id) => ({ space_id: rooms.source, user_id })),
    ...[people.owner, people.member, people.guest].map((user_id) => ({ space_id: rooms.archived, user_id })),
    ...[people.owner, people.member, people.guest].map((user_id) => ({ space_id: rooms.live, user_id })),
    ...[people.owner, people.member].map((user_id) => ({ space_id: rooms.idem, user_id })),
    ...[people.owner, people.member].map((user_id) => ({ space_id: rooms.race, user_id })),
    ...[people.otherOwner, people.both].flatMap((user_id) => [
      { space_id: rooms.otherLive, user_id },
      { space_id: rooms.otherArchived, user_id },
    ]),
  ]);

  const insertMsg = async (org: string, space: string, author: string, content: string) =>
    (await db.insert(messages).values({ org_id: org, space_id: space, user_id: author, content }).returning())[0]!.id;

  sourceMsgId = await insertMsg(orgId, rooms.source, people.owner, 'source message');
  archivedMsgId = await insertMsg(orgId, rooms.archived, people.owner, 'archived message');
  liveMsgId = await insertMsg(orgId, rooms.live, people.owner, 'live message');
  raceMsgId = await insertMsg(orgId, rooms.race, people.owner, 'race message');
  otherLiveMsgId = await insertMsg(otherOrgId, rooms.otherLive, people.otherOwner, 'other live');
  otherArchivedMsgId = await insertMsg(otherOrgId, rooms.otherArchived, people.otherOwner, 'other archived');

  hand = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await hand.connect();
});

after(async () => {
  await hand?.end();
  const orgIds = [orgId, otherOrgId];
  const spaceIds = Object.values(rooms);
  const userIds = Object.values(people);
  const clipRows = await db.select({ file_key: clips.file_key }).from(clips).where(inArray(clips.org_id, orgIds));
  for (const row of clipRows) createdClipKeys.add(row.file_key);

  await db.delete(jobQueue).where(inArray(jobQueue.org_id, orgIds));
  await db.delete(clips).where(inArray(clips.org_id, orgIds));
  await db.delete(pinnedMessages).where(inArray(pinnedMessages.space_id, spaceIds));
  await db.delete(scheduledMessages).where(inArray(scheduledMessages.org_id, orgIds));
  await db.delete(nativeCreateRequests).where(inArray(nativeCreateRequests.org_id, orgIds));
  await db.delete(messages).where(inArray(messages.org_id, orgIds));
  await db.delete(spaceMembers).where(inArray(spaceMembers.space_id, spaceIds));
  await db.delete(spaces).where(inArray(spaces.id, spaceIds));
  await db.delete(orgMembers).where(inArray(orgMembers.org_id, orgIds));
  await db.delete(users).where(inArray(users.id, userIds));
  await db.delete(orgs).where(inArray(orgs.id, orgIds));
  for (const key of createdClipKeys) await rm(join(clipFiles.rootDir, key), { force: true });
  await closeDb();
});

const archivedCases: Array<[string, (actor: string) => Promise<{ status: number; body: Record<string, unknown> }>]> = [
  ['forward', (actor) => postJson(actor, '/api/messages/forward', { message_id: sourceMsgId, target_space_id: rooms.archived })],
  ['scheduled message', (actor) => postJson(actor, '/api/scheduled-messages', { space_id: rooms.archived, content: 'scheduled into archive', scheduled_for: futureIso() })],
  ['pin', (actor) => postJson(actor, `/api/spaces/${rooms.archived}/pins`, { message_id: archivedMsgId })],
  ['clip', (actor) => postClip(actor, rooms.archived)],
];

for (const [label, actor] of [['a member', people.member], ['a guest in the space', people.guest]] as const) {
  for (const [name, run] of archivedCases) {
    test(`${label} gets 409 SPACE_ARCHIVED for ${name} in an archived space, storing nothing`, async () => {
      const beforeAll = await snapshot(rooms.archived, archivedMsgId);
      const res = await run(actor);
      assert.deepEqual(res, { status: 409, body: ARCHIVED_BODY });
      assert.deepEqual(await snapshot(rooms.archived, archivedMsgId), beforeAll);
    });
  }
}

test('a workspace member outside the space gets the same 403 for archived and live spaces', async () => {
  const beforeArch = await snapshot(rooms.archived, archivedMsgId);
  const beforeLive = await snapshot(rooms.live, liveMsgId);

  const fwdArch = await postJson(people.outsider, '/api/messages/forward', {
    message_id: sourceMsgId, target_space_id: rooms.archived,
  });
  const fwdLive = await postJson(people.outsider, '/api/messages/forward', {
    message_id: sourceMsgId, target_space_id: rooms.live,
  });
  assert.deepEqual(fwdArch, { status: 403, body: FORWARD_FORBIDDEN });
  assert.deepEqual(fwdArch, fwdLive);

  const schedArch = await postJson(people.outsider, '/api/scheduled-messages', {
    space_id: rooms.archived, content: 'outsider schedule', scheduled_for: futureIso(),
  });
  const schedLive = await postJson(people.outsider, '/api/scheduled-messages', {
    space_id: rooms.live, content: 'outsider schedule', scheduled_for: futureIso(),
  });
  assert.deepEqual(schedArch, { status: 403, body: MEMBER_FORBIDDEN });
  assert.deepEqual(schedArch, schedLive);

  const pinArch = await postJson(people.outsider, `/api/spaces/${rooms.archived}/pins`, {
    message_id: archivedMsgId,
  });
  const pinLive = await postJson(people.outsider, `/api/spaces/${rooms.live}/pins`, {
    message_id: liveMsgId,
  });
  assert.deepEqual(pinArch, { status: 403, body: MEMBER_FORBIDDEN });
  assert.deepEqual(pinArch, pinLive);

  const clipArch = await postClip(people.outsider, rooms.archived);
  const clipLive = await postClip(people.outsider, rooms.live);
  assert.deepEqual(clipArch, { status: 403, body: MEMBER_FORBIDDEN });
  assert.deepEqual(clipArch, clipLive);

  assert.deepEqual(await snapshot(rooms.archived, archivedMsgId), beforeArch);
  assert.deepEqual(await snapshot(rooms.live, liveMsgId), beforeLive);
});

test('a space of another workspace answers like one that does not exist, also to somebody with a seat in it', async () => {
  const missing = randomUUID();
  const answers = async (spaceId: string, msgId: string) => [
    await postJson(people.both, '/api/messages/forward', { message_id: sourceMsgId, target_space_id: spaceId }),
    await postJson(people.both, '/api/scheduled-messages', { space_id: spaceId, content: 'cross org', scheduled_for: futureIso() }),
    await postJson(people.both, `/api/spaces/${spaceId}/pins`, { message_id: msgId }),
    await postClip(people.both, spaceId),
    await postClip(people.both, spaceId, { context_type: 'thread', context_id: msgId, parent_id: msgId }),
  ];
  const expected = [FORWARD_FORBIDDEN, MEMBER_FORBIDDEN, MEMBER_FORBIDDEN, MEMBER_FORBIDDEN, MEMBER_FORBIDDEN]
    .map((body) => ({ status: 403, body }));
  assert.deepEqual(await answers(missing, randomUUID()), expected);
  for (const [spaceId, msgId] of [[rooms.otherLive, otherLiveMsgId], [rooms.otherArchived, otherArchivedMsgId]] as const) {
    const beforeState = await snapshot(spaceId, msgId);
    assert.deepEqual(await answers(spaceId, msgId), expected);
    assert.deepEqual(await snapshot(spaceId, msgId), beforeState);
  }
});

test('forwarding from an archived space into a live space succeeds', async () => {
  const res = await postJson(people.member, '/api/messages/forward', {
    message_id: archivedMsgId, target_space_id: rooms.live,
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.space_id, rooms.live);
});

test('all four writes work once an archived space is unarchived', async () => {
  try {
    await db.update(spaces).set({ is_archived: false }).where(eq(spaces.id, rooms.archived));

    const fwd = await postJson(people.member, '/api/messages/forward', {
      message_id: sourceMsgId, target_space_id: rooms.archived,
    });
    assert.equal(fwd.status, 201);

    const sched = await postJson(people.member, '/api/scheduled-messages', {
      space_id: rooms.archived, content: 'back online', scheduled_for: futureIso(),
    });
    assert.equal(sched.status, 201);

    const pin = await postJson(people.member, `/api/spaces/${rooms.archived}/pins`, {
      message_id: archivedMsgId,
    });
    assert.equal(pin.status, 201);

    const clip = await postClip(people.member, rooms.archived);
    assert.equal(clip.status, 201);
  } finally {
    await db.delete(pinnedMessages).where(eq(pinnedMessages.space_id, rooms.archived));
    await db.update(messages).set({ is_pinned: false }).where(eq(messages.id, archivedMsgId));
    await db.update(spaces).set({ is_archived: true }).where(eq(spaces.id, rooms.archived));
  }
});

test('repeating a scheduled message with the same Idempotency-Key after archiving returns the original row', async () => {
  const key = `sched-idem-${randomUUID()}`;
  const payload = { space_id: rooms.idem, content: 'send later', scheduled_for: futureIso() };
  try {
    const first = await postJson(people.member, '/api/scheduled-messages', payload, { 'Idempotency-Key': key });
    assert.equal(first.status, 201);

    await db.update(spaces).set({ is_archived: true }).where(eq(spaces.id, rooms.idem));

    const replay = await postJson(people.member, '/api/scheduled-messages', payload, { 'Idempotency-Key': key });
    assert.equal(replay.status, 201);
    assert.equal(replay.body.id, first.body.id);

    const fresh = await postJson(people.member, '/api/scheduled-messages', payload, { 'Idempotency-Key': `fresh-${randomUUID()}` });
    assert.deepEqual(fresh, { status: 409, body: ARCHIVED_BODY });

    const rows = await db.select({ id: scheduledMessages.id }).from(scheduledMessages).where(eq(scheduledMessages.space_id, rooms.idem));
    assert.equal(rows.length, 1);
  } finally {
    await db.update(spaces).set({ is_archived: false }).where(eq(spaces.id, rooms.idem));
  }
});

type Answer = { status: number; body: Record<string, unknown> };

/** The first server process that waits for `holder`. Fails when nobody does within ten seconds. */
async function waiterOn(holder: number, what: string): Promise<number> {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    // Within a transaction the list of processes stays as it was first read.
    await hand.query('SELECT pg_stat_clear_snapshot()');
    const { rows } = await hand.query<{ pid: number }>(
      'SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid)) LIMIT 1',
      [holder],
    );
    if (rows[0]) return rows[0].pid;
    await wait(20);
  }
  throw new Error(`${what} did not wait`);
}

async function handPid(): Promise<number> {
  return (await hand.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
}

/** Runs `run` while `hand` has a transaction open, and sets the race room back afterwards. */
async function whileHandHolds(run: (started: Array<Promise<Answer>>) => Promise<void>) {
  const started: Array<Promise<Answer>> = [];
  await hand.query('BEGIN');
  try {
    await run(started);
  } finally {
    // After a COMMIT of the test this only leaves a warning.
    await hand.query('ROLLBACK').catch(() => undefined);
    await Promise.allSettled(started);
    await db.delete(clips).where(eq(clips.space_id, rooms.race));
    await db.delete(pinnedMessages).where(eq(pinnedMessages.space_id, rooms.race));
    await db.delete(scheduledMessages).where(eq(scheduledMessages.space_id, rooms.race));
    await db.delete(messages).where(and(eq(messages.space_id, rooms.race), eq(messages.user_id, people.member)));
    await db.update(messages).set({ is_pinned: false }).where(eq(messages.id, raceMsgId));
    await db.update(spaces).set({ is_archived: false }).where(eq(spaces.id, rooms.race));
    await db.insert(spaceMembers).values({ space_id: rooms.race, user_id: people.member }).onConflictDoNothing();
  }
}

const raceCases: Array<[name: string, forbidden: typeof MEMBER_FORBIDDEN, run: () => Promise<Answer>]> = [
  ['forward', FORWARD_FORBIDDEN, () => postJson(people.member, '/api/messages/forward', { message_id: sourceMsgId, target_space_id: rooms.race })],
  ['scheduled message', MEMBER_FORBIDDEN, () => postJson(people.member, '/api/scheduled-messages', { space_id: rooms.race, content: 'racing', scheduled_for: futureIso() })],
  ['pin', MEMBER_FORBIDDEN, () => postJson(people.member, `/api/spaces/${rooms.race}/pins`, { message_id: raceMsgId })],
  ['clip', MEMBER_FORBIDDEN, () => postClip(people.member, rooms.race)],
];

const roomChanges: Array<[string, (forbidden: typeof MEMBER_FORBIDDEN) => Answer, () => Promise<unknown>]> = [
  ['the space is archived', () => ({ status: 409, body: ARCHIVED_BODY }),
    () => hand.query('UPDATE spaces SET is_archived = true WHERE id = $1', [rooms.race])],
  ['the person loses the seat', (forbidden) => ({ status: 403, body: forbidden }),
    () => hand.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [rooms.race, people.member])],
];

for (const [change, answer, make] of roomChanges) {
  for (const [name, forbidden, run] of raceCases) {
    test(`${name} waits while ${change}, then is refused and stores nothing`, () => whileHandHolds(async (started) => {
      const beforeState = await snapshot(rooms.race, raceMsgId);
      const me = await handPid();
      await make();
      const pending = run();
      started.push(pending);
      await waiterOn(me, name);
      await hand.query('COMMIT');
      assert.deepEqual(await pending, answer(forbidden));
      assert.deepEqual(await snapshot(rooms.race, raceMsgId), beforeState);
    }));
  }

  for (const [name, fields] of [
    ['the thread', () => ({ context_type: 'thread', context_id: raceMsgId })],
    ['the message it answers', () => ({ parent_id: raceMsgId })],
  ] as const) {
    test(`a clip gets the answer for the space when ${change} just before ${name} is looked up`, () => whileHandHolds(async (started) => {
      const beforeState = await snapshot(rooms.race, raceMsgId);
      const me = await handPid();
      // Holds back every look at a message, so the first check of the space is over.
      await hand.query('LOCK TABLE messages IN ACCESS EXCLUSIVE MODE');
      const pending = postClip(people.member, rooms.race, fields());
      started.push(pending);
      await waiterOn(me, 'the clip');
      await make();
      await hand.query('COMMIT');
      assert.deepEqual(await pending, answer(MEMBER_FORBIDDEN));
      assert.deepEqual(await snapshot(rooms.race, raceMsgId), beforeState);
    }));
  }
}

test('forwards into one space at the same moment go in one after the other', () => whileHandHolds(async (started) => {
  const beforeState = await snapshot(rooms.race);
  // Counts the transactions that PostgreSQL ends because they wait for each other.
  let ended = 0;
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const answer = (query as (...all: unknown[]) => unknown).apply(this, args);
    if (answer instanceof Promise) answer.catch((error: { code?: string }) => { if (error.code === '40P01') ended += 1; });
    return answer;
  } as typeof query;
  try {
    await hand.query('SELECT 1 FROM spaces WHERE id = $1 FOR UPDATE', [rooms.race]);
    for (let n = 0; n < 4; n += 1) started.push(postJson(people.member, '/api/messages/forward', { message_id: sourceMsgId, target_space_id: rooms.race }));
    const until = Date.now() + 10_000;
    for (let waiting = 0; waiting < 4; await wait(20)) {
      assert.ok(Date.now() < until, `${waiting} of 4 wait for the space`);
      await hand.query('SELECT pg_stat_clear_snapshot()');
      ({ rows: [{ waiting }] } = await hand.query('SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0') as { rows: [{ waiting: number }] });
    }
    await hand.query('COMMIT');
    assert.deepEqual((await Promise.all(started)).map(({ status }) => status), [201, 201, 201, 201]);
  } finally {
    pg.Client.prototype.query = query;
  }
  assert.equal(ended, 0, 'none waits for one that waits for it');
  assert.equal((await snapshot(rooms.race)).messages, beforeState.messages + 4);
}));

test('a clip in a live space still answers 404 for a thread or message that is not there', async () => {
  assert.deepEqual(await postClip(people.member, rooms.live, { context_type: 'thread', context_id: randomUUID() }),
    { status: 404, body: { error: 'Thread not found', code: 'NOT_FOUND' } });
  assert.deepEqual(await postClip(people.member, rooms.live, { parent_id: randomUUID() }),
    { status: 404, body: { error: 'Parent message not found', code: 'NOT_FOUND' } });
});

test('a pin leaves the space free while another change of the same message is under way', () => whileHandHolds(async (started) => {
  const me = await handPid();
  // What every update of a message takes: the message, then its space (trigger on messages).
  await hand.query('SELECT 1 FROM messages WHERE id = $1 FOR NO KEY UPDATE', [raceMsgId]);
  const pending = postJson(people.member, `/api/spaces/${rooms.race}/pins`, { message_id: raceMsgId });
  started.push(pending);
  await waiterOn(me, 'the pin');
  await hand.query('SELECT 1 FROM spaces WHERE id = $1 FOR UPDATE NOWAIT', [rooms.race]);
  await hand.query('COMMIT');
  assert.equal((await pending).status, 201);
}));

test('an unpin that comes while the message is being pinned takes that pin away', () => whileHandHolds(async (started) => {
  const me = await handPid();
  await hand.query('SELECT 1 FROM spaces WHERE id = $1 FOR UPDATE', [rooms.race]);
  const pin = postJson(people.member, `/api/spaces/${rooms.race}/pins`, { message_id: raceMsgId });
  started.push(pin);
  const pinning = await waiterOn(me, 'the pin');
  const off = unpin(people.member, rooms.race, raceMsgId);
  started.push(off);
  await waiterOn(pinning, 'the unpin');
  await hand.query('COMMIT');
  assert.equal((await pin).status, 201);
  assert.deepEqual(await off, { status: 200, body: { success: true } });
  const { pins, isPinned } = await snapshot(rooms.race, raceMsgId);
  assert.deepEqual({ pins, isPinned }, { pins: 0, isPinned: false });
}));

test('an unpin waits while the person loses the seat, then is refused and the pin stays', () => whileHandHolds(async (started) => {
  const me = await handPid();
  await db.insert(pinnedMessages).values({ message_id: raceMsgId, space_id: rooms.race, pinned_by: people.owner });
  await db.update(messages).set({ is_pinned: true }).where(eq(messages.id, raceMsgId));
  await hand.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [rooms.race, people.member]);
  const off = unpin(people.member, rooms.race, raceMsgId);
  started.push(off);
  await waiterOn(me, 'the unpin');
  await hand.query('COMMIT');
  assert.deepEqual(await off, { status: 403, body: MEMBER_FORBIDDEN });
  const { pins, isPinned } = await snapshot(rooms.race, raceMsgId);
  assert.deepEqual({ pins, isPinned }, { pins: 1, isPinned: true });
}));

test('a pin in an archived space can still be taken away', async () => {
  await db.insert(pinnedMessages).values({ message_id: archivedMsgId, space_id: rooms.archived, pinned_by: people.owner });
  await db.update(messages).set({ is_pinned: true }).where(eq(messages.id, archivedMsgId));
  assert.deepEqual(await unpin(people.member, rooms.archived, archivedMsgId), { status: 200, body: { success: true } });
  const { pins, isPinned } = await snapshot(rooms.archived, archivedMsgId);
  assert.deepEqual({ pins, isPinned }, { pins: 0, isPinned: false });
});
