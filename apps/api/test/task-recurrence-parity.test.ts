import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const ORG_ID = 'org-recurr';
const PROJECT_ID = 'proj-recurr-1';
const ACTOR_USER_ID = 'user-actor-1';
const TASK_ID = 'task-weekly-1';

let txSelectQueue: unknown[][] = [];
const insertedTasks: Array<Record<string, unknown>> = [];
const insertedLabels: Array<Record<string, unknown>> = [];
let nextTaskNum = 42;

function resetMocks() {
  txSelectQueue = [];
  insertedTasks.length = 0;
  insertedLabels.length = 0;
  startedFor.length = 0;
  nextTaskNum = 42;
}

function makeSelectChain(rows: unknown[]) {
  const result = Promise.resolve(rows);
  const chain: any = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => result,
    for: () => result,
    then: result.then.bind(result),
    catch: result.catch.bind(result),
    finally: result.finally.bind(result),
  };
  return chain;
}

/**
 * The database decides whether the assignee may still have the next task. This
 * stand-in answers as it would for someone's personal agent: not to just
 * anybody, but to the person who closed the task.
 */
function mayStillHaveIt(query: SQL) {
  const { params } = new PgDialect().sqlToQuery(query);
  for (const part of [ORG_ID, 'user-agent-1']) assert.ok(params.includes(part), `the check leaves out ${part}`);
  return params.includes(ACTOR_USER_ID);
}

const mockTx = {
  select: () => makeSelectChain(txSelectQueue.shift() ?? []),
  execute: async (query: SQL) => ({ rows: [{ ok: mayStillHaveIt(query) }] }),
  insert: (table: unknown) => ({
    values: (vals: unknown) => {
      const tableName = (table as any)?.[Symbol.for('drizzle:Name')] ?? '';
      if (tableName === 'tasks') {
        const written = vals as Record<string, unknown>;
        const row = { id: `task-clone-${insertedTasks.length + 1}`, ...written };
        insertedTasks.push(row);
        return {
          returning: () => Promise.resolve([{ id: row.id }]),
        };
      }
      if (tableName === 'task_labels') {
        const items = Array.isArray(vals) ? vals : [vals];
        insertedLabels.push(...(items as Array<Record<string, unknown>>));
        return {
          onConflictDoNothing: () => Promise.resolve([]),
        };
      }
      return {
        returning: () => Promise.resolve([]),
        onConflictDoNothing: () => Promise.resolve([]),
      };
    },
  }),
};

const mockDb = {
  select: () => makeSelectChain([]),
  transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(mockTx),
};

mock.module('../src/lib/db.js', {
  namedExports: {
    db: mockDb,
    withDbAdvisoryLock: async (_k: unknown, fn: () => Promise<unknown>) => fn(),
    withDbAdvisoryLease: async (_k: unknown, fn: () => Promise<unknown>) => ({ acquired: true, value: await fn() }),
    writeUnderDbAdvisoryLease: async (_k: unknown, fn: () => Promise<unknown>) => fn(),
    closeDb: async () => undefined,
  },
});

mock.module('../src/lib/task-numbering.js', {
  namedExports: {
    reserveNextTaskNumber: async () => nextTaskNum++,
  },
});

// The task rules the next copy starts (task-rules-start-db.test.ts covers them on the database).
const startedFor: string[] = [];
mock.module('../src/lib/task-rules.js', {
  namedExports: {
    newTaskChanges: (made: Array<{ id: string }>) => made.map(({ id }) => id),
    startTaskRules: async (tx: unknown, input: { changes: string[] }) => {
      assert.equal(tx, mockTx, 'in the transaction that makes the copy');
      startedFor.push(...input.changes);
      return [];
    },
  },
});

const {
  isRecurrenceTerminalStatus,
  spawnNextRecurringTaskIfNeeded,
} = await import('../src/lib/task-recurrence-service.js');

const here = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel: string) => readFileSync(resolve(here, '..', 'src', rel), 'utf8');

describe('task recurrence parity across REST, MCP, reviewed writes, and bulk updates', () => {
  test('spawns next occurrence with next due date, series link, and cloned labels on done and cancelled', async () => {
    for (const terminalStatus of ['done', 'cancelled'] as const) {
      resetMocks();
      const baseDue = new Date('2027-01-31T00:00:00.000Z');
      txSelectQueue.push(
        // 1) locked task row
        [{
          id: TASK_ID,
          org_id: ORG_ID,
          project_id: PROJECT_ID,
          title: 'Monthly newsletter report',
          description: 'Send KPI summary',
          priority: 'p1',
          assignee_id: 'user-agent-1',
          due_date: baseDue,
          estimation: 2,
          parent_task_id: 'parent-1',
          recurrence: 'monthly',
          recurrence_source_id: null,
          created_by: 'user-owner-1',
          metadata: null,
        }],
        // 2) later occurrence check -> none yet
        [],
        // 3) previous occurrence due date -> none
        [],
        // 4) who closed it is a person, not an agent's account
        [],
        // 5) source labels
        [{ label_id: 'lbl-1' }, { label_id: 'lbl-2' }],
      );

      const res = await spawnNextRecurringTaskIfNeeded({
        task: { id: TASK_ID, created_by: 'user-owner-1', metadata: null, recurrence: 'monthly' },
        nextStatus: terminalStatus,
        actorUserId: ACTOR_USER_ID,
      });

      assert.equal(res.created, true, `expected recurrence spawn on ${terminalStatus}`);
      assert.equal(res.nextTaskId, 'task-clone-1');
      assert.equal(insertedTasks.length, 1);
      assert.deepEqual(startedFor, ['task-clone-1'], 'the copy starts the task rules');
      const clone = insertedTasks[0]!;
      assert.equal(clone.status, 'todo');
      assert.equal(clone.number, 42);
      assert.equal(clone.recurrence, 'monthly');
      assert.equal(clone.recurrence_source_id, TASK_ID);
      assert.equal(clone.parent_task_id, 'parent-1');
      assert.equal(clone.assignee_id, 'user-agent-1');
      assert.equal(clone.created_by, ACTOR_USER_ID);
      assert.equal((clone.due_date as Date).toISOString().slice(0, 10), '2027-02-28');
      assert.deepEqual(insertedLabels, [
        { task_id: 'task-clone-1', label_id: 'lbl-1' },
        { task_id: 'task-clone-1', label_id: 'lbl-2' },
      ]);
    }
  });

  test('does not spawn a duplicate occurrence when a later occurrence already exists in the series', async () => {
    resetMocks();
    txSelectQueue.push(
      [{
        id: TASK_ID,
        org_id: ORG_ID,
        project_id: PROJECT_ID,
        title: 'Weekly triage',
        description: null,
        priority: 'p2',
        assignee_id: null,
        due_date: new Date('2027-01-04T00:00:00.000Z'),
        estimation: null,
        parent_task_id: null,
        recurrence: 'weekly',
        recurrence_source_id: 'series-root',
      }],
      // later non-deleted occurrence already exists
      [{ id: 'task-already-next' }],
    );

    const res = await spawnNextRecurringTaskIfNeeded({
      task: { id: TASK_ID, created_by: ACTOR_USER_ID, metadata: null, recurrence: 'weekly' },
      nextStatus: 'done',
      actorUserId: ACTOR_USER_ID,
    });

    assert.deepEqual(res, { created: false, nextTaskId: null });
    assert.equal(insertedTasks.length, 0);
  });

  test('is a no-op for non-terminal statuses and non-recurring tasks', async () => {
    resetMocks();
    assert.equal(isRecurrenceTerminalStatus('done'), true);
    assert.equal(isRecurrenceTerminalStatus('cancelled'), true);
    assert.equal(isRecurrenceTerminalStatus('in_review'), false);
    assert.equal(isRecurrenceTerminalStatus('in_progress'), false);

    const r1 = await spawnNextRecurringTaskIfNeeded({
      task: { id: TASK_ID, created_by: ACTOR_USER_ID, metadata: null, recurrence: 'weekly' },
      nextStatus: 'in_review',
      actorUserId: ACTOR_USER_ID,
    });
    const r2 = await spawnNextRecurringTaskIfNeeded({
      task: { id: TASK_ID, created_by: ACTOR_USER_ID, metadata: null, recurrence: null },
      nextStatus: 'done',
      actorUserId: ACTOR_USER_ID,
    });
    assert.deepEqual(r1, { created: false, nextTaskId: null });
    assert.deepEqual(r2, { created: false, nextTaskId: null });
    assert.equal(insertedTasks.length, 0);
  });

  test('never generates a next occurrence from a soft-deleted source task', async () => {
    // Case 1: caller snapshot already marks task deleted
    resetMocks();
    const rDeletedParam = await spawnNextRecurringTaskIfNeeded({
      task: { id: TASK_ID, created_by: ACTOR_USER_ID, metadata: null, recurrence: 'weekly', is_deleted: true },
      nextStatus: 'done',
      actorUserId: ACTOR_USER_ID,
    });
    assert.deepEqual(rDeletedParam, { created: false, nextTaskId: null });
    assert.equal(insertedTasks.length, 0);

    // Case 2: concurrent deletion — lock query with is_deleted = false returns no row
    resetMocks();
    txSelectQueue.push([]);
    const rMissingLocked = await spawnNextRecurringTaskIfNeeded({
      task: { id: TASK_ID, created_by: ACTOR_USER_ID, metadata: null, recurrence: 'weekly' },
      nextStatus: 'done',
      actorUserId: ACTOR_USER_ID,
    });
    assert.deepEqual(rMissingLocked, { created: false, nextTaskId: null });
    assert.equal(insertedTasks.length, 0);

    // Case 3: defense-in-depth — even if a row with is_deleted: true is returned, reject it
    resetMocks();
    txSelectQueue.push([{
      id: TASK_ID,
      org_id: ORG_ID,
      project_id: PROJECT_ID,
      title: 'Deleted weekly task',
      description: null,
      priority: 'p2',
      assignee_id: null,
      due_date: new Date('2027-01-04T00:00:00.000Z'),
      estimation: null,
      parent_task_id: null,
      recurrence: 'weekly',
      recurrence_source_id: null,
      is_deleted: true,
    }]);
    const rDeletedRow = await spawnNextRecurringTaskIfNeeded({
      task: { id: TASK_ID, created_by: ACTOR_USER_ID, metadata: null, recurrence: 'weekly' },
      nextStatus: 'done',
      actorUserId: ACTOR_USER_ID,
    });
    assert.deepEqual(rDeletedRow, { created: false, nextTaskId: null });
    assert.equal(insertedTasks.length, 0);

    // Verify SQL lock predicate explicitly filters out deleted rows
    const recurrenceSrc = readSrc('lib/task-recurrence-service.ts');
    assert.match(recurrenceSrc, /eq\(tasks\.is_deleted,\s*false\)/);
  });

  test('all task-closing write surfaces (REST, employee/reviewed MCP, human MCP, native agent, bulk) invoke shared recurrence service', () => {
    const surfaces = [
      'routes/tasks.ts',
      'lib/mcp-tools/writes.ts',
      'lib/mcp-tools/human/domains/tasks.ts',
      'lib/agent-actions.ts',
      'lib/task-bulk-update.ts',
    ];
    for (const rel of surfaces) {
      const src = readSrc(rel);
      assert.match(
        src,
        /spawnNextRecurringTaskIfNeeded\s*\(/,
        `${rel} must delegate terminal recurring task completion to spawnNextRecurringTaskIfNeeded`,
      );
    }
  });
});
