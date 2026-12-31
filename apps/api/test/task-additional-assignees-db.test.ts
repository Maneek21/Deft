import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { additionalAssigneesByTask } from '../src/lib/task-additional-assignees.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { projectRoutes } from '../src/routes/projects.js';
import { searchRoutes } from '../src/routes/search.js';
import { taskRoutes } from '../src/routes/tasks.js';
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
const idleMember = randomUUID();
const inactiveUser = randomUUID();
const foreignUser = randomUUID();
const agentOnly = randomUUID();
const agentOnlyEmp = randomUUID();
const pausedAgent = randomUUID();
const pausedAgentEmp = randomUUID();
const unhealthyAgent = randomUUID();
const unhealthyAgentEmp = randomUUID();

const allUsers = [
  owner, member, peer, archivedPeer, stranger, guest, idleMember,
  inactiveUser, foreignUser, agentOnly, pausedAgent, unhealthyAgent,
];

const sharedRoom = randomUUID();
const archivedRoom = randomUUID();
const memberRoom = randomUUID();
const foreignRoom = randomUUID();

const projVisible = randomUUID();
const projEmpty = randomUUID();
const projScale = randomUUID();

const taskMixed = randomUUID();
const taskNoPrimary = randomUUID();
const taskEmpty = randomUUID();
const taskDueWeek = randomUUID();
const taskOverdue = randomUUID();
const subtaskVisible = randomUUID();
const subtaskHidden = randomUUID();
const grandchildVisible = randomUUID();
const taskDeleted = randomUUID();
const taskRestrictedWatched = randomUUID();

const searchToken = `coasgn${run}`;
const hiddenMarkers = {
  strangerName: `HIDSTRANGER-${run}`,
  inactiveName: `HIDINACTIVE-${run}`,
  foreignName: `HIDFOREIGN-${run}`,
  pausedName: `HIDPAUSED-${run}`,
  unhealthyName: `HIDUNHEALTHY-${run}`,
  restrictedTitle: `HIDRESTRICTED-${run}`,
  deletedTitle: `HIDDELETED-${run}`,
  hiddenSubTitle: `HIDSUB-${run}`,
};

const peerPhoto = `data:image/png;base64,${createHash('sha512').update(`peer-photo-${run}`).digest('base64')}`;
const avatarAddressOf = (userId: string, stored: string) => {
  const key = createHmac('sha256', env.JWT_SECRET).update(`avatar-address:${orgId}`).digest('hex');
  return `/api/avatars/${userId}/${createHash('sha256').update(`${key}${userId}:${stored}`).digest('hex')}`;
};

const dayIso = (offsetDays: number) => `${new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10)}T12:00:00Z`;

let client: pg.Client;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

const JUNCTION_BATCH_SQL = /with\s+candidate_links\s+as\s+materialized\b/i;
const READ_ONLY_SQL = /^[\s(]*(?:select|with)\b/i;
const WRITE_OR_DDL_SQL = /\b(?:insert|update|delete|merge|truncate|alter|create|drop|copy|grant|revoke|call|do)\b/i;
const SELECT_INTO_SQL = /\binto\b(?!\s*\()/i;
const DOLLAR_TAG_AT = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/;
const IDENT_CHAR = /[A-Za-z0-9_$]/;
const READ_ONLY_SNAPSHOT_BEGIN = /^begin\s+isolation\s+level\s+repeatable\s+read\s+read\s+only$/i;
const READ_ONLY_SNAPSHOT_COMMIT = /^commit$/i;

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

function assertReadOnlyStatements(
  recorded: ReadonlyArray<{ conn: pg.Client; sql: string }>,
  allowReadOnlySnapshot: boolean,
): void {
  assert.ok(recorded.length > 0, 'expected at least one non-fixture SQL statement');
  const openSnapshots = new Map<pg.Client, number>();
  for (const { conn, sql: rawSql } of recorded) {
    const sanitized = sanitizeSql(rawSql);
    assert.equal(sanitized.includes(';'), false, `unexpected multi-statement SQL: ${rawSql}`);
    if (allowReadOnlySnapshot && READ_ONLY_SNAPSHOT_BEGIN.test(sanitized)) {
      openSnapshots.set(conn, (openSnapshots.get(conn) ?? 0) + 1);
      continue;
    }
    if (allowReadOnlySnapshot && READ_ONLY_SNAPSHOT_COMMIT.test(sanitized)) {
      const depth = openSnapshots.get(conn) ?? 0;
      assert.ok(depth > 0, `unmatched COMMIT without active read-only snapshot on connection: ${rawSql}`);
      openSnapshots.set(conn, depth - 1);
      continue;
    }
    assert.ok(
      READ_ONLY_SQL.test(sanitized)
        && !WRITE_OR_DDL_SQL.test(sanitized)
        && !SELECT_INTO_SQL.test(sanitized),
      `unexpected non-read SQL statement: ${rawSql}`,
    );
  }
  for (const depth of openSnapshots.values()) {
    assert.equal(depth, 0, 'read-only snapshot transaction was not closed on connection');
  }
}

async function countJunctionQueries<T>(
  fn: () => Promise<T>,
  options: { allowReadOnlySnapshot?: boolean } = {},
): Promise<{ result: T; junctionQueries: number; peakInFlight: number; statements: string[] }> {
  let junctionQueries = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  const recorded: Array<{ conn: pg.Client; sql: string }> = [];
  const original = pg.Client.prototype.query as (...args: any[]) => any;
  pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
    const sqlText: string = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    const tracked = this !== client && !sqlText.startsWith('SET jit');
    if (!tracked) {
      return original.apply(this, args);
    }
    recorded.push({ conn: this, sql: sqlText });
    if (JUNCTION_BATCH_SQL.test(sqlText)) {
      junctionQueries += 1;
    }
    inFlight += 1;
    if (inFlight > peakInFlight) {
      peakInFlight = inFlight;
    }
    let finished = false;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      inFlight -= 1;
    };
    const last = args.length - 1;
    if (typeof args[last] === 'function') {
      const callback = args[last];
      args[last] = (error: unknown, value: unknown) => {
        finish();
        callback(error, value);
      };
      try {
        return original.apply(this, args);
      } catch (err) {
        finish();
        throw err;
      }
    }
    if (args[0] && typeof args[0] === 'object' && typeof args[0].callback === 'function') {
      const callback = args[0].callback;
      args[0].callback = (error: unknown, value: unknown) => {
        finish();
        callback(error, value);
      };
      try {
        return original.apply(this, args);
      } catch (err) {
        finish();
        throw err;
      }
    }
    try {
      const ret = original.apply(this, args);
      if (ret && typeof ret.then === 'function') {
        return ret.then(
          (value: unknown) => {
            finish();
            return value;
          },
          (err: unknown) => {
            finish();
            throw err;
          },
        );
      }
      if (ret && typeof ret.once === 'function') {
        ret.once('end', finish);
        ret.once('error', finish);
        return ret;
      }
      finish();
      return ret;
    } catch (err) {
      finish();
      throw err;
    }
  } as never;
  try {
    const result = await fn();
    assert.equal(inFlight, 0, 'all tracked queries must settle before countJunctionQueries returns');
    assertReadOnlyStatements(recorded, options.allowReadOnlySnapshot === true);
    return { result, junctionQueries, peakInFlight, statements: recorded.map((entry) => entry.sql) };
  } finally {
    pg.Client.prototype.query = original as never;
  }
}

function appFor(
  viewerId: string,
  claimedRole: 'owner' | 'admin' | 'member' | 'guest' = 'member',
  callerOrgId: string = orgId,
): Hono {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: viewerId, org_id: callerOrgId, email: `${viewerId}@test.local`, role: claimedRole } as never);
    await next();
  });
  hono.route('/api/tasks', taskRoutes);
  hono.route('/api/projects', projectRoutes);
  hono.route('/api/search', searchRoutes);
  hono.route('/api/dashboard', dashboardRoutes);
  return hono;
}

async function getJson(viewerId: string, path: string, accept?: string, claimedRole: 'owner' | 'admin' | 'member' | 'guest' = 'member') {
  const headers: Record<string, string> = {};
  if (accept) {
    headers.Accept = accept;
  }
  const res = await appFor(viewerId, claimedRole).request(path, { method: 'GET', headers });
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null, headers: res.headers };
}

async function deleteJson(
  viewerId: string,
  path: string,
  claimedRole: 'owner' | 'admin' | 'member' | 'guest' = 'member',
  callerOrgId: string = orgId,
) {
  const res = await appFor(viewerId, claimedRole, callerOrgId).request(path, { method: 'DELETE' });
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null, headers: res.headers };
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

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: dbUrl! });
  await client.connect();

  await q('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)', [
    orgId, `CoAssign Org ${run}`, `coassign-${run}`,
    otherOrgId, `CoAssign Foreign ${run}`, `coassign-other-${run}`,
  ]);

  const userSeeds: Array<[string, string, string, 'human' | 'agent', boolean, string | null]> = [
    [owner, `owner-${run}@test.local`, `Owner ${run}`, 'human', false, null],
    [member, `member-${run}@test.local`, `Member ${run}`, 'human', false, null],
    [peer, `peer-${run}@test.local`, `Peer ${run}`, 'human', false, peerPhoto],
    [archivedPeer, `archpeer-${run}@test.local`, `ArchivedPeer ${run}`, 'human', false, 'https://cdn.test/arch.png'],
    [stranger, `stranger-${run}@test.local`, hiddenMarkers.strangerName, 'human', false, null],
    [guest, `guest-${run}@test.local`, `Guest ${run}`, 'human', false, null],
    [idleMember, `idle-${run}@test.local`, `Idle ${run}`, 'human', false, null],
    [inactiveUser, `inactive-${run}@test.local`, hiddenMarkers.inactiveName, 'human', false, null],
    [foreignUser, `foreign-${run}@test.local`, hiddenMarkers.foreignName, 'human', false, null],
    [agentOnly, `agentonly-${run}@test.local`, `AgentOnly ${run}`, 'agent', true, null],
    [pausedAgent, `pausedagent-${run}@test.local`, hiddenMarkers.pausedName, 'agent', true, null],
    [unhealthyAgent, `unhealthyagent-${run}@test.local`, hiddenMarkers.unhealthyName, 'agent', true, null],
  ];
  for (const [id, email, name, kind, isAgent, avatar] of userSeeds) {
    await q(
      'INSERT INTO users (id, email, name, kind, is_agent, avatar_url) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, email, name, kind, isAgent, avatar],
    );
  }

  const memberSeeds: Array<[string, string, 'owner' | 'admin' | 'member' | 'guest', boolean]> = [
    [orgId, owner, 'owner', true],
    [orgId, member, 'member', true],
    [orgId, peer, 'member', true],
    [orgId, archivedPeer, 'member', true],
    [orgId, stranger, 'member', true],
    [orgId, guest, 'guest', true],
    [orgId, idleMember, 'member', true],
    [orgId, inactiveUser, 'member', false],
    [orgId, pausedAgent, 'member', true],
    [otherOrgId, foreignUser, 'member', true],
  ];
  for (const [o, u, role, active] of memberSeeds) {
    await q(
      'INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, $5)',
      [randomUUID(), o, u, role, active],
    );
  }

  // Agent employees: active agent-only seat (no org_members row), paused agent, and unhealthy agent-only seat.
  await q(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_active, is_deleted, unhealthy, is_byoa, runtime_kind, created_by)
     VALUES
       ($1, $2, $3, $4, $5, 'custom', 'Test agent.', 'conservative', true, false, false, true, 'custom_mcp', $12),
       ($6, $2, $7, $8, $9, 'custom', 'Paused agent.', 'conservative', false, false, false, true, 'custom_mcp', $12),
       ($10, $2, $11, $13, $14, 'custom', 'Unhealthy agent.', 'conservative', true, false, true, true, 'custom_mcp', $12)`,
    [
      agentOnlyEmp, orgId, agentOnly, `AgentOnly ${run}`, `agent-only-${run}`,
      pausedAgentEmp, pausedAgent, hiddenMarkers.pausedName, `paused-agent-${run}`,
      unhealthyAgentEmp, unhealthyAgent, owner, hiddenMarkers.unhealthyName, `unhealthy-agent-${run}`,
    ],
  );
  await q('UPDATE users SET agent_employee_id = $1 WHERE id = $2', [agentOnlyEmp, agentOnly]);
  await q('UPDATE users SET agent_employee_id = $1 WHERE id = $2', [pausedAgentEmp, pausedAgent]);
  await q('UPDATE users SET agent_employee_id = $1 WHERE id = $2', [unhealthyAgentEmp, unhealthyAgent]);

  // Spaces: live shared room, archived shared room, member-only room, and a foreign-org room.
  await q(
    `INSERT INTO spaces (id, org_id, name, type, is_archived, created_by) VALUES
       ($1, $5, 'Shared Room', 'private', false, $7),
       ($2, $5, 'Archived Room', 'private', true, $7),
       ($3, $5, 'Member Room', 'public', false, $7),
       ($4, $6, 'Foreign Room', 'private', false, $8)`,
    [sharedRoom, archivedRoom, memberRoom, foreignRoom, orgId, otherOrgId, owner, foreignUser],
  );
  for (const [space, userId] of [
    [sharedRoom, owner], [sharedRoom, member], [sharedRoom, peer], [sharedRoom, guest], [sharedRoom, agentOnly],
    [archivedRoom, owner], [archivedRoom, archivedPeer], [archivedRoom, guest],
    [memberRoom, owner], [memberRoom, member], [memberRoom, stranger],
    [foreignRoom, foreignUser], [foreignRoom, guest],
  ]) {
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), space, userId]);
  }

  // Projects
  const pfx = run.slice(0, 3).toUpperCase();
  await q(
    `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES
       ($1, $4, 'Visible Proj', $5, $8, 100),
       ($2, $4, 'Empty Proj', $6, $8, 0),
       ($3, $4, 'Scale Proj', $7, $8, 250)`,
    [projVisible, projEmpty, projScale, orgId, `V${pfx}`, `E${pfx}`, `S${pfx}`, owner],
  );
  await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), projVisible, sharedRoom]);
  await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), projEmpty, sharedRoom]);

  // Seed tasks in projVisible.
  const insertTask = (params: {
    id: string; projectId?: string; number: number; title: string; status?: string; priority?: string;
    assigneeId: string | null; parentId?: string | null; dueDate?: string | null; deleted?: boolean; metadata?: unknown;
  }) => q(
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, assignee_id, created_by, parent_task_id, due_date, is_deleted, is_template, sort_order, metadata)
     VALUES ($1, $2, $3, $4::int, $5, $6, $7, $8, $9, $10, $11, $12, false, $4::real, $13)`,
    [
      params.id, orgId, params.projectId ?? projVisible, params.number, params.title,
      params.status ?? 'todo', params.priority ?? 'p2', params.assigneeId, owner,
      params.parentId ?? null, params.dueDate ?? null, params.deleted === true,
      params.metadata ? JSON.stringify(params.metadata) : null,
    ],
  );

  await insertTask({ id: taskMixed, number: 1, title: `${searchToken} Mixed`, status: 'in_progress', priority: 'p1', assigneeId: member, dueDate: dayIso(0) });
  await insertTask({ id: taskNoPrimary, number: 2, title: `${searchToken} NoPrimary`, status: 'todo', assigneeId: null });
  await insertTask({ id: taskEmpty, number: 3, title: `${searchToken} Empty`, status: 'todo', assigneeId: member });
  await insertTask({ id: taskDueWeek, number: 4, title: `${searchToken} DueWeek`, status: 'todo', assigneeId: null, dueDate: dayIso(3) });
  await insertTask({ id: taskOverdue, number: 5, title: `${searchToken} Overdue`, status: 'todo', assigneeId: member, dueDate: dayIso(-2) });
  await insertTask({ id: subtaskVisible, number: 6, title: `${searchToken} SubVisible`, status: 'todo', assigneeId: null, parentId: taskMixed });
  await insertTask({
    id: subtaskHidden, number: 7, title: hiddenMarkers.hiddenSubTitle, status: 'todo',
    assigneeId: member, parentId: taskMixed, metadata: { visibility: 'restricted', visible_user_ids: [member] },
  });
  await insertTask({ id: grandchildVisible, number: 8, title: `${searchToken} Grandchild`, status: 'todo', assigneeId: guest, parentId: subtaskHidden });
  await insertTask({ id: taskDeleted, number: 9, title: hiddenMarkers.deletedTitle, status: 'todo', assigneeId: member, deleted: true });
  await insertTask({
    id: taskRestrictedWatched, number: 10, title: hiddenMarkers.restrictedTitle, status: 'todo',
    assigneeId: owner, metadata: { visibility: 'restricted', visible_user_ids: [owner] },
  });

  // Watchers on restricted task (watching must NOT grant visibility).
  for (const watcher of [member, guest]) {
    await q('INSERT INTO task_watchers (id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), taskRestrictedWatched, watcher]);
  }

  // Co-assignees on taskMixed with explicit ordering + timestamp tie broken by junction id ASC.
  const baseTime = Date.parse('2026-05-01T10:00:00.000Z');
  const addJunction = (id: string, taskId: string, userId: string, offsetSec: number) => q(
    'INSERT INTO task_assignees (id, task_id, user_id, created_at) VALUES ($1, $2, $3, $4)',
    [id, taskId, userId, new Date(baseTime + offsetSec * 1000)],
  );

  // Primary duplicate (member) inserted earliest — excluded from additional_assignees, kept on standalone GET.
  await addJunction(`ja-00-${run}`, taskMixed, member, 0);
  await addJunction(`ja-01-${run}`, taskMixed, peer, 1);
  // Same timestamp (+2s): ja-02b inserted before ja-02a to prove tie breaks by id ASC (ja-02a -> archivedPeer, ja-02b -> agentOnly).
  await addJunction(`ja-02b-${run}`, taskMixed, agentOnly, 2);
  await addJunction(`ja-02a-${run}`, taskMixed, archivedPeer, 2);
  await addJunction(`ja-03-${run}`, taskMixed, stranger, 3);
  await addJunction(`ja-04-${run}`, taskMixed, guest, 4);
  await addJunction(`ja-05-${run}`, taskMixed, inactiveUser, 5);
  await addJunction(`ja-foreign-${run}`, taskMixed, foreignUser, 6);
  await addJunction(`ja-07-${run}`, taskMixed, pausedAgent, 7);
  await addJunction(`ja-08-${run}`, taskMixed, unhealthyAgent, 8);

  // Null-primary task co-assignees.
  await addJunction(`jb-01-${run}`, taskNoPrimary, peer, 1);
  await addJunction(`jb-02-${run}`, taskNoPrimary, agentOnly, 2);
  await addJunction(`jb-03-${run}`, taskNoPrimary, stranger, 3);

  // Due-this-week & overdue co-assignees (member is co-assignee on taskDueWeek).
  await addJunction(`jc-01-${run}`, taskDueWeek, member, 1);
  await addJunction(`jc-02-${run}`, taskDueWeek, peer, 2);
  await addJunction(`jd-01-${run}`, taskOverdue, peer, 1);
  await addJunction(`jd-02-${run}`, taskOverdue, guest, 2);
  await addJunction(`jd-03-${run}`, taskOverdue, stranger, 3);

  // Subtasks, grandchild, deleted, and restricted-watched co-assignees.
  await addJunction(`je-01-${run}`, subtaskVisible, peer, 1);
  await addJunction(`je-02-${run}`, subtaskVisible, stranger, 2);
  await addJunction(`je-03-${run}`, subtaskVisible, guest, 3);
  await addJunction(`jf-01-${run}`, subtaskHidden, stranger, 1);
  await addJunction(`jg-01-${run}`, grandchildVisible, archivedPeer, 1);
  await addJunction(`jg-02-${run}`, grandchildVisible, stranger, 2);
  await addJunction(`jh-01-${run}`, taskDeleted, peer, 1);
  await addJunction(`ji-01-${run}`, taskRestrictedWatched, peer, 1);
  await addJunction(`ji-02-${run}`, taskRestrictedWatched, stranger, 2);

  // 200 scale tasks in projScale (100 with co-assignees).
  for (let i = 1; i <= 200; i += 1) {
    const tid = randomUUID();
    await insertTask({ id: tid, projectId: projScale, number: i, title: `Scale-${run}-${i}`, assigneeId: owner });
    if (i % 2 === 0) await addJunction(`js-${String(i).padStart(3, '0')}-${run}`, tid, peer, i);
  }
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

const memberExpectedMixed = [peer, archivedPeer, agentOnly, stranger, guest];
const guestExpectedMixed = [peer, archivedPeer, agentOnly, guest];

test('single-pass SQL guard rejects comment/quote smuggling, nested block comments, dollar-quote splits, and SELECT INTO', { timeout: 30_000 }, () => {
  const fakeConn = {} as pg.Client;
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
    assert.throws(
      () => assertReadOnlyStatements([{ conn: fakeConn, sql: bad }], false),
      `expected guard to reject: ${bad}`,
    );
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
    assert.doesNotThrow(
      () => assertReadOnlyStatements([{ conn: fakeConn, sql: ok }], false),
      `expected guard to allow: ${ok}`,
    );
  }
  assert.doesNotThrow(
    () => assertReadOnlyStatements([
      { conn: fakeConn, sql: 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' },
      { conn: fakeConn, sql: 'SELECT 1' },
      { conn: fakeConn, sql: 'COMMIT' },
    ], true),
  );
});

test('all REST task read routes hydrate additional_assignees with exact order, avatars, primary exclusion, and zero writes', { skip, timeout: 30_000 }, async () => {
  const beforeCounts = await rowCounts();
  const forbiddenForMember = [
    inactiveUser, foreignUser, pausedAgent, unhealthyAgent,
    hiddenMarkers.inactiveName, hiddenMarkers.foreignName, hiddenMarkers.pausedName, hiddenMarkers.unhealthyName,
    taskRestrictedWatched, hiddenMarkers.restrictedTitle, taskDeleted, hiddenMarkers.deletedTitle,
  ];
  const assertCleanForMember = (label: string, payloadText: string) => {
    for (const marker of forbiddenForMember) {
      assert.equal(payloadText.includes(marker), false, `${label} leaked hidden marker ${marker}`);
    }
  };

  // 1-5 & 7. All non-dashboard REST reads run strictly read-only SELECT/WITH SQL.
  await countJunctionQueries(async () => {
    // 1. /api/tasks/my (self, ?ids= refresh, and ?person= as owner)
    const myRes = await getJson(member, '/api/tasks/my');
    assert.equal(myRes.status, 200);
    assertCleanForMember('GET /api/tasks/my', myRes.text);
    const myMixed = myRes.body.find((t: any) => t.id === taskMixed);
    assert.deepEqual(myMixed.additional_assignees.map((a: any) => a.user_id), memberExpectedMixed);
    assert.equal(myMixed.additional_assignees.find((a: any) => a.user_id === agentOnly).user_kind, 'agent');
    assert.equal(myMixed.additional_assignees.find((a: any) => a.user_id === peer).user_avatar, peerPhoto);
    assert.deepEqual(myRes.body.find((t: any) => t.id === taskEmpty).additional_assignees, []);
    assert.deepEqual(myRes.body.find((t: any) => t.id === taskDueWeek).additional_assignees.map((a: any) => a.user_id), [member, peer]);

    const myIdsRes = await getJson(member, `/api/tasks/my?ids=${taskMixed}`);
    assert.equal(myIdsRes.status, 200);
    assert.equal(myIdsRes.body.length, 1);
    assert.deepEqual(myIdsRes.body[0].additional_assignees.map((a: any) => a.user_id), memberExpectedMixed);

    const myPersonRes = await getJson(owner, `/api/tasks/my?person=${peer}&ids=${taskMixed}`, undefined, 'owner');
    assert.equal(myPersonRes.status, 200);
    assert.equal(myPersonRes.body.length, 1);
    assert.deepEqual(myPersonRes.body[0].additional_assignees.map((a: any) => a.user_id), memberExpectedMixed);

    // 2. Both project task routes (/api/tasks/project/:projectId and /api/projects/:id/tasks)
    for (const path of [`/api/tasks/project/${projVisible}`, `/api/projects/${projVisible}/tasks`]) {
      const res = await getJson(member, path);
      assert.equal(res.status, 200, path);
      assertCleanForMember(path, res.text);
      const mixed = res.body.find((t: any) => t.id === taskMixed);
      const noPrimary = res.body.find((t: any) => t.id === taskNoPrimary);
      const empty = res.body.find((t: any) => t.id === taskEmpty);
      assert.deepEqual(mixed.additional_assignees.map((a: any) => a.user_id), memberExpectedMixed, path);
      assert.deepEqual(noPrimary.additional_assignees.map((a: any) => a.user_id), [peer, agentOnly, stranger], path);
      assert.deepEqual(empty.additional_assignees, [], path);

      // Verify Accept: ...;avatars=address resolves avatar URLs without raw base64 payloads.
      const addrRes = await getJson(member, path, 'application/json;avatars=address');
      assert.equal(addrRes.status, 200);
      assert.equal(addrRes.text.includes('data:image/png;base64,'), false, `${path} raw photo leaked in address mode`);
      const addrMixed = addrRes.body.find((t: any) => t.id === taskMixed);
      assert.equal(addrMixed.additional_assignees.find((a: any) => a.user_id === peer).user_avatar, avatarAddressOf(peer, peerPhoto));
    }

    // 3. Sliced table pages (/api/tasks/table)
    const page1 = await getJson(member, `/api/tasks/table?project_id=${projVisible}&sort=number:asc:last&page_size=2`);
    assert.equal(page1.status, 200);
    assertCleanForMember('table page 1', page1.text);
    assert.equal(page1.body.data.length, 2);
    assert.ok(page1.body.next_cursor);
    assert.deepEqual(page1.body.data[0].additional_assignees.map((a: any) => a.user_id), memberExpectedMixed);
    assert.deepEqual(page1.body.data[1].additional_assignees.map((a: any) => a.user_id), [peer, agentOnly, stranger]);

    const page2 = await getJson(member, `/api/tasks/table?project_id=${projVisible}&sort=number:asc:last&page_size=2&cursor=${encodeURIComponent(page1.body.next_cursor)}`);
    assert.equal(page2.status, 200);
    assertCleanForMember('table page 2', page2.text);
    assert.deepEqual(page2.body.data[0].additional_assignees, []);
    assert.deepEqual(page2.body.data[1].additional_assignees.map((a: any) => a.user_id), [member, peer]);

    // 4. Task search (/api/tasks/search) & global search (/api/search) — stored primary excluded even without assignee_id in select.
    const taskSearch = await getJson(member, `/api/tasks/search?q=${encodeURIComponent(searchToken)}`);
    assert.equal(taskSearch.status, 200);
    assertCleanForMember('/api/tasks/search', taskSearch.text);
    assert.deepEqual(taskSearch.body.find((t: any) => t.id === taskMixed).additional_assignees.map((a: any) => a.user_id), memberExpectedMixed);
    assert.deepEqual(taskSearch.body.find((t: any) => t.id === taskNoPrimary).additional_assignees.map((a: any) => a.user_id), [peer, agentOnly, stranger]);

    const globalSearch = await getJson(member, `/api/search?q=${encodeURIComponent(`${searchToken} Mixed`)}`);
    assert.equal(globalSearch.status, 200);
    assertCleanForMember('/api/search', globalSearch.text);
    assert.deepEqual(globalSearch.body.tasks.find((t: any) => t.id === taskMixed).additional_assignees.map((a: any) => a.user_id), memberExpectedMixed);

    // 5. Detail + visible subtasks together & projected subtree
    const detail = await getJson(member, `/api/tasks/${taskMixed}`);
    assert.equal(detail.status, 200);
    assertCleanForMember('GET /api/tasks/:id', detail.text);
    assert.deepEqual(detail.body.additional_assignees.map((a: any) => a.user_id), memberExpectedMixed);
    const detSub = detail.body.subtasks.find((s: any) => s.id === subtaskVisible);
    assert.deepEqual(detSub.additional_assignees.map((a: any) => a.user_id), [peer, stranger, guest]);

    const subtree = await getJson(member, `/api/tasks/${taskMixed}/subtree`);
    assert.equal(subtree.status, 200);
    assertCleanForMember('GET /api/tasks/:id/subtree', subtree.text);
    assert.deepEqual(subtree.body.subtasks.find((s: any) => s.id === subtaskVisible).additional_assignees.map((a: any) => a.user_id), [peer, stranger, guest]);
    assert.deepEqual(subtree.body.subtasks.find((s: any) => s.id === grandchildVisible).additional_assignees.map((a: any) => a.user_id), [archivedPeer, stranger]);

    // 7. Standalone GET /api/tasks/:id/assignees preserves envelope, junction id, and primary duplicate.
    const standalone = await getJson(member, `/api/tasks/${taskMixed}/assignees`, 'application/json;avatars=address');
    assert.equal(standalone.status, 200);
    assertCleanForMember('GET /api/tasks/:id/assignees', standalone.text);
    assert.deepEqual(
      standalone.body.assignees.map((a: any) => [a.id, a.user_id]),
      [
        [`ja-00-${run}`, member],
        [`ja-01-${run}`, peer],
        [`ja-02a-${run}`, archivedPeer],
        [`ja-02b-${run}`, agentOnly],
        [`ja-03-${run}`, stranger],
        [`ja-04-${run}`, guest],
      ],
    );
    assert.equal(standalone.body.assignees.find((a: any) => a.user_id === peer).user_avatar, avatarAddressOf(peer, peerPhoto));
  });

  // 6. Dashboard work rows hydrated once before bucketing (only read-only SQL + repeatable-read read-only snapshot).
  const dashCall = await countJunctionQueries(() => getJson(member, '/api/dashboard?tz=UTC'), { allowReadOnlySnapshot: true });
  const dash = dashCall.result;
  assert.equal(dash.status, 200);
  assert.equal(dashCall.junctionQueries, 1);
  assertCleanForMember('GET /api/dashboard', dash.text);
  for (const bucket of ['my_work', 'due_today', 'in_progress'] as const) {
    const row = dash.body[bucket].find((t: any) => t.id === taskMixed);
    assert.ok(row, `${bucket} should contain taskMixed`);
    assert.deepEqual(row.additional_assignees.map((a: any) => a.user_id), memberExpectedMixed, bucket);
  }
  assert.deepEqual(dash.body.due_this_week.find((t: any) => t.id === taskDueWeek).additional_assignees.map((a: any) => a.user_id), [member, peer]);
  assert.deepEqual(dash.body.overdue.find((t: any) => t.id === taskOverdue).additional_assignees.map((a: any) => a.user_id), [peer, guest, stranger]);

  // Zero writes across all reads.
  assert.deepEqual(await rowCounts(), beforeCounts, 'reads must perform zero writes');
});

test('guest visibility enforces live role, self/shared/archived-shared people, restricted watcher loss, and full-payload leak prevention', { skip, timeout: 30_000 }, async () => {
  const guestHidden = [
    stranger, hiddenMarkers.strangerName, `stranger-${run}@test.local`,
    inactiveUser, hiddenMarkers.inactiveName,
    foreignUser, hiddenMarkers.foreignName,
    pausedAgent, hiddenMarkers.pausedName,
    unhealthyAgent, hiddenMarkers.unhealthyName,
    taskRestrictedWatched, hiddenMarkers.restrictedTitle,
    taskDeleted, hiddenMarkers.deletedTitle,
    subtaskHidden, hiddenMarkers.hiddenSubTitle,
  ];
  const assertNoGuestLeak = (label: string, payloadText: string) => {
    for (const secret of guestHidden) {
      assert.equal(payloadText.includes(secret), false, `${label} leaked ${secret}`);
    }
  };

  // Guest claims role 'member' in session — server must still apply live DB guest role.
  const paths = [
    '/api/tasks/my',
    `/api/tasks/project/${projVisible}`,
    `/api/projects/${projVisible}/tasks`,
    `/api/tasks/table?project_id=${projVisible}&sort=number:asc:last&page_size=20`,
    `/api/tasks/search?q=${encodeURIComponent(searchToken)}`,
    `/api/search?q=${encodeURIComponent(`${searchToken} Mixed`)}`,
    `/api/tasks/${taskMixed}`,
    `/api/tasks/${taskMixed}/subtree`,
    `/api/tasks/${taskMixed}/assignees`,
    '/api/dashboard?tz=UTC',
  ];

  for (const path of paths) {
    const { result: res } = await countJunctionQueries(
      () => getJson(guest, path, undefined, 'member'),
      { allowReadOnlySnapshot: path.startsWith('/api/dashboard') },
    );
    assert.equal(res.status, 200, path);
    assertNoGuestLeak(path, res.text);
  }

  await countJunctionQueries(async () => {
    const board = await getJson(guest, `/api/projects/${projVisible}/tasks`, undefined, 'member');
    assert.deepEqual(board.body.find((t: any) => t.id === taskMixed).additional_assignees.map((a: any) => a.user_id), guestExpectedMixed);
    assert.deepEqual(board.body.find((t: any) => t.id === taskNoPrimary).additional_assignees.map((a: any) => a.user_id), [peer, agentOnly]);

    const detail = await getJson(guest, `/api/tasks/${taskMixed}`, undefined, 'member');
    assert.deepEqual(detail.body.additional_assignees.map((a: any) => a.user_id), guestExpectedMixed);
    assert.deepEqual(detail.body.subtasks.map((s: any) => s.id), [subtaskVisible]);
    assert.deepEqual(detail.body.subtasks[0].additional_assignees.map((a: any) => a.user_id), [peer, guest]);

    const subtree = await getJson(guest, `/api/tasks/${taskMixed}/subtree`, undefined, 'member');
    const grandchild = subtree.body.subtasks.find((s: any) => s.id === grandchildVisible);
    assert.equal(grandchild.parent_task_id, taskMixed, 'hidden middle parent must re-project to root');
    assert.deepEqual(grandchild.additional_assignees.map((a: any) => a.user_id), [archivedPeer]);

    const standalone = await getJson(guest, `/api/tasks/${taskMixed}/assignees`, undefined, 'member');
    assert.deepEqual(standalone.body.assignees.map((a: any) => a.user_id), [member, ...guestExpectedMixed]);

    // Restricted watcher loss + deleted task exclusion for both member and guest.
    for (const viewer of [member, guest]) {
      assert.equal((await getJson(viewer, `/api/tasks/${taskRestrictedWatched}`)).status, 404);
      assert.equal((await getJson(viewer, `/api/tasks/${taskRestrictedWatched}/assignees`)).status, 404);
      const direct = await additionalAssigneesByTask([taskRestrictedWatched, taskDeleted], { orgId, userId: viewer });
      assert.equal(direct.size, 0, 'watching a restricted task or querying a deleted task must yield no assignees');
    }
  });
});

test('simultaneous viewers see fresh results immediately after sharing revocation and primary promotion with identical task sets', { skip, timeout: 30_000 }, async () => {
  const beforeMemberIds = (await getJson(member, `/api/projects/${projVisible}/tasks`)).body.map((t: any) => t.id);
  const beforeGuestIds = (await getJson(guest, `/api/projects/${projVisible}/tasks`)).body.map((t: any) => t.id);

  // 1. Revoke sharedRoom membership for peer between simultaneous reads.
  await q('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [sharedRoom, peer]);
  try {
    const { result: [guestAfter, memberAfter] } = await countJunctionQueries(() => Promise.all([
      getJson(guest, `/api/projects/${projVisible}/tasks`),
      getJson(member, `/api/projects/${projVisible}/tasks`),
    ]));
    assert.deepEqual(guestAfter.body.find((t: any) => t.id === taskMixed).additional_assignees.map((a: any) => a.user_id), [archivedPeer, agentOnly, guest]);
    assert.equal(guestAfter.text.includes(peer), false, 'revoked peer must disappear immediately for guest');
    assert.deepEqual(memberAfter.body.find((t: any) => t.id === taskMixed).additional_assignees.map((a: any) => a.user_id), memberExpectedMixed);
    assert.deepEqual(memberAfter.body.map((t: any) => t.id), beforeMemberIds);
    assert.deepEqual(guestAfter.body.map((t: any) => t.id), beforeGuestIds);
  } finally {
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), sharedRoom, peer]);
  }

  // 2. Promote archivedPeer to primary (leaving junction row in place) — excluded from additional_assignees immediately, preserved in standalone GET.
  await q('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [archivedPeer, taskMixed]);
  try {
    const { result: [projRes, searchRes, detailRes, standaloneRes] } = await countJunctionQueries(() => Promise.all([
      getJson(member, `/api/projects/${projVisible}/tasks`),
      getJson(member, `/api/tasks/search?q=${encodeURIComponent(`${searchToken} Mixed`)}`),
      getJson(guest, `/api/tasks/${taskMixed}`),
      getJson(member, `/api/tasks/${taskMixed}/assignees`),
    ]));
    assert.deepEqual(projRes.body.find((t: any) => t.id === taskMixed).additional_assignees.map((a: any) => a.user_id), [member, peer, agentOnly, stranger, guest]);
    assert.deepEqual(searchRes.body.find((t: any) => t.id === taskMixed).additional_assignees.map((a: any) => a.user_id), [member, peer, agentOnly, stranger, guest]);
    assert.deepEqual(detailRes.body.additional_assignees.map((a: any) => a.user_id), [member, peer, agentOnly, guest]);
    assert.ok(standaloneRes.body.assignees.some((a: any) => a.user_id === archivedPeer), 'standalone GET preserves promoted primary duplicate membership');
    assert.deepEqual(projRes.body.map((t: any) => t.id), beforeMemberIds, 'task set must stay identical');
  } finally {
    await q('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [member, taskMixed]);
  }
});

test('batch query runs zero times when empty and exactly once for 1 task or 200 tasks', { skip, timeout: 30_000 }, async () => {
  // Empty result sets -> 0 junction queries.
  for (const path of [
    `/api/projects/${projEmpty}/tasks`,
    `/api/tasks/project/${projEmpty}`,
    `/api/tasks/table?project_id=${projEmpty}`,
    `/api/tasks/search?q=${encodeURIComponent(`nomatch-${run}`)}`,
    `/api/search?q=${encodeURIComponent(`nomatch-${run}`)}`,
  ]) {
    const { result, junctionQueries } = await countJunctionQueries(() => getJson(member, path));
    assert.equal(result.status, 200, path);
    assert.equal(junctionQueries, 0, `${path} with empty task set must run 0 junction queries`);
  }

  // Dashboard batch query: 0 when my_work is empty, 1 when non-empty.
  const emptyDash = await countJunctionQueries(() => getJson(idleMember, '/api/dashboard?tz=UTC'), { allowReadOnlySnapshot: true });
  assert.equal(emptyDash.result.status, 200);
  assert.deepEqual(emptyDash.result.body.my_work, []);
  assert.equal(emptyDash.junctionQueries, 0, 'empty dashboard must run 0 junction queries');

  const populatedDash = await countJunctionQueries(() => getJson(member, '/api/dashboard?tz=UTC'), { allowReadOnlySnapshot: true });
  assert.equal(populatedDash.result.status, 200);
  assert.ok(populatedDash.result.body.my_work.length > 0);
  assert.equal(populatedDash.junctionQueries, 1, 'non-empty dashboard must run 1 junction query');

  // 1 task (with or without subtasks) -> exactly 1 junction query.
  const oneDetail = await countJunctionQueries(() => getJson(member, `/api/tasks/${taskMixed}`));
  assert.equal(oneDetail.result.status, 200);
  assert.equal(oneDetail.junctionQueries, 1, 'detail + visible subtasks must share 1 junction query');

  const emptySubtaskDetail = await countJunctionQueries(() => getJson(member, `/api/tasks/${taskEmpty}`));
  assert.equal(emptySubtaskDetail.result.status, 200);
  assert.deepEqual(emptySubtaskDetail.result.body.subtasks, []);
  assert.deepEqual(emptySubtaskDetail.result.body.additional_assignees, []);
  assert.equal(emptySubtaskDetail.junctionQueries, 1, 'detail without subtasks runs 1 junction query');

  const oneBoard = await countJunctionQueries(() => getJson(member, `/api/projects/${projVisible}/tasks?ids=${taskMixed}`));
  assert.equal(oneBoard.result.status, 200);
  assert.equal(oneBoard.result.body.length, 1);
  assert.equal(oneBoard.junctionQueries, 1, '1-task board read must run 1 junction query');

  // List reads keep at most 2 concurrent queries in flight and 200 tasks still run 1 junction query.
  const myRead = await countJunctionQueries(() => getJson(member, '/api/tasks/my'));
  assert.equal(myRead.result.status, 200);
  assert.equal(myRead.junctionQueries, 1, '/api/tasks/my must run 1 junction query');
  assert.ok(myRead.peakInFlight > 0 && myRead.peakInFlight <= 2, `/api/tasks/my must keep peak in-flight <= 2, saw ${myRead.peakInFlight}`);

  for (const path of [
    `/api/projects/${projScale}/tasks`,
    `/api/tasks/project/${projScale}`,
    `/api/tasks/table?project_id=${projScale}&page_size=200`,
  ]) {
    for (const accept of [undefined, 'application/json;avatars=address'] as const) {
      const { result, junctionQueries, peakInFlight } = await countJunctionQueries(
        () => getJson(owner, path, accept, 'owner'),
      );
      assert.equal(result.status, 200, path);
      const items = Array.isArray(result.body) ? result.body : result.body.data;
      assert.equal(items.length, 200, path);
      assert.equal(items.filter((t: any) => t.additional_assignees.length === 1).length, 100, path);
      assert.equal(junctionQueries, 1, `${path} with 200 tasks must run exactly 1 junction query`);
      assert.ok(
        peakInFlight > 0 && peakInFlight <= 2,
        `${path} (${accept ?? 'default'}) must keep peak in-flight <= 2, saw ${peakInFlight}`,
      );
    }
  }
});

test('DELETE /api/tasks/:id/assignees/:userId still removes hidden inactive and deleted-agent rows', { skip, timeout: 30_000 }, async () => {
  const deletedAgent = randomUUID();
  const deletedAgentEmp = randomUUID();
  const cleanupTask = randomUUID();

  await q(
    `INSERT INTO users (id, email, name, kind, is_agent)
     VALUES ($1, $2, $3, 'agent', false)`,
    [deletedAgent, `del-agent-${run}@test.local`, `DeletedAgent ${run}`],
  );
  await q(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active)
     VALUES ($1, $2, $3, 'member', false)`,
    [randomUUID(), orgId, deletedAgent],
  );
  await q(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_active, is_deleted, deleted_at, unhealthy, is_byoa, runtime_kind, created_by)
     VALUES ($1, $2, $3, $4, $5, 'custom', 'Deleted agent.', 'conservative', false, true, now(), false, true, 'custom_mcp', $6)`,
    [deletedAgentEmp, orgId, deletedAgent, `DeletedAgent ${run}`, `del-agent-${run}`, owner],
  );
  await q('UPDATE users SET agent_employee_id = $1 WHERE id = $2', [deletedAgentEmp, deletedAgent]);
  await q(
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, assignee_id, created_by, is_deleted, is_template, sort_order, metadata)
     VALUES ($1, $2, $3, 99, $4, 'todo', 'p2', $5, $5, false, false, 99, $6)`,
    [
      cleanupTask,
      orgId,
      projVisible,
      `${searchToken} CleanupHidden`,
      owner,
      JSON.stringify({ visibility: 'restricted', visible_user_ids: [owner] }),
    ],
  );
  await q(
    'INSERT INTO task_assignees (id, task_id, user_id) VALUES ($1, $2, $3), ($4, $2, $5)',
    [randomUUID(), cleanupTask, deletedAgent, randomUUID(), inactiveUser],
  );

  try {
    // GET /api/tasks/:id/assignees hides both the deleted agent and the inactive user.
    const listed = await getJson(owner, `/api/tasks/${cleanupTask}/assignees`, undefined, 'owner');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.assignees, []);
    assert.equal(listed.text.includes(deletedAgent), false);
    assert.equal(listed.text.includes(inactiveUser), false);

    // Both rows still exist in task_assignees before DELETE.
    const { rows: [beforeRow] } = await q(
      'SELECT count(*)::int AS total FROM task_assignees WHERE task_id = $1',
      [cleanupTask],
    );
    assert.equal(beforeRow!.total, 2);

    // A caller from another org and a same-org viewer who cannot see the task both get 404 and leave hidden rows intact.
    for (const hiddenUserId of [deletedAgent, inactiveUser]) {
      const foreignAttempt = await deleteJson(
        foreignUser,
        `/api/tasks/${cleanupTask}/assignees/${hiddenUserId}`,
        'owner',
        otherOrgId,
      );
      assert.equal(foreignAttempt.status, 404);

      const invisibleMemberAttempt = await deleteJson(
        member,
        `/api/tasks/${cleanupTask}/assignees/${hiddenUserId}`,
        'member',
        orgId,
      );
      assert.equal(invisibleMemberAttempt.status, 404);

      const invisibleGuestAttempt = await deleteJson(
        guest,
        `/api/tasks/${cleanupTask}/assignees/${hiddenUserId}`,
        'guest',
        orgId,
      );
      assert.equal(invisibleGuestAttempt.status, 404);
    }

    const { rows: [intactRow] } = await q(
      'SELECT count(*)::int AS total FROM task_assignees WHERE task_id = $1',
      [cleanupTask],
    );
    assert.equal(intactRow!.total, 2);

    // Task owner can still remove each hidden assignee row via DELETE.
    for (const hiddenUserId of [deletedAgent, inactiveUser]) {
      const removed = await deleteJson(owner, `/api/tasks/${cleanupTask}/assignees/${hiddenUserId}`, 'owner');
      assert.equal(removed.status, 200);
      assert.deepEqual(removed.body, { success: true });

      const { rows: [remainingRow] } = await q(
        'SELECT count(*)::int AS total FROM task_assignees WHERE task_id = $1 AND user_id = $2',
        [cleanupTask, hiddenUserId],
      );
      assert.equal(remainingRow!.total, 0);

      const repeat = await deleteJson(owner, `/api/tasks/${cleanupTask}/assignees/${hiddenUserId}`, 'owner');
      assert.equal(repeat.status, 404);
    }
  } finally {
    await q('DELETE FROM task_activity WHERE task_id = $1', [cleanupTask]);
    await q('DELETE FROM task_assignees WHERE task_id = $1', [cleanupTask]);
    await q('DELETE FROM tasks WHERE id = $1', [cleanupTask]);
    await q('UPDATE users SET agent_employee_id = NULL WHERE id = $1', [deletedAgent]);
    await q('DELETE FROM agent_employees WHERE id = $1', [deletedAgentEmp]);
    await q('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [orgId, deletedAgent]);
    await q('DELETE FROM users WHERE id = $1', [deletedAgent]);
  }
});

test('opening a template task by ID returns visible co-assignees while hiding inactive, invisible, restricted, and foreign rows', { skip, timeout: 30_000 }, async () => {
  const templateVisible = randomUUID();
  const templateSubtask = randomUUID();
  const templateRestricted = randomUUID();
  const templateForeignProj = randomUUID();
  const templateForeign = randomUUID();
  const templateTitle = `TemplateCoAsgn-${run}`;

  await q(
    `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter)
     VALUES ($1, $2, 'Foreign Template Proj', $3, $4, 10)`,
    [templateForeignProj, otherOrgId, `F${run.slice(0, 3).toUpperCase()}`, foreignUser],
  );
  await q(
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, assignee_id, created_by, is_deleted, is_template, sort_order, metadata, parent_task_id)
     VALUES
       ($1, $2, $3, 91, $4, 'todo', 'p2', $5, $5, false, true, 91, NULL, NULL),
       ($6, $2, $3, 92, $7, 'todo', 'p2', $5, $5, false, true, 92, $8, NULL),
       ($9, $10, $11, 1, $12, 'todo', 'p2', $13, $13, false, true, 1, NULL, NULL),
       ($14, $2, $3, 93, $15, 'todo', 'p2', $5, $5, false, true, 93, NULL, $1)`,
    [
      templateVisible, orgId, projVisible, templateTitle, owner,
      templateRestricted, `RestrictedTemplate-${run}`, JSON.stringify({ visibility: 'restricted', visible_user_ids: [owner] }),
      templateForeign, otherOrgId, templateForeignProj, `ForeignTemplate-${run}`, foreignUser,
      templateSubtask, `NestedTemplate-${run}`,
    ],
  );
  const baseTime = Date.parse('2026-05-02T10:00:00.000Z');
  for (const [idx, [id, taskId, userId]] of [
    [`jt-00-${run}`, templateVisible, owner],
    [`jt-01-${run}`, templateVisible, peer],
    [`jt-02-${run}`, templateVisible, agentOnly],
    [`jt-03-${run}`, templateVisible, stranger],
    [`jt-04-${run}`, templateVisible, inactiveUser],
    [`jt-05-${run}`, templateVisible, foreignUser],
    [`jt-06-${run}`, templateVisible, pausedAgent],
    [`jt-07-${run}`, templateVisible, unhealthyAgent],
    [`jt-sub-${run}`, templateSubtask, peer],
    [`jt-r1-${run}`, templateRestricted, peer],
    [`jt-f1-${run}`, templateForeign, foreignUser],
  ].entries()) {
    await q(
      'INSERT INTO task_assignees (id, task_id, user_id, created_at) VALUES ($1, $2, $3, $4)',
      [id, taskId, userId, new Date(baseTime + idx * 1000)],
    );
  }

  try {
    // Member opening template assignees gets active same-org assignees including primary duplicate, hiding inactive/foreign/paused/unhealthy.
    const memberStandalone = await countJunctionQueries(
      () => getJson(member, `/api/tasks/${templateVisible}/assignees`, 'application/json;avatars=address'),
    );
    assert.equal(memberStandalone.result.status, 200);
    assert.equal(memberStandalone.junctionQueries, 1);
    assert.deepEqual(
      memberStandalone.result.body.assignees.map((a: any) => [a.id, a.user_id]),
      [
        [`jt-00-${run}`, owner],
        [`jt-01-${run}`, peer],
        [`jt-02-${run}`, agentOnly],
        [`jt-03-${run}`, stranger],
      ],
    );
    assert.equal(
      memberStandalone.result.body.assignees.find((a: any) => a.user_id === peer).user_avatar,
      avatarAddressOf(peer, peerPhoto),
    );
    for (const secret of [inactiveUser, foreignUser, pausedAgent, unhealthyAgent]) {
      assert.equal(memberStandalone.result.text.includes(secret), false, `template assignees leaked ${secret}`);
    }

    // Guest opening template assignees sees only shared/self active people, never stranger or hidden people.
    const guestStandalone = await getJson(guest, `/api/tasks/${templateVisible}/assignees`, undefined, 'member');
    assert.equal(guestStandalone.status, 200);
    assert.deepEqual(
      guestStandalone.body.assignees.map((a: any) => a.user_id),
      [owner, peer, agentOnly],
    );
    for (const secret of [stranger, hiddenMarkers.strangerName, inactiveUser, foreignUser, pausedAgent, unhealthyAgent]) {
      assert.equal(guestStandalone.text.includes(secret), false, `guest template assignees leaked ${secret}`);
    }

    // GET /api/tasks/:id on a template returns visible additional_assignees (excluding primary) without exposing is_template.
    const memberDetail = await getJson(member, `/api/tasks/${templateVisible}`);
    assert.equal(memberDetail.status, 200);
    assert.equal('is_template' in memberDetail.body, false, 'GET /api/tasks/:id must keep response keys unchanged');
    assert.deepEqual(
      memberDetail.body.additional_assignees.map((a: any) => a.user_id),
      [peer, agentOnly, stranger],
    );
    const nestedSubtask = memberDetail.body.subtasks.find((s: any) => s.id === templateSubtask);
    assert.ok(nestedSubtask, 'nested template subtask appears in parent subtasks list');
    assert.deepEqual(
      nestedSubtask.additional_assignees,
      [],
      'template exception must stay scoped to the requested task id, not subtasks',
    );
    const guestDetail = await getJson(guest, `/api/tasks/${templateVisible}`, undefined, 'member');
    assert.equal(guestDetail.status, 200);
    assert.deepEqual(guestDetail.body.additional_assignees.map((a: any) => a.user_id), [peer, agentOnly]);
    assert.equal(guestDetail.text.includes(stranger), false);

    // Restricted template and cross-org template stay 404 for callers without access.
    assert.equal((await getJson(member, `/api/tasks/${templateRestricted}/assignees`)).status, 404);
    assert.equal((await getJson(guest, `/api/tasks/${templateRestricted}/assignees`)).status, 404);
    assert.equal((await getJson(member, `/api/tasks/${templateForeign}/assignees`)).status, 404);
    assert.equal((await getJson(owner, `/api/tasks/${templateForeign}/assignees`, undefined, 'owner')).status, 404);

    // Owner who can see restricted template still gets its visible co-assignees.
    const ownerRestricted = await getJson(owner, `/api/tasks/${templateRestricted}/assignees`, undefined, 'owner');
    assert.equal(ownerRestricted.status, 200);
    assert.deepEqual(ownerRestricted.body.assignees.map((a: any) => a.user_id), [peer]);

    // Default list/search/batch paths continue excluding template co-assignees.
    const defaultBatch = await additionalAssigneesByTask([templateVisible], { orgId, userId: owner });
    assert.equal(defaultBatch.size, 0, 'default additionalAssigneesByTask must exclude templates');
    const board = await getJson(member, `/api/projects/${projVisible}/tasks`);
    assert.equal(board.body.some((t: any) => t.id === templateVisible), false);
    const projectList = await getJson(member, `/api/tasks/project/${projVisible}`);
    assert.equal(projectList.body.some((t: any) => t.id === templateVisible), false);
    // Pre-existing search query returns the template row, while the default co-assignee batch still withholds its template co-assignees.
    const search = await getJson(member, `/api/tasks/search?q=${encodeURIComponent(templateTitle)}`);
    const searchHit = search.body.find((t: any) => t.id === templateVisible);
    assert.ok(searchHit, 'search returns matching template row under existing search query');
    assert.deepEqual(searchHit.additional_assignees, [], 'default search batch excludes template co-assignees');
  } finally {
    await q('DELETE FROM task_assignees WHERE task_id = ANY($1::text[])', [[templateVisible, templateSubtask, templateRestricted, templateForeign]]);
    await q('DELETE FROM tasks WHERE id = ANY($1::text[])', [[templateSubtask, templateVisible, templateRestricted, templateForeign]]);
    await q('DELETE FROM projects WHERE id = $1', [templateForeignProj]);
  }
});
