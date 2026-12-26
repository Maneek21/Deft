/**
 * The one late email about unread direct messages and mentions, on a hosted
 * workspace: who gets it, when, what it counts, and how it is switched off.
 *
 * Run: pnpm --filter @deft/api test test/missed-mail-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { userMail } from '@deft/db/account-mail';
import { attentionItems, DEFAULT_NOTIFICATION_PREFERENCES, messages, notifications, orgMembers, projects, spaceMembers, spaces, tasks, threadReads, users } from '@deft/db/schema';
import { syncNotificationToAttention } from '../src/lib/attention.js';
import { db } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { forgetMailPauseForTest, hostedMailDeps, mailRequestId } from '../src/lib/hosted-mail.js';
import { deliverNativeMention, handleNativeMentionPublication } from '../src/lib/native-mentions.js';
import { missedMailLimits, sendMissedMail } from '../src/lib/missed-mail.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { messageRoutes } from '../src/routes/messages.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { accountMailWorld, type Name } from './fixtures/account-mail.js';
import { HOSTED_ENV, SELF_HOSTED_ENV } from './fixtures/telemetry.js';

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
let world: Awaited<ReturnType<typeof accountMailWorld>>;
let room = '';
const dms = {} as Record<Name, string>;

before(async () => {
  world = await accountMailWorld();
  // Where people read: with the sign-in the API asks for.
  for (const [path, routes] of [['/api/spaces', spaceRoutes], ['/api/messages', messageRoutes], ['/api/attention', attentionRoutes], ['/api/tasks', taskRoutes]] as const) {
    world.app.use(`${path}/*`, authMiddleware);
    world.app.route(path, routes);
  }
  room = crypto.randomUUID();
  await db.insert(spaces).values({ id: room, org_id: world.orgId, name: 'planning', type: 'private', created_by: world.id.owner });
  await db.insert(spaceMembers).values((['owner', 'admin', 'member', 'guest', 'removed', 'agent'] as const).map((name) => ({ space_id: room, user_id: world.id[name] })));
  for (const name of ['admin', 'member', 'guest', 'removed', 'agent'] as const) {
    dms[name] = crypto.randomUUID();
    await db.insert(spaces).values({ id: dms[name], org_id: world.orgId, name: 'dm', type: 'dm', created_by: world.id.owner });
    await db.insert(spaceMembers).values([{ space_id: dms[name], user_id: world.id.owner }, { space_id: dms[name], user_id: world.id[name] }]);
  }
});
after(async () => {
  await db.delete(threadReads).where(inArray(threadReads.user_id, Object.values(world.id)));
  await world.close();
});
beforeEach(async () => {
  world.fresh();
  await db.delete(userMail);
  await db.delete(notifications).where(eq(notifications.org_id, world.orgId));
  await db.delete(attentionItems).where(eq(attentionItems.org_id, world.orgId));
  await db.delete(threadReads).where(inArray(threadReads.user_id, Object.values(world.id)));
  await db.delete(messages).where(eq(messages.org_id, world.orgId));
  await db.update(spaceMembers).set({ last_read_at: null, notification_level: 'all' }).where(inArray(spaceMembers.space_id, [room, ...Object.values(dms)]));
  await db.update(users).set({ last_seen_at: null, status_text: null, timezone: 'UTC', notification_preferences: DEFAULT_NOTIFICATION_PREFERENCES })
    .where(inArray(users.id, Object.values(world.id)));
});

async function dm(name: Name, hours: number, extra: Partial<typeof messages.$inferInsert> = {}) {
  const [row] = await db.insert(messages).values({ org_id: world.orgId, space_id: dms[name], user_id: world.id.owner, content: 'A made-up secret', created_at: ago(hours), ...extra }).returning();
  return row!.id;
}
async function mention(name: Name, hours: number, spaceId = room, parentId?: string) {
  const [row] = await db.insert(messages).values({ org_id: world.orgId, space_id: spaceId, user_id: world.id.owner, content: 'Look here', created_at: ago(hours), parent_id: parentId }).returning();
  await db.insert(notifications).values({ org_id: world.orgId, user_id: world.id[name], type: 'mention', title: 'Made-up owner mentioned you', body: 'Look here',
    link: `/chat?space=${spaceId}&message=${row!.id}`, created_at: ago(hours) });
  return row!.id;
}
const used = (name: Name, hours: number) => db.update(userMail).set({ last_used_at: ago(hours) }).where(eq(userMail.user_id, world.id[name]));
const away = async (name: Name, hours = 10) => { await world.confirm(name); await used(name, hours); };
const sent = () => world.service.personMails;
/** Everything the person's record says about time, moved into the past, as if that long had gone by. */
async function later(name: Name, hours: number) {
  const row = (await world.mark(name))!;
  const back = (at: Date | null) => at && new Date(at.getTime() - hours * HOUR);
  await db.update(userMail).set({ last_used_at: back(row.last_used_at), missed_asked_at: back(row.missed_asked_at), missed_tried_at: back(row.missed_tried_at), missed_answered_at: back(row.missed_answered_at) })
    .where(eq(userMail.user_id, world.id[name]));
}

test('one email: exactly the agreed request, numbers and no words', async () => {
  await away('member');
  await dm('member', 9);
  await dm('member', 5);
  await dm('member', 1);
  await mention('member', 6);
  await sendMissedMail();
  await sendMissedMail();
  assert.deepEqual(world.service.problems, []);
  assert.equal(sent().length, 1);
  const mail = sent()[0]!;
  assert.deepEqual(mail, {
    cell_id: HOSTED_ENV.DEFT_CELL_ID, request_id: mailRequestId(mail.token), person_id: world.id.member, kind: 'unread', to: world.address('member'),
    token: mail.token, expires_at: mail.expires_at, unread_count: 3, mention_count: 1,
  });
  assert.doesNotMatch(Buffer.from(mail.token.split('.')[1]!, 'base64url').toString(), /@|secret|planning|Made-up/);
  const left = Date.parse(mail.expires_at) - Date.now();
  assert.ok(left > 29 * 24 * HOUR && left <= 30 * 24 * HOUR);
});

for (const assigned of [true, false]) {
  test(`a comment that names a person from the list and as plain text counts once, ${assigned ? 'with' : 'without'} the task`, async (t) => {
    const native = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
    const projectId = crypto.randomUUID(), taskId = crypto.randomUUID();
    t.after(async () => {
      if (native === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = native;
      await db.execute(sql`DELETE FROM native_reference_states WHERE org_id = ${world.orgId}`);
      await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${world.orgId}`);
      for (const table of ['task_activity', 'task_comments', 'tasks', 'projects']) await db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${world.orgId}`);
    });
    await db.insert(projects).values({ id: projectId, org_id: world.orgId, name: 'Made-up', prefix: 'MUP', lead_id: world.id.owner });
    await db.insert(tasks).values({ id: taskId, org_id: world.orgId, project_id: projectId, number: 1, title: 'Made-up task', created_by: world.id.owner, assignee_id: assigned ? world.id.member : null });
    await away('member');
    const answer = await world.call('POST', `/api/tasks/${taskId}/comments`, { as: await world.session('owner'), body: { content: `[[deft:person:${world.id.member}]] look, @Made-up member` } });
    assert.equal(answer.status, 201);
    const jobs = async (name: string) => (await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${world.orgId} AND name = ${name} RETURNING data`)).rows.map((row) => row.data as any);
    for (const data of await jobs('native-mention-publish')) await handleNativeMentionPublication(data);
    for (const data of await jobs('native-mention-deliver')) await deliverNativeMention(data.orgId, data.deliveryId);
    await db.update(notifications).set({ created_at: ago(5) }).where(eq(notifications.org_id, world.orgId));
    await sendMissedMail();
    assert.deepEqual(sent().map((mail) => [mail.unread_count, mail.mention_count]), [[0, 1]]);
  });
}

test('every person may get it, guests included; an agent, someone removed and an unconfirmed address never', async () => {
  for (const name of ['admin', 'member', 'guest', 'removed', 'agent'] as const) { await away(name); await dm(name, 5); }
  await sendMissedMail();
  assert.deepEqual(sent().map((mail) => mail.person_id).sort(), [world.id.admin, world.id.member, world.id.guest].sort());
  world.fresh();
  await db.update(userMail).set({ missed_asked_at: null, missed_answered_at: null, confirmed_email: `old-${world.s}@test.local` });
  await sendMissedMail();
  assert.equal(sent().length, 0);
});

test('nothing older than four hours, or used since it arrived: no email', async () => {
  await away('member', 10);
  await dm('member', 3.9);
  await sendMissedMail();
  assert.equal(sent().length, 0, 'too new');
  await dm('member', 6);
  await used('member', 5);
  await sendMissedMail();
  assert.equal(sent().length, 0, 'they were here after the old one');
  await used('member', 7);
  await sendMissedMail();
  assert.equal(sent().length, 1);
  assert.equal(sent()[0]!.unread_count, 2);
});

test('without a record of use, the last connection counts', async () => {
  await world.confirm('member');
  await dm('member', 6);
  await db.update(users).set({ last_seen_at: ago(5) }).where(eq(users.id, world.id.member));
  await sendMissedMail();
  assert.equal(sent().length, 0);
  await db.update(users).set({ last_seen_at: ago(7) }).where(eq(users.id, world.id.member));
  await sendMissedMail();
  assert.equal(sent().length, 1);
});

test('then none until they have been back, and never two in 24 hours', async () => {
  await away('member');
  await dm('member', 5);
  await sendMissedMail();
  await dm('member', 4.5);
  await later('member', 48);
  await sendMissedMail();
  assert.equal(sent().length, 1, 'not been back, however long');

  // Back, and away again, within 24 hours of the email.
  await db.update(userMail).set({ missed_asked_at: ago(20), missed_answered_at: ago(20), last_used_at: ago(10) }).where(eq(userMail.user_id, world.id.member));
  await dm('member', 6);
  await sendMissedMail();
  assert.equal(sent().length, 1);
  // An email's id has the second it was asked for in it.
  await new Promise((done) => setTimeout(done, 1_000));
  await db.update(userMail).set({ missed_asked_at: ago(25), missed_answered_at: ago(25) }).where(eq(userMail.user_id, world.id.member));
  await sendMissedMail();
  assert.equal(sent().length, 2);
  assert.notEqual(sent()[1]!.request_id, sent()[0]!.request_id);
});

test('two passes at once ask once', async () => {
  await away('member');
  await dm('member', 5);
  world.service.delayMs = 30;
  await Promise.all([sendMissedMail(), sendMissedMail(), sendMissedMail()]);
  assert.equal(sent().length, 1);
});

test('no answer: asked again later with the same request, also after a restart, and never once they are back', async () => {
  await away('member');
  await dm('member', 5);
  world.service.answers = [500, 'refused connection'];
  await sendMissedMail();
  assert.equal(sent().length, 2);
  forgetMailPauseForTest();
  await sendMissedMail();
  assert.equal(sent().length, 2, 'not at once: another pass may still be asking');
  await later('member', 1 / 6);
  await sendMissedMail();
  assert.equal(sent().length, 3);
  await sendMissedMail();
  assert.equal(sent().length, 3, 'answered: over');
  assert.equal(sent()[1]!.request_id, sent()[0]!.request_id);

  await db.update(userMail).set({ missed_answered_at: null, missed_asked_at: ago(1), last_used_at: ago(0.5) });
  await sendMissedMail();
  assert.equal(sent().length, 3, 'they are back');
});

test('two passes at once take up a retry once, and the next one waits', async () => {
  await away('member');
  await dm('member', 5);
  await db.update(userMail).set({ missed_asked_at: ago(1), missed_answered_at: null });
  world.service.delayMs = 30;
  world.service.always = 'refused connection';
  await Promise.all([sendMissedMail(), sendMissedMail(), sendMissedMail()]);
  assert.equal(sent().length, 2, 'both tries of one pass');
  forgetMailPauseForTest();
  await sendMissedMail();
  assert.equal(sent().length, 2, 'not again within two minutes');
  await db.update(userMail).set({ missed_tried_at: ago(0.05) });
  await sendMissedMail();
  assert.equal(sent().length, 4);
});

test('a retry is the same email to the hosting service', async () => {
  await away('member');
  await dm('member', 5);
  await db.update(userMail).set({ missed_asked_at: ago(1), missed_answered_at: null });
  await sendMissedMail();
  await db.update(userMail).set({ missed_tried_at: ago(0.05), missed_answered_at: null });
  await sendMissedMail();
  assert.equal(sent().length, 2);
  assert.deepEqual(sent()[1], sent()[0]);
});

test('Do Not Disturb and quiet hours hold it back; it goes out after', async () => {
  await away('member');
  await dm('member', 5);
  const who = eq(users.id, world.id.member);
  await db.update(users).set({ status_text: 'Do Not Disturb', status_expires_at: null }).where(who);
  await sendMissedMail();
  const quiet = (start: string, end: string) => ({ ...DEFAULT_NOTIFICATION_PREFERENCES, push: { ...DEFAULT_NOTIFICATION_PREFERENCES.push, quiet_hours: { enabled: true, start, end } } });
  const clock = (at: Date) => at.toISOString().slice(11, 16);
  await db.update(users).set({ status_text: null, notification_preferences: quiet(clock(ago(1)), clock(ago(-1))) }).where(who);
  await sendMissedMail();
  assert.equal(sent().length, 0);
  assert.equal((await world.mark('member'))!.missed_asked_at, null, 'the case stays open');
  await db.update(users).set({ notification_preferences: quiet(clock(ago(3)), clock(ago(1))) }).where(who);
  await sendMissedMail();
  assert.equal(sent().length, 1);
});

test('only what the person can still see and has not read counts', async () => {
  await away('member');
  await dm('member', 9);
  await db.update(messages).set({ is_deleted: true });
  await sendMissedMail();
  assert.equal(sent().length, 0, 'deleted');

  await dm('member', 8, { user_id: world.id.member });
  await dm('member', 8, { metadata: { kind: 'tool_result' } });
  await dm('admin', 8);
  const gone = await mention('member', 8);
  await db.update(messages).set({ is_deleted: true }).where(eq(messages.id, gone));
  await sendMissedMail();
  assert.equal(sent().length, 0, 'their own, what chat does not show, someone else’s and a deleted mention');

  await mention('member', 8);
  await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, world.id.member)));
  try {
    await sendMissedMail();
    assert.equal(sent().length, 0, 'a room they left');
  } finally { await db.insert(spaceMembers).values({ space_id: room, user_id: world.id.member }); }

  await dm('member', 7);
  await db.update(spaceMembers).set({ last_read_at: ago(6) }).where(and(eq(spaceMembers.space_id, dms.member), eq(spaceMembers.user_id, world.id.member)));
  await db.update(notifications).set({ is_read: true }).where(eq(notifications.user_id, world.id.member));
  await sendMissedMail();
  assert.equal(sent().length, 0, 'read');

  await dm('member', 5);
  await db.update(spaceMembers).set({ notification_level: 'nothing' }).where(eq(spaceMembers.space_id, dms.member));
  await sendMissedMail();
  assert.equal(sent().length, 0, 'a muted conversation');
  await db.update(spaceMembers).set({ notification_level: 'all' }).where(eq(spaceMembers.space_id, dms.member));
  await db.update(spaces).set({ is_archived: true }).where(eq(spaces.id, dms.member));
  try { await sendMissedMail(); assert.equal(sent().length, 0, 'archived'); }
  finally { await db.update(spaces).set({ is_archived: false }).where(eq(spaces.id, dms.member)); }

  // A mention in a direct message is one unread message, not two things.
  await mention('member', 5, dms.member);
  await mention('member', 5);
  await sendMissedMail();
  assert.deepEqual([sent()[0]!.unread_count, sent()[0]!.mention_count], [2, 1]);
});

const as = (name: Name, path: string) => world.session(name).then((token) => world.call('POST', path, { as: token, body: {} }));

test('a mention read in its room or its thread is not unread', async () => {
  await away('member');
  const top = await mention('member', 8);
  const reply = await mention('member', 7, room, top);
  await sendMissedMail();
  assert.equal(sent()[0]!.mention_count, 2);

  const again = async () => {
    world.fresh();
    await db.update(userMail).set({ missed_asked_at: null, missed_tried_at: null, missed_answered_at: null });
    await sendMissedMail();
    return sent()[0]?.mention_count ?? 0;
  };
  assert.equal((await as('admin', `/api/spaces/${room}/read`)).status, 200);
  assert.equal(await again(), 2, 'read by somebody else');
  assert.equal((await as('member', `/api/spaces/${room}/read`)).status, 200);
  assert.equal(await again(), 1, 'the room was read, the thread was not');
  assert.equal((await as('member', `/api/messages/${top}/thread-read`)).status, 200);
  assert.equal(await again(), 0);
  assert.ok((await db.select().from(notifications).where(eq(notifications.user_id, world.id.member))).every((notice) => !notice.is_read), 'the notices still say unread');
  await db.update(threadReads).set({ last_read_at: ago(7.5) }).where(eq(threadReads.parent_message_id, top));
  assert.equal(await again(), 1, `a reply after the mark: ${reply}`);
});

test('a mention seen in the Inbox is not unread', async () => {
  await away('member');
  await mention('member', 8);
  await mention('member', 7);
  const notices = await db.select().from(notifications).where(eq(notifications.user_id, world.id.member));
  const items = [];
  for (const notice of notices) items.push(await syncNotificationToAttention(notice, { deliver: false }));
  assert.equal((await as('member', `/api/attention/${items[0]!.id}/seen`)).status, 200);
  await sendMissedMail();
  assert.equal(sent()[0]!.mention_count, 1);
  world.fresh();
  await db.update(userMail).set({ missed_asked_at: null, missed_tried_at: null, missed_answered_at: null });
  assert.equal((await as('member', `/api/attention/${items[1]!.id}/resolve`)).status, 200);
  await sendMissedMail();
  assert.equal(sent().length, 0);
});

test('a pass looks closely only at people with something old enough waiting', async (t) => {
  for (const name of ['owner', 'admin', 'member', 'guest'] as const) await away(name);
  await dm('member', 5);
  await dm('admin', 3);
  const transactions: string[] = [];
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  t.mock.method(pg.Client.prototype, 'query', function counted(this: pg.Client, ...args: unknown[]) {
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string }).text ?? '';
    if (/^begin/i.test(text) || /for update/i.test(text)) transactions.push(text);
    return query.apply(this, args);
  });
  await sendMissedMail();
  assert.deepEqual(sent().map((mail) => mail.person_id), [world.id.member]);
  assert.equal(transactions.length, 2, 'one transaction and one lock, for the one person');
  transactions.length = 0;
  await sendMissedMail();
  assert.equal(transactions.length, 0, 'nothing waits: nothing is locked');
});

test('a pass ends by number and by time, and the next one goes on', async () => {
  const saved = { ...missedMailLimits };
  try {
    for (const name of ['admin', 'member', 'guest'] as const) { await away(name); await dm(name, 5); }
    missedMailLimits.emails = 2;
    await sendMissedMail();
    assert.equal(sent().length, 2);
    await sendMissedMail();
    assert.equal(new Set(sent().map((mail) => mail.person_id)).size, 3);
    world.fresh();
    await db.update(userMail).set({ missed_asked_at: null, missed_tried_at: null, missed_answered_at: null });
    Object.assign(missedMailLimits, { emails: 100, ms: 40 });
    world.service.delayMs = 50;
    hostedMailDeps.triesMs = [2_000];
    await sendMissedMail();
    assert.equal(sent().length, 1, 'no new one once the time is over');
  } finally { Object.assign(missedMailLimits, saved); }
});

test('the end of the job ends the request, and the same email is asked for later', async () => {
  await away('member');
  await dm('member', 5);
  world.service.always = 'hang';
  hostedMailDeps.triesMs = [20_000, 20_000];
  const job = new AbortController();
  setTimeout(() => job.abort(), 300);
  const startedAt = performance.now();
  await sendMissedMail(job.signal);
  assert.ok(performance.now() - startedAt < 5_000, 'it did not wait for the request');
  assert.equal(sent().length, 1, 'no second try');
  const { request_id: id } = sent()[0]!;
  world.service.always = 202;
  await later('member', 1 / 6);
  await sendMissedMail();
  assert.equal(sent().length, 2, 'and no pause: the service was not at fault');
  assert.notEqual(id, undefined);
});

test('messages of another workspace never count', async () => {
  const foreign = crypto.randomUUID();
  await db.insert(spaces).values({ id: foreign, org_id: world.otherOrgId, name: 'dm', type: 'dm', created_by: world.id.stranger });
  await db.insert(spaceMembers).values({ space_id: foreign, user_id: world.id.member });
  await db.insert(messages).values({ org_id: world.otherOrgId, space_id: foreign, user_id: world.id.stranger, content: 'x', created_at: ago(6) });
  await away('member');
  await sendMissedMail();
  assert.equal(sent().length, 0);
  await db.delete(messages).where(eq(messages.space_id, foreign));
});

test('the switch in Profile: each person their own', async () => {
  for (const name of ['owner', 'admin', 'member', 'guest', 'stranger'] as const) {
    const as = await world.session(name);
    const mail = async () => (await world.call('GET', '/api/auth/me', { as })).body.mail.missed_messages;
    assert.equal(await mail(), true, 'on by default');
    assert.deepEqual(await world.call('PATCH', '/api/auth/email/missed', { as, body: { enabled: false } }), { status: 200, body: { missed_messages: false } });
    assert.equal(await mail(), false);
    for (const body of [undefined, {}, { enabled: 'no' }, { enabled: true, user_id: world.id.owner }]) {
      assert.equal((await world.call('PATCH', '/api/auth/email/missed', { as, body })).body.code, 'VALIDATION_ERROR');
    }
  }
  await world.confirm('member', 'admin');
  await used('member', 10); await used('admin', 10);
  await dm('member', 5); await dm('admin', 5);
  await world.call('PATCH', '/api/auth/email/missed', { as: await world.session('admin'), body: { enabled: true } });
  await sendMissedMail();
  assert.deepEqual(sent().map((mail) => mail.person_id), [world.id.admin]);
  for (const as of [undefined, 'dft_an-agent-key']) {
    assert.equal((await world.call('PATCH', '/api/auth/email/missed', { as, body: { enabled: false } })).status, 401);
    assert.equal((await world.call('POST', '/api/auth/email/used', { as })).status, 401);
  }
});

test('the link switches it off without signing in, and can do nothing else', async () => {
  await away('member');
  await dm('member', 5);
  await sendMissedMail();
  const { token } = sent()[0]!;
  const off = (value: string) => world.call('POST', '/api/auth/email/missed-off', { body: { token: value } });
  for (const [path, body] of [['email/confirm', { token }], ['reset-password', { token, password: 'Another-password-2026!' }], ['refresh', { refreshToken: token }]] as const) {
    assert.ok((await world.call('POST', `/api/auth/${path}`, { body })).status >= 400, path);
  }
  assert.equal((await world.call('GET', '/api/auth/me', { as: token })).status, 401);
  assert.equal((await world.mark('member'))!.missed_off_at, null, 'none of that switched it off');

  const claims = jwt.decode(token, { json: true })!;
  for (const forged of [jwt.sign(claims, 'another-secret'), jwt.sign({ ...claims, purpose: 'mail-confirm' }, env.JWT_SECRET), jwt.sign({ ...claims, id: world.id.admin }, env.JWT_SECRET),
    jwt.sign({ ...claims, org_id: world.otherOrgId }, env.JWT_SECRET), jwt.sign({ ...claims, exp: 1000 }, env.JWT_SECRET), await world.session('member')]) {
    assert.deepEqual([(await off(forged)).status, (await off(forged)).body.code], [400, 'LINK_INVALID']);
  }
  assert.deepEqual(await off(token), { status: 200, body: { success: true } });
  assert.deepEqual(await off(token), { status: 200, body: { success: true } }, 'again is fine');
  assert.ok((await world.mark('member'))!.missed_off_at);
  assert.equal((await world.mark('member'))!.confirmed_email, world.address('member'), 'nothing else changed');

  // Whoever holds the old mailbox no longer decides.
  const who = eq(users.id, world.id.member);
  await db.update(users).set({ email: `moved-${world.s}@test.local` }).where(who);
  try { assert.equal((await off(token)).status, 400); } finally { await db.update(users).set({ email: world.address('member') }).where(who); }
  await db.update(orgMembers).set({ is_active: false }).where(eq(orgMembers.user_id, world.id.member));
  try { assert.equal((await off(token)).status, 400); } finally { await db.update(orgMembers).set({ is_active: true }).where(eq(orgMembers.user_id, world.id.member)); }
});

test('using the app is recorded, for the caller alone', async () => {
  const as = await world.session('guest');
  assert.equal((await world.call('POST', '/api/auth/email/used', { as })).status, 200);
  assert.ok(Math.abs((await world.mark('guest'))!.last_used_at!.getTime() - Date.now()) < 60_000);
  assert.equal((await db.select().from(userMail)).length, 1);
});

test('a service that is down or does not know the kind: no crash, and nobody loses their turn to it', async () => {
  for (const name of ['admin', 'member', 'guest'] as const) { await away(name); await dm(name, 5); }
  world.service.always = 404;
  await sendMissedMail();
  assert.equal(sent().length, 1, 'one question is enough');
  assert.ok((await db.select().from(userMail)).every((row) => row.missed_asked_at === null));
  world.fresh().always = 500;
  await sendMissedMail();
  assert.equal(sent().length, 2, 'both tries of the first');
  world.fresh();
  await sendMissedMail();
  assert.equal(sent().length, 2, 'the two others now; the first after a while');
  world.fresh().always = 400;
  await db.update(userMail).set({ missed_asked_at: null, missed_answered_at: null });
  await sendMissedMail();
  await sendMissedMail();
  assert.equal(sent().length, 3, 'a refusal is final for each');
});

test('self-hosted: nothing is looked at or sent, and no job is queued', async () => {
  await away('member');
  await dm('member', 5);
  world.fresh(SELF_HOSTED_ENV);
  await sendMissedMail();
  assert.equal(sent().length, 0);
  assert.equal((await world.mark('member'))!.missed_asked_at, null);
  const { missedMailDue } = await import('../src/lib/missed-mail.js');
  assert.equal(missedMailDue(), false);
  world.fresh();
  assert.equal(missedMailDue(), true);
});
