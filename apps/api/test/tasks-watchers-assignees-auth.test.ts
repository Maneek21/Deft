/**
 * Task 0.1 — Auth + org scoping on GET /api/tasks/:id/watchers and
 * GET /api/tasks/:id/assignees.
 *
 * Run: pnpm --filter @deft/api test -- tasks-watchers-assignees-auth
 *
 * Covers:
 *   1. No auth context -> 401 UNAUTHORIZED
 *   2. User from another org -> 404 NOT_FOUND (task not visible cross-tenant)
 *   3. Legit same-org user -> 200 with data
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { db } from '../src/lib/db.js';
import { MESSAGES_AND_TASKS } from '../src/lib/workspace-export/datasets-content.js';
import type { ExportContext } from '../src/lib/workspace-export/scope.js';

const DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
// Fresh ids per run: this file owns its org and project outright, so it
// neither borrows nor leaves behind rows other test files look at.
const ORG_ID = randomUUID();
const PROJECT_ID = randomUUID();
const RUN = randomUUID().slice(0, 8);
const OTHER_ORG_ID = '00000000-0000-0000-0000-000000000bbb';

const MEMBER_USER_ID = `test-watchers-auth-member-${RUN}`;
const MEMBER_EMAIL = `watchers-auth-member-${RUN}@test.local`;
const OUTSIDER_USER_ID = `test-watchers-auth-outsider-${RUN}`;
const OUTSIDER_EMAIL = `watchers-auth-outsider-${RUN}@test.local`;
const WATCHER_USER_ID = `test-watchers-auth-watcher-${RUN}`;
const WATCHER_EMAIL = `watchers-auth-watcher-${RUN}@test.local`;
const ASSIGNEE_USER_ID = `test-watchers-auth-assignee-${RUN}`;
const ASSIGNEE_EMAIL = `watchers-auth-assignee-${RUN}@test.local`;

const agent = randomUUID();
const employee = randomUUID();
let testApp: Hono | null = null;
let projectId: string | null = null;
let taskId: string | null = null;
// null -> simulate "no auth" (handler sees undefined user)
type Mode = 'member' | 'outsider' | 'none';
let currentMode: Mode = 'member';

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function seedFixtures() {
  await withClient(async (c) => {
    await c.query(
      `INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)`,
      [ORG_ID, 'Watchers Auth Test Org', `watchers-auth-${ORG_ID}`],
    );
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, 'Watchers Member', false)
       ON CONFLICT (id) DO NOTHING`,
      [MEMBER_USER_ID, MEMBER_EMAIL],
    );
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, 'Watchers Outsider', false)
       ON CONFLICT (id) DO NOTHING`,
      [OUTSIDER_USER_ID, OUTSIDER_EMAIL],
    );
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, 'Watchers Watcher', false)
       ON CONFLICT (id) DO NOTHING`,
      [WATCHER_USER_ID, WATCHER_EMAIL],
    );
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, 'Watchers Assignee', false)
       ON CONFLICT (id) DO NOTHING`,
      [ASSIGNEE_USER_ID, ASSIGNEE_EMAIL],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES (gen_random_uuid()::text, $1, $2, 'member', true)
       ON CONFLICT (org_id, user_id) DO NOTHING`,
      [ORG_ID, MEMBER_USER_ID],
    );

    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter)
       VALUES ($1, $2, 'Watchers Auth Test Project', 'WAT', $3, 0)`,
      [PROJECT_ID, ORG_ID, MEMBER_USER_ID],
    );
    projectId = PROJECT_ID;
    await c.query("INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, 'Alex Agent', 'agent', true)", [agent, agent + '@test.local']);
    await c.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_active, is_byoa, runtime_kind, created_by)
      VALUES ($1, $2, $3, 'Alex Agent', $4, 'custom', 'Test.', 'conservative', true, true, 'custom_mcp', $5)`,
    [employee, ORG_ID, agent, 'alex-' + RUN, MEMBER_USER_ID]);
    await c.query('UPDATE users SET agent_employee_id = $1 WHERE id = $2', [employee, agent]);
    for (const id of [WATCHER_USER_ID, ASSIGNEE_USER_ID, agent]) {
      await c.query("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)", [ORG_ID, id]);
    }

    const t = await c.query(
      `INSERT INTO tasks
         (id, org_id, project_id, number, title, status, priority, assignee_id, created_by, is_deleted)
       VALUES (gen_random_uuid()::text, $1, $2,
         (SELECT coalesce(max(number), 0) + 1 FROM tasks WHERE project_id = $2),
         $3, 'backlog', 'p2', $4, $5, false)
       RETURNING id`,
      [ORG_ID, projectId, `watchers-auth test ${Date.now()}`, ASSIGNEE_USER_ID, MEMBER_USER_ID],
    );
    taskId = t.rows[0].id as string;

    await c.query(
      `INSERT INTO task_watchers (id, task_id, user_id)
       VALUES (gen_random_uuid()::text, $1, $2)
       ON CONFLICT (task_id, user_id) DO NOTHING`,
      [taskId, WATCHER_USER_ID],
    );
    await c.query(
      `INSERT INTO task_assignees (id, task_id, user_id)
       VALUES (gen_random_uuid()::text, $1, $2)
       ON CONFLICT (task_id, user_id) DO NOTHING`,
      [taskId, ASSIGNEE_USER_ID],
    );
  });
}

async function teardownFixtures() {
  await withClient(async (c) => {
    await c.query('DELETE FROM task_activity WHERE org_id = $1', [ORG_ID]);
    await c.query('DELETE FROM job_queue WHERE org_id = $1', [ORG_ID]);
    await c.query('UPDATE users SET agent_employee_id = NULL WHERE id = $1', [agent]);
    await c.query('DELETE FROM agent_employees WHERE id = $1', [employee]);
    await c.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [ORG_ID, agent]);
    await c.query('DELETE FROM users WHERE id = $1', [agent]);
    if (taskId) {
      await c.query(`DELETE FROM task_watchers WHERE task_id = $1`, [taskId]);
      await c.query(`DELETE FROM task_assignees WHERE task_id = $1`, [taskId]);
      await c.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    }
    // The project is led by MEMBER_USER_ID, so it goes before the users.
    await c.query(`DELETE FROM projects WHERE id = $1`, [PROJECT_ID]);
    await c.query(
      `DELETE FROM org_members WHERE org_id = $5 AND user_id IN ($1, $2, $3, $4)`,
      [MEMBER_USER_ID, OUTSIDER_USER_ID, WATCHER_USER_ID, ASSIGNEE_USER_ID, ORG_ID],
    );
    await c.query(
      `DELETE FROM users WHERE id IN ($1, $2, $3, $4)`,
      [MEMBER_USER_ID, OUTSIDER_USER_ID, WATCHER_USER_ID, ASSIGNEE_USER_ID],
    );
    await c.query(`DELETE FROM orgs WHERE id = $1`, [ORG_ID]);
  });
}

before(async () => {
  await seedFixtures();

  const { taskRoutes } = await import('../src/routes/tasks.js');
  testApp = new Hono();
  testApp.use('*', async (c, next) => {
    if (currentMode === 'member') {
      c.set('user', {
        id: MEMBER_USER_ID,
        email: MEMBER_EMAIL,
        org_id: ORG_ID,
      } as any);
    } else if (currentMode === 'outsider') {
      c.set('user', {
        id: OUTSIDER_USER_ID,
        email: OUTSIDER_EMAIL,
        org_id: OTHER_ORG_ID,
      } as any);
    }
    // 'none' -> do not set user
    await next();
  });
  testApp.route('/api/tasks', taskRoutes);
});

after(async () => {
  await teardownFixtures();
});

function app(): Hono {
  if (!testApp) throw new Error('test app not initialized');
  return testApp;
}

// ─────────────────────────────────────────────────────────────────────────────

test('GET /api/tasks/:id/watchers with no auth returns 401', async () => {
  currentMode = 'none';
  const res = await app().request(`/api/tasks/${taskId}/watchers`, { method: 'GET' });
  assert.equal(res.status, 401);
  const body = (await res.json()) as any;
  assert.equal(body.code, 'UNAUTHORIZED');
});

test('GET /api/tasks/:id/watchers from another org returns 404', async () => {
  currentMode = 'outsider';
  const res = await app().request(`/api/tasks/${taskId}/watchers`, { method: 'GET' });
  assert.equal(res.status, 404);
});

test('GET /api/tasks/:id/watchers from legit same-org user returns 200 with data', async () => {
  currentMode = 'member';
  const res = await app().request(`/api/tasks/${taskId}/watchers`, { method: 'GET' });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.ok(Array.isArray(body.watchers), 'expected { watchers: [...] }');
  const match = body.watchers.find((w: any) => w.user_id === WATCHER_USER_ID);
  assert.ok(match, 'seeded watcher should be returned');
});

test('GET /api/tasks/:id/assignees with no auth returns 401', async () => {
  currentMode = 'none';
  const res = await app().request(`/api/tasks/${taskId}/assignees`, { method: 'GET' });
  assert.equal(res.status, 401);
  const body = (await res.json()) as any;
  assert.equal(body.code, 'UNAUTHORIZED');
});

test('GET /api/tasks/:id/assignees from another org returns 404', async () => {
  currentMode = 'outsider';
  const res = await app().request(`/api/tasks/${taskId}/assignees`, { method: 'GET' });
  assert.equal(res.status, 404);
});

test('GET /api/tasks/:id/assignees from legit same-org user returns 200 with data', async () => {
  currentMode = 'member';
  const res = await app().request(`/api/tasks/${taskId}/assignees`, { method: 'GET' });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.ok(Array.isArray(body.assignees), 'expected { assignees: [...] }');
  const match = body.assignees.find((a: any) => a.user_id === ASSIGNEE_USER_ID);
  assert.ok(match, 'seeded assignee should be returned');
});

function add(body: string) {
  return app().request(`/api/tasks/${taskId}/assignees`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
}

test('adding a co-assignee requires a JSON object with a non-empty user id', async () => {
  currentMode = 'member';
  for (const body of ['', '{', 'null', '[]', '"text"', '{}', '{"user_id":false}', '{"user_id":7}', '{"user_id":[]}', '{"user_id":{}}', '{"user_id":""}', '{"user_id":" "}']) {
    const res = await add(body);
    assert.equal(res.status, 400, body);
    assert.equal((await res.json() as { code: string }).code, 'VALIDATION_ERROR', body);
  }
});

test('the watchers list and a person\'s own export name the same people, also who left and an agent that is paused', async () => {
  currentMode = 'member';
  const made = randomUUID();
  await withClient(async (c) => {
    await c.query("INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by) VALUES ($1, $2, $3, 970, 'Watched', 'todo', $4)", [made, ORG_ID, projectId, WATCHER_USER_ID]);
    for (const id of [WATCHER_USER_ID, agent]) await c.query('INSERT INTO task_watchers (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [made, id]);
  });
  const page = async () => ((await (await app().request(`/api/tasks/${made}/watchers`)).json()) as { watchers: Array<{ user_id: string }> }).watchers.map((row) => row.user_id).sort();
  const own = MESSAGES_AND_TASKS.find((set) => set.path === 'data/task_watchers.jsonl')!;
  const exported = async () => (await db.execute<{ task_id: string; user_id: string }>(own.query({ orgId: ORG_ID, scope: { kind: 'member', user_id: MEMBER_USER_ID, role: 'member' } } as ExportContext)))
    .rows.filter((row) => row.task_id === made).map((row) => row.user_id).sort();
  const active = (person: boolean, employed: boolean) => withClient(async (c) => {
    await c.query('UPDATE org_members SET is_active = $3 WHERE org_id = $1 AND user_id = $2', [ORG_ID, WATCHER_USER_ID, person]);
    await c.query('UPDATE agent_employees SET is_active = $2 WHERE id = $1', [employee, employed]);
  });
  for (const [person, employed] of [[true, true], [false, true], [true, false]] as const) {
    await active(person, employed);
    const expected = [WATCHER_USER_ID, agent].sort();
    assert.deepEqual(await page(), expected, `page, ${person}, ${employed}`);
    assert.deepEqual(await exported(), expected, `export, ${person}, ${employed}`);
  }
  await active(true, true);
  await withClient(async (c) => { await c.query('DELETE FROM task_watchers WHERE task_id = $1', [made]); await c.query('DELETE FROM tasks WHERE id = $1', [made]); });
});

test('its owner adding an agent that works only for them is written, also when it is on the task already', async () => {
  currentMode = 'member';
  await withClient(async (c) => {
    await c.query("UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = $1", [employee]);
    await c.query('INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [taskId, agent]);
  });
  for (let i = 0; i < 2; i++) assert.equal((await add(JSON.stringify({ user_id: agent }))).status, 200);
  await withClient(async (c) => {
    const { rows } = await c.query("SELECT user_id FROM task_activity WHERE task_id = $1 AND new_value = $2 AND action = 'added_an_assignee'", [taskId, agent]);
    assert.deepEqual(rows, [{ user_id: MEMBER_USER_ID }]);
    await c.query('DELETE FROM task_activity WHERE task_id = $1 AND new_value = $2', [taskId, agent]);
    await c.query('DELETE FROM task_assignees WHERE task_id = $1 AND user_id = $2', [taskId, agent]);
    await c.query("UPDATE agent_employees SET runtime_kind = 'custom_mcp' WHERE id = $1", [employee]);
  });
});

test('adding an agent of the workspace again writes no second line, whoever does it', async () => {
  currentMode = 'member';
  const lines = () => withClient(async (c) => (await c.query('SELECT id FROM task_activity WHERE task_id = $1 AND new_value = $2', [taskId, agent])).rows.length);
  await withClient((c) => c.query('INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [taskId, agent]));
  assert.equal((await add(JSON.stringify({ user_id: agent }))).status, 200);
  assert.equal(await lines(), 0);
  await withClient((c) => c.query('DELETE FROM task_assignees WHERE task_id = $1 AND user_id = $2', [taskId, agent]));
});

test('history records one addition and one removal per co-assignee, including agents', async () => {
  currentMode = 'member';
  for (const id of [WATCHER_USER_ID, agent]) {
    const body = JSON.stringify({ user_id: id });
    for (let i = 0; i < 2; i++) assert.equal((await add(body)).status, 200);
    const remove = () => app().request(`/api/tasks/${taskId}/assignees/${id}`, { method: 'DELETE' });
    assert.equal((await remove()).status, 200);
    assert.equal((await remove()).status, 404);
    const history = await app().request(`/api/tasks/${taskId}/activity`);
    assert.equal(history.status, 200);
    const rows = await history.json() as Array<{ action: string; user_id: string; old_value: string | null; new_value: string | null }>;
    assert.deepEqual(rows.filter(row => row.old_value === id || row.new_value === id)
      .map(row => [row.action, row.user_id, row.old_value, row.new_value]).sort(), [
      ['added_an_assignee', MEMBER_USER_ID, null, id],
      ['removed_an_assignee', MEMBER_USER_ID, id, null],
    ]);
  }
});
