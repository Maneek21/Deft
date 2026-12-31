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
const taskNoCoAssignees = randomUUID();
const taskChildVisible = randomUUID();
const taskChildEmpty = randomUUID();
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
const JUNCTION_BATCH_SQL = /with\s+candidate_links\s+as\s+materialized\b/i;
const READ_ONLY_SQL = /^[\s(]*(?:select|with)\b/i;
const WRITE_OR_DDL_SQL = /\b(?:insert|update|delete|merge|truncate|alter|create|drop|copy|grant|revoke|call|do)\b/i;
const SELECT_INTO_SQL = /\binto\b(?!\s*\()/i;
const DOLLAR_TAG_AT = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/;
const IDENT_CHAR = /[A-Za-z0-9_$]/;

function findEscapeStringContinuation(sqlText: string, start: number): number {
  let j = start;
  let sawNewline = false;
  const len = sqlText.length;
  while (j < len) {
    const ch = sqlText[j]!;
    if (ch === '\n' || ch === '\r') {
      sawNewline = true;
      j += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      j += 1;
      continue;
    }
    if (ch === '-' && sqlText[j + 1] === '-') {
      j += 2;
      while (j < len && sqlText[j] !== '\n' && sqlText[j] !== '\r') {
        j += 1;
      }
      continue;
    }
    break;
  }
  if (sawNewline && j < len && sqlText[j] === "'") {
    return j + 1;
  }
  return -1;
}

function sanitizeSql(sqlText: string): string {
  let out = '';
  let i = 0;
  const len = sqlText.length;
  while (i < len) {
    const ch = sqlText[i]!;
    const next = sqlText[i + 1];
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && sqlText[i] !== '\n' && sqlText[i] !== '\r') {
        i += 1;
      }
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sqlText[i] === '/' && sqlText[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sqlText[i] === '*' && sqlText[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += ' ';
      continue;
    }
    if ((ch === 'e' || ch === 'E') && next === "'" && (i === 0 || !IDENT_CHAR.test(sqlText[i - 1]!))) {
      i += 2;
      while (i < len) {
        if (sqlText[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sqlText[i] === "'") {
          if (sqlText[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          const continuedAt = findEscapeStringContinuation(sqlText, i);
          if (continuedAt !== -1) {
            i = continuedAt;
            continue;
          }
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (sqlText[i] === "'") {
          if (sqlText[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (sqlText[i] === '"') {
          if (sqlText[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += '""';
      continue;
    }
    if (ch === '$' && (i === 0 || !IDENT_CHAR.test(sqlText[i - 1]!))) {
      const tagMatch = DOLLAR_TAG_AT.exec(sqlText.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIndex = sqlText.indexOf(tag, i + tag.length);
        i = closeIndex === -1 ? len : closeIndex + tag.length;
        out += "''";
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out.trim().replace(/;\s*$/, '');
}

function assertReadOnlySql(stmt: string): void {
  const sanitized = sanitizeSql(stmt);
  assert.ok(
    READ_ONLY_SQL.test(sanitized)
      && !sanitized.includes(';')
      && !WRITE_OR_DDL_SQL.test(sanitized)
      && !SELECT_INTO_SQL.test(sanitized),
    `unexpected non-read SQL statement: ${stmt}`,
  );
}

async function countJunctionQueries<T>(fn: () => Promise<T>): Promise<{ result: T; junctionQueries: number; statements: string[] }> {
  let junctionQueries = 0;
  const statements: string[] = [];
  const original = pg.Client.prototype.query as (...args: any[]) => any;
  pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
    const sqlText: string = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    if (this !== client && !sqlText.startsWith('SET jit')) {
      statements.push(sqlText);
      if (JUNCTION_BATCH_SQL.test(sqlText)) {
        junctionQueries += 1;
      }
    }
    return original.apply(this, args);
  } as never;
  try {
    const result = await fn();
    assert.ok(statements.length > 0, 'expected at least one non-fixture SQL statement');
    for (const stmt of statements) {
      assertReadOnlySql(stmt);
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
  assert.notEqual(res.isError, true, res.content[0]?.text ?? 'tool returned error');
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
  await insertTask({ id: taskNoCoAssignees, projectId: projAllowed, number: 5, title: `${token} Solo`, assigneeId: member });
  await insertTask({ id: taskChildEmpty, projectId: projAllowed, number: 6, title: `${token} ChildEmpty`, assigneeId: null, parentId: taskPrimaryMember });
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

function assertCompactAssignees(items: unknown, expectedIds: readonly string[], label: string): void {
  assert.ok(Array.isArray(items), `${label}: expected additional_assignees array`);
  const list = items as Array<Record<string, unknown>>;
  assert.deepEqual(list.map((a) => a.user_id), expectedIds, label);
  for (const item of list) {
    assert.equal('user_avatar' in item, false, `${label}: user_avatar must be omitted from AI/MCP payloads`);
    assert.deepEqual(Object.keys(item).sort(), ['user_id', 'user_kind', 'user_name'], label);
  }
}

test('single-pass SQL guard rejects comment/quote smuggling, nested block comments, dollar-quote splits, and SELECT INTO', { timeout: 30_000 }, () => {
  const rejected = [
    "SELECT 1 /* user's tasks */; SELECT 2 /* team's tasks */",
    'SELECT 1 /* outer /* inner */ still */; DROP TABLE tasks',
    "SELECT 1 -- user's comment\n; DELETE FROM tasks -- '",
    "SELECT 1 -- cr comment\r; DELETE FROM tasks",
    'SELECT $tag$ /* $tag$; DELETE FROM tasks; SELECT $tag$ */ $tag$',
    "SELECT E'it\\''; DELETE FROM tasks -- '",
    "SELECT E'a'\n'\\''; DELETE FROM tasks; --'",
    "SELECT E'a'\r'\\''; DELETE FROM tasks; --'",
    "SELECT E'a' -- split\r\n'\\''; DELETE FROM tasks; --'",
    'SELECT id INTO copy_tasks FROM tasks',
    'SELECT id INTO"copy_tasks" FROM tasks',
    'SELECT id INTO étasks FROM tasks',
    'SELECT id INTO TEMP TABLE "copy_tasks" FROM tasks',
    'SELECT id INTO TEMPORARY copy_tasks FROM tasks',
    'SELECT id INTO UNLOGGED TABLE copy_tasks FROM tasks',
    'WITH cte AS (SELECT id FROM tasks) SELECT id INTO temp_copy FROM cte',
  ];
  for (const bad of rejected) {
    assert.throws(() => assertReadOnlySql(bad), `expected guard to reject: ${bad}`);
  }

  const allowed = [
    'SELECT "tasks"."id" FROM "tasks" WHERE "tasks"."id" = ANY($1::text[]) AND "tasks"."org_id" = $2',
    "SELECT id FROM tasks WHERE title = 'select 1 into evil; -- comment'",
    'SELECT $tag$ /* \'; DROP TABLE tasks; */ $tag$ AS txt',
    "SELECT 1 /* user's tasks */",
    'SELECT "into" FROM "tasks" WHERE "status" = \'todo\';',
    "SELECT E'line 1'\n'line 2 \\'ok\\'' AS txt",
    'SELECT into(1)',
  ];
  for (const ok of allowed) {
    assert.doesNotThrow(() => assertReadOnlySql(ok), `expected guard to allow: ${ok}`);
  }
});

test('personal MCP list_my_tasks keeps primary-only selection, omits empty list co-assignees, and omits user_avatar everywhere', { skip, timeout: 30_000 }, async () => {
  const beforeCounts = await rowCounts();

  // 1. list_my_tasks keeps primary-only selection (taskCoAssignedOnly must NOT appear for member).
  const mineCall = await countJunctionQueries(() => humanListMyTasks({ limit: 50 }, humanCtx(member)));
  const mine = parseToolJson(mineCall.result) as Array<Record<string, unknown>>;
  assert.equal(mineCall.junctionQueries, 1);
  assert.ok(mine.some((t) => t.id === taskPrimaryMember));
  assert.equal(mine.some((t) => t.id === taskCoAssignedOnly), false, 'personal MCP list_my_tasks must retain primary-only selection');
  const minePrimary = mine.find((t) => t.id === taskPrimaryMember)!;
  assertCompactAssignees(minePrimary.additional_assignees, fullExpected, 'humanListMyTasks primary');
  const mineSolo = mine.find((t) => t.id === taskNoCoAssignees)!;
  assert.equal('additional_assignees' in mineSolo, false, 'empty additional_assignees must be omitted in personal MCP list_my_tasks');

  // Empty personal MCP list_my_tasks runs 0 junction queries.
  const emptyMine = await countJunctionQueries(() => humanListMyTasks({ status: 'in_review', limit: 20 }, humanCtx(member)));
  assert.deepEqual(parseToolJson(emptyMine.result), []);
  assert.equal(emptyMine.junctionQueries, 0);

  // 2. task_get keeps top-level task.additional_assignees (even when empty) without user_avatar.
  const getCall = await countJunctionQueries(() => humanTaskGet({ task_id: taskPrimaryMember }, humanCtx(member)));
  const got = parseToolJson(getCall.result);
  assert.equal(getCall.junctionQueries, 1);
  assertCompactAssignees(got.task.additional_assignees, fullExpected, 'humanTaskGet primary');

  const getSoloCall = await countJunctionQueries(() => humanTaskGet({ task_id: taskNoCoAssignees }, humanCtx(member)));
  const gotSolo = parseToolJson(getSoloCall.result);
  assert.deepEqual(gotSolo.task.additional_assignees, [], 'top-level task_get keeps empty additional_assignees');

  // 3. task_query omits empty additional_assignees and strips user_avatar.
  const queryCall = await countJunctionQueries(() => humanTaskQuery({ project_id: projAllowed, limit: 50 }, humanCtx(member)));
  const queried = parseToolJson(queryCall.result) as Array<Record<string, unknown>>;
  assert.equal(queryCall.junctionQueries, 1);
  assertCompactAssignees(queried.find((t) => t.id === taskPrimaryMember)!.additional_assignees, fullExpected, 'humanTaskQuery primary');
  assertCompactAssignees(queried.find((t) => t.id === taskCoAssignedOnly)!.additional_assignees, [member, stranger], 'humanTaskQuery coOnly');
  assert.equal('additional_assignees' in queried.find((t) => t.id === taskNoCoAssignees)!, false, 'empty additional_assignees must be omitted in humanTaskQuery');

  // 4. Guest personal MCP (claimed member role on token) withholds stranger across task_get and task_query.
  const { result: guestGet } = await countJunctionQueries(() => humanTaskGet({ task_id: taskPrimaryMember }, humanCtx(guest, 'member')));
  assertNoLeak('guest task_get', guestGet);
  const guestGot = parseToolJson(guestGet);
  assertCompactAssignees(guestGot.task.additional_assignees, narrowExpected, 'guest humanTaskGet');

  const { result: guestQuery } = await countJunctionQueries(() => humanTaskQuery({ project_id: projAllowed, limit: 50 }, humanCtx(guest, 'member')));
  assertNoLeak('guest task_query', guestQuery);
  const guestQueried = parseToolJson(guestQuery) as Array<Record<string, unknown>>;
  assertCompactAssignees(guestQueried.find((t) => t.id === taskPrimaryMember)!.additional_assignees, narrowExpected, 'guest humanTaskQuery');
  assert.equal('additional_assignees' in guestQueried.find((t) => t.id === taskNoCoAssignees)!, false, 'guest empty additional_assignees omitted in humanTaskQuery');

  assert.deepEqual(await rowCounts(), beforeCounts, 'personal MCP reads must perform zero writes');
});

test('employee MCP task_query and delegated task_detail enforce project limits, room audience, and compact payloads', { skip, timeout: 30_000 }, async () => {
  const beforeCounts = await rowCounts();
  const baseEmpCtx: ToolContext = {
    org_id: orgId,
    employee_id: scopedEmpId,
    employee_slug: `m-scoped-${run}`,
    trust_level: 'conservative',
  };

  // 1. Employee task_query stays inside projAllowed, strips user_avatar, and omits empty additional_assignees.
  const empQueryCall = await countJunctionQueries(() => taskQuery({ caller_employee_slug: baseEmpCtx.employee_slug, limit: 50 }, baseEmpCtx));
  const empRows = parseToolJson(empQueryCall.result) as Array<Record<string, unknown>>;
  assert.equal(empQueryCall.junctionQueries, 1);
  assert.equal(empRows.some((t) => t.id === taskDeniedProject), false, 'denied project must be excluded');
  assertCompactAssignees(empRows.find((t) => t.id === taskPrimaryMember)!.additional_assignees, fullExpected, 'employee taskQuery primary');
  assert.equal('additional_assignees' in empRows.find((t) => t.id === taskNoCoAssignees)!, false, 'empty additional_assignees must be omitted in employee taskQuery');

  // 2. Delegated employee task_detail (reports.ts -> agent-context.ts) hydrates task + subtasks in 1 batch query.
  const empDetailCall = await countJunctionQueries(() => taskDetail({ caller_employee_slug: baseEmpCtx.employee_slug, task_identifier: taskPrimaryMember }, baseEmpCtx));
  const empDetail = parseToolJson(empDetailCall.result);
  assert.equal(empDetailCall.junctionQueries, 1, 'delegated task_detail + children must run 1 junction query');
  assertCompactAssignees(empDetail.additional_assignees, fullExpected, 'employee taskDetail primary');
  assertCompactAssignees(empDetail.subtasks.find((s: any) => s.id === taskChildVisible).additional_assignees, [peer, stranger, agentOnly], 'employee taskDetail child');
  assert.equal('additional_assignees' in empDetail.subtasks.find((s: any) => s.id === taskChildEmpty), false, 'empty subtask additional_assignees must be omitted in employee taskDetail');

  const empSoloDetailCall = await countJunctionQueries(() => taskDetail({ caller_employee_slug: baseEmpCtx.employee_slug, task_identifier: taskNoCoAssignees }, baseEmpCtx));
  assert.deepEqual(parseToolJson(empSoloDetailCall.result).additional_assignees, [], 'top-level employee task_detail keeps empty additional_assignees');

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
  const roomQueryRows = parseToolJson(roomQuery) as Array<Record<string, unknown>>;
  assertCompactAssignees(roomQueryRows.find((t) => t.id === taskPrimaryMember)!.additional_assignees, narrowExpected, 'room employee taskQuery');
  assert.equal('additional_assignees' in roomQueryRows.find((t) => t.id === taskNoCoAssignees)!, false);

  const { result: roomDetail } = await countJunctionQueries(() => taskDetail({ caller_employee_slug: baseEmpCtx.employee_slug, task_identifier: taskPrimaryMember }, roomCtx));
  assertNoLeak('room-scoped employee task_detail', roomDetail);
  const parsedRoomDetail = parseToolJson(roomDetail);
  assertCompactAssignees(parsedRoomDetail.additional_assignees, narrowExpected, 'room employee taskDetail');
  assertCompactAssignees(parsedRoomDetail.subtasks.find((s: any) => s.id === taskChildVisible).additional_assignees, [peer, agentOnly], 'room employee taskDetail child');
  assert.equal('additional_assignees' in parsedRoomDetail.subtasks.find((s: any) => s.id === taskChildEmpty), false);

  assert.deepEqual(await rowCounts(), beforeCounts, 'employee MCP reads must perform zero writes');
});

test('agent-context search_tasks, list_my_tasks, and get_task_detail return compact payloads and hold shared rooms to narrowest reader', { skip, timeout: 30_000 }, async () => {
  const beforeCounts = await rowCounts();

  // 1. Unshared member reads: compact co-assignees (no user_avatar), omitted when empty on lists/subtasks, 1 junction query each.
  const searchCall = await countJunctionQueries(() => executeToolCall('search_tasks', { query: token }, orgId, member));
  assert.equal(searchCall.junctionQueries, 1);
  const searchPrimary = searchCall.result.result.find((t: any) => t.id === taskPrimaryMember);
  assertCompactAssignees(searchPrimary.additional_assignees, fullExpected, 'agent search_tasks primary');
  assert.equal('additional_assignees' in searchCall.result.result.find((t: any) => t.id === taskNoCoAssignees), false, 'empty additional_assignees omitted in search_tasks');

  const mineCall = await countJunctionQueries(() => executeToolCall('list_my_tasks', {}, orgId, member));
  assert.equal(mineCall.junctionQueries, 1);
  assertCompactAssignees(mineCall.result.result.find((t: any) => t.id === taskPrimaryMember).additional_assignees, fullExpected, 'agent list_my_tasks primary');
  assertCompactAssignees(mineCall.result.result.find((t: any) => t.id === taskCoAssignedOnly).additional_assignees, [member, stranger], 'agent list_my_tasks coOnly');
  assert.equal('additional_assignees' in mineCall.result.result.find((t: any) => t.id === taskNoCoAssignees), false, 'empty additional_assignees omitted in list_my_tasks');

  const detailCall = await countJunctionQueries(() => executeToolCall('get_task_detail', { task_identifier: taskPrimaryMember }, orgId, member));
  assert.equal(detailCall.junctionQueries, 1, 'get_task_detail + children must run 1 junction query');
  assertCompactAssignees(detailCall.result.result.additional_assignees, fullExpected, 'agent get_task_detail primary');
  assertCompactAssignees(detailCall.result.result.subtasks.find((s: any) => s.id === taskChildVisible).additional_assignees, [peer, stranger, agentOnly], 'agent get_task_detail child');
  assert.equal('additional_assignees' in detailCall.result.result.subtasks.find((s: any) => s.id === taskChildEmpty), false, 'empty subtask additional_assignees omitted in get_task_detail');

  const soloDetailCall = await countJunctionQueries(() => executeToolCall('get_task_detail', { task_identifier: taskNoCoAssignees }, orgId, member));
  assert.deepEqual(soloDetailCall.result.result.additional_assignees, [], 'top-level get_task_detail keeps empty additional_assignees');

  // Empty agent-context search_tasks runs 0 junction queries.
  const emptySearch = await countJunctionQueries(() => executeToolCall('search_tasks', { query: `nomatch-${run}` }, orgId, member));
  assert.deepEqual(emptySearch.result.result, []);
  assert.equal(emptySearch.junctionQueries, 0);

  // 2. Shared room with one narrower reader (guest in sharedRoom): stranger withheld from search, list, detail, AND children.
  const { result: sharedSearch } = await countJunctionQueries(() => executeToolCall('search_tasks', { query: token }, orgId, member, sharedRoom));
  assertNoLeak('shared search_tasks', sharedSearch);
  assert.equal(sharedSearch.withheld, true, 'withholding stranger from shared room must mark withheld');
  assertCompactAssignees(sharedSearch.result.find((t: any) => t.id === taskPrimaryMember).additional_assignees, narrowExpected, 'shared search_tasks');
  assert.equal('additional_assignees' in sharedSearch.result.find((t: any) => t.id === taskNoCoAssignees), false);

  const { result: sharedMine } = await countJunctionQueries(() => executeToolCall('list_my_tasks', {}, orgId, member, sharedRoom));
  assertNoLeak('shared list_my_tasks', sharedMine);
  assert.equal(sharedMine.withheld, true);
  assertCompactAssignees(sharedMine.result.find((t: any) => t.id === taskPrimaryMember).additional_assignees, narrowExpected, 'shared list_my_tasks primary');
  assertCompactAssignees(sharedMine.result.find((t: any) => t.id === taskCoAssignedOnly).additional_assignees, [member], 'shared list_my_tasks coOnly');
  assert.equal('additional_assignees' in sharedMine.result.find((t: any) => t.id === taskNoCoAssignees), false);

  const { result: sharedDetail } = await countJunctionQueries(() => executeToolCall('get_task_detail', { task_identifier: taskPrimaryMember }, orgId, member, sharedRoom));
  assertNoLeak('shared get_task_detail', sharedDetail);
  assert.equal(sharedDetail.withheld, true);
  assertCompactAssignees(sharedDetail.result.additional_assignees, narrowExpected, 'shared get_task_detail');
  assertCompactAssignees(sharedDetail.result.subtasks.find((s: any) => s.id === taskChildVisible).additional_assignees, [peer, agentOnly], 'shared get_task_detail child');
  assert.equal('additional_assignees' in sharedDetail.result.subtasks.find((s: any) => s.id === taskChildEmpty), false);

  // 3. Shared room with only full members (no guest): stranger remains visible.
  const { result: memberRoomDetail } = await countJunctionQueries(() => executeToolCall('get_task_detail', { task_identifier: taskPrimaryMember }, orgId, member, memberOnlyRoom));
  assertCompactAssignees(memberRoomDetail.result.additional_assignees, fullExpected, 'memberRoom get_task_detail');
  assertCompactAssignees(memberRoomDetail.result.subtasks.find((s: any) => s.id === taskChildVisible).additional_assignees, [peer, stranger, agentOnly], 'memberRoom get_task_detail child');
  assert.equal('additional_assignees' in memberRoomDetail.result.subtasks.find((s: any) => s.id === taskChildEmpty), false);

  assert.deepEqual(await rowCounts(), beforeCounts, 'agent-context reads must perform zero writes');
});
