import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';

const ORG_ID = 'org-wp0-assign';
const EMPLOYEE_ID = 'emp-studio';
const AGENT_USER_ID = 'user-agent-studio';
const HUMAN_USER_ID = 'user-ana';
const PROJECT_ID = 'proj-campaign';
const TASK_ID = 'task-newsletter-v2';
const SERIES_ID = 'task-newsletter-root';

const channelEventsByKey = new Map<string, Record<string, unknown>>();
const publishedInputs: Array<Record<string, unknown>> = [];
const insertedAgentActions: Array<Record<string, unknown>> = [];
const insertedTaskActivities: Array<Record<string, unknown>> = [];
const enqueuedJobs: Array<{ queue: string; name: string; data: Record<string, unknown>; opts?: Record<string, unknown> }> = [];
const emittedProgress: Array<Record<string, unknown>> = [];

let selectResponder: () => unknown[] = () => [];

let publishShouldThrow: Error | null = null;

function resetState() {
  channelEventsByKey.clear();
  publishedInputs.length = 0;
  insertedAgentActions.length = 0;
  insertedTaskActivities.length = 0;
  enqueuedJobs.length = 0;
  emittedProgress.length = 0;
  publishShouldThrow = null;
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
    then: result.then.bind(result),
    catch: result.catch.bind(result),
    finally: result.finally.bind(result),
  };
  return chain;
}

const mockDb = {
  select: () => makeSelectChain(selectResponder()),
  insert: (table: unknown) => ({
    values: (vals: Record<string, unknown>) => {
      const tableName = (table as any)?.[Symbol.for('drizzle:Name')] ?? '';
      if (tableName === 'agent_actions') {
        const row = { id: (vals.id as string) ?? `action-${insertedAgentActions.length + 1}`, ...vals };
        insertedAgentActions.push(row);
        return {
          returning: () => Promise.resolve([{ id: row.id }]),
          then: (resolve: (v: unknown) => unknown) => Promise.resolve([row]).then(resolve),
        };
      }
      if (tableName === 'task_activity') {
        insertedTaskActivities.push(vals);
      }
      return {
        returning: () => Promise.resolve([{ id: `row-${Date.now()}` }]),
        then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
      };
    },
  }),
  update: () => ({
    set: (patch: Record<string, unknown>) => ({
      where: () => {
        // Record channel_event_id update on the latest action row if present.
        if ('channel_event_id' in patch && insertedAgentActions.length > 0) {
          insertedAgentActions[insertedAgentActions.length - 1]!.channel_event_id = patch.channel_event_id;
        }
        return Promise.resolve([]);
      },
    }),
  }),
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

mock.module('../src/lib/queues.js', {
  namedExports: {
    QUEUE_NAMES: { AGENT_JOBS: 'agent-jobs' },
    enqueue: async (queue: string, name: string, data: Record<string, unknown>, opts?: Record<string, unknown>) => {
      enqueuedJobs.push({ queue, name, data, opts });
    },
  },
});

mock.module('../src/lib/mcp-tools/employee-project-access.js', {
  namedExports: {
    employeeCanAccessProject: async () => true,
  },
});

mock.module('../src/socket.js', {
  namedExports: {
    emitTaskAgentProgress: (_orgId: string, payload: Record<string, unknown>) => {
      emittedProgress.push(payload);
    },
  },
});

mock.module('../src/lib/agent-channel.js', {
  namedExports: {
    publishAgentChannelEvent: async (input: Record<string, unknown>) => {
      if (publishShouldThrow) throw publishShouldThrow;
      publishedInputs.push(input);
      const key = `${input.orgId}:${input.employeeId}:${input.idempotencyKey}`;
      const existing = channelEventsByKey.get(key);
      if (existing) {
        return { event: existing, created: false };
      }
      const event = {
        id: `evt-${channelEventsByKey.size + 1}`,
        org_id: input.orgId,
        agent_employee_id: input.employeeId,
        kind: input.kind,
        source_kind: input.sourceKind ?? null,
        source_id: input.sourceId ?? null,
        actor_user_id: input.actorUserId ?? null,
        payload: input.payload ?? {},
        idempotency_key: input.idempotencyKey,
        status: 'pending',
      };
      channelEventsByKey.set(key, event);
      return { event, created: true };
    },
  },
});

const { dispatchAgentEmployeeTask } = await import('../src/lib/dispatch-agent-task.js');
const { handleAgentEmployeeTask } = await import('../src/workers/handlers/agent-employee-task.js');

function configureDispatchSelects() {
  const queue = [
    [{ is_agent: true, agent_employee_id: EMPLOYEE_ID }],
    [{ disabled_tools: [] }],
    [{ project_id: PROJECT_ID, recurrence_source_id: SERIES_ID }],
  ];
  selectResponder = () => queue.shift() ?? [];
}

function configureWorkerSelects(
  existingActionForChannelEvent: Record<string, unknown>[] = [],
  taskOverrides: Partial<{ assignee_id: string | null; status: string }> = {},
) {
  const queue = [
    [{ id: EMPLOYEE_ID, org_id: ORG_ID, user_id: AGENT_USER_ID, name: 'Studio', is_active: true, is_deleted: false }],
    [{
      id: TASK_ID,
      project_id: PROJECT_ID,
      title: 'Newsletter creative',
      description: 'Revise crop',
      priority: 'p1',
      status: taskOverrides.status ?? 'todo',
      assignee_id: taskOverrides.assignee_id !== undefined ? taskOverrides.assignee_id : AGENT_USER_ID,
      recurrence_source_id: SERIES_ID,
    }],
    existingActionForChannelEvent,
  ];
  selectResponder = () => queue.shift() ?? [];
}

describe('WP0 repeat task assignment vs job retry', () => {
  test('a second assignment to the same employee publishes a fresh event while a retry of the same job deduplicates cleanly', async () => {
    resetState();

    // First assignment
    configureDispatchSelects();
    const firstDispatch = await dispatchAgentEmployeeTask({
      taskId: TASK_ID,
      orgId: ORG_ID,
      assigneeUserId: AGENT_USER_ID,
      assignedBy: HUMAN_USER_ID,
    });
    assert.deepEqual(firstDispatch, { queued: true, employeeId: EMPLOYEE_ID });
    assert.equal(enqueuedJobs.length, 1);
    const firstJobData = enqueuedJobs[0]!.data;
    assert.ok(typeof firstJobData.assignmentRevisionId === 'string' && firstJobData.assignmentRevisionId.length > 0);
    assert.equal(firstJobData.occurrenceId, TASK_ID);

    // Worker executes assignment #1
    configureWorkerSelects();
    await handleAgentEmployeeTask({
      id: 'job-1',
      name: 'agent-employee-task',
      data: firstJobData,
    } as any);

    assert.equal(channelEventsByKey.size, 1);
    assert.equal(insertedAgentActions.length, 1);
    assert.equal(insertedTaskActivities.length, 1);
    const firstPublished = publishedInputs[0]!;
    assert.equal((firstPublished.payload as any).assignment_revision_id, firstJobData.assignmentRevisionId);
    assert.equal((firstPublished.payload as any).occurrence_id, TASK_ID);

    // Job-queue RETRY of assignment #1 (same job.id and same assignmentRevisionId)
    configureWorkerSelects([{ id: insertedAgentActions[0]!.id }]);
    await handleAgentEmployeeTask({
      id: 'job-1',
      name: 'agent-employee-task',
      data: firstJobData,
    } as any);

    assert.equal(channelEventsByKey.size, 1, 'retrying the same job must not create a second channel event');
    assert.equal(insertedAgentActions.length, 1, 'retrying the same job must not duplicate agent_actions');
    assert.equal(insertedTaskActivities.length, 1, 'retrying the same job must not duplicate task_activity');

    // Second business assignment to the SAME employee (e.g., reassigned after feedback)
    configureDispatchSelects();
    const secondDispatch = await dispatchAgentEmployeeTask({
      taskId: TASK_ID,
      orgId: ORG_ID,
      assigneeUserId: AGENT_USER_ID,
      assignedBy: HUMAN_USER_ID,
    });
    assert.deepEqual(secondDispatch, { queued: true, employeeId: EMPLOYEE_ID });
    assert.equal(enqueuedJobs.length, 2);
    const secondJobData = enqueuedJobs[1]!.data;
    assert.notEqual(
      secondJobData.assignmentRevisionId,
      firstJobData.assignmentRevisionId,
      'a new assignment must receive a distinct assignment_revision_id',
    );

    // Worker executes assignment #2
    configureWorkerSelects();
    await handleAgentEmployeeTask({
      id: 'job-2',
      name: 'agent-employee-task',
      data: secondJobData,
    } as any);

    assert.equal(channelEventsByKey.size, 2, 'second assignment to the same employee must emit a new channel event');
    assert.equal(insertedAgentActions.length, 2, 'second assignment must record its own fallback action');
    assert.equal(insertedTaskActivities.length, 2, 'second assignment must record its own handoff activity');
    assert.notEqual(
      publishedInputs[0]!.idempotencyKey,
      publishedInputs[2]!.idempotencyKey,
      'distinct assignment revisions must have distinct idempotency keys',
    );
  });

  test('dispatchAgentEmployeeTask with the same dedupeKey produces a stable assignmentRevisionId', async () => {
    resetState();
    configureDispatchSelects();
    await dispatchAgentEmployeeTask({
      taskId: TASK_ID,
      orgId: ORG_ID,
      assigneeUserId: AGENT_USER_ID,
      assignedBy: HUMAN_USER_ID,
      dedupeKey: 'import:batch-42:task-1',
    });
    configureDispatchSelects();
    await dispatchAgentEmployeeTask({
      taskId: TASK_ID,
      orgId: ORG_ID,
      assigneeUserId: AGENT_USER_ID,
      assignedBy: HUMAN_USER_ID,
      dedupeKey: 'import:batch-42:task-1',
    });

    assert.equal(enqueuedJobs.length, 2);
    assert.ok(
      typeof enqueuedJobs[0]!.data.assignmentRevisionId === 'string'
      && enqueuedJobs[0]!.data.assignmentRevisionId.length > 0,
    );
    assert.equal(
      enqueuedJobs[0]!.data.assignmentRevisionId,
      enqueuedJobs[1]!.data.assignmentRevisionId,
      'same dedupeKey must map to the same assignmentRevisionId',
    );
  });

  test('legacy queued jobs without assignmentRevisionId fall back to job.id so retries dedupe while new jobs deliver', async () => {
    resetState();
    configureWorkerSelects();
    await handleAgentEmployeeTask({
      id: 'legacy-job-a',
      name: 'agent-employee-task',
      data: { taskId: TASK_ID, orgId: ORG_ID, employeeId: EMPLOYEE_ID, assignedBy: HUMAN_USER_ID },
    } as any);
    assert.equal(channelEventsByKey.size, 1);

    // Retry of legacy-job-a
    configureWorkerSelects([{ id: insertedAgentActions[0]!.id }]);
    await handleAgentEmployeeTask({
      id: 'legacy-job-a',
      name: 'agent-employee-task',
      data: { taskId: TASK_ID, orgId: ORG_ID, employeeId: EMPLOYEE_ID, assignedBy: HUMAN_USER_ID },
    } as any);
    assert.equal(channelEventsByKey.size, 1);
    assert.equal(insertedAgentActions.length, 1);

    // Distinct new job legacy-job-b
    configureWorkerSelects();
    await handleAgentEmployeeTask({
      id: 'legacy-job-b',
      name: 'agent-employee-task',
      data: { taskId: TASK_ID, orgId: ORG_ID, employeeId: EMPLOYEE_ID, assignedBy: HUMAN_USER_ID },
    } as any);
    assert.equal(channelEventsByKey.size, 2);
    assert.equal(insertedAgentActions.length, 2);
  });

  test('publish failure rethrows for retry without emitting false Task queued progress, and stale reassigned or done tasks are skipped', async () => {
    // 1. Publish error must rethrow and emit ZERO progress signals
    resetState();
    publishShouldThrow = new Error('transient channel db timeout');
    configureWorkerSelects();
    await assert.rejects(
      () => handleAgentEmployeeTask({
        id: 'job-err-1',
        name: 'agent-employee-task',
        data: { taskId: TASK_ID, orgId: ORG_ID, employeeId: EMPLOYEE_ID, assignedBy: HUMAN_USER_ID, assignmentRevisionId: 'rev-err-1' },
      } as any),
      /transient channel db timeout/,
    );
    assert.equal(channelEventsByKey.size, 0);
    assert.equal(insertedAgentActions.length, 0);
    assert.equal(emittedProgress.length, 0, 'must NOT emit Task queued when publish fails');

    // 2. Retry succeeds cleanly with same assignmentRevisionId
    publishShouldThrow = null;
    configureWorkerSelects();
    await handleAgentEmployeeTask({
      id: 'job-err-1',
      name: 'agent-employee-task',
      data: { taskId: TASK_ID, orgId: ORG_ID, employeeId: EMPLOYEE_ID, assignedBy: HUMAN_USER_ID, assignmentRevisionId: 'rev-err-1' },
    } as any);
    assert.equal(channelEventsByKey.size, 1);
    assert.equal(insertedAgentActions.length, 1);
    assert.equal(emittedProgress.length, 1);

    // 3. Reassigned to human before worker runs -> skipped cleanly
    resetState();
    configureWorkerSelects([], { assignee_id: HUMAN_USER_ID, status: 'todo' });
    await handleAgentEmployeeTask({
      id: 'job-stale-assignee',
      name: 'agent-employee-task',
      data: { taskId: TASK_ID, orgId: ORG_ID, employeeId: EMPLOYEE_ID, assignedBy: HUMAN_USER_ID, assignmentRevisionId: 'rev-stale-1' },
    } as any);
    assert.equal(channelEventsByKey.size, 0);
    assert.equal(insertedAgentActions.length, 0);
    assert.equal(emittedProgress.length, 0);

    // 4. Task already done/cancelled before worker runs -> skipped cleanly
    for (const terminalStatus of ['done', 'cancelled']) {
      resetState();
      configureWorkerSelects([], { assignee_id: AGENT_USER_ID, status: terminalStatus });
      await handleAgentEmployeeTask({
        id: `job-stale-${terminalStatus}`,
        name: 'agent-employee-task',
        data: { taskId: TASK_ID, orgId: ORG_ID, employeeId: EMPLOYEE_ID, assignedBy: HUMAN_USER_ID, assignmentRevisionId: `rev-${terminalStatus}` },
      } as any);
      assert.equal(channelEventsByKey.size, 0, `status=${terminalStatus} must not publish`);
      assert.equal(insertedAgentActions.length, 0);
      assert.equal(emittedProgress.length, 0);
    }
  });
});
