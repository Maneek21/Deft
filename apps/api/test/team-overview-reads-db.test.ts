import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq, gte, sql } from 'drizzle-orm';
import pg from 'pg';
import { messages, orgMembers, peoplePatterns, projects, tasks, users } from '@deft/db/schema';
import { executeToolCall } from '../src/lib/agent-context.js';
import { closeDb, db } from '../src/lib/db.js';
import { readableSpaceSql } from '../src/lib/space-visibility.js';
import { calendarDayInZone, overdueSql, resolveViewerTimezone } from '../src/lib/task-dates.js';
import { visibleTaskCondition } from '../src/lib/task-visibility.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
const day = 86_400_000;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('overview');
  const { orgId, otherOrgId, people: { owner, admin, member, member2 }, spaces } = fx;
  const busy = await fx.addPerson();
  const late = await fx.addPerson();
  for (let i = 0; i < 4; i++) await fx.addPerson();

  const project = randomUUID();
  const deleted = randomUUID();
  const elsewhere = randomUUID();
  await db.insert(projects).values([
    { id: project, org_id: orgId, name: 'Team', prefix: 'TEAM' },
    { id: deleted, org_id: orgId, name: 'Past', prefix: 'PAST', is_deleted: true },
    { id: elsewhere, org_id: otherOrgId, name: 'Elsewhere', prefix: 'ELSE' },
  ]);
  let number = 0;
  const task = (assignee_id: string, overdue = false) => ({
    org_id: orgId, project_id: project, number: ++number, title: 'Work', status: 'todo' as const,
    assignee_id, created_by: member2, due_date: overdue ? new Date(Date.now() - 3 * day) : null,
  });
  await db.insert(tasks).values([
    task(member), task(admin, true), task(busy, true), ...Array.from({ length: 8 }, () => task(busy)),
    ...Array.from({ length: 3 }, () => task(late, true)),
    { ...task(member, true), metadata: { visibility: 'restricted' } },
    { ...task(member, true), project_id: deleted },
    { ...task(member, true), is_deleted: true },
    { ...task(member, true), status: 'done' }, { ...task(member, true), status: 'cancelled' },
    { ...task(member, true), org_id: otherOrgId, project_id: elsewhere },
  ]);

  const dm = randomUUID();
  await fx.client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'Pair', 'dm', $3)",
    [dm, orgId, admin]);
  for (const user of [admin, member2]) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), dm, user]);
  }
  const message = (space_id: string, user_id: string) => ({
    org_id: orgId, space_id, user_id, content: 'Update', created_at: new Date(),
  });
  await db.insert(messages).values([
    message(spaces.team, member), message(spaces.other, member2), message(dm, member2),
    { ...message(spaces.team, member), is_deleted: true },
    { ...message(spaces.team, member), created_at: new Date(Date.now() - 8 * day) },
  ]);
  await db.insert(peoplePatterns).values([
    { org_id: orgId, user_id: member, pattern_type: 'activity_trend', pattern_data: { trend: 'up' } },
    { org_id: orgId, user_id: owner, pattern_type: 'active_hours', pattern_data: { hour: 9 } },
    // The same person's rows in another workspace stay out of the cards.
    { org_id: otherOrgId, user_id: member, pattern_type: 'activity_trend', pattern_data: { trend: 'down' } },
  ]);
});

after(async () => {
  if (fx) {
    for (const table of ['people_patterns', 'messages', 'tasks', 'projects']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[fx.orgId, fx.otherOrgId]]);
    }
    await fx.teardown();
  }
  await closeDb();
});

// The original four reads per person, in the order of the membership query.
async function reference(asker: string, name?: string) {
  const { orgId } = fx;
  const manager = asker === fx.people.owner || asker === fx.people.admin;
  const members = await db.select({ userId: orgMembers.user_id, name: users.name })
    .from(orgMembers).innerJoin(users, eq(orgMembers.user_id, users.id))
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)));
  const today = calendarDayInZone(await resolveViewerTimezone({ userId: asker, orgId }));
  const week = new Date(Date.now() - 7 * day);
  const cards = [];
  for (const person of members) {
    if (manager ? name && !person.name.toLowerCase().includes(name.toLowerCase()) : person.userId !== asker) continue;
    const countTasks = async (overdue: boolean) => {
      const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(and(eq(tasks.org_id, orgId), eq(tasks.assignee_id, person.userId), eq(tasks.is_deleted, false),
          eq(projects.is_deleted, false), visibleTaskCondition(asker), sql`${tasks.status} NOT IN ('done', 'cancelled')`,
          overdue ? overdueSql(today) : undefined));
      return Number(row!.count);
    };
    const active = await countTasks(false);
    const overdue = await countTasks(true);
    const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(messages)
      .where(and(eq(messages.org_id, orgId), eq(messages.user_id, person.userId),
        readableSpaceSql(asker, messages.space_id, messages.org_id), eq(messages.is_deleted, false), gte(messages.created_at, week)));
    const sent = Number(row!.count);
    const [trend] = await db.select({ data: peoplePatterns.pattern_data }).from(peoplePatterns)
      .where(and(eq(peoplePatterns.org_id, orgId), eq(peoplePatterns.user_id, person.userId),
        eq(peoplePatterns.pattern_type, 'activity_trend'))).limit(1);
    const status = overdue >= 3 || (active > 8 && overdue > 0) ? 'red'
      : overdue > 0 || active > 6 || sent === 0 ? 'yellow' : 'green';
    const insight = status === 'red' ? `${overdue} overdue tasks, ${active} active — needs support`
      : overdue ? `${overdue} overdue task(s)`
      : active > 6 ? `Heavy workload: ${active} active tasks`
      : sent === 0 ? 'Low engagement this week' : `${active} active tasks, ${sent} messages this week`;
    cards.push({ user_id: person.userId, name: person.name, status, insight, active_tasks: active,
      overdue_tasks: overdue, messages_7d: sent, activity_trend: trend?.data ?? null });
  }
  const note = 'Showing your own health data only (manager access required for team view)';
  return { result: manager ? { cards } : { note, cards }, citations: [] };
}

test('team cards match the individual reads for each role and name filter', { skip }, async () => {
  for (const asker of [fx.people.owner, fx.people.admin, fx.people.member]) {
    for (const user_name of [undefined, 'MeMbEr2']) {
      const response = await executeToolCall('get_team_health', { user_name }, fx.orgId, asker);
      assert.deepEqual(JSON.stringify(response), JSON.stringify(await reference(asker, user_name)));
    }
  }
});

test('a shared conversation keeps the team lookup unavailable', { skip }, async () => {
  const { orgId, people: { owner, member } } = fx;
  const conversationId = randomUUID();
  const response = await executeToolCall('get_team_health', {}, orgId, owner, conversationId, undefined, undefined, {
    orgId, conversationId, askerId: owner, shared: true, readerIds: [owner, member].sort(), narrowReaderIds: [], agentProjectScopes: [],
  });
  assert.equal(response.sharedConversationRefused, true);
});

test('one task, message and trend statement for either team size and none for an empty selection', { skip }, async (t) => {
  const { orgId, people: { owner, admin, member } } = fx;
  const query = pg.Client.prototype.query;
  const reads: string[] = [];
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0].text;
    const table = /from "(tasks|messages|people_patterns)"/i.exec(text)?.[1];
    if (this !== fx.client && table) reads.push(table);
    return Reflect.apply(query, this, args);
  });
  const measure = async (size: number, user_name?: string) => {
    reads.length = 0;
    const { result } = await executeToolCall('get_team_health', { user_name }, orgId, owner);
    assert.equal(result.cards.length, size);
    t.diagnostic(`${size} cards, ${reads.length} task, message and trend statements`);
    return [...reads];
  };
  const twelve = await measure(12);
  const empty = await measure(0, 'no match');
  await fx.client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND NOT (user_id = ANY($2::text[]))',
    [orgId, [owner, admin, member]]);
  const three = await measure(3);
  assert.deepEqual(twelve, three);
  assert.deepEqual(three, ['tasks', 'messages', 'people_patterns']);
  assert.deepEqual(empty, []);
});
