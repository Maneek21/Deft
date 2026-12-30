import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { and, eq, gte, lt, sql } from 'drizzle-orm';
import pg from 'pg';
import { projects, taskActivity, tasks } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

after(closeDb);

test('weekly completions use one statement and the same timestamp parameters as the five individual counts',
  { skip: !safeTestDatabaseUrl() }, async (t) => {
    const fx = await setupDrivesFixture('pace', { routes: [{ path: '/api/dashboard', app: dashboardRoutes }] });
    const { orgId, otherOrgId, people: { owner, member } } = fx;
    t.after(async () => {
      for (const table of ['task_activity', 'tasks', 'projects']) {
        await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[orgId, otherOrgId]]);
      }
      await fx.teardown();
    });
    const now = Date.parse('2026-04-10T10:15:23.456Z');
    t.mock.timers.enable({ apis: ['Date'], now });
    const start = (weeks: number) => new Date(now - weeks * 7 * 86_400_000);
    const work = async (org_id: string) => {
      const project_id = randomUUID();
      const id = randomUUID();
      await db.insert(projects).values({ id: project_id, org_id, name: 'Work', prefix: 'WORK' });
      await db.insert(tasks).values({ id, org_id, project_id, number: 1, title: 'Review', created_by: owner });
      return id;
    };
    const task = await work(orgId);
    const other = await work(otherOrgId);
    const done = (created_at: Date) => ({
      org_id: orgId, task_id: task, user_id: owner, action: 'status_changed', new_value: 'done', created_at,
    });
    await db.insert(taskActivity).values([
      ...[4, 3, 2, 1].flatMap(i => [done(start(i)), done(new Date(start(i).getTime() - 1))]),
      done(start(0)), done(new Date(now + 1)),
      { ...done(start(1)), user_id: member },
      { ...done(start(1)), org_id: otherOrgId, task_id: other },
      { ...done(start(1)), action: 'commented' },
      { ...done(new Date(now + 2)), old_value: 'done', new_value: 'todo' },
    ]);

    const query = pg.Client.prototype.query;
    const reads: unknown[][] = [];
    t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
      const text = typeof args[0] === 'string' ? args[0] : args[0].text;
      if (this !== fx.client && /from "task_activity"/i.test(text)) reads.push(args[0].values ?? args[1]);
      return Reflect.apply(query, this, args);
    });

    // The original weekly total and four separate pace reads.
    const count = async (from: Date, to?: Date) => {
      const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(taskActivity)
        .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
        .where(and(eq(tasks.org_id, orgId), eq(taskActivity.user_id, owner), eq(taskActivity.action, 'status_changed'),
          sql`${taskActivity.new_value} = 'done'`, gte(taskActivity.created_at, from), to && lt(taskActivity.created_at, to)));
      return Number(row!.count);
    };
    const tasksCompleted = await count(start(1));
    const pace = [];
    for (let i = 4; i > 0; i--) {
      pace.push({ week: start(i).toISOString().slice(0, 10), completed: await count(start(i), i > 1 ? start(i - 1) : undefined) });
    }
    assert.deepEqual(pace.map(row => row.completed), [2, 2, 2, 3]);
    assert.equal(reads.length, 5);
    const parameters = new Set(reads.splice(0).flat());

    const response = await fx.request(owner, 'GET', '/api/dashboard/my-insights');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.activity.tasks_completed, tasksCompleted);
    assert.deepEqual(body.pace, pace);
    assert.equal(reads.length, 1);
    // The column encodes the dates before pg sees them, even when the process runs in UTC.
    assert.deepEqual(new Set(reads[0]), parameters);
  });
