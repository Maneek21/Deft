import { describe, test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { POST_MESSAGES_ONLY_MARKER } from '../src/lib/agent-posting-only.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from '../src/lib/defty-identity.js';

const ORG_ID = 'org-phase-b-mentions';
const PROJECT_ID = 'proj-eng';
const TASK_ID = 'task-101';
const COMMENT_ID = 'comment-555';
const HUMAN_ACTOR_ID = 'user-human-alice';
const HUMAN_ASSIGNEE_ID = 'user-human-bob';

const EMP_ASSIGNEE = {
  id: 'emp-assignee',
  user_id: 'user-agent-assignee',
  name: 'Builder',
  slug: 'builder',
  is_active: true,
  is_deleted: false,
  runtime_kind: 'byoa',
  disabled_tools: [] as string[],
};

const EMP_REVIEWER = {
  id: 'emp-reviewer',
  user_id: 'user-agent-reviewer',
  name: 'Reviewer',
  slug: 'reviewer',
  is_active: true,
  is_deleted: false,
  runtime_kind: 'byoa',
  disabled_tools: [] as string[],
};

const EMP_PAUSED = {
  id: 'emp-paused',
  user_id: 'user-agent-paused',
  name: 'PausedBot',
  slug: 'paused-bot',
  is_active: false,
  is_deleted: false,
  runtime_kind: 'byoa',
  disabled_tools: [] as string[],
};

const EMP_DELETED = {
  id: 'emp-deleted',
  user_id: 'user-agent-deleted',
  name: 'DeletedBot',
  slug: 'deleted-bot',
  is_active: true,
  is_deleted: true,
  runtime_kind: 'byoa',
  disabled_tools: [] as string[],
};

const EMP_POSTING_ONLY = {
  id: 'emp-posting-only',
  user_id: 'user-agent-poster',
  name: 'Announcer',
  slug: 'announcer',
  is_active: true,
  is_deleted: false,
  runtime_kind: 'byoa',
  disabled_tools: [POST_MESSAGES_ONLY_MARKER],
};

const EMP_DEFTY = {
  id: 'emp-defty',
  user_id: 'user-defty',
  name: 'Defty',
  slug: 'defty-system',
  is_active: true,
  is_deleted: false,
  runtime_kind: DEFTY_SYSTEM_RUNTIME_KIND,
  disabled_tools: [] as string[],
};

type EmployeeRow = typeof EMP_ASSIGNEE;

const publishedCalls: Array<Record<string, unknown>> = [];
const channelEventsByKey = new Map<string, Record<string, unknown>>();
const dbUpdateCalls: Array<unknown> = [];
const projectAccessCalls: Array<{ employeeId: string; projectId: string }> = [];

let taskActive = true;
let taskProjectPrefix: string | null = 'ENG';
let taskVisibleForEmployeeUserIds = new Set<string>();
let allowedProjectEmployeeIds = new Set<string>();
let employeeRowsReturnedBySelect: EmployeeRow[] = [];
let humanMemberNames: Array<{ name: string }> = [];
let actorNamesById = new Map<string, string>();
let visibleTaskCheckCount = 0;

function resetState() {
  publishedCalls.length = 0;
  channelEventsByKey.clear();
  dbUpdateCalls.length = 0;
  projectAccessCalls.length = 0;
  taskActive = true;
  taskProjectPrefix = 'ENG';
  taskVisibleForEmployeeUserIds = new Set([EMP_ASSIGNEE.user_id, EMP_REVIEWER.user_id]);
  allowedProjectEmployeeIds = new Set([EMP_ASSIGNEE.id, EMP_REVIEWER.id]);
  employeeRowsReturnedBySelect = [];
  humanMemberNames = [{ name: 'Alice' }, { name: 'Bob' }];
  actorNamesById = new Map([
    [HUMAN_ACTOR_ID, 'Alice'],
    [EMP_REVIEWER.user_id, 'Reviewer'],
    [EMP_ASSIGNEE.user_id, 'Builder'],
  ]);
  visibleTaskCheckCount = 0;
}

function tableNameOf(table: unknown): string {
  return (table as Record<symbol, unknown>)?.[Symbol.for('drizzle:Name')] as string ?? '';
}

function collectSqlStrings(node: unknown, out: Set<string>, seen = new Set<unknown>()): void {
  if (node == null) return;
  if (typeof node === 'string') {
    out.add(node);
    return;
  }
  if (typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectSqlStrings(item, out, seen);
    return;
  }
  const obj = node as Record<string, unknown>;
  if ('value' in obj) collectSqlStrings(obj.value, out, seen);
  if ('queryChunks' in obj) collectSqlStrings(obj.queryChunks, out, seen);
}

function sqlStringsOf(expr: unknown): Set<string> {
  const out = new Set<string>();
  collectSqlStrings(expr, out);
  return out;
}

function makeSelectChain(fields: Record<string, unknown> | undefined) {
  let fromTable = '';
  let hasJoin = false;
  let joinedTable = '';
  let whereExpr: unknown;

  const resolveRows = (): unknown[] => {
    if (fromTable === 'tasks' && hasJoin && joinedTable === 'projects') {
      return taskActive ? [{ project_prefix: taskProjectPrefix }] : [];
    }
    if (fromTable === 'tasks' && !hasJoin) {
      // Visibility check query (`visibleTaskSql(employee.user_id)`):
      // Inspect which employee user_id is embedded in the SQL params.
      visibleTaskCheckCount += 1;
      const strings = sqlStringsOf(whereExpr);
      const matchedUser = [...taskVisibleForEmployeeUserIds].find((uid) => strings.has(uid));
      return matchedUser ? [{ id: TASK_ID }] : [];
    }
    if (fromTable === 'agent_employees') {
      if (fields && 'slug' in fields && 'userId' in fields) {
        return employeeRowsReturnedBySelect
          .filter((e) => e.is_active && !e.is_deleted && e.runtime_kind !== DEFTY_SYSTEM_RUNTIME_KIND && !e.disabled_tools.includes(POST_MESSAGES_ONLY_MARKER))
          .map((e) => ({
            userId: e.user_id,
            name: e.name,
            slug: e.slug,
            heartbeatOverrides: (e as Record<string, unknown>).heartbeat_overrides ?? (e as Record<string, unknown>).heartbeatOverrides,
          }));
      }
      return employeeRowsReturnedBySelect;
    }
    if (fromTable === 'org_members') {
      return humanMemberNames;
    }
    if (fromTable === 'users') {
      const strings = sqlStringsOf(whereExpr);
      for (const [id, name] of actorNamesById.entries()) {
        if (strings.has(id)) return [{ name }];
      }
      return [];
    }
    return [];
  };

  const chain: any = {
    from(table: unknown) {
      fromTable = tableNameOf(table);
      return chain;
    },
    innerJoin(table: unknown) {
      hasJoin = true;
      joinedTable = tableNameOf(table);
      return chain;
    },
    leftJoin() {
      return chain;
    },
    where(expr: unknown) {
      whereExpr = expr;
      return chain;
    },
    limit() {
      return Promise.resolve(resolveRows());
    },
    then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
      return Promise.resolve(resolveRows()).then(resolve, reject);
    },
  };
  return chain;
}

const mockDb = {
  select: (fields?: Record<string, unknown>) => makeSelectChain(fields),
  update: (table: unknown) => {
    dbUpdateCalls.push(tableNameOf(table));
    throw new Error('Unexpected DB mutation during task comment mention dispatch');
  },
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
    enqueue: async () => undefined,
  },
});

let visiblePersonFilter: Set<string> | null = null;
let failPeopleVisibilityLookup = false;

mock.module('../src/lib/people-visibility.js', {
  namedExports: {
    peopleViewer: async (_orgId: string, userId: string) => {
      if (failPeopleVisibilityLookup) throw new Error('people visibility lookup unavailable');
      return { userId, isGuest: visiblePersonFilter !== null };
    },
    visiblePersonIds: async () => visiblePersonFilter,
    canSeePerson: (visible: Set<string> | null, userId: string) => visible === null || visible.has(userId),
  },
});

mock.module('../src/lib/mcp-tools/employee-project-access.js', {
  namedExports: {
    employeeCanAccessProject: async (ctx: { org_id: string; employee_id: string }, projectId: string) => {
      projectAccessCalls.push({ employeeId: ctx.employee_id, projectId });
      return allowedProjectEmployeeIds.has(ctx.employee_id);
    },
  },
});

mock.module('../src/lib/agent-channel.js', {
  namedExports: {
    publishAgentChannelEvent: async (input: Record<string, unknown>) => {
      publishedCalls.push(input);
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

const {
  extractMentionedAgentUserIds,
  publishTaskChannelEventForAssignee,
  publishTaskCommentMentionsForEmployees,
} = await import('../src/lib/dispatch-agent-task.js');

function makeTask(assigneeId: string | null = HUMAN_ASSIGNEE_ID) {
  return {
    id: TASK_ID,
    project_id: PROJECT_ID,
    number: 42,
    title: 'Ship onboarding checklist',
    description: 'Review edge cases before launch',
    status: 'in_progress',
    priority: 'p1',
    assignee_id: assigneeId,
  };
}

describe('Phase B WP3 — Non-assignee task comment agent mentions', () => {
  beforeEach(() => {
    resetState();
  });

  test('explicitly mentioning a non-assignee active employee publishes task.commented without mutating assignee_id', async () => {
    const task = makeTask(HUMAN_ASSIGNEE_ID);
    employeeRowsReturnedBySelect = [EMP_REVIEWER];

    const result = await publishTaskCommentMentionsForEmployees({
      orgId: ORG_ID,
      task,
      commentId: COMMENT_ID,
      content: 'Hey <@user-agent-reviewer|Reviewer>, please audit the error states.',
      mentionedUserIds: [EMP_REVIEWER.user_id],
      actorUserId: HUMAN_ACTOR_ID,
      extraPayload: { commenter_id: HUMAN_ACTOR_ID, commenter_name: 'Alice' },
    });

    assert.deepEqual(result.publishedEmployeeIds, [EMP_REVIEWER.id]);
    assert.deepEqual(result.publishedUserIds, [EMP_REVIEWER.user_id]);
    assert.equal(dbUpdateCalls.length, 0, 'must never mutate tasks.assignee_id');
    assert.equal(task.assignee_id, HUMAN_ASSIGNEE_ID);
    assert.equal(publishedCalls.length, 1);

    const call = publishedCalls[0]!;
    assert.equal(call.orgId, ORG_ID);
    assert.equal(call.employeeId, EMP_REVIEWER.id);
    assert.equal(call.kind, 'task.commented');
    assert.equal(call.sourceKind, 'task');
    assert.equal(call.sourceId, TASK_ID);
    assert.equal(call.actorUserId, HUMAN_ACTOR_ID);
    assert.equal(call.idempotencyKey, `task.commented:comment:${COMMENT_ID}:employee:${EMP_REVIEWER.id}`);

    const payload = call.payload as Record<string, unknown>;
    assert.equal(payload.task_id, TASK_ID);
    assert.equal(payload.task_key, 'ENG-42');
    assert.equal(payload.project_id, PROJECT_ID);
    assert.equal(payload.title, task.title);
    assert.equal(payload.status, task.status);
    assert.equal(payload.priority, task.priority);
    assert.equal(payload.assignee_user_id, HUMAN_ASSIGNEE_ID);
    assert.equal(payload.actor_user_id, HUMAN_ACTOR_ID);
    assert.equal(payload.actor_name, 'Alice');
    assert.equal(payload.comment_id, COMMENT_ID);
    assert.equal(payload.content, 'Hey <@user-agent-reviewer|Reviewer>, please audit the error states.');
    assert.equal(payload.mentioned_explicitly, true);
    assert.equal(payload.is_assignee, false);
    assert.equal(payload.preserve_assignee, true);
    assert.equal(visibleTaskCheckCount, 1);
  });

  test('mentioning an employee without project access publishes NO event (fail closed)', async () => {
    const task = makeTask(HUMAN_ASSIGNEE_ID);
    employeeRowsReturnedBySelect = [EMP_REVIEWER];
    allowedProjectEmployeeIds = new Set(); // reviewer lacks project access

    const result = await publishTaskCommentMentionsForEmployees({
      orgId: ORG_ID,
      task,
      commentId: COMMENT_ID,
      content: '@reviewer can you check this?',
      mentionedUserIds: [EMP_REVIEWER.user_id],
      actorUserId: HUMAN_ACTOR_ID,
    });

    assert.deepEqual(result.publishedEmployeeIds, []);
    assert.equal(publishedCalls.length, 0);
    assert.deepEqual(projectAccessCalls, [{ employeeId: EMP_REVIEWER.id, projectId: PROJECT_ID }]);
  });

  test('mentioning an employee without task visibility (restricted task) publishes NO event (fail closed)', async () => {
    const task = makeTask(HUMAN_ASSIGNEE_ID);
    employeeRowsReturnedBySelect = [EMP_REVIEWER];
    allowedProjectEmployeeIds = new Set([EMP_REVIEWER.id]);
    taskVisibleForEmployeeUserIds = new Set(); // restricted task hides it from reviewer

    const result = await publishTaskCommentMentionsForEmployees({
      orgId: ORG_ID,
      task,
      commentId: COMMENT_ID,
      content: '@reviewer take a look',
      mentionedUserIds: [EMP_REVIEWER.user_id],
      actorUserId: HUMAN_ACTOR_ID,
    });

    assert.deepEqual(result.publishedEmployeeIds, []);
    assert.equal(publishedCalls.length, 0);
    assert.equal(visibleTaskCheckCount, 1);
  });

  test('mentioning paused, deleted, posting-only, or defty_system employees publishes NO event', async () => {
    const task = makeTask(HUMAN_ASSIGNEE_ID);
    // Return all ineligible rows from mock select to verify production-code filtering
    employeeRowsReturnedBySelect = [EMP_PAUSED, EMP_DELETED, EMP_POSTING_ONLY, EMP_DEFTY];
    allowedProjectEmployeeIds = new Set([EMP_PAUSED.id, EMP_DELETED.id, EMP_POSTING_ONLY.id, EMP_DEFTY.id]);
    taskVisibleForEmployeeUserIds = new Set([
      EMP_PAUSED.user_id,
      EMP_DELETED.user_id,
      EMP_POSTING_ONLY.user_id,
      EMP_DEFTY.user_id,
    ]);

    const result = await publishTaskCommentMentionsForEmployees({
      orgId: ORG_ID,
      task,
      commentId: COMMENT_ID,
      content: '@paused-bot @deleted-bot @announcer @defty-system',
      mentionedUserIds: [
        EMP_PAUSED.user_id,
        EMP_DELETED.user_id,
        EMP_POSTING_ONLY.user_id,
        EMP_DEFTY.user_id,
      ],
      actorUserId: HUMAN_ACTOR_ID,
    });

    assert.deepEqual(result.publishedEmployeeIds, []);
    assert.equal(publishedCalls.length, 0);
    assert.equal(projectAccessCalls.length, 0);
  });

  test('mentioning the existing assignee employee produces ONE event (no duplicate between mention and assignee dispatch)', async () => {
    const task = makeTask(EMP_ASSIGNEE.user_id);
    employeeRowsReturnedBySelect = [EMP_ASSIGNEE];

    const mentionResult = await publishTaskCommentMentionsForEmployees({
      orgId: ORG_ID,
      task,
      commentId: COMMENT_ID,
      content: '@builder please prioritize this fix.',
      mentionedUserIds: [EMP_ASSIGNEE.user_id],
      actorUserId: HUMAN_ACTOR_ID,
    });

    await publishTaskChannelEventForAssignee({
      orgId: ORG_ID,
      task,
      actorUserId: HUMAN_ACTOR_ID,
      kind: 'task.commented',
      idempotencyKey: `comment:${COMMENT_ID}`,
      skipEmployeeIds: mentionResult.publishedEmployeeIds,
      skipUserIds: mentionResult.publishedUserIds,
      payload: {
        comment_id: COMMENT_ID,
        commenter_id: HUMAN_ACTOR_ID,
        content: '@builder please prioritize this fix.',
      },
    });

    assert.deepEqual(mentionResult.publishedEmployeeIds, [EMP_ASSIGNEE.id]);
    assert.equal(publishedCalls.length, 1, 'coordinated dispatch must call publishAgentChannelEvent once');
    assert.equal(channelEventsByKey.size, 1);

    const payload = publishedCalls[0]!.payload as Record<string, unknown>;
    assert.equal(payload.mentioned_explicitly, true);
    assert.equal(payload.is_assignee, true);
    assert.equal(payload.preserve_assignee, true);
    assert.equal(
      publishedCalls[0]!.idempotencyKey,
      `task.commented:comment:${COMMENT_ID}:employee:${EMP_ASSIGNEE.id}`,
    );

    // Even if publishTaskChannelEventForAssignee is called without skip sets,
    // identical idempotencyKey deduplicates to ONE channel event row.
    await publishTaskChannelEventForAssignee({
      orgId: ORG_ID,
      task,
      actorUserId: HUMAN_ACTOR_ID,
      kind: 'task.commented',
      idempotencyKey: `comment:${COMMENT_ID}`,
      payload: {
        comment_id: COMMENT_ID,
        commenter_id: HUMAN_ACTOR_ID,
        content: '@builder please prioritize this fix.',
      },
    });
    assert.equal(channelEventsByKey.size, 1, 'idempotency key must deduplicate to a single channel event');
  });

  test('mentioning a non-assignee while task is assigned to another agent notifies both without duplicating', async () => {
    const task = makeTask(EMP_ASSIGNEE.user_id);
    // First select is for mentioned reviewer; second select is for assignee follow-up.
    employeeRowsReturnedBySelect = [EMP_REVIEWER];

    const mentionResult = await publishTaskCommentMentionsForEmployees({
      orgId: ORG_ID,
      task,
      commentId: COMMENT_ID,
      content: '@reviewer sanity-check this PR?',
      mentionedUserIds: [EMP_REVIEWER.user_id],
      actorUserId: HUMAN_ACTOR_ID,
    });

    employeeRowsReturnedBySelect = [EMP_ASSIGNEE];
    await publishTaskChannelEventForAssignee({
      orgId: ORG_ID,
      task,
      actorUserId: HUMAN_ACTOR_ID,
      kind: 'task.commented',
      idempotencyKey: `comment:${COMMENT_ID}`,
      skipEmployeeIds: mentionResult.publishedEmployeeIds,
      skipUserIds: mentionResult.publishedUserIds,
      payload: {
        comment_id: COMMENT_ID,
        commenter_id: HUMAN_ACTOR_ID,
        content: '@reviewer sanity-check this PR?',
      },
    });

    assert.equal(publishedCalls.length, 2);
    assert.equal(channelEventsByKey.size, 2);
    assert.equal(publishedCalls[0]!.employeeId, EMP_REVIEWER.id);
    assert.equal((publishedCalls[0]!.payload as Record<string, unknown>).is_assignee, false);
    assert.equal((publishedCalls[0]!.payload as Record<string, unknown>).mentioned_explicitly, true);
    assert.equal(publishedCalls[1]!.employeeId, EMP_ASSIGNEE.id);
    assert.equal(dbUpdateCalls.length, 0);
  });

  test('bot/self comment (actorUserId === employee.user_id) never self-wakes', async () => {
    const task = makeTask(EMP_ASSIGNEE.user_id);
    employeeRowsReturnedBySelect = [EMP_REVIEWER, EMP_ASSIGNEE];

    const mentionResult = await publishTaskCommentMentionsForEmployees({
      orgId: ORG_ID,
      task,
      commentId: COMMENT_ID,
      content: 'Self-note @reviewer',
      mentionedUserIds: [EMP_REVIEWER.user_id],
      actorUserId: EMP_REVIEWER.user_id,
    });

    assert.deepEqual(mentionResult.publishedEmployeeIds, []);
    assert.equal(publishedCalls.length, 0);

    // Assignee commenting on its own task and mentioning itself also never self-wakes.
    const selfAssigneeMention = await publishTaskCommentMentionsForEmployees({
      orgId: ORG_ID,
      task,
      commentId: COMMENT_ID,
      content: 'Progress update @builder',
      mentionedUserIds: [EMP_ASSIGNEE.user_id],
      actorUserId: EMP_ASSIGNEE.user_id,
    });
    await publishTaskChannelEventForAssignee({
      orgId: ORG_ID,
      task,
      actorUserId: EMP_ASSIGNEE.user_id,
      kind: 'task.commented',
      idempotencyKey: `comment:${COMMENT_ID}`,
      skipEmployeeIds: selfAssigneeMention.publishedEmployeeIds,
      skipUserIds: selfAssigneeMention.publishedUserIds,
      payload: { comment_id: COMMENT_ID, content: 'Progress update @builder' },
    });

    assert.deepEqual(selfAssigneeMention.publishedEmployeeIds, []);
    assert.equal(publishedCalls.length, 0);
  });

  test('extractMentionedAgentUserIds resolves plain @slug, structured <@id|Name>, and native mentions while excluding actor', async () => {
    employeeRowsReturnedBySelect = [EMP_REVIEWER, EMP_ASSIGNEE, EMP_PAUSED, EMP_POSTING_ONLY];

    const ids = await extractMentionedAgentUserIds({
      orgId: ORG_ID,
      content: 'Looping in @reviewer, <@user-agent-assignee|Builder>, and [[deft:person:user-human-alice]]',
      actorUserId: HUMAN_ACTOR_ID,
    });

    assert.deepEqual(new Set(ids), new Set([EMP_REVIEWER.user_id, EMP_ASSIGNEE.user_id]));
    assert.equal(ids.includes(HUMAN_ACTOR_ID), false, 'actor must be excluded');
  });

  test('guest actor cannot mention or wake hidden employees and visibility lookup failure fails closed', async () => {
    employeeRowsReturnedBySelect = [EMP_REVIEWER, EMP_ASSIGNEE];
    allowedProjectEmployeeIds = new Set([EMP_REVIEWER.id, EMP_ASSIGNEE.id]);
    taskVisibleForEmployeeUserIds = new Set([EMP_REVIEWER.user_id, EMP_ASSIGNEE.user_id]);

    try {
      // Guest can only see EMP_ASSIGNEE, NOT EMP_REVIEWER
      visiblePersonFilter = new Set([EMP_ASSIGNEE.user_id]);
      const extracted = await extractMentionedAgentUserIds({
        orgId: ORG_ID,
        content: 'Hey @reviewer and @builder please check',
        actorUserId: HUMAN_ACTOR_ID,
      });
      assert.deepEqual(extracted, [EMP_ASSIGNEE.user_id]);

      const dispatched = await publishTaskCommentMentionsForEmployees({
        orgId: ORG_ID,
        task: makeTask(HUMAN_ASSIGNEE_ID),
        commentId: COMMENT_ID,
        content: 'Hey @reviewer',
        mentionedUserIds: [EMP_REVIEWER.user_id],
        actorUserId: HUMAN_ACTOR_ID,
      });
      assert.deepEqual(dispatched.publishedEmployeeIds, []);
      assert.equal(publishedCalls.length, 0);

      // Lookup error must fail closed (never fall through to unfiltered mentions)
      failPeopleVisibilityLookup = true;
      const failedExtract = await extractMentionedAgentUserIds({
        orgId: ORG_ID,
        content: 'Hey @builder',
        actorUserId: HUMAN_ACTOR_ID,
      });
      assert.deepEqual(failedExtract, []);

      const failedDispatch = await publishTaskCommentMentionsForEmployees({
        orgId: ORG_ID,
        task: makeTask(HUMAN_ASSIGNEE_ID),
        commentId: COMMENT_ID,
        content: 'Hey @builder',
        mentionedUserIds: [EMP_ASSIGNEE.user_id],
        actorUserId: HUMAN_ACTOR_ID,
      });
      assert.deepEqual(failedDispatch.publishedEmployeeIds, []);
      assert.equal(publishedCalls.length, 0);
    } finally {
      visiblePersonFilter = null;
      failPeopleVisibilityLookup = false;
    }
  });

  test('extractMentionedAgentUserIds resolves persisted heartbeat_overrides.handle_aliases on task comments', async () => {
    employeeRowsReturnedBySelect = [
      {
        ...EMP_REVIEWER,
        heartbeatOverrides: { handle_aliases: ['claude'] },
      } as any,
    ];
    const ids = await extractMentionedAgentUserIds({
      orgId: ORG_ID,
      content: '@claude check this please',
      actorUserId: HUMAN_ACTOR_ID,
    });
    assert.deepEqual(ids, [EMP_REVIEWER.user_id]);
  });
});
