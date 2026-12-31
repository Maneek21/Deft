import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { executeToolCall } from '../src/lib/agent-context.js';
import { closeDb } from '../src/lib/db.js';
import { deftyConversationAudience } from '../src/lib/defty-audience.js';
import { humanListMyTasks, humanTaskGet, humanTaskQuery } from '../src/lib/mcp-tools/human/domains/tasks.js';
import type { HumanToolContext } from '../src/lib/mcp-tools/human/shared.js';
import { taskDetail } from '../src/lib/mcp-tools/reports.js';
import { taskQuery } from '../src/lib/mcp-tools/tasks.js';
import type { ToolContext } from '../src/lib/mcp-tools/types.js';
import { additionalAssigneesByTask } from '../src/lib/task-additional-assignees.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const dbUrl = safeTestDatabaseUrl();
const skip = !dbUrl;
const run = randomUUID().replace(/-/g, '').slice(0, 8);
const orgId = randomUUID();
const otherOrgId = randomUUID();

const owner = randomUUID();
const member = randomUUID();
const peer = randomUUID();
const archivedPeer = randomUUID();
const stranger = randomUUID();
const guest = randomUUID();
const inactiveUser = randomUUID();
const foreignUser = randomUUID();
const agentOnly = randomUUID();
const agentOnlyEmp = randomUUID();
const scopedEmpUser = randomUUID();
const scopedEmpId = randomUUID();
const pausedAgent = randomUUID();
const pausedAgentEmp = randomUUID();

const allUsers = [
  owner, member, peer, archivedPeer, stranger, guest,
  inactiveUser, foreignUser, agentOnly, scopedEmpUser, pausedAgent,
];

const sharedRoom = randomUUID();
const archivedRoom = randomUUID();
const memberOnlyRoom = randomUUID();

const projAllowed = randomUUID();
const projDenied = randomUUID();

const taskPrimaryMember = randomUUID();
const taskCoAssignedOnly = randomUUID();
const taskChildVisible = randomUUID();
const taskDeniedProject = randomUUID();
const taskRestrictedWatched = randomUUID();

const token = `mcpcoasgn${run}`;
const hidden = {
  strangerName: `MCPHIDSTRANGER-${run}`,
  inactiveName: `MCPHIDINACTIVE-${run}`,
  foreignName: `MCPHIDFOREIGN-${run}`,
  pausedName: `MCPHIDPAUSED-${run}`,
  deniedTitle: `MCPHIDDENIED-${run}`,
  restrictedTitle: `MCPHIDRESTRICTED-${run}`,
};

let client: pg.Client;
const q = (text: string, values: unknown[] = []) => client.query(text, values);
const JUNCTION_BATCH_SQL = /from "task_assignees"\s+inner join "tasks"/i;
const READ_ONLY_SQL = /^[\s(]*(?:select|with)\b/i;
const WRITE_OR_DDL_SQL = /\b(?:insert|update|delete|merge|truncate|alter|create|drop|copy|grant|revoke|call|do)\b/i;

function sanitizeSql(sqlText: string): string {
  return sqlText
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim()
    .replace(/;\s*$/, '');
}

async function countJunctionQueries<T>(fn: () => Promise<T>): Promise<{ result: T; junctionQueries: number; statements: string[] }> {
  let junctionQueries = 0;
  const statements: string[] = [];
  const original = pg.Client.prototype.query as (...args: any[]) => any;
  pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
    const sqlText: string = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    if (this !== client && !sqlText.startsWith('SET jit')) {
      statements.push(sqlText);
      if (JUNCTION_BATCH_SQL.test(sqlText)) junctionQueries += 1;
    }
    return original.apply(this, args);
  } as never;
  try {
    const result = await fn();
    assert.ok(statements.length > 0, 'expected at least one non-fixture SQL statement');
    for (const stmt of statements) {
      const sanitized = sanitizeSql(stmt);
      assert.ok(
        READ_ONLY_SQL.test(sanitized) && !sanitized.includes(';') && !WRITE_OR_DDL_SQL.test(sanitized),
        `unexpected non-read SQL statement: ${stmt}`,
      );
    }
    return { result, junctionQueries, statements };
  } finally {
    pg.Client.prototype.query = original as never;
  }
}

async function rowCounts() {
  const { rows: [counts] } = await q(
    `SELECT
      (SELECT count(*)::int FROM tasks WHERE org_id = $1) AS tasks,
      (SELECT count(*)::int FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)) AS assignees,
      (SELECT count(*)::int FROM task_activity WHERE org_id = $1) AS activity`,
    [orgId],
  );
  return counts as { tasks: number; assignees: number; activity: number };
}

const humanCtx = (userId: string, role: HumanToolContext['role'] = 'member'): HumanToolContext => ({
  org_id: orgId,
  user_id: userId,
  role,
  scopes: ['read:tasks', 'read:workspace'],
});

const parseToolJson = (res: { content: Array<{ text: string }>; isError?: boolean }) => {
  assert.notEqual(res.isError, true, res.content[0]?.text);
  return JSON.parse(res.content[0]!.text);
};

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: dbUrl! });
  await client.connect();

  await q('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)', [
    orgId, `MCP CoAssign ${run}`, `mcp-coassign-${run}`,
    otherOrgId, `MCP Foreign ${run}`, `mcp-coassign-other-${run}`,
  ]);

  const userSeeds: Array<[string, string, string, 'human' | 'agent', boolean, string | null]> = [
    [owner, `m-owner-${run}@test.local`, `MOwner ${run}`, 'human', false, null],
    [member, `m-member-${run}@test.local`, `MMember ${run}`, 'human', false, 'https://cdn.test/member.png'],
    [peer, `m-peer-${run}@test.local`, `MPeer ${run}`, 'human', false, 'data:image/png;base64,AAAA'],
    [archivedPeer, `m-arch-${run}@test.local`, `MArchPeer ${run}`, 'human', false, 'https://cdn.test/arch.png'],
    [stranger, `m-stranger-${run}@test.local`, hidden.strangerName, 'human', false, 'https://cdn.test/stranger.png'],
    [guest, `m-guest-${run}@test.local`, `MGuest ${run}`, 'human', false, null],
    [inactiveUser, `m-inactive-${run}@test.local`, hidden.inactiveName, 'human', false, null],
    [foreignUser, `m-foreign-${run}@test.local`, hidden.foreignName, 'human', false, null],
    [agentOnly, `m-agentonly-${run}@test.local`, `MAgentOnly ${run}`, 'agent', true, 'https://cdn.test/bot.png'],
    [scopedEmpUser, `m-scoped-${run}@test.local`, `MScopedEmp ${run}`, 'agent', true, null],
    [pausedAgent, `m-paused-${run}@test.local`, hidden.pausedName, 'agent', true, null],
  ];
  for (const [id, email, name, kind, isAgent, avatar] of userSeeds) {
    await q(
      'INSERT INTO users (id, email, name, kind, is_agent, avatar_url) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, email, name, kind, isAgent, avatar],
    );
  }

  for (const [o, u, role, active] of [
    [orgId, owner, 'owner', true],
    [orgId, member, 'member', true],
    [orgId, peer, 'member', true],
    [orgId, archivedPeer, 'member', true],
    [orgId, stranger, 'member', true],
    [orgId, guest, 'guest', true],
    [orgId, inactiveUser, 'member', false],
    [orgId, pausedAgent, 'member', true],
    [otherOrgId, foreignUser, 'member', true],
  ] as const) {
    await q(
      'INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, $5)',
      [randomUUID(), o, u, role, active],
    );
  }

  await q(
    `INSERT INTO spaces (id, org_id, name, type, is_archived, created_by) VALUES
       ($1, $4, 'Shared Room', 'private', false, $5),
       ($2, $4, 'Archived Room', 'private', true, $5),
       ($3, $4, 'Member Room', 'private', false, $5)`,
    [sharedRoom, archivedRoom, memberOnlyRoom, orgId, owner],
  );
  for (const [space, userId] of [
    [sharedRoom, owner], [sharedRoom, member], [sharedRoom, peer], [sharedRoom, guest], [sharedRoom, agentOnly],
    [archivedRoom, owner], [archivedRoom, archivedPeer], [archivedRoom, guest],
    [memberOnlyRoom, owner], [memberOnlyRoom, member], [memberOnlyRoom, peer],
  ]) {
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), space, userId]);
  }

  const pfx = run.slice(0, 3).toUpperCase();
  await q(
    `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES
       ($1, $3, 'Allowed Project', $4, $6, 20),
       ($2, $3, 'Denied Project', $5, $6, 20)`,
    [projAllowed, projDenied, orgId, `A${pfx}`, `D${pfx}`, owner],
  );
  await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), projAllowed, sharedRoom]);

  // Agent employees: active agent-only seat, project-scoped employee, and paused agent.
  await q(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_active, is_deleted, unhealthy, is_byoa, runtime_kind, project_ids, created_by)
     VALUES
       ($1, $2, $3, $4, $5, 'custom', 'Active bot.', 'conservative', true, false, false, true, 'custom_mcp', NULL, $12),
       ($6, $2, $7, $8, $9, 'custom', 'Scoped bot.', 'conservative', true, false, false, true, 'custom_mcp', ARRAY[$13]::text[], $12),
       ($10, $2, $11, $14, $15, 'custom', 'Paused bot.', 'conservative', false, false, false, true, 'custom_mcp', NULL, $12)`,
    [
      agentOnlyEmp, orgId, agentOnly, `MAgentOnly ${run}`, `m-agent-only-${run}`,
      scopedEmpId, scopedEmpUser, `MScopedEmp ${run}`, `m-scoped-${run}`,
      pausedAgentEmp, pausedAgent, owner, projAllowed, hidden.pausedName, `m-paused-${run}`,
    ],
  );
  await q('UPDATE users SET agent_employee_id = $1 WHERE id = $2', [agentOnlyEmp, agentOnly]);
  await q('UPDATE users SET agent_employee_id = $1 WHERE id = $2', [scopedEmpId, scopedEmpUser]);
  await q('UPDATE users SET agent_employee_id = $1 WHERE id = $2', [pausedAgentEmp, pausedAgent]);

  const insertTask = (params: {
    id: string; projectId: string; number: number; title: string; assigneeId: string | null; parentId?: string | null; metadata?: unknown;
  }) => q(
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, assignee_id, created_by, parent_task_id, is_deleted, is_template, sort_order, metadata)
     VALUES ($1, $2, $3, $4::int, $5, 'todo', 'p2', $6, $7, $8, false, false, $4::real, $9)`,
    [
      params.id, orgId, params.projectId, params.number, params.title,
      params.assigneeId, owner, params.parentId ?? null,
      params.metadata ? JSON.stringify(params.metadata) : null,
    ],
  );

  await insertTask({ id: taskPrimaryMember, projectId: projAllowed, number: 1, title: `${token} Primary`, assigneeId: member });
  await insertTask({ id: taskCoAssignedOnly, projectId: projAllowed, number: 2, title: `${token} CoOnly`, assigneeId: peer });
  await insertTask({ id: taskChildVisible, projectId: projAllowed, number: 3, title: `${token} Child`, assigneeId: null, parentId: taskPrimaryMember });
  await insertTask({ id: taskDeniedProject, projectId: projDenied, number: 1, title: hidden.deniedTitle, assigneeId: member });
  await insertTask({
    id: taskRestrictedWatched, projectId: projAllowed, number: 4, title: hidden.restrictedTitle,
    assigneeId: owner, metadata: { visibility: 'restricted', visible_user_ids: [owner] },
  });
  await q('INSERT INTO task_watchers (id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), taskRestrictedWatched, member]);

  const base = Date.parse('2026-05-02T10:00:00.000Z');
  const addJunction = (id: string, taskId: string, userId: string, offsetSec: number) => q(
    'INSERT INTO task_assignees (id, task_id, user_id, created_at) VALUES ($1, $2, $3, $4)',
    [id, taskId, userId, new Date(base + offsetSec * 1000)],
  );

  await addJunction(`ma-00-${run}`, taskPrimaryMember, member, 0); // primary duplicate
  await addJunction(`ma-01-${run}`, taskPrimaryMember, peer, 1);
  await addJunction(`ma-02a-${run}`, taskPrimaryMember, archivedPeer, 2);
  await addJunction(`ma-02b-${run}`, taskPrimaryMember, agentOnly, 2);
  await addJunction(`ma-03-${run}`, taskPrimaryMember, stranger, 3);
  await addJunction(`ma-04-${run}`, taskPrimaryMember, guest, 4);
  await addJunction(`ma-05-${run}`, taskPrimaryMember, inactiveUser, 5);
  await addJunction(`ma-foreign-${run}`, taskPrimaryMember, foreignUser, 6);
  await addJunction(`ma-07-${run}`, taskPrimaryMember, pausedAgent, 7);

  // Member is ONLY a co-assignee on taskCoAssignedOnly (not primary) — tests personal MCP list_my_tasks primary-only selection.
  await addJunction(`mb-01-${run}`, taskCoAssignedOnly, member, 1);
  await addJunction(`mb-02-${run}`, taskCoAssignedOnly, stranger, 2);

  // Visible child task co-assignees (null primary).
  await addJunction(`mc-01-${run}`, taskChildVisible, peer, 1);
  await addJunction(`mc-02-${run}`, taskChildVisible, stranger, 2);
  await addJunction(`mc-03-${run}`, taskChildVisible, agentOnly, 3);

  // Denied project & restricted watched co-assignees.
  await addJunction(`md-01-${run}`, taskDeniedProject, peer, 1);
  await addJunction(`me-01-${run}`, taskRestrictedWatched, stranger, 1);
});

after(async () => {
  if (skip) return;
  try {
    const orgs = [orgId, otherOrgId];
    await q('DELETE FROM task_watchers WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))', [orgs]);
    await q('DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))', [orgs]);
    await q('DELETE FROM task_activity WHERE org_id = ANY($1::text[])', [orgs]);
    await q('DELETE FROM task_comments WHERE org_id = ANY($1::text[])', [orgs]);
    await q('UPDATE tasks SET parent_task_id = NULL WHERE org_id = ANY($1::text[])', [orgs]);
    await q('DELETE FROM tasks WHERE org_id = ANY($1::text[])', [orgs]);
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = ANY($1::text[]))', [orgs]);
    await q('DELETE FROM projects WHERE org_id = ANY($1::text[])', [orgs]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))', [orgs]);
    await q('DELETE FROM spaces WHERE org_id = ANY($1::text[])', [orgs]);
    await q('UPDATE users SET agent_employee_id = NULL WHERE id = ANY($1::text[])', [allUsers]);
    await q('DELETE FROM agent_employees WHERE org_id = ANY($1::text[])', [orgs]);
    await q('DELETE FROM org_members WHERE org_id = ANY($1::text[])', [orgs]);
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [allUsers]);
    await q('DELETE FROM orgs WHERE id = ANY($1::text[])', [orgs]);
  } finally {
    await client.end();
    await closeDb();
  }
});

const fullExpected = [peer, archivedPeer, agentOnly, stranger, guest];
const narrowExpected = [peer, archivedPeer, agentOnly, guest];
const narrowForbidden = [
  stranger, hidden.strangerName, `m-stranger-${run}@test.local`,
  inactiveUser, hidden.inactiveName,
  foreignUser, hidden.foreignName,
  pausedAgent, hidden.pausedName,
  taskRestrictedWatched, hidden.restrictedTitle,
  taskDeniedProject, hidden.deniedTitle,
];
const assertNoLeak = (label: string, payload: unknown) => {
  const serialized = JSON.stringify(payload);
  for (const secret of narrowForbidden) {
    assert.equal(serialized.includes(secret), false, `${label} leaked ${secret}`);
  }
};

test('personal MCP list_my_tasks keeps primary-only selection while list_my_tasks, task_get, and task_query enrich additional_assignees with null avatars', { skip, timeout: 30_000 }, async () => {
  const beforeCounts = await rowCounts();

  // 1. list_my_tasks keeps primary-only selection (taskCoAssignedOnly must NOT appear for member).
  const mineCall = await countJunctionQueries(() => humanListMyTasks({ limit: 50 }, humanCtx(member)));
  const mine = parseToolJson(mineCall.result) as any[];
  assert.equal(mineCall.junctionQueries, 1);
  assert.ok(mine.some((t) => t.id === taskPrimaryMember));
  assert.equal(mine.some((t) => t.id === taskCoAssignedOnly), false, 'personal MCP list_my_tasks must retain primary-only selection');
  const minePrimary = mine.find((t) => t.id === taskPrimaryMember);
  assert.deepEqual(minePrimary.additional_assignees.map((a: any) => a.user_id), fullExpected);
  assert.ok(minePrimary.additional_assignees.every((a: any) => a.user_avatar === null), 'tool avatars must be null');

  // Empty personal MCP list_my_tasks runs 0 junction queries.
  const emptyMine = await countJunctionQueries(() => humanListMyTasks({ status: 'in_review', limit: 20 }, humanCtx(member)));
  assert.deepEqual(parseToolJson(emptyMine.result), []);
  assert.equal(emptyMine.junctionQueries, 0);

  // 2. task_get enriches task.additional_assignees with null avatars.
  const getCall = await countJunctionQueries(() => humanTaskGet({ task_id: taskPrimaryMember }, humanCtx(member)));
  const got = parseToolJson(getCall.result);
  assert.equal(getCall.junctionQueries, 1);
  assert.deepEqual(got.task.additional_assignees.map((a: any) => a.user_id), fullExpected);
  assert.ok(got.task.additional_assignees.every((a: any) => a.user_avatar === null));

  // 3. task_query enriches adapter rows without modifying compact query.
  const queryCall = await countJunctionQueries(() => humanTaskQuery({ project_id: projAllowed, limit: 50 }, humanCtx(member)));
  const queried = parseToolJson(queryCall.result) as any[];
  assert.equal(queryCall.junctionQueries, 1);
  assert.deepEqual(queried.find((t) => t.id === taskPrimaryMember).additional_assignees.map((a: any) => a.user_id), fullExpected);
  assert.deepEqual(queried.find((t) => t.id === taskCoAssignedOnly).additional_assignees.map((a: any) => a.user_id), [member, stranger]);
  assert.ok(queried.every((t) => t.additional_assignees.every((a: any) => a.user_avatar === null)));

  // 4. Guest personal MCP (claimed member role on token) withholds stranger across task_get and task_query.
  const { result: guestGet } = await countJunctionQueries(() => humanTaskGet({ task_id: taskPrimaryMember }, humanCtx(guest, 'member')));
  assertNoLeak('guest task_get', guestGet);
  const guestGot = parseToolJson(guestGet);
  assert.deepEqual(guestGot.task.additional_assignees.map((a: any) => a.user_id), narrowExpected);

  const { result: guestQuery } = await countJunctionQueries(() => humanTaskQuery({ project_id: projAllowed, limit: 50 }, humanCtx(guest, 'member')));
  assertNoLeak('guest task_query', guestQuery);
  assert.deepEqual(parseToolJson(guestQuery).find((t: any) => t.id === taskPrimaryMember).additional_assignees.map((a: any) => a.user_id), narrowExpected);

  assert.deepEqual(await rowCounts(), beforeCounts, 'personal MCP reads must perform zero writes');
});

test('employee MCP task_query and delegated task_detail enforce project limits, room audience, and null avatars', { skip, timeout: 30_000 }, async () => {
  const beforeCounts = await rowCounts();
  const baseEmpCtx: ToolContext = {
    org_id: orgId,
    employee_id: scopedEmpId,
    employee_slug: `m-scoped-${run}`,
    trust_level: 'conservative',
  };

  // 1. Employee task_query stays inside projAllowed and hydrates additional_assignees.
  const empQueryCall = await countJunctionQueries(() => taskQuery({ caller_employee_slug: baseEmpCtx.employee_slug, limit: 50 }, baseEmpCtx));
  const empRows = parseToolJson(empQueryCall.result) as any[];
  assert.equal(empQueryCall.junctionQueries, 1);
  assert.equal(empRows.some((t) => t.id === taskDeniedProject), false, 'denied project must be excluded');
  assert.deepEqual(empRows.find((t) => t.id === taskPrimaryMember).additional_assignees.map((a: any) => a.user_id), fullExpected);
  assert.ok(empRows.every((t) => t.additional_assignees.every((a: any) => a.user_avatar === null)));

  // 2. Delegated employee task_detail (reports.ts -> agent-context.ts) hydrates task + subtasks in 1 batch query.
  const empDetailCall = await countJunctionQueries(() => taskDetail({ caller_employee_slug: baseEmpCtx.employee_slug, task_identifier: taskPrimaryMember }, baseEmpCtx));
  const empDetail = parseToolJson(empDetailCall.result);
  assert.equal(empDetailCall.junctionQueries, 1, 'delegated task_detail + children must run 1 junction query');
  assert.deepEqual(empDetail.additional_assignees.map((a: any) => a.user_id), fullExpected);
  assert.deepEqual(empDetail.subtasks.find((s: any) => s.id === taskChildVisible).additional_assignees.map((a: any) => a.user_id), [peer, stranger, agentOnly]);
  assert.ok(empDetail.additional_assignees.every((a: any) => a.user_avatar === null));

  // Denied project task_detail stays refused.
  const { result: deniedDetail } = await countJunctionQueries(() => taskDetail({ caller_employee_slug: baseEmpCtx.employee_slug, task_identifier: taskDeniedProject }, baseEmpCtx));
  assert.equal(deniedDetail.isError, true);
  assertNoLeak('denied employee task_detail', deniedDetail);

  // Direct helper call enforces projectIds boundary.
  const { result: scopedDirect } = await countJunctionQueries(() => additionalAssigneesByTask([taskPrimaryMember, taskDeniedProject], {
    orgId, userId: scopedEmpUser, projectIds: [projAllowed],
  }));
  assert.deepEqual(scopedDirect.get(taskPrimaryMember)?.map((a) => a.user_id), fullExpected);
  assert.equal(scopedDirect.has(taskDeniedProject), false);

  // 3. Employee task_query and task_detail with room audience containing a guest withhold stranger.
  const { result: roomAudience } = await countJunctionQueries(() => deftyConversationAudience(orgId, sharedRoom, member));
  const roomCtx: ToolContext = {
    ...baseEmpCtx,
    room: { audience: roomAudience, lookups: 'none' },
  };
  const { result: roomQuery } = await countJunctionQueries(() => taskQuery({ caller_employee_slug: baseEmpCtx.employee_slug, limit: 50 }, roomCtx));
  assertNoLeak('room-scoped employee task_query', roomQuery);
  assert.deepEqual(parseToolJson(roomQuery).find((t: any) => t.id === taskPrimaryMember).additional_assignees.map((a: any) => a.user_id), narrowExpected);

  const { result: roomDetail } = await countJunctionQueries(() => taskDetail({ caller_employee_slug: baseEmpCtx.employee_slug, task_identifier: taskPrimaryMember }, roomCtx));
  assertNoLeak('room-scoped employee task_detail', roomDetail);
  const parsedRoomDetail = parseToolJson(roomDetail);
  assert.deepEqual(parsedRoomDetail.additional_assignees.map((a: any) => a.user_id), narrowExpected);
  assert.deepEqual(parsedRoomDetail.subtasks.find((s: any) => s.id === taskChildVisible).additional_assignees.map((a: any) => a.user_id), [peer, agentOnly]);

  assert.deepEqual(await rowCounts(), beforeCounts, 'employee MCP reads must perform zero writes');
});

test('agent-context search_tasks, list_my_tasks, and get_task_detail hydrate additional_assignees and hold shared rooms to narrowest reader', { skip, timeout: 30_000 }, async () => {
  const beforeCounts = await rowCounts();

  // 1. Unshared member reads: full visible co-assignees, null avatars, 1 junction query each.
  const searchCall = await countJunctionQueries(() => executeToolCall('search_tasks', { query: token }, orgId, member));
  assert.equal(searchCall.junctionQueries, 1);
  const searchPrimary = searchCall.result.result.find((t: any) => t.id === taskPrimaryMember);
  assert.deepEqual(searchPrimary.additional_assignees.map((a: any) => a.user_id), fullExpected);
  assert.ok(searchPrimary.additional_assignees.every((a: any) => a.user_avatar === null));

  const mineCall = await countJunctionQueries(() => executeToolCall('list_my_tasks', {}, orgId, member));
  assert.equal(mineCall.junctionQueries, 1);
  assert.deepEqual(mineCall.result.result.find((t: any) => t.id === taskPrimaryMember).additional_assignees.map((a: any) => a.user_id), fullExpected);
  assert.deepEqual(mineCall.result.result.find((t: any) => t.id === taskCoAssignedOnly).additional_assignees.map((a: any) => a.user_id), [member, stranger]);

  const detailCall = await countJunctionQueries(() => executeToolCall('get_task_detail', { task_identifier: taskPrimaryMember }, orgId, member));
  assert.equal(detailCall.junctionQueries, 1, 'get_task_detail + children must run 1 junction query');
  assert.deepEqual(detailCall.result.result.additional_assignees.map((a: any) => a.user_id), fullExpected);
  assert.deepEqual(detailCall.result.result.subtasks.find((s: any) => s.id === taskChildVisible).additional_assignees.map((a: any) => a.user_id), [peer, stranger, agentOnly]);

  // Empty agent-context search_tasks runs 0 junction queries.
  const emptySearch = await countJunctionQueries(() => executeToolCall('search_tasks', { query: `nomatch-${run}` }, orgId, member));
  assert.deepEqual(emptySearch.result.result, []);
  assert.equal(emptySearch.junctionQueries, 0);

  // 2. Shared room with one narrower reader (guest in sharedRoom): stranger withheld from search, list, detail, AND children.
  const { result: sharedSearch } = await countJunctionQueries(() => executeToolCall('search_tasks', { query: token }, orgId, member, sharedRoom));
  assertNoLeak('shared search_tasks', sharedSearch);
  assert.equal(sharedSearch.withheld, true, 'withholding stranger from shared room must mark withheld');
  assert.deepEqual(sharedSearch.result.find((t: any) => t.id === taskPrimaryMember).additional_assignees.map((a: any) => a.user_id), narrowExpected);

  const { result: sharedMine } = await countJunctionQueries(() => executeToolCall('list_my_tasks', {}, orgId, member, sharedRoom));
  assertNoLeak('shared list_my_tasks', sharedMine);
  assert.equal(sharedMine.withheld, true);
  assert.deepEqual(sharedMine.result.find((t: any) => t.id === taskPrimaryMember).additional_assignees.map((a: any) => a.user_id), narrowExpected);
  assert.deepEqual(sharedMine.result.find((t: any) => t.id === taskCoAssignedOnly).additional_assignees.map((a: any) => a.user_id), [member]);

  const { result: sharedDetail } = await countJunctionQueries(() => executeToolCall('get_task_detail', { task_identifier: taskPrimaryMember }, orgId, member, sharedRoom));
  assertNoLeak('shared get_task_detail', sharedDetail);
  assert.equal(sharedDetail.withheld, true);
  assert.deepEqual(sharedDetail.result.additional_assignees.map((a: any) => a.user_id), narrowExpected);
  assert.deepEqual(sharedDetail.result.subtasks.find((s: any) => s.id === taskChildVisible).additional_assignees.map((a: any) => a.user_id), [peer, agentOnly]);

  // 3. Shared room with only full members (no guest): stranger remains visible.
  const { result: memberRoomDetail } = await countJunctionQueries(() => executeToolCall('get_task_detail', { task_identifier: taskPrimaryMember }, orgId, member, memberOnlyRoom));
  assert.deepEqual(memberRoomDetail.result.additional_assignees.map((a: any) => a.user_id), fullExpected);
  assert.deepEqual(memberRoomDetail.result.subtasks.find((s: any) => s.id === taskChildVisible).additional_assignees.map((a: any) => a.user_id), [peer, stranger, agentOnly]);

  assert.deepEqual(await rowCounts(), beforeCounts, 'agent-context reads must perform zero writes');
});
