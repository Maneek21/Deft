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
let persistedTaskMetadata: Record<string, unknown> | null = null;

function extractPersistedRevisionFromPatch(metadataPatch: unknown): string | null {
  if (!metadataPatch || typeof metadataPatch !== 'object') return null;
  if ('_agent_assignment_revision_id' in metadataPatch) {
    const val = (metadataPatch as Record<string, unknown>)._agent_assignment_revision_id;
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  }
  const chunks = (metadataPatch as { queryChunks?: unknown[] }).queryChunks;
  if (Array.isArray(chunks)) {
    for (const chunk of chunks) {
      if (typeof chunk === 'string' && chunk.trim().length > 0) {
        return chunk.trim();
      }
      if (chunk && typeof chunk === 'object' && 'value' in chunk) {
        const val = (chunk as { value?: unknown }).value;
        if (typeof val === 'string' && val.trim().length > 0 && !val.includes('jsonb_set')) {
          return val.trim();
        }
      }
    }
  }
  return null;
}

function resetState() {
  channelEventsByKey.clear();
  publishedInputs.length = 0;
  insertedAgentActions.length = 0;
  insertedTaskActivities.length = 0;
  enqueuedJobs.length = 0;
  emittedProgress.length = 0;
  publishShouldThrow = null;
  persistedTaskMetadata = null;
}

function makeSelectChain(rows: unknown[]) {
  const result = Promise.resolve(rows);
  const chain: any = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    for: () => result,
    then: result.then.bind(result),
    catch: result.catch.bind(result),
    finally: result.finally.bind(result),
  };
  return chain;
}

const mockDb: any = {
  select: () => makeSelectChain(selectResponder()),
  execute: async () => [],
  transaction: async (fn: (tx: any) => Promise<unknown>) => {
    const prevMetadata = persistedTaskMetadata ? { ...persistedTaskMetadata } : null;
    const prevEnqueuedLen = enqueuedJobs.length;
    const tx = {
      select: () => mockDb.select(),
      insert: (table: unknown) => mockDb.insert(table),
      update: (table?: unknown) => mockDb.update(table),
      execute: async () => [],
      __isTx: true,
    };
    try {
      return await fn(tx);
    } catch (err) {
      persistedTaskMetadata = prevMetadata;
      enqueuedJobs.length = prevEnqueuedLen;
      throw err;
    }
  },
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
  update: (table?: unknown) => ({
    set: (patch: Record<string, unknown>) => ({
      where: () => {
        const tableName = (table as any)?.[Symbol.for('drizzle:Name')] ?? '';
        if (tableName === 'tasks' && 'metadata' in patch) {
          const rev = extractPersistedRevisionFromPatch(patch.metadata);
          if (rev) {
            persistedTaskMetadata = {
              ...(persistedTaskMetadata ?? {}),
              _agent_assignment_revision_id: rev,
            };
          }
        }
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
  taskOverrides: Partial<{ assignee_id: string | null; status: string; metadata: Record<string, unknown> | null }> = {},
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
      metadata: taskOverrides.metadata !== undefined ? taskOverrides.metadata : persistedTaskMetadata,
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

  test('delayed Agent -> Human -> Agent before pickup publishes ONLY the latest assignment revision and retries dedupe cleanly', async () => {
    resetState();
    const {
      mergeTaskMetadataPreservingAssignmentRevision,
      readTaskAssignmentRevisionId,
    } = await import('../src/lib/task-assignment-revision.js');

    // 1. Assign to Studio (rev = first)
    configureDispatchSelects();
    const first = await dispatchAgentEmployeeTask({
      taskId: TASK_ID,
      orgId: ORG_ID,
      assigneeUserId: AGENT_USER_ID,
      assignedBy: HUMAN_USER_ID,
      assignmentRevisionId: 'first',
    });
    assert.deepEqual(first, { queued: true, employeeId: EMPLOYEE_ID });

    // 2. Reassign to Human (rev = middle)
    selectResponder = () => [{ is_agent: false, agent_employee_id: null }];
    const middle = await dispatchAgentEmployeeTask({
      taskId: TASK_ID,
      orgId: ORG_ID,
      assigneeUserId: HUMAN_USER_ID,
      assignedBy: HUMAN_USER_ID,
      assignmentRevisionId: 'middle',
    });
    assert.deepEqual(middle, { queued: false, reason: 'not_agent' });
    assert.equal(readTaskAssignmentRevisionId(persistedTaskMetadata), 'middle');

    // 3. Reassign back to Studio (rev = latest) BEFORE either job runs
    configureDispatchSelects();
    const latest = await dispatchAgentEmployeeTask({
      taskId: TASK_ID,
      orgId: ORG_ID,
      assigneeUserId: AGENT_USER_ID,
      assignedBy: HUMAN_USER_ID,
      assignmentRevisionId: 'latest',
    });
    assert.deepEqual(latest, { queued: true, employeeId: EMPLOYEE_ID });
    assert.equal(readTaskAssignmentRevisionId(persistedTaskMetadata), 'latest');
    assert.equal(enqueuedJobs.length, 2);

    // 4. Both delayed jobs run: ONLY 'latest' may publish!
    for (const job of enqueuedJobs) {
      configureWorkerSelects([], { assignee_id: AGENT_USER_ID, status: 'todo' });
      await handleAgentEmployeeTask({
        id: `job-${job.data.assignmentRevisionId}`,
        name: job.name,
        data: job.data,
      } as any);
    }

    assert.deepEqual(
      [...channelEventsByKey.values()].map((e) => (e.payload as any).assignment_revision_id),
      ['latest'],
      'superseded delayed assignment must not publish a second event',
    );
    assert.equal(insertedAgentActions.length, 1);
    assert.equal(emittedProgress.length, 1);

    // 5. Retrying the latest job keeps 1 event and 1 fallback action
    configureWorkerSelects([{ id: insertedAgentActions[0]!.id }], { assignee_id: AGENT_USER_ID, status: 'todo' });
    await handleAgentEmployeeTask({
      id: 'job-latest',
      name: enqueuedJobs[1]!.name,
      data: enqueuedJobs[1]!.data,
    } as any);
    assert.equal(channelEventsByKey.size, 1);
    assert.equal(insertedAgentActions.length, 1);

    // 6. Client metadata clears/patches preserve server-owned assignment revision and reject spoofing
    const cleared = mergeTaskMetadataPreservingAssignmentRevision(persistedTaskMetadata, null);
    assert.equal(readTaskAssignmentRevisionId(cleared), 'latest');
    const spoofed = mergeTaskMetadataPreservingAssignmentRevision(persistedTaskMetadata, {
      deal_value: '100',
      _agent_assignment_revision_id: 'forged',
    });
    assert.equal(readTaskAssignmentRevisionId(spoofed), 'latest');
    assert.equal(spoofed?.deal_value, '100');

    // 7. Channel claim, unified work lease, and manual MCP pickup all enforce the shared assignment revision SQL helpers
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const apiRoot = existsSync(resolve(process.cwd(), 'src/lib/agent-channel.ts'))
      ? process.cwd()
      : resolve(process.cwd(), '..');
    const channelSource = readFileSync(resolve(apiRoot, 'src/lib/agent-channel.ts'), 'utf8');
    const leaseSource = readFileSync(resolve(apiRoot, 'src/lib/agent-work-lease.ts'), 'utf8');
    const unreadSource = readFileSync(resolve(apiRoot, 'src/lib/mcp-tools/messages.ts'), 'utf8');
    const pollSource = readFileSync(resolve(apiRoot, 'src/lib/mcp-tools/cooperative.ts'), 'utf8');
    const revSource = readFileSync(resolve(apiRoot, 'src/lib/task-assignment-revision.ts'), 'utf8');
    assert.match(channelSource, /currentPendingTaskAssignmentEventSql/);
    assert.match(leaseSource, /currentPendingTaskAssignmentEventSql/);
    assert.match(unreadSource, /currentPendingTaskAssignmentActionSql/);
    assert.match(pollSource, /currentPendingTaskAssignmentActionSql/);
    assert.match(revSource, /current_assigned_task\.assignee_id = current_assigned_emp\.user_id/);
    assert.match(revSource, /current_assigned_task\.metadata->>'_agent_assignment_revision_id'/);
    assert.match(revSource, /current_assigned_task\.status NOT IN \('done', 'cancelled'\)/);
  });

  test('failed Check now retry preserves the existing waiting assignment revision so the prior job still runs', async () => {
    resetState();
    const { readTaskAssignmentRevisionId } = await import('../src/lib/task-assignment-revision.js');

    configureDispatchSelects();
    const initial = await dispatchAgentEmployeeTask({
      taskId: TASK_ID,
      orgId: ORG_ID,
      assigneeUserId: AGENT_USER_ID,
      assignedBy: HUMAN_USER_ID,
      assignmentRevisionId: 'valid-waiting-rev',
    });
    assert.deepEqual(initial, { queued: true, employeeId: EMPLOYEE_ID });
    assert.equal(readTaskAssignmentRevisionId(persistedTaskMetadata), 'valid-waiting-rev');

    // Simulate a failed manual retry (enqueue throws before persisting replacement revision)
    const origPush = enqueuedJobs.push.bind(enqueuedJobs);
    enqueuedJobs.push = () => {
      throw new Error('simulated queue failure');
    };
    try {
      configureDispatchSelects();
      const retry = await dispatchAgentEmployeeTask({
        taskId: TASK_ID,
        orgId: ORG_ID,
        assigneeUserId: AGENT_USER_ID,
        assignedBy: HUMAN_USER_ID,
        assignmentRevisionId: 'failed-retry-rev',
      });
      assert.deepEqual(retry, { queued: false, reason: 'enqueue_failed' });
    } finally {
      enqueuedJobs.push = origPush;
    }

    assert.equal(
      readTaskAssignmentRevisionId(persistedTaskMetadata),
      'valid-waiting-rev',
      'failed retry must NOT overwrite the waiting assignment revision',
    );

    configureWorkerSelects([], { assignee_id: AGENT_USER_ID, status: 'todo' });
    await handleAgentEmployeeTask({
      id: 'job-valid-waiting-rev',
      name: enqueuedJobs[0]!.name,
      data: enqueuedJobs[0]!.data,
    } as any);
    assert.equal(channelEventsByKey.size, 1);
    assert.equal(insertedAgentActions.length, 1);
    assert.equal(emittedProgress.length, 1);
  });

  test('Check now commits revision + enqueue atomically in one transaction and aborts on intervening reassignment', async () => {
    resetState();
    const {
      buildTaskAssignmentRevisionMetadataSql,
      buildTaskDispatchNoticeMetadataSql,
      persistTaskDispatchNoticeIfCurrent,
      readTaskAssignmentRevisionId,
    } = await import('../src/lib/task-assignment-revision.js');
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect();

    // 1. Atomic Check now retry: revision is written BEFORE enqueue inside the SAME tx executor
    let revisionAtEnqueueTime: string | null = null;
    let enqueueUsedTxExecutor = false;
    const origPush = enqueuedJobs.push.bind(enqueuedJobs);
    enqueuedJobs.push = ((item: any) => {
      revisionAtEnqueueTime = readTaskAssignmentRevisionId(persistedTaskMetadata);
      enqueueUsedTxExecutor = Boolean(item?.opts?.executor?.__isTx);
      return origPush(item);
    }) as typeof enqueuedJobs.push;
    try {
      configureDispatchSelects();
      const res = await dispatchAgentEmployeeTask({
        taskId: TASK_ID,
        orgId: ORG_ID,
        assigneeUserId: AGENT_USER_ID,
        assignedBy: HUMAN_USER_ID,
        assignmentRevisionId: 'atomic-retry-rev',
      });
      assert.deepEqual(res, { queued: true, employeeId: EMPLOYEE_ID });
    } finally {
      enqueuedJobs.push = origPush;
    }
    assert.equal(enqueueUsedTxExecutor, true, 'enqueue must run on the transaction executor');
    assert.equal(
      revisionAtEnqueueTime,
      'atomic-retry-rev',
      'revision must already be stamped inside tx before enqueue so early worker pickup cannot see an obsolete revision',
    );

    // 2. Intervening reassignment before Check now locks row -> stale_assignee, zero writes, zero jobs
    const jobsBeforeStale = enqueuedJobs.length;
    const staleQueue = [
      [{ is_agent: true, agent_employee_id: EMPLOYEE_ID }],
      [{ disabled_tools: [] }],
      [{ project_id: PROJECT_ID, assignee_id: HUMAN_USER_ID, status: 'todo' }],
    ];
    selectResponder = () => staleQueue.shift() ?? [];
    const staleRes = await dispatchAgentEmployeeTask({
      taskId: TASK_ID,
      orgId: ORG_ID,
      assigneeUserId: AGENT_USER_ID,
      assignedBy: HUMAN_USER_ID,
      assignmentRevisionId: 'stale-retry-rev',
    });
    assert.deepEqual(staleRes, { queued: false, reason: 'stale_assignee' });
    assert.equal(enqueuedJobs.length, jobsBeforeStale);
    assert.equal(readTaskAssignmentRevisionId(persistedTaskMetadata), 'atomic-retry-rev');

    // 3. Key-scoped JSONB SQL expressions never replace full metadata snapshots
    const revSql = dialect.sqlToQuery(buildTaskAssignmentRevisionMetadataSql('rev-sql-1'));
    assert.match(revSql.sql, /jsonb_set\(COALESCE\(.+, '\{\}'::jsonb\) - '_agent_dispatch_notice', '\{_agent_assignment_revision_id\}'/);
    const noticeSql = dialect.sqlToQuery(
      buildTaskDispatchNoticeMetadataSql({
        queued: false,
        reason: 'project_not_allowed',
        message: 'Assignment saved, but this agent does not have access to this project.',
      }),
    );
    assert.match(noticeSql.sql, /jsonb_set\(COALESCE\(.+, '\{\}'::jsonb\), '\{_agent_dispatch_notice\}'/);

    // 4. persistTaskDispatchNoticeIfCurrent returns false when conditional WHERE matches 0 rows (reassigned) and true when current
    let capturedWhereSql = '';
    let mockRowsToReturn: Array<{ id: string }> = [];
    const fakeExecutor = {
      update: () => ({
        set: () => ({
          where: (cond: any) => {
            capturedWhereSql = dialect.sqlToQuery(cond).sql;
            return {
              returning: async () => mockRowsToReturn,
            };
          },
        }),
      }),
    };
    const notice = { queued: false as const, reason: 'project_not_allowed', message: 'Blocked' };
    mockRowsToReturn = [];
    const stalePersist = await persistTaskDispatchNoticeIfCurrent({
      taskId: TASK_ID,
      orgId: ORG_ID,
      expectedAssigneeUserId: AGENT_USER_ID,
      expectedAssignmentRevisionId: 'old-rev',
      notice,
      executor: fakeExecutor as any,
    });
    assert.equal(stalePersist, false);
    assert.match(capturedWhereSql, /assignee_id/);
    assert.match(capturedWhereSql, /_agent_assignment_revision_id/);

    mockRowsToReturn = [{ id: TASK_ID }];
    const currentPersist = await persistTaskDispatchNoticeIfCurrent({
      taskId: TASK_ID,
      orgId: ORG_ID,
      expectedAssigneeUserId: AGENT_USER_ID,
      expectedAssignmentRevisionId: 'current-rev',
      notice,
      executor: fakeExecutor as any,
    });
    assert.equal(currentPersist, true);

    // 5. Verify bulk, personal MCP, projects route, and tasks route all use the key-scoped helpers
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const apiRoot = existsSync(resolve(process.cwd(), 'src/lib/task-bulk-update.ts'))
      ? process.cwd()
      : resolve(process.cwd(), '..');
    assert.match(
      readFileSync(resolve(apiRoot, 'src/lib/task-bulk-update.ts'), 'utf8'),
      /buildTaskAssignmentRevisionMetadataSql/,
    );
    assert.match(
      readFileSync(resolve(apiRoot, 'src/lib/mcp-tools/human/domains/tasks.ts'), 'utf8'),
      /buildTaskAssignmentRevisionMetadataSql/,
    );
    assert.match(
      readFileSync(resolve(apiRoot, 'src/routes/projects.ts'), 'utf8'),
      /persistTaskDispatchNoticeIfCurrent/,
    );
    assert.match(
      readFileSync(resolve(apiRoot, 'src/routes/tasks.ts'), 'utf8'),
      /persistTaskDispatchNoticeIfCurrent/,
    );
    assert.match(
      readFileSync(resolve(apiRoot, 'src/lib/task-bundle.ts'), 'utf8'),
      /withTaskAssignmentRevision/,
    );
    assert.match(
      readFileSync(resolve(apiRoot, 'src/lib/dispatch-agent-task.ts'), 'utf8'),
      /employeeCanAccessProject\(\{\s*org_id:\s*orgId,\s*employee_id:\s*employeeId,?\s*\},\s*task\.project_id,\s*tx\)/s,
    );
    assert.match(
      readFileSync(resolve(apiRoot, 'src/lib/dispatch-agent-task.ts'), 'utf8'),
      /expectedAssigneeUserId:\s*assigneeUserId/,
    );
    for (const writerFile of [
      'src/lib/mcp-tools/writes.ts',
      'src/workers/handlers/workflow-execute.ts',
      'src/routes/agent.ts',
      'src/routes/members.ts',
    ]) {
      assert.match(
        readFileSync(resolve(apiRoot, writerFile), 'utf8'),
        /buildTaskAssignmentRevisionMetadataSql/,
        `${writerFile} must advance _agent_assignment_revision_id atomically on owner change`,
      );
    }
    assert.match(
      readFileSync(resolve(apiRoot, 'src/lib/mcp-tools/writes.ts'), 'utf8'),
      /assignment_revision_id:\s*_rev/,
      'employee MCP task_create must strip internal assignment_revision_id from public subtasks',
    );
    assert.match(
      readFileSync(resolve(apiRoot, 'src/lib/agent-actions.ts'), 'utf8'),
      /assignment_revision_id:\s*_rev/,
      'native action create_task must strip internal assignment_revision_id from public subtasks',
    );
  });
});
