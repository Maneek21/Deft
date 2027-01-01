import { describe, test, mock } from 'node:test';
import { workflowRuleSettings } from '@deft/db/task-rules';
import { holdAccount, holdAccounts, isMissingHeldAccountError, runWithHeldAccounts, tasksStillOpen } from '../src/lib/task-held.js';
import { holdAccountsForTaskParent } from '../src/lib/task-parent.js';
import assert from 'node:assert/strict';

const ORG_ID = 'org-assign';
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
/** The writers under test start the workspace's task rules (task-rules-start-db.test.ts); here there are none. */
const noTaskRules = { startTaskRules: async (..._args: unknown[]): Promise<string[]> => [], releaseTaskRules: async (..._args: unknown[]) => {},
  // A rule's web address is covered by task-rule-web-send-db.test.ts.
  WEB_SEND_STEP: 'send_to_address', workflowRuleSettings, queueMessage: async (..._args: unknown[]) => null,
  // What the writers ask again once they hold the task, as it is.
  holdAccount, holdAccounts, isMissingHeldAccountError, runWithHeldAccounts, holdAccountsForTaskParent, tasksStillOpen,
  nativeMentionRecipients: () => [] as string[],
  isRecurrenceTerminalStatus: (status: unknown) => status === 'done' || status === 'cancelled' };
const enqueuedJobs: Array<{ queue: string; name: string; data: Record<string, unknown>; opts?: Record<string, unknown> }> = [];
const emittedProgress: Array<Record<string, unknown>> = [];

let selectResponder: () => unknown[] = () => [];

let publishShouldThrow: Error | null = null;
let persistedTaskMetadata: Record<string, unknown> | null = null;

function humanTaskToolSource(
  sourceFor: (relPath: string, prefix: string) => string,
  tool: 'humanTaskUpdate' | 'humanTaskTransition',
) {
  const path = 'lib/mcp-tools/human/domains/tasks.ts';
  return [
    sourceFor(path, 'function validTaskStatus'),
    sourceFor(path, `export async function ${tool}`),
  ].join('\n').replaceAll("await import('../../../../socket.js')", '({ emitOrgTaskEvent: () => {} })');
}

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
const { taskVisibleToAudienceSql } = await import('../src/lib/defty-audience.js');
const { personalWorkAllowedSql } = await import('../src/lib/agent-personal-work.js');
const { writableTaskCondition } = await import('../src/lib/deleted-project.js');
const proposalBasis = await import('../src/lib/task-proposal-basis.js');

function configureDispatchSelects(task: Record<string, unknown> = { project_id: PROJECT_ID, recurrence_source_id: SERIES_ID }) {
  const queue = [
    [{ is_agent: true, agent_employee_id: EMPLOYEE_ID }],
    [{ is_active: true, disabled_tools: [], heartbeat_overrides: { access_policy: { preset: 'workspace' } } }],
    [{ shareableId: EMPLOYEE_ID }],
    [task],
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

describe('repeat task assignment vs job retry', () => {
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

  test('legacy queued jobs share a task revision across retries and different queue ids', async () => {
    resetState();
    const data = { taskId: TASK_ID, orgId: ORG_ID, employeeId: EMPLOYEE_ID, assignedBy: HUMAN_USER_ID };
    for (const id of ['legacy-job-a', 'legacy-job-a', 'legacy-job-b']) {
      configureWorkerSelects(insertedAgentActions.map(({ id }) => ({ id })));
      await handleAgentEmployeeTask({ id, name: 'agent-employee-task', data } as any);
    }
    assert.equal(channelEventsByKey.size, 1);
    assert.equal(insertedAgentActions.length, 1);
    assert.equal(publishedInputs[0]!.idempotencyKey, `task:${TASK_ID}:assigned:${EMPLOYEE_ID}`);

    configureWorkerSelects([], { metadata: { _agent_assignment_revision_id: 'persisted-revision' } });
    await handleAgentEmployeeTask({ id: 'legacy-job-c', name: 'agent-employee-task', data } as any);
    assert.equal(publishedInputs[3]!.idempotencyKey, `task:${TASK_ID}:assigned:${EMPLOYEE_ID}:rev:persisted-revision`);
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
    assert.match(channelSource, /currentTaskAssignmentEventSql/);
    assert.match(channelSource, /acceptedAutonomousEventSql/);
    assert.match(leaseSource, /currentTaskAssignmentEventSql/);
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
    configureDispatchSelects({ project_id: PROJECT_ID, assignee_id: HUMAN_USER_ID, status: 'todo' });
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
    ]) {
      assert.match(
        readFileSync(resolve(apiRoot, writerFile), 'utf8'),
        /buildConditionalTaskAssignmentRevisionMetadataSql/,
        `${writerFile} must advance _agent_assignment_revision_id conditionally against live assignee_id`,
      );
    }
    assert.match(
      readFileSync(resolve(apiRoot, 'src/routes/members.ts'), 'utf8'),
      /buildTaskAssignmentRevisionMetadataSql/,
      'src/routes/members.ts must advance _agent_assignment_revision_id atomically on ownership handoff',
    );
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

  test('overlapping same-owner edits preserve live revisions across saved-only and dispatching writers', async () => {
    const {
      buildConditionalTaskAssignmentRevisionMetadataSql,
      TASK_ASSIGNMENT_REVISION_METADATA_KEY,
    } = await import('../src/lib/task-assignment-revision.js');
    const revTools = { ...await import('../src/lib/task-assignment-revision.js'), ...noTaskRules };
    const priorityTools = await import('../src/lib/task-priority.js');
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const orm = await import('drizzle-orm');
    const schema = await import('@deft/db/schema');
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const ts = (await import('typescript')).default;

    const dialect = new PgDialect();
    const compileSql = (clause: any) => dialect.sqlToQuery(clause);

    // 1. Verify exact Postgres SQL emitted for both string and null target assignees
    const qStr = compileSql(buildConditionalTaskAssignmentRevisionMetadataSql(AGENT_USER_ID, 'rev-next-1'));
    assert.equal(
      qStr.sql.replaceAll('"', ''),
      "CASE WHEN tasks.assignee_id IS DISTINCT FROM $1::text THEN jsonb_set(COALESCE(tasks.metadata, '{}'::jsonb) - '_agent_dispatch_notice', '{_agent_assignment_revision_id}', to_jsonb($2::text), true) ELSE tasks.metadata END",
    );
    assert.deepEqual(qStr.params, [AGENT_USER_ID, 'rev-next-1']);

    const qNull = compileSql(buildConditionalTaskAssignmentRevisionMetadataSql(null, 'rev-next-null'));
    assert.equal(
      qNull.sql.replaceAll('"', ''),
      "CASE WHEN tasks.assignee_id IS DISTINCT FROM $1::text THEN jsonb_set(COALESCE(tasks.metadata, '{}'::jsonb) - '_agent_dispatch_notice', '{_agent_assignment_revision_id}', to_jsonb($2::text), true) ELSE tasks.metadata END",
    );
    assert.deepEqual(qNull.params, [null, 'rev-next-null']);

    // Strict Postgres metadata expression evaluator matching real Drizzle output
    function applyMetadataSql(
      expr: any,
      liveRow: { assignee_id: string | null; metadata: Record<string, unknown> | null },
    ): Record<string, unknown> | null {
      if (!expr?.queryChunks) return expr;
      const q = compileSql(expr);
      const norm = q.sql.replaceAll('"', '');
      const base = liveRow.metadata ? { ...liveRow.metadata } : {};
      if (
        norm
        === "CASE WHEN tasks.assignee_id IS DISTINCT FROM $1::text THEN jsonb_set(COALESCE(tasks.metadata, '{}'::jsonb) - '_agent_dispatch_notice', '{_agent_assignment_revision_id}', to_jsonb($2::text), true) ELSE tasks.metadata END"
      ) {
        const [targetAssignee, nextRev] = q.params as [string | null, string];
        if ((liveRow.assignee_id ?? null) === (targetAssignee ?? null)) {
          return liveRow.metadata;
        }
        const next: Record<string, unknown> = { ...base, [TASK_ASSIGNMENT_REVISION_METADATA_KEY]: nextRev };
        delete next._agent_dispatch_notice;
        return next;
      }
      if (
        norm
        === "jsonb_set(COALESCE(tasks.metadata, '{}'::jsonb) - '_agent_dispatch_notice', '{_agent_assignment_revision_id}', to_jsonb($1::text), true)"
      ) {
        const [nextRev] = q.params as [string];
        const next: Record<string, unknown> = { ...base, [TASK_ASSIGNMENT_REVISION_METADATA_KEY]: nextRev };
        delete next._agent_dispatch_notice;
        return next;
      }
      throw new Error(`Unexpected metadata SQL expression: ${norm}`);
    }

    const apiRoot = existsSync(resolve(process.cwd(), 'src/lib/task-bulk-update.ts'))
      ? process.cwd()
      : resolve(process.cwd(), '..');
    const sourceFor = (relPath: string, prefix: string) => {
      const src = readFileSync(resolve(apiRoot, 'src', relPath), 'utf8');
      const ast = ts.createSourceFile(relPath, src, ts.ScriptTarget.ES2022, true);
      const stmt = ast.statements.find((s) => s.getText(ast).startsWith(prefix));
      assert.ok(stmt, `Expected statement starting with ${prefix} in ${relPath}`);
      return stmt.getText(ast).replace(/^export /, '');
    };
    const bind = (source: string, scope: Record<string, unknown>, expr: string) => {
      const compiled = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
      return new Function(...Object.keys(scope), `${compiled}; return ${expr}`)(...Object.values(scope));
    };

    const noop = () => null;
    const key = TASK_ASSIGNMENT_REVISION_METADATA_KEY;

    // 2. Saved-only writers: workflow assign_to & employee MCP task_update
    //    When a human assigns AGENT_USER_ID between the initial read and the write,
    //    the conditional SQL leaves the human's revision intact and custom fields untouched.
    const workflowCode = [
      'async function isActiveMember',
      'async function assertActiveMember',
      'async function claimRun',
      'export async function handleWorkflowExecute',
    ].map((p) => sourceFor('workers/handlers/workflow-execute.ts', p)).join('\n');
    const employeeCode = [
      'export async function loadAccessibleTaskForEmployee',
      'export async function executeTaskUpdate',
    ].map((p) => sourceFor('lib/mcp-tools/writes.ts', p)).join('\n')
      .replaceAll("await import('../../socket.js')", '({ emitOrgTaskEvent: () => {} })');

    for (const savedPath of ['workflow', 'employee_mcp'] as const) {
      resetState();
      let liveRow: Record<string, any> = {
        id: TASK_ID,
        org_id: ORG_ID,
        project_id: PROJECT_ID,
        assignee_id: HUMAN_USER_ID,
        status: 'todo',
        priority: 'p2',
        title: 'Before',
        description: '',
        number: 1,
        due_date: null,
        metadata: null,
        updated_at: new Date(),
      };
      let humanDispatched = false;
      const runHumanOverlap = async () => {
        if (humanDispatched) return;
        humanDispatched = true;
        configureDispatchSelects();
        await dispatchAgentEmployeeTask({
          taskId: TASK_ID,
          orgId: ORG_ID,
          assigneeUserId: AGENT_USER_ID,
          assignedBy: HUMAN_USER_ID,
          assignmentRevisionId: 'rev-human-live',
        });
        liveRow = {
          ...liveRow,
          assignee_id: AGENT_USER_ID,
          metadata: { size: 'M', [key]: 'rev-human-live' },
        };
        persistedTaskMetadata = liveRow.metadata;
      };

      let selectMemberCalls = 0;
      const mockDb = {
        select: () => {
          let table: unknown;
          const q: any = {
            from: (t: unknown) => { table = t; return q; },
            where: () => q,
            innerJoin: () => q,
            leftJoin: () => q,
            orderBy: () => q,
            for: async () => q.limit(),
            limit: async () => {
              if (table === schema.tasks) return [structuredClone(liveRow)];
              if (table === schema.workflowRules) {
                return [{
                  id: 'wf-1',
                  org_id: ORG_ID,
                  is_active: true,
                  created_by: HUMAN_USER_ID,
                  action_type: 'composite',
                  action_config: { actions: [{ kind: 'assign_to', user_id: AGENT_USER_ID }] },
                }];
              }
              if (table === schema.orgMembers) {
                selectMemberCalls += 1;
                if (selectMemberCalls === 1) await runHumanOverlap();
                return [{ id: 'om-1', role: 'member' }];
              }
              return [];
            },
          };
          return q;
        },
        update: () => ({
          set: (patch: Record<string, any>) => ({
            where: () => {
              const nextMeta = 'metadata' in patch
                ? applyMetadataSql(patch.metadata, { assignee_id: liveRow.assignee_id, metadata: liveRow.metadata })
                : liveRow.metadata;
              liveRow = { ...liveRow, ...patch, metadata: nextMeta };
              persistedTaskMetadata = liveRow.metadata;
              return { returning: async () => [structuredClone(liveRow)] };
            },
          }),
        }),
        insert: () => ({ values: async () => [] }),
        transaction: async (fn: (tx: any) => Promise<any>): Promise<any> => fn(mockDb),
      };

      const scope = {
        ...schema,
        ...revTools,
        ...priorityTools,
        ...orm,
        db: mockDb,
        jobOrgId: (j: any) => j.data.org_id,
        logId: (v: unknown) => v,
        logNumber: (v: unknown) => v,
        emitOrgTaskEvent: noop,
        unrestrictedTaskCondition: () => orm.sql.raw('true'),
        visibleTaskSql: () => orm.sql.raw('true'),
        visibleTaskCondition: () => orm.sql.raw('true'),
        employeeUserId: async () => 'user-planner',
        loadEmployeeProjectAccess: async () => ({ resolved: true, userId: 'user-planner', unrestricted: true }),
        employeeProjectAccessAllows: () => true,
        resolveAssigneeWithMatches: async (id: string) => {
          await runHumanOverlap();
          return { ok: true, value: { id, name: id } };
        },
        getProjectResolvedConfig: noop,
        allowedNextStatuses: () => [],
        saveAgentMentions: async () => ({}),
        employeeMentionWriteError: noop,
        invalidatePlatformContextCacheFor: noop,
        textResult: (r: unknown) => r,
        errorResult: (m: string) => { throw new Error(m); },
        currentAgentChannelEventAuthoritySql: () => orm.sql.raw('true'),
        isTaskCommentTooLong: () => false,
        TASK_COMMENT_TOO_LONG_ERROR: 'too long',
        parseDueDate: () => null,
        ...proposalBasis,
        personalWorkAllowedSql,
        writableTaskCondition,
        clearAdditionalAssigneeForPrimary: async () => [],
        taskVisibleToAudienceSql,
      };

      if (savedPath === 'workflow') {
        const wf = bind(workflowCode, scope, 'handleWorkflowExecute');
        await wf({ data: { org_id: ORG_ID, task_id: TASK_ID, actor_user_id: HUMAN_USER_ID, workflow_id: 'wf-1' } });
      } else {
        const emp = bind(employeeCode, scope, 'executeTaskUpdate');
        await emp(
          { caller_employee_slug: 'planner', task_id: TASK_ID, patch: { assignee_id: AGENT_USER_ID, title: 'Board update' } },
          { org_id: ORG_ID, employee_id: 'employee-planner', trust_level: 'autonomous' },
          { skipReceipt: true, actionId: 'act-1' },
        );
      }

      assert.equal(humanDispatched, true, `${savedPath}: overlap must trigger`);
      assert.equal(liveRow.assignee_id, AGENT_USER_ID);
      assert.equal(liveRow.metadata?.[key], 'rev-human-live', `${savedPath}: live human revision must survive same-owner overlap`);
      assert.equal(liveRow.metadata?.size, 'M', `${savedPath}: custom metadata must survive`);

      // Queued human job must still deliver cleanly (1 event, 1 fallback, 1 progress)
      configureWorkerSelects([], { assignee_id: AGENT_USER_ID, status: 'todo', metadata: liveRow.metadata });
      await handleAgentEmployeeTask({ id: 'job-overlap', name: 'agent-employee-task', data: enqueuedJobs[0]!.data });
      assert.equal(channelEventsByKey.size, 1, `${savedPath}: human job must publish 1 event`);
      assert.equal(insertedAgentActions.length, 1, `${savedPath}: human job must create 1 fallback`);
    }

    // 3. Composite workflow rule: [Studio, Studio] advances once; [Studio, Ana] advances twice
    for (const [owners, expectedAdvances] of [
      [[AGENT_USER_ID, AGENT_USER_ID], 1],
      [[AGENT_USER_ID, HUMAN_USER_ID], 2],
    ] as const) {
      let liveRow: Record<string, any> = {
        id: TASK_ID,
        org_id: ORG_ID,
        assignee_id: HUMAN_USER_ID,
        metadata: { [key]: 'rev-start' },
      };
      let advances = 0;
      const mockDb = {
        select: () => {
          let table: unknown;
          const q: any = {
            from: (t: unknown) => { table = t; return q; },
            where: () => q,
            orderBy: () => q,
            for: async () => q.limit(),
            limit: async () => {
              if (table === schema.tasks) return [structuredClone(liveRow)];
              if (table === schema.workflowRules) {
                return [{
                  id: 'wf-comp',
                  org_id: ORG_ID,
                  is_active: true,
                  created_by: HUMAN_USER_ID,
                  action_type: 'composite',
                  action_config: { actions: owners.map((user_id) => ({ kind: 'assign_to', user_id })) },
                }];
              }
              if (table === schema.orgMembers) return [{ id: 'om-1', role: 'member' }];
              return [];
            },
          };
          return q;
        },
        update: () => ({
          set: (patch: Record<string, any>) => ({
            where: () => {
              const beforeRev = liveRow.metadata?.[key];
              const nextMeta = applyMetadataSql(patch.metadata, { assignee_id: liveRow.assignee_id, metadata: liveRow.metadata });
              liveRow = { ...liveRow, ...patch, metadata: nextMeta };
              if (liveRow.metadata?.[key] !== beforeRev) advances += 1;
              return { returning: async () => [{ id: TASK_ID }] };
            },
          }),
        }),
        insert: () => ({ values: async () => [] }),
        transaction: async (fn: (tx: any) => Promise<any>): Promise<any> => fn(mockDb),
      };
      const wf = bind(workflowCode, {
        personalWorkAllowedSql,
        writableTaskCondition,
        ...schema, ...revTools, ...orm, db: mockDb,
        jobOrgId: (j: any) => j.data.org_id, logId: (v: unknown) => v, logNumber: (v: unknown) => v, emitOrgTaskEvent: noop,
        unrestrictedTaskCondition: () => orm.sql.raw('true'), visibleTaskSql: () => orm.sql.raw('true'),
        enqueue: noop, QUEUE_NAMES: {},
        isTaskCommentTooLong: () => false, TASK_COMMENT_TOO_LONG_ERROR: 'too long',
      }, 'handleWorkflowExecute');
      await wf({ data: { org_id: ORG_ID, task_id: TASK_ID, actor_user_id: HUMAN_USER_ID, workflow_id: 'wf-comp' } });
      assert.equal(advances, expectedAdvances, `composite workflow ${owners.join('->')} should advance ${expectedAdvances}x`);
    }

    // 3b. Unassignment (AGENT_USER_ID -> null) advances revision, clears notice, preserves custom fields
    {
      let liveRow: Record<string, any> = {
        id: TASK_ID,
        org_id: ORG_ID,
        project_id: PROJECT_ID,
        assignee_id: AGENT_USER_ID,
        status: 'todo',
        priority: 'p2',
        title: 'Assigned task',
        description: '',
        due_date: null,
        metadata: { size: 'M', [key]: 'rev-before-clear', _agent_dispatch_notice: { queued: false, reason: 'enqueue_failed', message: 'old' } },
      };
      const mockDb = {
        select: () => {
          const q: any = { from: () => q, innerJoin: () => q, where: () => q, limit: async () => [structuredClone(liveRow)], for: async () => [structuredClone(liveRow)] };
          return q;
        },
        update: () => ({
          set: (patch: Record<string, any>) => ({
            where: () => {
              const nextMeta = applyMetadataSql(patch.metadata, { assignee_id: liveRow.assignee_id, metadata: liveRow.metadata });
              liveRow = { ...liveRow, ...patch, metadata: nextMeta };
              return { returning: async () => [structuredClone(liveRow)] };
            },
          }),
        }),
        insert: () => ({ values: async () => [] }),
        transaction: async (fn: (tx: any) => Promise<any>): Promise<any> => fn(mockDb),
      };
      const emp = bind(employeeCode, {
        ...schema, ...revTools, ...priorityTools, ...orm, db: mockDb,
        employeeUserId: async () => 'user-planner',
        loadEmployeeProjectAccess: async () => ({ resolved: true, userId: 'user-planner', unrestricted: true }),
        employeeProjectAccessAllows: () => true,
        getProjectResolvedConfig: noop, allowedNextStatuses: () => [],
        saveAgentMentions: async () => ({}), employeeMentionWriteError: noop,
        invalidatePlatformContextCacheFor: noop, textResult: (r: unknown) => r,
        errorResult: (m: string) => { throw new Error(m); },
        visibleTaskCondition: () => orm.sql.raw('true'),
        currentAgentChannelEventAuthoritySql: () => orm.sql.raw('true'),
        isTaskCommentTooLong: () => false, TASK_COMMENT_TOO_LONG_ERROR: 'too long',
        parseDueDate: () => null, ...proposalBasis, taskVisibleToAudienceSql,
      }, 'executeTaskUpdate');
      await emp(
        { caller_employee_slug: 'planner', task_id: TASK_ID, patch: { assignee_id: null } },
        { org_id: ORG_ID, employee_id: 'employee-planner', trust_level: 'autonomous' },
        { skipReceipt: true, actionId: 'act-clear' },
      );
      assert.equal(liveRow.assignee_id, null);
      assert.notEqual(liveRow.metadata?.[key], 'rev-before-clear');
      assert.ok(liveRow.metadata?.[key]);
      assert.equal(liveRow.metadata?._agent_dispatch_notice, undefined);
      assert.equal(liveRow.metadata?.size, 'M');
    }

    // 3c. Undo assign_task: same live owner preserves revision + notice; different/null owner advances + clears notice
    {
      const rawAgentRoute = readFileSync(resolve(apiRoot, 'src/routes/agent.ts'), 'utf8');
      const undoStart = rawAgentRoute.indexOf("case 'assign_task': {", rawAgentRoute.indexOf("agentRoutes.post('/actions/:id/undo'"));
      const undoCode = rawAgentRoute.slice(undoStart, rawAgentRoute.indexOf("case 'post_message':", undoStart));
      for (const mode of ['same', 'change', 'clear'] as const) {
        const liveMeta = { size: 'L', [key]: 'rev-undo-before', _agent_dispatch_notice: { queued: false, reason: 'enqueue_failed', message: 'retry' } };
        let liveRow = { assignee_id: HUMAN_USER_ID as string | null, metadata: structuredClone(liveMeta) as Record<string, unknown> | null };
        const prev = mode === 'same' ? HUMAN_USER_ID : mode === 'clear' ? null : AGENT_USER_ID;
        const tx = {
          select: () => ({ from: () => ({ where: () => ({ limit: async () => (prev ? [{ id: prev }] : []) }) }) }),
          update: () => ({
            set: (patch: Record<string, any>) => ({
              where: () => {
                liveRow = {
                  assignee_id: patch.assignee_id,
                  metadata: applyMetadataSql(patch.metadata, liveRow),
                };
                return { returning: async () => [{ id: TASK_ID }] };
              },
            }),
          }),
          insert: () => ({ values: async () => [] }),
        };
        await bind(`async function run(){ switch('assign_task') { ${undoCode} } }`, {
          ...schema, ...revTools, ...orm, tx,
          clearAdditionalAssigneeForPrimary: async () => [],
          activeInOrgSql: () => orm.sql.raw('true'),
          mayAssign: async () => true,
          UndoRefusal: Error,
          logUndo: noop, emitOrgTaskEvent: noop,
          user: { org_id: ORG_ID, id: 'user-reviewer' }, targetId: TASK_ID,
          beforeState: { assignee_id: prev }, afterState: { assignee_id: HUMAN_USER_ID },
        }, 'run')();
        assert.equal(liveRow.assignee_id, prev);
        assert.equal(liveRow.metadata?.size, 'L');
        if (mode === 'same') {
          assert.equal(liveRow.metadata?.[key], 'rev-undo-before');
          assert.ok(liveRow.metadata?._agent_dispatch_notice);
        } else {
          assert.notEqual(liveRow.metadata?.[key], 'rev-undo-before');
          assert.equal(liveRow.metadata?._agent_dispatch_notice, undefined);
        }
      }
    }

    // 4. Dispatching writers (personal MCP, bulk update, native assign_task):
    //    When a concurrent human assigns AGENT_USER_ID between read and lock,
    //    the writer locks the live row, sees the same owner,
    //    skips revision update and skips dispatch — preserving the original job!
    const humanUpdateCode = humanTaskToolSource(sourceFor, 'humanTaskUpdate');
    const bulkCode = `${sourceFor('lib/task-bulk-update.ts', 'function parseDate')}\n${sourceFor('lib/task-bulk-update.ts', 'export async function bulkUpdateTasks')}`;
    const actionsRaw = readFileSync(resolve(apiRoot, 'src/lib/agent-actions.ts'), 'utf8');
    const assignStart = actionsRaw.indexOf("case 'assign_task': {", actionsRaw.indexOf('export async function executeAction('));
    const assignBranch = actionsRaw.slice(assignStart, actionsRaw.indexOf("case 'post_message':", assignStart));

    for (const dispatchPath of ['personal_mcp', 'bulk', 'native_assign_task'] as const) {
      resetState();
      let liveRow: Record<string, any> = {
        id: TASK_ID,
        org_id: ORG_ID,
        project_id: PROJECT_ID,
        assignee_id: HUMAN_USER_ID,
        status: 'todo',
        priority: 'p2',
        title: 'Task',
        description: '',
        due_date: null,
        start_date: null,
        estimation: null,
        number: 1,
        metadata: null,
        updated_at: new Date(),
      };
      let overlapRan = false;
      let secondDispatchCalled = false;
      let rowLockCalls = 0;

      const triggerHumanAssign = async () => {
        if (overlapRan) return;
        overlapRan = true;
        configureDispatchSelects();
        await dispatchAgentEmployeeTask({
          taskId: TASK_ID,
          orgId: ORG_ID,
          assigneeUserId: AGENT_USER_ID,
          assignedBy: HUMAN_USER_ID,
          assignmentRevisionId: 'rev-human-queued',
        });
        liveRow = {
          ...liveRow,
          assignee_id: AGENT_USER_ID,
          metadata: { size: 'M', [key]: 'rev-human-queued' },
        };
        persistedTaskMetadata = liveRow.metadata;
      };

      const mockDb: any = {
        transaction: async (fn: (tx: any) => Promise<any>) => fn(mockDb),
        select: () => {
          let table: unknown;
          const rows = () => (
            table === schema.orgMembers ? [{ id: 'om-1' }]
              : table === schema.projects ? [{ prefix: 'DE', name: 'Design' }]
                : table === schema.users ? [{ name: 'Studio' }]
                  : [structuredClone(liveRow)]
          );
          const q: any = {
            from: (t: unknown) => { table = t; return q; },
            where: () => q,
            innerJoin: () => q,
            leftJoin: () => q,
            limit: async () => rows(),
            orderBy: () => q,
            for: async (mode: string) => {
              if (mode === (dispatchPath === 'personal_mcp' ? 'no key update' : 'update')) rowLockCalls += 1;
              return rows();
            },
            then: (yes: any, no: any) => Promise.resolve(rows()).then(yes, no),
          };
          return q;
        },
        update: (table: unknown) => ({
          set: (patch: Record<string, any>) => ({
            where: () => {
              if (table === schema.tasks) {
                const nextMeta = 'metadata' in patch
                  ? applyMetadataSql(patch.metadata, { assignee_id: liveRow.assignee_id, metadata: liveRow.metadata })
                  : liveRow.metadata;
                liveRow = { ...liveRow, ...patch, metadata: nextMeta };
                persistedTaskMetadata = liveRow.metadata;
              }
              return {
                returning: async () => [structuredClone(liveRow)],
                then: (yes: any, no: any) => Promise.resolve([]).then(yes, no),
              };
            },
          }),
        }),
        delete: () => ({ where: async () => [] }),
        insert: () => ({ values: () => ({ returning: async () => [], then: (yes: any, no: any) => Promise.resolve([]).then(yes, no) }) }),
      };

      const dispatchScope = {
        ...schema,
        isTaskStatus: priorityTools.isTaskStatus,
        ...revTools,
        db: mockDb,
        eq: noop,
        and: noop,
        inArray: noop,
        requireScope: noop,
        bulkTaskUpdateSchema: { safeParse: (d: unknown) => ({ success: true, data: d }) },
        withIdempotency: async (_k: string, _a: unknown, _c: unknown, fn: () => Promise<unknown>) => fn(),
        userCanSeeTask: async () => true,
        inDeletedProject: async () => false,
        peopleViewer: async () => { await triggerHumanAssign(); return {}; },
        personalWorkAllowedSql,
        personVisibleSql: noop,
        visibleTaskCondition: noop,
        writableTaskCondition,
        resolveAssignableAssigneeId: async (id: string) => { await triggerHumanAssign(); return { id }; },
        resolveAssigneeWithMatches: async () => { await triggerHumanAssign(); return { ok: true, value: { id: AGENT_USER_ID, name: 'Studio' } }; },
        withoutHiddenParent: async (r: unknown) => r,
        textResult: (r: unknown) => r,
        errorResult: (m: string) => { throw new Error(m); },
        spawnNextRecurringTaskIfNeeded: noop,
        clearAdditionalAssigneeForPrimary: async () => [],
        publishTaskChannelEventForAssignee: noop,
        isRecurrenceTerminalStatus: () => false,
        emitOrgTaskEvent: noop,
        getIO: noop,
        logAuditEvent: noop,
        orgId: ORG_ID,
        userId: HUMAN_USER_ID,
        actionId: 'act-assign',
        agentEmployeeId: null,
        dispatchAgentEmployeeTask: async () => {
          secondDispatchCalled = true;
          throw new Error('redundant dispatch should never be called on same-owner overlap');
        },
      };

      if (dispatchPath === 'personal_mcp') {
        const mcpUpdate = bind(humanUpdateCode, dispatchScope, 'humanTaskUpdate');
        await mcpUpdate({ task_id: TASK_ID, patch: { assignee_id: AGENT_USER_ID } }, { org_id: ORG_ID, user_id: HUMAN_USER_ID });
      } else if (dispatchPath === 'bulk') {
        const bulk = bind(bulkCode, dispatchScope, 'bulkUpdateTasks');
        await bulk({ task_ids: [TASK_ID], updates: { assignee_id: AGENT_USER_ID } }, { orgId: ORG_ID, userId: HUMAN_USER_ID });
      } else {
        const assign = bind(`async function run(params){ switch('assign_task') { ${assignBranch} } }`, dispatchScope, 'run');
        const res = await assign({ resolved_task_id: TASK_ID, assignee_name: 'Studio' });
        assert.equal(res.success, true);
      }

      assert.equal(overlapRan, true, `${dispatchPath}: overlap hook must execute`);
      assert.equal(rowLockCalls, 1, `${dispatchPath}: must lock the live row`);
      assert.equal(secondDispatchCalled, false, `${dispatchPath}: must skip redundant dispatch on same-owner overlap`);
      assert.equal(liveRow.metadata?.[key], 'rev-human-queued', `${dispatchPath}: original revision must stay intact`);
      assert.equal(enqueuedJobs.length, 1, `${dispatchPath}: only the human's original job should exist`);

      configureWorkerSelects([], { assignee_id: AGENT_USER_ID, status: 'todo', metadata: liveRow.metadata });
      await handleAgentEmployeeTask({ id: 'job-dispatch-overlap', name: 'agent-employee-task', data: enqueuedJobs[0]!.data });
      assert.equal(channelEventsByKey.size, 1, `${dispatchPath}: human job must publish 1 event`);
      assert.equal(insertedAgentActions.length, 1, `${dispatchPath}: human job must create 1 fallback`);
    }
  });

  test('bulkUpdateTasks excludes concurrently deleted tasks before lock and never spawns recurrence or dispatches work for them', async () => {
    const revTools = { ...await import('../src/lib/task-assignment-revision.js'), ...noTaskRules };
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const orm = await import('drizzle-orm');
    const schema = await import('@deft/db/schema');
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const ts = (await import('typescript')).default;

    const dialect = new PgDialect();
    const compileSql = (clause: any) => dialect.sqlToQuery(clause);
    const apiRoot = existsSync(resolve(process.cwd(), 'src/lib/task-bulk-update.ts'))
      ? process.cwd()
      : resolve(process.cwd(), '..');
    const sourceFor = (relPath: string, prefix: string) => {
      const src = readFileSync(resolve(apiRoot, 'src', relPath), 'utf8');
      const ast = ts.createSourceFile(relPath, src, ts.ScriptTarget.ES2022, true);
      const stmt = ast.statements.find((s) => s.getText(ast).startsWith(prefix));
      assert.ok(stmt, `Expected statement starting with ${prefix} in ${relPath}`);
      return stmt.getText(ast).replace(/^export /, '');
    };
    const bulkCode = `${sourceFor('lib/task-bulk-update.ts', 'function parseDate')}\n${sourceFor('lib/task-bulk-update.ts', 'export async function bulkUpdateTasks')}`;
    const compiled = ts.transpileModule(bulkCode, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;

    const key = revTools.TASK_ASSIGNMENT_REVISION_METADATA_KEY;

    async function runBulkDeleteScenario(mode: 'single' | 'mixed') {
      const rows = new Map<string, Record<string, any>>();
      rows.set('task-deleted', {
        id: 'task-deleted',
        org_id: ORG_ID,
        project_id: PROJECT_ID,
        assignee_id: HUMAN_USER_ID,
        status: 'todo',
        priority: 'p2',
        due_date: null,
        start_date: null,
        estimation: null,
        recurrence: 'weekly',
        is_deleted: false,
        created_by: HUMAN_USER_ID,
        metadata: { [key]: 'rev-del-orig' },
      });
      if (mode === 'mixed') {
        rows.set('task-already-agent', {
          id: 'task-already-agent',
          org_id: ORG_ID,
          project_id: PROJECT_ID,
          assignee_id: HUMAN_USER_ID, // flipped to AGENT_USER_ID before lock
          status: 'todo',
          priority: 'p2',
          due_date: null,
          start_date: null,
          estimation: null,
          recurrence: 'weekly',
          is_deleted: false,
          created_by: HUMAN_USER_ID,
          metadata: { [key]: 'rev-live-agent' },
        });
        rows.set('task-live-human', {
          id: 'task-live-human',
          org_id: ORG_ID,
          project_id: PROJECT_ID,
          assignee_id: HUMAN_USER_ID,
          status: 'todo',
          priority: 'p2',
          due_date: null,
          start_date: null,
          estimation: null,
          recurrence: 'weekly',
          is_deleted: false,
          created_by: HUMAN_USER_ID,
          metadata: { [key]: 'rev-live-human' },
        });
      }

      const updateWhereSqls: string[] = [];
      const activityInserted: Array<Record<string, any>> = [];
      const dispatchedTaskIds: string[] = [];
      const spawnedRecurrenceIds: string[] = [];
      const emittedEvents: Array<{ event: string; payload: any }> = [];
      let concurrentMutationRan = false;

      const runConcurrentMutation = () => {
        if (concurrentMutationRan) return;
        concurrentMutationRan = true;
        // Another user deletes task-deleted before the bulk transaction locks it.
        rows.get('task-deleted')!.is_deleted = true;
        if (mode === 'mixed') {
          // And assigns task-already-agent to AGENT_USER_ID concurrently.
          rows.get('task-already-agent')!.assignee_id = AGENT_USER_ID;
        }
      };

      const applyMeta = (expr: any, oldMeta: Record<string, unknown> | null) => {
        if (!expr?.queryChunks) return expr;
        const q = compileSql(expr);
        const norm = q.sql.replaceAll('"', '');
        assert.equal(
          norm,
          "jsonb_set(COALESCE(tasks.metadata, '{}'::jsonb) - '_agent_dispatch_notice', '{_agent_assignment_revision_id}', to_jsonb($1::text), true)",
        );
        return { ...(oldMeta ?? {}), [key]: q.params[0] };
      };

      const mockDb: any = {
        transaction: async (fn: (tx: any) => Promise<any>) => fn(mockDb),
        select: () => {
          let table: unknown;
          const liveTasks = () => [...rows.values()].filter((r) => !r.is_deleted).map((r) => structuredClone(r));
          const q: any = {
            from: (t: unknown) => { table = t; return q; },
            innerJoin: () => q,
            leftJoin: () => q,
            where: () => q,
            orderBy: () => q,
            for: async () => (table === schema.tasks ? liveTasks() : []),
            then: (yes: any, no: any) => Promise.resolve(table === schema.tasks ? liveTasks() : []).then(yes, no),
          };
          return q;
        },
        update: (table: unknown) => ({
          set: (patch: Record<string, any>) => ({
            where: (cond: any) => {
              assert.equal(table, schema.tasks);
              const q = compileSql(cond);
              const norm = q.sql.replaceAll('"', '');
              updateWhereSqls.push(norm);
              assert.match(norm, /tasks\.is_deleted = \$\d+/, 'bulk task UPDATE must exclude deleted rows in SQL');
              const matchingIds = [...rows.values()]
                .filter((r) => !r.is_deleted && q.params.includes(r.id))
                .map((r) => r.id);
              const updated: Array<{ id: string }> = [];
              for (const id of matchingIds) {
                const cur = rows.get(id)!;
                const nextMeta = 'metadata' in patch ? applyMeta(patch.metadata, cur.metadata) : cur.metadata;
                rows.set(id, { ...cur, ...patch, metadata: nextMeta });
                updated.push({ id });
              }
              return { returning: async () => updated };
            },
          }),
        }),
        delete: () => ({ where: async () => [] }),
        insert: (table: unknown) => ({
          values: (vals: any) => {
            if (table === schema.taskActivity) {
              activityInserted.push(...(Array.isArray(vals) ? vals : [vals]));
            }
            return {
              onConflictDoNothing: async () => [],
              then: (yes: any, no: any) => Promise.resolve([]).then(yes, no),
            };
          },
        }),
      };

      const scope = {
        ...schema,
        ...revTools,
        ...orm,
        db: mockDb,
        bulkTaskUpdateSchema: { safeParse: (d: unknown) => ({ success: true, data: d }) },
        visibleTaskCondition: () => orm.sql.raw('true'),
        BulkTaskUpdateError: Error,
        getProjectResolvedConfig: async () => null,
        isValidTransition: () => true,
        resolveAssignableAssigneeId: async (id: string) => {
          runConcurrentMutation();
          return { id };
        },
        taskDispatchNotice: async () => null,
        dispatchAgentEmployeeTask: async (p: { taskId: string }) => {
          dispatchedTaskIds.push(p.taskId);
          return { queued: true };
        },
        isRecurrenceTerminalStatus: (s: unknown) => s === 'done' || s === 'cancelled',
        spawnNextRecurringTaskIfNeeded: async (p: { task: { id: string } }) => {
          spawnedRecurrenceIds.push(p.task.id);
          return { created: true, nextTaskId: `next-${p.task.id}` };
        },
        createNotificationIfAllowed: async () => null,
        clearAdditionalAssigneeForPrimary: async () => [],
        emitToUser: () => {},
        emitOrgTaskEvent: (_orgId: string, event: string, payload: any) => {
          emittedEvents.push({ event, payload });
        },
      };

      const bulkUpdate = new Function(...Object.keys(scope), `${compiled}; return bulkUpdateTasks`)(...Object.values(scope));
      const result = await bulkUpdate(
        { task_ids: [...rows.keys()], updates: { assignee_id: AGENT_USER_ID, status: 'done' } },
        { orgId: ORG_ID, userId: HUMAN_USER_ID },
      );

      assert.equal(concurrentMutationRan, true);
      // In BOTH single and mixed mode, the deleted task must never be updated, logged, dispatched, or respawned.
      const deletedRow = rows.get('task-deleted')!;
      assert.equal(deletedRow.is_deleted, true);
      assert.equal(deletedRow.status, 'todo');
      assert.equal(deletedRow.assignee_id, HUMAN_USER_ID);
      assert.equal(deletedRow.metadata[key], 'rev-del-orig');
      assert.equal(result.updated_ids.includes('task-deleted'), false);
      assert.equal(dispatchedTaskIds.includes('task-deleted'), false);
      assert.equal(spawnedRecurrenceIds.includes('task-deleted'), false);
      assert.equal(activityInserted.some((a) => a.task_id === 'task-deleted'), false);

      if (mode === 'single') {
        assert.equal(result.updated, 0);
        assert.deepEqual(result.updated_ids, []);
        assert.equal(updateWhereSqls.length, 0);
        assert.equal(dispatchedTaskIds.length, 0);
        assert.equal(spawnedRecurrenceIds.length, 0);
        assert.equal(emittedEvents.length, 0);
      } else {
        assert.equal(result.updated, 2);
        assert.deepEqual([...result.updated_ids].sort(), ['task-already-agent', 'task-live-human']);
        // task-already-agent kept its existing revision & was NOT re-dispatched, while its status became done + respawned
        assert.equal(rows.get('task-already-agent')!.status, 'done');
        assert.equal(rows.get('task-already-agent')!.metadata[key], 'rev-live-agent');
        // task-live-human got assigned + advanced revision + dispatched + respawned
        assert.equal(rows.get('task-live-human')!.status, 'done');
        assert.equal(rows.get('task-live-human')!.assignee_id, AGENT_USER_ID);
        assert.notEqual(rows.get('task-live-human')!.metadata[key], 'rev-live-human');
        assert.deepEqual(dispatchedTaskIds, ['task-live-human']);
        assert.deepEqual([...spawnedRecurrenceIds].sort(), ['task-already-agent', 'task-live-human']);
        // The change once, and each next task once.
        const changes = emittedEvents.filter((one) => one.event !== 'task:created');
        assert.equal(changes.length, 1);
        assert.deepEqual([...changes[0]!.payload.task_ids].sort(), ['task-already-agent', 'task-live-human']);
        assert.deepEqual(emittedEvents.filter((one) => one.event === 'task:created').map((one) => one.payload.id).sort(), ['next-task-already-agent', 'next-task-live-human']);
      }
    }

    await runBulkDeleteScenario('single');
    await runBulkDeleteScenario('mixed');
  });

  test('bulkUpdateTasks revalidates status transitions under lock and derives activity old_value from locked live rows', async () => {
    const revTools = { ...await import('../src/lib/task-assignment-revision.js'), ...noTaskRules };
    const { getProjectResolvedConfig } = await import('../src/lib/project-resolved-config.js');
    const { isValidTransition } = await import('../src/lib/task-status-machine.js');
    const orm = await import('drizzle-orm');
    const schema = await import('@deft/db/schema');
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const ts = (await import('typescript')).default;

    const apiRoot = existsSync(resolve(process.cwd(), 'src/lib/task-bulk-update.ts'))
      ? process.cwd()
      : resolve(process.cwd(), '..');
    const sourceFor = (relPath: string, prefix: string) => {
      const src = readFileSync(resolve(apiRoot, 'src', relPath), 'utf8');
      const ast = ts.createSourceFile(relPath, src, ts.ScriptTarget.ES2022, true);
      const stmt = ast.statements.find((s) => s.getText(ast).startsWith(prefix));
      assert.ok(stmt, `Expected statement starting with ${prefix} in ${relPath}`);
      return stmt.getText(ast).replace(/^export /, '');
    };
    const bulkCode = `${sourceFor('lib/task-bulk-update.ts', 'function parseDate')}\n${sourceFor('lib/task-bulk-update.ts', 'export async function bulkUpdateTasks')}`;
    const compiled = ts.transpileModule(bulkCode, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;

    class TestBulkError extends Error {
      code: string;
      status: number;
      constructor(message: string, code: string, status = 400) {
        super(message);
        this.code = code;
        this.status = status;
      }
    }

    const scenarios: Array<{
      competingStatus: 'backlog' | 'cancelled' | 'in_review' | 'done';
      competingAssignee?: string;
      expectRejected: boolean;
      expectFinalStatus: string;
      expectActivityOldStatus?: string;
      expectActivityOldAssignee?: string;
      expectRecurrenceSpawns: number;
    }> = [
      { competingStatus: 'backlog', expectRejected: false, expectFinalStatus: 'done', expectActivityOldStatus: 'backlog', expectRecurrenceSpawns: 1 },
      { competingStatus: 'cancelled', expectRejected: true, expectFinalStatus: 'cancelled', expectRecurrenceSpawns: 0 },
      {
        competingStatus: 'in_review',
        competingAssignee: 'user-bob',
        expectRejected: false,
        expectFinalStatus: 'done',
        expectActivityOldStatus: 'in_review',
        expectActivityOldAssignee: 'user-bob',
        expectRecurrenceSpawns: 1,
      },
      { competingStatus: 'done', expectRejected: false, expectFinalStatus: 'done', expectRecurrenceSpawns: 0 },
    ];

    const resolvedConfig = await getProjectResolvedConfig(PROJECT_ID);

    for (const sc of scenarios) {
      let liveRow: Record<string, any> = {
        id: TASK_ID,
        org_id: ORG_ID,
        project_id: PROJECT_ID,
        assignee_id: HUMAN_USER_ID,
        status: 'in_progress',
        priority: 'p2',
        due_date: null,
        start_date: null,
        estimation: null,
        recurrence: 'weekly',
        is_deleted: false,
        created_by: HUMAN_USER_ID,
        metadata: null,
      };
      const activityInserted: Array<Record<string, any>> = [];
      let recurrenceSpawns = 0;
      let competingRan = false;

      const runCompetingEdit = () => {
        if (competingRan) return;
        competingRan = true;
        liveRow = {
          ...liveRow,
          status: sc.competingStatus,
          ...(sc.competingAssignee ? { assignee_id: sc.competingAssignee } : {}),
        };
      };

      const mockDb: any = {
        transaction: async (fn: (tx: any) => Promise<any>) => fn(mockDb),
        select: () => {
          const rows = () => [structuredClone(liveRow)];
          const q: any = {
            from: () => q,
            innerJoin: () => q,
            leftJoin: () => q,
            where: () => q,
            orderBy: () => q,
            for: async () => rows(),
            then: (yes: any, no: any) => Promise.resolve(rows()).then(yes, no),
          };
          return q;
        },
        update: () => ({
          set: (patch: Record<string, any>) => ({
            where: () => {
              liveRow = { ...liveRow, ...patch };
              return { returning: async () => [{ id: TASK_ID }] };
            },
          }),
        }),
        delete: () => ({ where: async () => [] }),
        insert: (table: unknown) => ({
          values: (vals: any) => {
            if (table === schema.taskActivity) {
              activityInserted.push(...(Array.isArray(vals) ? vals : [vals]));
            }
            return {
              onConflictDoNothing: async () => [],
              then: (yes: any, no: any) => Promise.resolve([]).then(yes, no),
            };
          },
        }),
      };

      const scope = {
        ...schema,
        ...revTools,
        ...orm,
        db: mockDb,
        bulkTaskUpdateSchema: { safeParse: (d: unknown) => ({ success: true, data: d }) },
        visibleTaskCondition: () => orm.sql.raw('true'),
        BulkTaskUpdateError: TestBulkError,
        getProjectResolvedConfig: async () => {
          runCompetingEdit();
          return resolvedConfig;
        },
        isValidTransition,
        resolveAssignableAssigneeId: async (id: string) => ({ id }),
        dispatchAgentEmployeeTask: async () => ({ queued: true }),
        taskDispatchNotice: async () => null,
        isRecurrenceTerminalStatus: (s: unknown) => s === 'done' || s === 'cancelled',
        spawnNextRecurringTaskIfNeeded: async () => {
          recurrenceSpawns += 1;
          return { created: true, nextTaskId: 'next-1' };
        },
        createNotificationIfAllowed: async () => null,
        clearAdditionalAssigneeForPrimary: async () => [],
        emitToUser: () => {},
        emitOrgTaskEvent: () => {},
      };

      const bulkUpdate = new Function(...Object.keys(scope), `${compiled}; return bulkUpdateTasks`)(...Object.values(scope));
      const payload = sc.competingAssignee
        ? { task_ids: [TASK_ID], updates: { status: 'done', assignee_id: AGENT_USER_ID } }
        : { task_ids: [TASK_ID], updates: { status: 'done' } };

      if (sc.expectRejected) {
        await assert.rejects(
          () => bulkUpdate(payload, { orgId: ORG_ID, userId: HUMAN_USER_ID }),
          (err: any) => err?.code === 'INVALID_STATUS_TRANSITION',
          `competing ${sc.competingStatus} -> done must be rejected under lock`,
        );
        assert.equal(liveRow.status, sc.expectFinalStatus);
        assert.equal(activityInserted.length, 0);
        assert.equal(recurrenceSpawns, 0);
      } else {
        await bulkUpdate(payload, { orgId: ORG_ID, userId: HUMAN_USER_ID });
        assert.equal(liveRow.status, sc.expectFinalStatus);
        assert.equal(recurrenceSpawns, sc.expectRecurrenceSpawns);
        if (sc.expectActivityOldStatus) {
          const statusLog = activityInserted.find((a) => a.action === 'status_changed');
          assert.ok(statusLog, 'expected status_changed activity entry');
          assert.equal(statusLog.old_value, sc.expectActivityOldStatus);
          assert.equal(statusLog.new_value, 'done');
        } else {
          assert.equal(activityInserted.filter((a) => a.action === 'status_changed').length, 0);
        }
        if (sc.expectActivityOldAssignee) {
          const assignLog = activityInserted.find((a) => a.action === 'assigned');
          assert.ok(assignLog, 'expected assigned activity entry');
          assert.equal(assignLog.old_value, sc.expectActivityOldAssignee);
          assert.equal(assignLog.new_value, AGENT_USER_ID);
        }
      }
    }
  });

  test('REST PATCH /api/tasks/:id deduplicates overlapping status automation, returns live row, and rejects concurrently deleted tasks with 404', async () => {
    const revTools = { ...await import('../src/lib/task-assignment-revision.js'), ...noTaskRules };
    const { getProjectResolvedConfig } = await import('../src/lib/project-resolved-config.js');
    const { isValidTransition, allowedNextStatuses } = await import('../src/lib/task-status-machine.js');
    const orm = await import('drizzle-orm');
    const schema = await import('@deft/db/schema');
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const ts = (await import('typescript')).default;

    const apiRoot = existsSync(resolve(process.cwd(), 'src/routes/tasks.ts'))
      ? process.cwd()
      : resolve(process.cwd(), '..');
    const rawTasksRoute = readFileSync(resolve(apiRoot, 'src/routes/tasks.ts'), 'utf8');
    const ast = ts.createSourceFile('routes/tasks.ts', rawTasksRoute, ts.ScriptTarget.ES2022, true);
    const patchStmt = ast.statements.find((s) => s.getText(ast).startsWith("taskRoutes.patch('/:id'"));
    assert.ok(patchStmt, 'Expected PATCH /:id handler in routes/tasks.ts');
    const compiledPatch = ts.transpileModule(patchStmt.getText(ast), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;

    const resolvedConfig = await getProjectResolvedConfig(PROJECT_ID);

    async function buildHarness(initialUpdatedAt: Date) {
      let liveRow: Record<string, any> = {
        id: TASK_ID,
        org_id: ORG_ID,
        project_id: PROJECT_ID,
        assignee_id: AGENT_USER_ID,
        status: 'in_progress',
        priority: 'p2',
        title: 'Release checklist',
        description: null,
        number: 7,
        recurrence: 'weekly',
        is_deleted: false,
        created_by: HUMAN_USER_ID,
        metadata: null,
        updated_at: initialUpdatedAt,
      };
      const counts = {
        statusWrites: 0,
        recurrences: 0,
        effectJobs: 0,
        lines: 0,
        releasedJobs: 0,
        ruleStarts: 0,
        releasedRules: 0,
        activities: 0,
      };
      let onBeforeLock: (() => Promise<void> | void) | null = null;
      let patchHandler: any;

      const mockDb: any = {
        transaction: async (fn: (tx: any) => Promise<any>) => {
          if (onBeforeLock) {
            const hook = onBeforeLock;
            onBeforeLock = null;
            await hook();
          }
          return fn(mockDb);
        },
        select: () => {
          let table: unknown;
          const rows = () => {
            if (table === schema.tasks) return liveRow.is_deleted ? [] : [structuredClone(liveRow)];
            if (table === schema.users) return [{ name: 'Ana' }];
            return [];
          };
          const q: any = {
            from: (t: unknown) => { table = t; return q; },
            where: () => q,
            innerJoin: () => q,
            leftJoin: () => q,
            orderBy: () => q,
            limit: async () => rows(),
            for: async () => rows(),
            then: (yes: any, no: any) => Promise.resolve(rows()).then(yes, no),
          };
          return q;
        },
        update: (table: unknown) => ({
          set: (patch: Record<string, any>) => ({
            where: () => {
              if (table === schema.tasks) {
                if (liveRow.is_deleted) {
                  return { returning: async () => [] };
                }
                if ('status' in patch) counts.statusWrites += 1;
                liveRow = { ...liveRow, ...patch, updated_at: new Date(liveRow.updated_at.getTime() + 1000) };
                return { returning: async () => [structuredClone(liveRow)] };
              }
              return { returning: async () => [] };
            },
          }),
        }),
        delete: () => ({ where: async () => [] }),
        insert: (table: unknown) => ({
          values: (vals: any) => {
            if (table === schema.taskActivity) {
              const items = Array.isArray(vals) ? vals : [vals];
              counts.activities += items.length;
              return { returning: async () => items.map((it: any, idx: number) => ({ id: `act-${idx}`, action: it.action, field: it.field })) };
            }
            return { returning: async () => [] };
          },
        }),
      };

      const scope = {
        ...schema,
        ...revTools,
        ...orm,
        db: mockDb,
        CHANGED_TASK: {},
        taskRoutes: { patch: (_p: string, h: any) => { patchHandler = h; } },
        updateTaskSchema: { safeParse: (d: unknown) => ({ success: true, data: d }) },
        getVisibleTaskWithProject: async () => (liveRow.is_deleted ? null : { task: structuredClone(liveRow), project: { prefix: 'DE', name: 'Design' } }),
        getVisibleTaskForOrg: async () => (liveRow.is_deleted ? null : structuredClone(liveRow)),
        getProjectResolvedConfig: async () => resolvedConfig,
        isValidTransition,
        allowedNextStatuses,
        validateAssignableAssigneeId: async (id: string) => id,
        // Who may see it under the lock: test/task-expected-values-db.test.ts asks the real database.
        visibleTaskSql: () => undefined,
        resolveAttentionBySource: async () => undefined,
        nativeMentionsEnabled: () => true,
        spawnNextRecurringTaskIfNeeded: async (p: { nextStatus: unknown }) => {
          if (p.nextStatus === 'done' || p.nextStatus === 'cancelled') counts.recurrences += 1;
          return { created: Boolean(p.nextStatus), nextTaskId: 'next-1' };
        },
        emitOrgTaskEvent: () => {},
        emitToUser: () => {},
        createNotificationIfAllowed: async () => null,
        noticeSenderName: async () => 'Ana',
        taskDispatchNotice: async () => null,
        withoutHiddenParent: async (r: unknown) => r,
        taskAudienceChanged: () => false,
        enqueueTaskStatusEffects: async (_tx: unknown, effects: { new_status: string }, options: { hold: boolean }) => {
          assert.deepEqual([effects.new_status, options.hold], ['done', true]);
          counts.effectJobs += 1;
          return 'effects-1';
        },
        writeTaskStatusLines: async (_tx: unknown, change: { task_key: string; new_status: string }) => {
          assert.deepEqual([change.task_key, change.new_status], ['DE-7', 'done']);
          counts.lines += 1;
          return [];
        },
        releaseTaskStatusEffects: async () => { counts.releasedJobs += 1; },
        startTaskRules: async (_tx: unknown, input: { changes: Array<{ start: string; status?: string }>; hold: boolean }) => {
          assert.deepEqual([input.changes.map((change) => [change.start, change.status]), input.hold], [[['task.status_changed', 'done']], true]);
          counts.ruleStarts += 1;
          return ['rule-1'];
        },
        releaseTaskRules: async (_org: string, ids: string[]) => { counts.releasedRules += ids.length; },
        dispatchAgentEmployeeTask: async () => ({ queued: true }),
      };

      new Function(...Object.keys(scope), compiledPatch)(...Object.values(scope));
      const callPatch = async (body: Record<string, unknown>) => patchHandler({
        get: () => ({ id: HUMAN_USER_ID, org_id: ORG_ID }),
        req: { param: () => TASK_ID, json: async () => body },
        json: (payload: any, status = 200) => ({ status, body: payload }),
      });
      return {
        callPatch,
        counts,
        getRow: () => liveRow,
        setBeforeLock: (fn: () => Promise<void> | void) => { onBeforeLock = fn; },
      };
    }

    // 1. Overlapping "Done" completions: 1 write, 1 recurrence, 1 line in linked spaces, 1 job for the workflow and
    //    agent event (test/task-status-effects-db.test.ts runs it), and delayed request returns live status 'done' (never stale 'in_progress').
    {
      const h = await buildHarness(new Date('2026-05-01T10:00:00.000Z'));
      h.setBeforeLock(async () => {
        const first = await h.callPatch({ status: 'done' });
        assert.equal(first.status, 200);
        assert.equal(first.body.status, 'done');
      });
      const delayed = await h.callPatch({ status: 'done' });
      assert.equal(delayed.status, 200);
      assert.equal(delayed.body.status, 'done', 'delayed overlapping PATCH must return live stored status');
      assert.deepEqual(h.counts, {
        statusWrites: 1,
        recurrences: 1,
        effectJobs: 1,
        lines: 1,
        releasedJobs: 1,
        ruleStarts: 1,
        releasedRules: 1,
        activities: 1,
      });
    }

    // 2. Concurrent deletion before lock (transactional status PATCH) -> 404 NOT_FOUND & zero side effects
    {
      const h = await buildHarness(new Date('2026-05-01T10:00:00.000Z'));
      h.setBeforeLock(() => { h.getRow().is_deleted = true; });
      const res = await h.callPatch({ status: 'done' });
      assert.equal(res.status, 404);
      assert.equal(res.body.code, 'NOT_FOUND');
      assert.equal(h.getRow().status, 'in_progress');
      assert.deepEqual(h.counts, {
        statusWrites: 0,
        recurrences: 0,
        effectJobs: 0,
        lines: 0,
        releasedJobs: 0,
        ruleStarts: 0,
        releasedRules: 0,
        activities: 0,
      });
    }

    // 3. Version-checked concurrent PATCH still returns 409 TASK_STALE
    {
      const t0 = new Date('2026-05-01T10:00:00.000Z');
      const h = await buildHarness(t0);
      h.setBeforeLock(() => {
        h.getRow().updated_at = new Date(t0.getTime() + 5000);
      });
      const res = await h.callPatch({ status: 'done', expected_updated_at: t0.toISOString() });
      assert.equal(res.status, 409);
      assert.equal(res.body.code, 'TASK_STALE');
      assert.equal(h.counts.statusWrites, 0);
      assert.equal(h.counts.effectJobs, 0);
    }
  });

  test('Personal MCP (task_update, task_transition) and Employee MCP (executeTaskUpdate) enforce locked status transitions, reject deleted tasks, and deduplicate automation', async () => {
    const revTools = { ...await import('../src/lib/task-assignment-revision.js'), ...noTaskRules };
    const priorityTools = await import('../src/lib/task-priority.js');
    const { getProjectResolvedConfig } = await import('../src/lib/project-resolved-config.js');
    const { isValidTransition, allowedNextStatuses } = await import('../src/lib/task-status-machine.js');
    const { refusedMoveCopy } = await import('../src/lib/agent-approval-copy.js');
    const orm = await import('drizzle-orm');
    const schema = await import('@deft/db/schema');
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const ts = (await import('typescript')).default;

    const apiRoot = existsSync(resolve(process.cwd(), 'src/lib/mcp-tools/writes.ts'))
      ? process.cwd()
      : resolve(process.cwd(), '..');
    const sourceFor = (relPath: string, prefix: string) => {
      const src = readFileSync(resolve(apiRoot, 'src', relPath), 'utf8');
      const ast = ts.createSourceFile(relPath, src, ts.ScriptTarget.ES2022, true);
      const stmt = ast.statements.find((s) => s.getText(ast).startsWith(prefix));
      assert.ok(stmt, `Expected statement starting with ${prefix} in ${relPath}`);
      return stmt.getText(ast).replace(/^export /, '');
    };
    const bind = (source: string, scope: Record<string, unknown>, expr: string) => {
      const compiled = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
      return new Function(...Object.keys(scope), `${compiled}; return ${expr}`)(...Object.values(scope));
    };

    const resolvedConfig = await getProjectResolvedConfig(PROJECT_ID);
    const humanUpdateSrc = humanTaskToolSource(sourceFor, 'humanTaskUpdate');
    const humanTransSrc = humanTaskToolSource(sourceFor, 'humanTaskTransition');
    const empUpdateSrc = [
      'export async function loadAccessibleTaskForEmployee',
      'export async function executeTaskUpdate',
    ].map((p) => sourceFor('lib/mcp-tools/writes.ts', p)).join('\n')
      .replaceAll("await import('../../socket.js')", '({ emitOrgTaskEvent: () => {} })');

    function buildMcpHarness(initialStatus: string) {
      let liveRow: Record<string, any> = {
        id: TASK_ID,
        org_id: ORG_ID,
        project_id: PROJECT_ID,
        assignee_id: AGENT_USER_ID,
        status: initialStatus,
        priority: 'p2',
        title: 'MCP task',
        description: '',
        due_date: null,
        number: 9,
        recurrence: 'weekly',
        is_deleted: false,
        created_by: HUMAN_USER_ID,
        metadata: null,
        updated_at: new Date(),
      };
      const counts = { writes: 0, recurrences: 0, workflows: 0, channelEvents: 0, activities: 0 };
      const channelEventKeys: string[] = [];
      let activitySeq = 0;
      let onBeforeLock: (() => Promise<void> | void) | null = null;
      const mockDb: any = {
        transaction: async (fn: (tx: any) => Promise<any>) => {
          if (onBeforeLock) {
            const hook = onBeforeLock;
            onBeforeLock = null;
            await hook();
          }
          return fn(mockDb);
        },
        select: () => {
          let table: unknown;
          const rows = () => {
            if (table === schema.tasks) return liveRow.is_deleted ? [] : [structuredClone(liveRow)];
            if (table === schema.projects) return [{ prefix: 'DE', name: 'Design' }];
            return [];
          };
          const q: any = {
            from: (t: unknown) => { table = t; return q; },
            innerJoin: () => q,
            leftJoin: () => q,
            where: () => q,
            orderBy: () => q,
            limit: async () => rows(),
            for: async () => rows(),
            then: (yes: any, no: any) => Promise.resolve(rows()).then(yes, no),
          };
          return q;
        },
        update: (table: unknown) => ({
          set: (patch: Record<string, any>) => ({
            where: () => {
              if (table === schema.tasks) {
                if (liveRow.is_deleted) return { returning: async () => [] };
                counts.writes += 1;
                liveRow = { ...liveRow, ...patch };
                return { returning: async () => [structuredClone(liveRow)] };
              }
              return { returning: async () => [] };
            },
          }),
        }),
        insert: (table: unknown) => ({
          values: (vals: any) => {
            const items = Array.isArray(vals) ? vals : [vals];
            const returned = items.map((it: any) => ({ id: `act-${++activitySeq}`, action: it.action }));
            if (table === schema.taskActivity) {
              counts.activities += items.length;
            }
            return {
              returning: async () => returned,
              then: (yes: any, no: any) => Promise.resolve(returned).then(yes, no),
            };
          },
        }),
      };

      const scope = {
        ...schema,
        ...revTools,
        ...priorityTools,
        ...orm,
        db: mockDb,
        requireScope: () => null,
        withIdempotency: async (_k: string, _a: unknown, _c: unknown, fn: () => Promise<unknown>) => fn(),
        userCanSeeTask: async () => !liveRow.is_deleted,
        inDeletedProject: async () => false,
        withoutHiddenParent: async (r: unknown) => r,
        textResult: (data: unknown) => ({ isError: false, data }),
        errorResult: (error: string) => ({ isError: true, error }),
        taskReference: (p: string | null, n: number) => `${p ?? ''}-${n}`,
        getProjectResolvedConfig: async () => resolvedConfig,
        isValidTransition,
        allowedNextStatuses,
        spawnNextRecurringTaskIfNeeded: async () => {
          counts.recurrences += 1;
          return { created: true, nextTaskId: 'next-mcp-1' };
        },
        publishTaskChannelEventForAssignee: async (input: { idempotencyKey: string }) => {
          if (!channelEventKeys.includes(input.idempotencyKey)) {
            channelEventKeys.push(input.idempotencyKey);
            counts.channelEvents += 1;
          }
        },
        dispatchAgentEmployeeTask: async () => ({ queued: true }),
        peopleViewer: async () => ({}),
        personalWorkAllowedSql,
        personVisibleSql: () => orm.sql.raw('true'),
        visibleTaskCondition: () => orm.sql.raw('true'),
        currentAgentChannelEventAuthoritySql: () => orm.sql.raw('true'),
        employeeUserId: async () => 'user-emp',
        loadEmployeeProjectAccess: async () => ({ resolved: true, userId: 'user-emp', unrestricted: true }),
        employeeProjectAccessAllows: () => true,
        employeeMentionWriteError: () => null,
        saveAgentMentions: async () => ({}),
        invalidatePlatformContextCacheFor: () => {},
        QUEUE_NAMES: { AGENT_JOBS: 'agent-jobs' },
        enqueue: async () => {},
        startTaskRules: async (tx: unknown, input: { changes: unknown[] }) => {
          assert.equal(tx, mockDb, 'in the transaction of the change');
          counts.workflows += input.changes.length;
          return [];
        },
        parseDueDate: () => null,
        ...proposalBasis,
        writableTaskCondition,
        clearAdditionalAssigneeForPrimary: async () => [],
        taskVisibleToAudienceSql,
      };

      const humanUpdate = bind(humanUpdateSrc, scope, 'humanTaskUpdate');
      const humanTransition = bind(humanTransSrc, scope, 'humanTaskTransition');
      const empUpdate = bind(empUpdateSrc, scope, 'executeTaskUpdate');
      return {
        humanUpdate,
        humanTransition,
        empUpdate,
        counts,
        channelEventKeys,
        getRow: () => liveRow,
        setBeforeLock: (fn: () => Promise<void> | void) => { onBeforeLock = fn; },
      };
    }

    const humanCtx = { org_id: ORG_ID, user_id: HUMAN_USER_ID };
    const empCtx = { org_id: ORG_ID, employee_id: 'emp-1', trust_level: 'autonomous' };

    // 1. Personal MCP rejects cancelled -> done (no writes, no recurrence)
    for (const badInitial of ['cancelled']) {
      for (const tool of ['humanUpdate', 'humanTransition'] as const) {
        const h = buildMcpHarness(badInitial);
        const res = tool === 'humanUpdate'
          ? await h.humanUpdate({ task_id: TASK_ID, patch: { status: 'done' } }, humanCtx)
          : await h.humanTransition({ task_id: TASK_ID, status: 'done' }, humanCtx);
        assert.equal(res.isError, true, `${tool} must reject ${badInitial} -> done`);
        assert.match(res.error, /INVALID_TRANSITION/);
        assert.equal(h.getRow().status, badInitial);
        assert.equal(h.counts.writes, 0);
        assert.equal(h.counts.recurrences, 0);
        assert.equal(h.counts.channelEvents, 0);
      }
    }

    // 2. All 3 MCP writers: done on a task cancelled before the lock is rejected;
    //    concurrent deletion before lock fails closed; overlapping Done deduplicates side effects.
    for (const writer of ['humanUpdate', 'humanTransition', 'empUpdate'] as const) {
      const invokeDone = async (h: ReturnType<typeof buildMcpHarness>) => (
        writer === 'humanUpdate'
          ? h.humanUpdate({ task_id: TASK_ID, patch: { status: 'done' } }, humanCtx)
          : writer === 'humanTransition'
            ? h.humanTransition({ task_id: TASK_ID, status: 'done' }, humanCtx)
            : h.empUpdate({ caller_employee_slug: 'planner', task_id: TASK_ID, patch: { status: 'done' } }, empCtx, { skipReceipt: true, actionId: 'act-1' })
      );

      // 2a. Cancelled by someone else before the lock -> INVALID_TRANSITION, zero side effects
      {
        const h = buildMcpHarness('in_progress');
        h.setBeforeLock(() => { h.getRow().status = 'cancelled'; });
        const res = await invokeDone(h);
        assert.equal(res.isError, true, `${writer}: a competing cancel must reject done`);
        assert.match(res.error, /INVALID_TRANSITION/);
        assert.equal(h.getRow().status, 'cancelled');
        assert.equal(h.counts.writes, 0);
        assert.equal(h.counts.recurrences, 0);
        assert.equal(h.counts.workflows, 0);
        assert.equal(h.counts.channelEvents, 0);
      }

      // 2b. Concurrent deletion before lock -> not found, zero side effects
      {
        const h = buildMcpHarness('in_progress');
        h.setBeforeLock(() => { h.getRow().is_deleted = true; });
        const res = await invokeDone(h);
        assert.equal(res.isError, true, `${writer}: concurrently deleted task must fail closed`);
        assert.match(res.error, /not found/i);
        assert.equal(h.counts.writes, 0);
        assert.equal(h.counts.recurrences, 0);
        assert.equal(h.counts.workflows, 0);
        assert.equal(h.counts.channelEvents, 0);
      }

      // 2c. Overlapping Done completion -> 1 write, 1 recurrence, 1 workflow/channel event, live 'done' returned
      {
        const h = buildMcpHarness('in_progress');
        h.setBeforeLock(async () => {
          const first = await invokeDone(h);
          assert.equal(first.isError, false);
        });
        const delayed = await invokeDone(h);
        assert.equal(delayed.isError, false, `${writer}: overlapping Done should return live done cleanly`);
        assert.equal(delayed.data.status, 'done');
        assert.equal(h.counts.writes, 1);
        assert.equal(h.counts.recurrences, 1);
        assert.equal(h.counts.workflows, 1);
        if (writer !== 'empUpdate') {
          assert.equal(h.counts.channelEvents, 1);
        }
      }
    }

    // 3. Repeated legitimate Personal MCP transitions (in_progress -> in_review -> in_progress -> in_review)
    //    must emit 3 distinct agent channel events using committed activity IDs (never suppressed on the 2nd review).
    for (const tool of ['humanUpdate', 'humanTransition'] as const) {
      const h = buildMcpHarness('in_progress');
      for (const nextStatus of ['in_review', 'in_progress', 'in_review']) {
        const res = tool === 'humanUpdate'
          ? await h.humanUpdate({ task_id: TASK_ID, patch: { status: nextStatus } }, humanCtx)
          : await h.humanTransition({ task_id: TASK_ID, status: nextStatus }, humanCtx);
        assert.equal(res.isError, false, `${tool} should allow ${nextStatus}`);
      }
      assert.equal(h.counts.writes, 3);
      assert.equal(h.counts.channelEvents, 3, `${tool}: repeated legitimate transitions must produce 3 distinct agent events`);
      assert.equal(new Set(h.channelEventKeys).size, 3);
      assert.ok(h.channelEventKeys.every((k) => k.startsWith('activity:act-')));
    }

    // 4. Native action shortcuts (close_task / reopen_task) preserve documented transitions
    //    while ordinary update_task_status still enforces the status machine.
    const actionsRaw = readFileSync(resolve(apiRoot, 'src/lib/agent-actions.ts'), 'utf8');
    const normStart = actionsRaw.indexOf("let statusShortcut: 'close_task' | 'reopen_task' | null = null;");
    const normEnd = actionsRaw.indexOf('switch (action) {', normStart);
    const caseStart = actionsRaw.indexOf("case 'update_task_status': {", normEnd);
    const caseEnd = actionsRaw.indexOf("case 'bulk_update_tasks': {", caseStart);
    assert.ok(normStart > 0 && normEnd > normStart && caseStart > normEnd && caseEnd > caseStart);
    const nativeSource = `async function runNative(action, params) {
      ${actionsRaw.slice(normStart, normEnd)}
      switch (action) {
        ${actionsRaw.slice(caseStart, caseEnd)}
      }
    }`;
    const compiledNative = ts.transpileModule(nativeSource, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;

    const nativeCases: Array<{ action: string; startStatus: string; params: Record<string, unknown>; expectOk: boolean; expectStatus: string }> = [
      { action: 'close_task', startStatus: 'todo', params: { resolved_task_id: TASK_ID }, expectOk: true, expectStatus: 'done' },
      { action: 'close_task', startStatus: 'in_progress', params: { resolved_task_id: TASK_ID }, expectOk: true, expectStatus: 'done' },
      { action: 'reopen_task', startStatus: 'done', params: { resolved_task_id: TASK_ID }, expectOk: true, expectStatus: 'todo' },
      { action: 'reopen_task', startStatus: 'cancelled', params: { resolved_task_id: TASK_ID }, expectOk: true, expectStatus: 'todo' },
      { action: 'update_task_status', startStatus: 'backlog', params: { resolved_task_id: TASK_ID, new_status: 'done' }, expectOk: true, expectStatus: 'done' },
      { action: 'update_task_status', startStatus: 'todo', params: { resolved_task_id: TASK_ID, new_status: 'done' }, expectOk: true, expectStatus: 'done' },
      { action: 'update_task_status', startStatus: 'cancelled', params: { resolved_task_id: TASK_ID, new_status: 'done' }, expectOk: false, expectStatus: 'cancelled' },
    ];
    for (const nc of nativeCases) {
      let row: Record<string, any> = {
        id: TASK_ID,
        org_id: ORG_ID,
        project_id: PROJECT_ID,
        status: nc.startStatus,
        number: 11,
        recurrence: null,
        is_deleted: false,
      };
      const mockDb: any = {
        transaction: async (fn: (tx: any) => Promise<any>) => fn(mockDb),
        select: () => {
          let table: unknown;
          const rows = () => (table === schema.tasks ? [structuredClone(row)] : []);
          const q: any = {
            from: (t: unknown) => { table = t; return q; },
            where: () => q,
            innerJoin: () => q,
            leftJoin: () => q,
            orderBy: () => q,
            limit: async () => rows(),
            for: async () => rows(),
            then: (yes: any, no: any) => Promise.resolve(rows()).then(yes, no),
          };
          return q;
        },
        update: (table: unknown) => ({
          set: (patch: Record<string, any>) => ({
            where: () => {
              if (table === schema.tasks) {
                row = { ...row, ...patch };
                return { returning: async () => [structuredClone(row)] };
              }
              return { returning: async () => [], then: (yes: any, no: any) => Promise.resolve([]).then(yes, no) };
            },
          }),
        }),
        insert: () => ({ values: async () => [] }),
      };
      const runNative = new Function(
        'tasks', 'projects', 'agentActions', 'taskActivity', 'eq', 'and', 'writableTaskCondition',
        'db', 'orgId', 'userId', 'actionId', 'agentEmployeeId',
        'isTaskStatus', 'TASK_STATUS_MESSAGE', 'getProjectResolvedConfig',
        'isValidTransition', 'allowedNextStatuses', 'spawnNextRecurringTaskIfNeeded',
        'getIO', 'logAuditEvent', 'DEFTY_NAME', 'emitCurrentMessageToSpaceViewers', 'startTaskRules', 'options', 'refusedMoveCopy',
        'holdAccounts', 'runWithHeldAccounts', 'tasksStillOpen', 'isRecurrenceTerminalStatus',
        `${compiledNative}; return runNative`,
      )(
        schema.tasks, schema.projects, schema.agentActions, schema.taskActivity, orm.eq, orm.and, writableTaskCondition,
        mockDb, ORG_ID, HUMAN_USER_ID, 'act-native', null,
        priorityTools.isTaskStatus, priorityTools.TASK_STATUS_MESSAGE, async () => resolvedConfig,
        isValidTransition, allowedNextStatuses, async () => ({ created: false, nextTaskId: null }),
        () => null, async () => {}, 'Defty', async () => {}, noTaskRules.startTaskRules, undefined, refusedMoveCopy,
        holdAccounts, runWithHeldAccounts, tasksStillOpen, noTaskRules.isRecurrenceTerminalStatus,
      );
      const res = await runNative(nc.action, nc.params);
      assert.equal(res.success, nc.expectOk, `${nc.action} from ${nc.startStatus} expected success=${nc.expectOk}, got ${JSON.stringify(res)}`);
      assert.equal(row.status, nc.expectStatus);
    }
  });
});
