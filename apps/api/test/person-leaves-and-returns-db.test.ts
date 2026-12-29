/**
 * What a person set up to happen later ends when they are removed, and does not start again when they are invited back.
 *
 * Run: pnpm --filter @deft/api test test/person-leaves-and-returns-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { files, icsSubscriptions, messages, scheduledMessages, spaces, tasks, webPushSubscriptions } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { DEFTY_EMAIL } from '../src/lib/defty-identity.js';
import { ensureDeftyDm } from '../src/lib/ensure-defty-membership.js';
import { PERSONAL_AGENT_MARK } from '../src/lib/personal-agent-rule.js';
import { spawnNextRecurringTaskIfNeeded } from '../src/lib/task-recurrence-service.js';
import { memberRoutes } from '../src/routes/members.js';
import { searchRoutes } from '../src/routes/search.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { calendarFeedDueSql } from '../src/workers/handlers/ics-sync.js';
import { sendScheduledMessage } from '../src/workers/handlers/scheduled-message-send.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Leaving and returning');
  owner = await ws.person('Olive', 'owner');
});
after(async () => {
  if (ws) {
    for (const table of ['scheduled_messages', 'invites']) await ws.run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`);
    await ws.drop();
    await db.execute(sql`DELETE FROM users WHERE email = 'new@returns.test.invalid'`);
  }
  await closeDb();
});

async function request(method: string, path: string, body: object = {}, by = { id: owner, role: 'owner' }) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: by.id, email: `${by.id}@test.invalid`, sid: randomUUID(), org_id: ws.orgId, role: by.role });
    await next();
  });
  app.route('/members', memberRoutes).route('/search', searchRoutes).route('/spaces', spaceRoutes);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: await res.json() as Record<string, any> };
}
const remove = async (id: string) => assert.equal((await request('DELETE', `/members/${id}`)).status, 200);
const inviteBack = async (id: string) => {
  const invited = await request('POST', '/members/invite', { email: `${id}@test.invalid`, role: 'member' });
  assert.equal(invited.status, 201, JSON.stringify(invited.body));
};

test('a direct chat keeps the name of a removed person, also in search and once they are back', options, async () => {
  const [mira, theo] = [await ws.person('Mira Quill'), await ws.person('Theo Quill')];
  const chat = async (type: 'dm' | 'group_dm', name: string, people: string[]) => {
    const made = await request('POST', '/spaces', { type, name, user_ids: people });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body.id as string;
  };
  const [one, three] = [await chat('dm', 'Olive, Mira Quill', [mira]), await chat('group_dm', 'Mira Quill, Olive, Theo Quill', [mira, theo])];
  const listed = async (id: string) => {
    const { member_ids, past_members } = (await request('GET', '/spaces')).body.find((space: { id: string }) => space.id === id);
    return { member_ids: [...member_ids].sort(), past: past_members?.map((person: { name: string; left: boolean }) => [person.name, person.left]) };
  };
  const found = async (q = 'mira') => ((await request('GET', `/search?q=${q}`)).body.spaces as Array<{ id: string; label: string }>).map(({ id, label }) => [id, label.split(', ').sort().join(', ')]);
  assert.deepEqual([await listed(one), await found()], [{ member_ids: [owner, mira].sort(), past: undefined }, [[one, 'Mira Quill'], [three, 'Mira Quill, Theo Quill']]]);

  await remove(mira);
  assert.deepEqual(await listed(one), { member_ids: [owner], past: [['Mira Quill', true]] });
  assert.deepEqual(await listed(three), { member_ids: [owner, theo].sort(), past: undefined }, 'a group goes by those who are in it');
  assert.deepEqual(await found(), [[one, 'Mira Quill'], [three, 'Mira Quill, Theo Quill']], 'and is found by who was in it');
  assert.deepEqual(await found('theo'), [[three, 'Theo Quill']]);
  assert.deepEqual(await found('olive'), [], 'never by the name of the reader');
  await remove(theo);
  assert.deepEqual(await listed(three), { member_ids: [owner], past: [['Mira Quill', true], ['Theo Quill', true]] });
  assert.deepEqual(await found(), [[one, 'Mira Quill'], [three, 'Mira Quill, Theo Quill']]);

  await inviteBack(mira);
  assert.deepEqual((await listed(one)).past, [['Mira Quill', true]], 'back in the workspace, not in the chat');
  // Whoever goes by another name now finds the chat under the whole name it was made with.
  await ws.run(sql`UPDATE users SET name = 'Olivia' WHERE id = ${owner}`);
  try {
    assert.deepEqual((await listed(one)).past, [['Olive, Mira Quill', false]]);
  } finally {
    await ws.run(sql`UPDATE users SET name = 'Olive' WHERE id = ${owner}`);
  }
});

test('messages a removed person had scheduled are cancelled and stay unsent when they are back', options, async () => {
  const person = await ws.person('Mia');
  const general = await ws.room('public', [owner, person]);
  await db.update(spaces).set({ is_default: true }).where(eq(spaces.id, general));
  const dm = await ws.room('dm', [owner, person]);
  const fileId = randomUUID();
  await db.insert(files).values({
    id: fileId, org_id: ws.orgId, uploaded_by: person, filename: 'plan.txt', mime_type: 'text/plain', size_bytes: 4, storage_key: fileId,
    staged_expires_at: new Date(Date.now() + 30 * 86_400_000),
  } as typeof files.$inferInsert);
  const later = new Date(Date.now() + 3 * 86_400_000);
  const scheduled = await db.insert(scheduledMessages).values([
    { org_id: ws.orgId, user_id: person, space_id: general, content: `see you [[file:${fileId}:plan.txt:text/plain:4]]`, scheduled_for: later },
    { org_id: ws.orgId, user_id: person, space_id: dm, content: 'and you', scheduled_for: later },
    { org_id: ws.orgId, user_id: owner, space_id: general, content: 'the owner stays', scheduled_for: later },
  ]).returning({ id: scheduledMessages.id });

  await remove(person);
  const statuses = async () => (await db.select({ id: scheduledMessages.id, status: scheduledMessages.status }).from(scheduledMessages)
    .where(eq(scheduledMessages.org_id, ws.orgId))).sort((a, b) => scheduled.findIndex((s) => s.id === a.id) - scheduled.findIndex((s) => s.id === b.id)).map((row) => row.status);
  assert.deepEqual(await statuses(), ['cancelled', 'cancelled', 'pending']);
  const [file] = await db.select().from(files).where(eq(files.id, fileId));
  assert.ok(file!.staged_expires_at! < new Date(Date.now() + 2 * 86_400_000), 'its file is not kept for the message any more');

  await inviteBack(person);
  for (const { id } of scheduled.slice(0, 2)) assert.equal(await sendScheduledMessage(id), false);
  assert.deepEqual(await db.select().from(messages).where(eq(messages.user_id, person)), []);
});

test('a message left from an earlier departure is cancelled by the invitation back, also when its sending is cut short', options, async () => {
  const person = await ws.person('Noor');
  const general = await ws.room('public', [owner, person]);
  await db.update(spaces).set({ is_default: true }).where(eq(spaces.id, general));
  await remove(person);
  // As an earlier version left them: pending, their writer gone.
  const left = await db.insert(scheduledMessages).values(['one', 'two'].map((content) => (
    { org_id: ws.orgId, user_id: person, space_id: general, content, scheduled_for: new Date(Date.now() + 86_400_000) }
  ))).returning({ id: scheduledMessages.id });
  const ids = left.map((row) => row.id);

  let invited!: Promise<void>;
  await assert.rejects(db.transaction(async (tx) => {
    await tx.update(scheduledMessages).set({ status: 'sending' }).where(eq(scheduledMessages.id, ids[0]!));
    invited = inviteBack(person);
    let waits = false;
    for (let i = 0; i < 200 && !waits; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const found = await db.execute(sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%scheduled_messages%'`);
      waits = found.rows.length > 0;
    }
    assert.ok(waits, 'the invitation waits for the message');
    throw new Error('its worker stopped');
  }), /its worker stopped/);
  await invited;
  const now = await db.select({ status: scheduledMessages.status }).from(scheduledMessages).where(inArray(scheduledMessages.id, ids));
  assert.deepEqual(now.map((row) => row.status), ['cancelled', 'cancelled']);
  for (const id of ids) assert.equal(await sendScheduledMessage(id), false);
  assert.deepEqual(await db.select().from(messages).where(eq(messages.user_id, person)), []);
});

test('notifications left on from an earlier departure do not start again with the invitation back', options, async () => {
  const [person, stays, elsewhere] = [await ws.person('Imke'), await ws.person('Bram'), await createAgentAccessWorkspace('Another workspace')];
  try {
    await remove(person);
    // As an earlier version left them: the browser's subscription still on, its person gone.
    const left = (org_id: string, user_id: string) => ({ org_id, user_id, endpoint: 'x', endpoint_hash: randomUUID(), p256dh: 'x', auth: 'x' });
    const rows = [left(ws.orgId, person), left(ws.orgId, person), left(ws.orgId, stays), left(elsewhere.orgId, person)];
    await db.insert(webPushSubscriptions).values(rows);
    await inviteBack(person);
    const kept = await db.select({ hash: webPushSubscriptions.endpoint_hash }).from(webPushSubscriptions)
      .where(inArray(webPushSubscriptions.endpoint_hash, rows.map((row) => row.endpoint_hash)));
    assert.deepEqual(kept.map((row) => row.hash).sort(), [rows[2]!.endpoint_hash, rows[3]!.endpoint_hash].sort(), 'only theirs, only here');
  } finally {
    await db.delete(webPushSubscriptions).where(inArray(webPushSubscriptions.org_id, [ws.orgId, elsewhere.orgId]));
    await elsewhere.drop();
  }
});

test('someone invited back who still has a password is active at once, with no invite left to revoke', options, async () => {
  const person = await ws.person('Abe');
  await ws.run(sql`UPDATE users SET password_hash = 'set' WHERE id = ${person}`);
  await remove(person);
  await inviteBack(person);
  await request('POST', '/members/invite', { email: 'new@returns.test.invalid', role: 'member' });

  const invited = (await request('GET', '/members/invites')).body.invites as Array<{ email: string; status: string }>;
  assert.equal(invited.find((invite) => invite.email === `${person}@test.invalid`)?.status, 'accepted');
  assert.equal(invited.find((invite) => invite.email === 'new@returns.test.invalid')?.status, 'pending');
  const listed = (await request('GET', '/members/directory')).body.members as Array<{ id: string; email: string; lifecycle_status: string }>;
  assert.equal(listed.find((member) => member.id === person)?.lifecycle_status, 'active');
  assert.equal(listed.find((member) => member.email === 'new@returns.test.invalid')?.lifecycle_status, 'pending');
  assert.equal((await request('GET', `/members/${person}/detail`)).body.member.lifecycle_status, 'active');

  // Their open link is neither renewed nor withdrawn: a withdrawal would leave them in the workspace and say it was done.
  const inviteId = (invited as unknown as Array<{ id: string; email: string }>).find((invite) => invite.email === `${person}@test.invalid`)!.id;
  for (const [method, path] of [['POST', `/members/invites/${inviteId}/reissue`], ['DELETE', `/members/invites/${inviteId}`]] as const) {
    const refused = await request(method, path);
    assert.deepEqual([refused.status, refused.body.code], [409, 'INVITE_ACCEPTED']);
    if (method === 'DELETE') assert.match(refused.body.error, /in the workspace already.*in People and remove them/);
  }

  // An admin is not sent to remove somebody only the owner can remove.
  const admin = { id: await ws.person('Ada', 'admin'), role: 'admin' };
  await ws.run(sql`UPDATE org_members SET role = 'admin' WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
  const [invite, removal] = [await request('DELETE', `/members/invites/${inviteId}`, {}, admin), await request('DELETE', `/members/${person}`, {}, admin)];
  assert.deepEqual([invite.status, invite.body.code], [403, 'FORBIDDEN']);
  assert.deepEqual([removal.status, removal.body.error], [403, invite.body.error], 'the same answer as under People');
});

test('someone invited back who can not sign in yet still has a pending invite, which can be withdrawn', options, async () => {
  const person = await ws.person('Uma');
  await ws.run(sql`UPDATE users SET password_hash = 'set', email_verified = false WHERE id = ${person}`);
  await remove(person);
  await inviteBack(person);
  const invite = ((await request('GET', '/members/invites')).body.invites as Array<{ id: string; email: string; status: string }>).find((row) => row.email === `${person}@test.invalid`)!;
  assert.equal(invite.status, 'pending');
  assert.equal((await request('DELETE', `/members/invites/${invite.id}`)).status, 200);
  const [seat] = (await ws.run(sql`SELECT is_active FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${person}`)).rows;
  assert.equal(seat!.is_active, false, 'and they are not left in the workspace');
});

test('a calendar feed is read only while its person is in the workspace', options, async () => {
  const person = await ws.person('Max');
  for (const userId of [person, owner]) {
    await db.insert(icsSubscriptions).values({ org_id: ws.orgId, user_id: userId, ics_url: `https://calendar.test.invalid/${userId}.ics` });
  }
  const due = async () => (await ws.run(sql`SELECT user_id FROM ics_subscriptions WHERE org_id = ${ws.orgId} AND ${calendarFeedDueSql()}`)).rows.map((row) => row.user_id).sort();
  assert.deepEqual(await due(), [person, owner].sort());
  await remove(person);
  assert.deepEqual(await due(), [owner]);
  await inviteBack(person);
  assert.deepEqual(await due(), [person, owner].sort());
});

test('someone invited back has a direct message with Defty again', options, async () => {
  const person = await ws.person('Moe');
  await ws.run(sql`UPDATE users SET password_hash = 'set' WHERE id = ${person}`);
  const deftyDms = async () => (await ws.run(sql`SELECT mine.space_id FROM space_members mine
    JOIN spaces room ON room.id = mine.space_id AND room.type = 'dm' AND room.org_id = ${ws.orgId}
    JOIN space_members other ON other.space_id = mine.space_id JOIN users defty ON defty.id = other.user_id AND defty.email = ${DEFTY_EMAIL}
    WHERE mine.user_id = ${person}`)).rows.length;
  await ensureDeftyDm(ws.orgId, person);
  assert.equal(await deftyDms(), 1);
  await remove(person);
  assert.equal(await deftyDms(), 0);
  await inviteBack(person);
  assert.equal(await deftyDms(), 1);
});

test('the removal preview says which of their agents are personal ones', options, async () => {
  const person = await ws.person('Lena');
  const own = await ws.agent('Claude (Lena)', person);
  await ws.agent('Robin', person);
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = ${JSON.stringify({ [PERSONAL_AGENT_MARK]: 'claude' })}::jsonb WHERE id = ${own.id}`);
  const preview = await request('GET', `/members/${person}/offboarding-preview`);
  assert.deepEqual(preview.body.revoke_now.agents.map((agent: { name: string; personal?: true }) => [agent.name, agent.personal === true]), [['Claude (Lena)', true], ['Robin', false]]);
});

test('the next copy of a repeating task goes to nobody when its assignee has left', options, async () => {
  const [gone, stays] = [await ws.person('Gil'), await ws.person('Sia')];
  const next = async (assigneeId: string) => {
    const id = await ws.task(owner, { assigneeId });
    const [task] = await db.update(tasks).set({ recurrence: 'weekly', status: 'done' }).where(eq(tasks.id, id)).returning();
    const made = await spawnNextRecurringTaskIfNeeded({ task: task!, nextStatus: 'done', actorUserId: owner });
    const [copy] = await db.select({ assignee_id: tasks.assignee_id }).from(tasks).where(eq(tasks.id, made.nextTaskId!));
    return copy!.assignee_id;
  };
  await remove(gone);
  assert.equal(await next(gone), null);
  assert.equal(await next(stays), stays);
});
