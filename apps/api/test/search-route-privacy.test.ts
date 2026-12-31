/**
 * Regression coverage for global search authorization.
 *
 * Run: pnpm --filter @deft/api test -- search-route-privacy
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const DATABASE_URL = safeTestDatabaseUrl();
const canRun = Boolean(DATABASE_URL);

const ORG_ID = randomUUID();
const USER_ID = `srp-user-${Date.now()}`;
const USER_EMAIL = `srp-user-${Date.now()}@test.local`;
const OTHER_USER_ID = `srp-other-${Date.now()}`;
const OTHER_USER_EMAIL = `srp-other-${Date.now()}@test.local`;
const SEARCH_TERM = `searchprivacy${Date.now()}z`;

const ids: { table: string; id: string }[] = [];

let visibleSpaceId: string;
let privateSpaceId: string;
let visibleMessageId: string;
let privateMessageId: string;
let ownNoteId: string;
let otherPrivateNoteId: string;
let projectId: string;
let visibleTaskId: string;
let restrictedTaskId: string;
let singleWordTaskId: string;

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  if (!DATABASE_URL) throw new Error('Safe disposable test database is required');
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

before(async () => {
  if (!canRun) return;
  await withClient(async (c) => {
    await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Search Privacy', $2)`, [ORG_ID, `search-privacy-${Date.now()}`]);
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, 'Search Privacy User', false)
       ON CONFLICT (id) DO NOTHING`,
      [USER_ID, USER_EMAIL],
    );
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, 'Search Privacy Other', false)
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_USER_ID, OTHER_USER_EMAIL],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES (gen_random_uuid()::text, $1, $2, 'member', true)
       ON CONFLICT (org_id, user_id) DO NOTHING`,
      [ORG_ID, USER_ID],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES (gen_random_uuid()::text, $1, $2, 'member', true)
       ON CONFLICT (org_id, user_id) DO NOTHING`,
      [ORG_ID, OTHER_USER_ID],
    );

    visibleSpaceId = `srp-visible-space-${Date.now()}`;
    await c.query(
      `INSERT INTO spaces (id, org_id, name, type, is_default, is_archived, agent_enabled, created_at, updated_at)
       VALUES ($1, $2, $3, 'private', false, false, true, NOW(), NOW())`,
      [visibleSpaceId, ORG_ID, `${SEARCH_TERM} visible`],
    );
    ids.push({ table: 'spaces', id: visibleSpaceId });

    const visibleMemberId = `srp-visible-member-${Date.now()}`;
    await c.query(
      `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
       VALUES ($1, $2, $3, false, 'all', NOW())`,
      [visibleMemberId, visibleSpaceId, USER_ID],
    );
    ids.push({ table: 'space_members', id: visibleMemberId });

    visibleMessageId = `srp-visible-message-${Date.now()}`;
    await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content, is_pinned, is_deleted, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, false, false, NOW(), NOW())`,
      [visibleMessageId, ORG_ID, visibleSpaceId, USER_ID, `Visible ${SEARCH_TERM} message.`],
    );
    ids.push({ table: 'messages', id: visibleMessageId });

    privateSpaceId = `srp-private-space-${Date.now()}`;
    await c.query(
      `INSERT INTO spaces (id, org_id, name, type, is_default, is_archived, agent_enabled, created_at, updated_at)
       VALUES ($1, $2, $3, 'private', false, false, true, NOW(), NOW())`,
      [privateSpaceId, ORG_ID, `${SEARCH_TERM} hidden`],
    );
    ids.push({ table: 'spaces', id: privateSpaceId });

    const privateMemberId = `srp-private-member-${Date.now()}`;
    await c.query(
      `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
       VALUES ($1, $2, $3, false, 'all', NOW())`,
      [privateMemberId, privateSpaceId, OTHER_USER_ID],
    );
    ids.push({ table: 'space_members', id: privateMemberId });

    privateMessageId = `srp-private-message-${Date.now()}`;
    await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content, is_pinned, is_deleted, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, false, false, NOW(), NOW())`,
      [privateMessageId, ORG_ID, privateSpaceId, OTHER_USER_ID, `Hidden ${SEARCH_TERM} message.`],
    );
    ids.push({ table: 'messages', id: privateMessageId });

    // Notes are documents (F15): one in each user's My drive.
    const myDocument = async (owner: string, title: string, text: string) => {
      const drive = `srp-drive-${owner}`;
      await c.query(`INSERT INTO drives (id, org_id, name, kind, owner_user_id, created_by) VALUES ($1, $2, 'My drive', 'personal', $3, $3)`,
        [drive, ORG_ID, owner]);
      ids.push({ table: 'drives', id: drive });
      const member = `srp-drive-member-${owner}`;
      await c.query(`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role) VALUES ($1, $2, $3, 'user', $4, 'full')`,
        [member, ORG_ID, drive, owner]);
      ids.push({ table: 'drive_members', id: member });
      const id = `srp-document-${owner}`;
      await c.query(`INSERT INTO documents (id, org_id, drive_id, title, content_json, content_text, created_by)
        VALUES ($1, $2, $3, $4, '{"type":"doc","content":[{"type":"paragraph"}]}'::jsonb, $5, $6)`, [id, ORG_ID, drive, title, text, owner]);
      ids.push({ table: 'documents', id });
      return id;
    };
    ownNoteId = await myDocument(USER_ID, `${SEARCH_TERM} own note`, `Own ${SEARCH_TERM} note.`);
    otherPrivateNoteId = await myDocument(OTHER_USER_ID, `${SEARCH_TERM} other note`, `Other ${SEARCH_TERM} note.`);

    projectId = `srp-project-${Date.now()}`;
    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter, is_archived, is_deleted, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 2, false, false, NOW(), NOW())`,
      [projectId, ORG_ID, `${SEARCH_TERM} task project`, `SP${Date.now() % 10000}`, OTHER_USER_ID],
    );
    ids.push({ table: 'projects', id: projectId });

    visibleTaskId = `srp-visible-task-${Date.now()}`;
    await c.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, description, status, priority, assignee_id, created_by, is_deleted, is_template, sort_order, created_at, updated_at)
       VALUES ($1, $2, $3, 1, $4, $5, 'todo', 'p2', $6, $6, false, false, 1, NOW(), NOW())`,
      [visibleTaskId, ORG_ID, projectId, `${SEARCH_TERM} visible task`, `Visible ${SEARCH_TERM} task.`, OTHER_USER_ID],
    );
    ids.push({ table: 'tasks', id: visibleTaskId });

    restrictedTaskId = `srp-restricted-task-${Date.now()}`;
    await c.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, description, status, priority, assignee_id, created_by, is_deleted, is_template, sort_order, metadata, created_at, updated_at)
       VALUES ($1, $2, $3, 2, $4, $5, 'todo', 'p1', $6, $6, false, false, 2, $7::jsonb, NOW(), NOW())`,
      [
        restrictedTaskId,
        ORG_ID,
        projectId,
        `${SEARCH_TERM} restricted task`,
        `Restricted ${SEARCH_TERM} task.`,
        OTHER_USER_ID,
        JSON.stringify({ visibility: 'restricted', visible_user_ids: [OTHER_USER_ID] }),
      ],
    );
    ids.push({ table: 'tasks', id: restrictedTaskId });
    singleWordTaskId = `srp-single-word-task-${Date.now()}`;
    await c.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, description, status, priority, assignee_id, created_by, is_deleted, is_template, sort_order, created_at, updated_at)
       VALUES ($1, $2, $3, 3, 'Proposal', 'Single-word title fixture.', 'todo', 'p2', $4, $4, false, false, 3, NOW(), NOW())`,
      [singleWordTaskId, ORG_ID, projectId, OTHER_USER_ID],
    );
    ids.push({ table: 'tasks', id: singleWordTaskId });
  });
});

after(async () => {
  if (!canRun) return;
  await withClient(async (c) => {
    for (const { table, id } of [...ids].reverse()) {
      await c.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
    }
    await c.query(`DELETE FROM people_patterns WHERE user_id IN ($1, $2)`, [USER_ID, OTHER_USER_ID]);
    await c.query(`DELETE FROM people_expertise WHERE user_id IN ($1, $2)`, [USER_ID, OTHER_USER_ID]);
    await c.query(`DELETE FROM people_influence WHERE user_id IN ($1, $2)`, [USER_ID, OTHER_USER_ID]);
    await c.query(`DELETE FROM people_interactions WHERE user_a_id IN ($1, $2) OR user_b_id IN ($1, $2)`, [USER_ID, OTHER_USER_ID]);
    await c.query(`DELETE FROM people_relationships WHERE user_a_id IN ($1, $2) OR user_b_id IN ($1, $2)`, [USER_ID, OTHER_USER_ID]);
    await c.query(`DELETE FROM org_members WHERE user_id IN ($1, $2)`, [USER_ID, OTHER_USER_ID]);
    await c.query(`DELETE FROM users WHERE id IN ($1, $2)`, [USER_ID, OTHER_USER_ID]);
    await c.query(`DELETE FROM orgs WHERE id = $1`, [ORG_ID]);
  });
});

async function callSearch(userId = USER_ID, query = SEARCH_TERM): Promise<any> {
  const { searchRoutes } = await import('../src/routes/search.js');
  const app = new Hono();

  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG_ID, email: USER_EMAIL, name: 'Search Privacy User' });
    await next();
  });
  app.route('/', searchRoutes);

  const res = await app.fetch(new Request(`http://localhost/?q=${encodeURIComponent(query)}`));
  assert.equal(res.status, 200);
  return res.json();
}

test('global search keeps single-word title matches and excludes unknown project prefixes', { skip: !canRun }, async () => {
  const titleMatch = await callSearch(USER_ID, 'Proposal');
  assert.ok(titleMatch.tasks.some((task: any) => task.id === singleWordTaskId));
  assert.equal(titleMatch.tasks.some((task: any) => task.id === visibleTaskId), false);
  const body = await callSearch(USER_ID, 'NOEXISTSPREFIX');
  assert.deepEqual(body.tasks, []);
});

test('task search names only projects of the own workspace', { skip: !canRun }, async () => {
  const elsewhere = randomUUID(), foreignProject = `srp-foreign-project-${randomUUID()}`, task = `srp-crossed-task-${randomUUID()}`;
  const title = `Crossed ${randomUUID()}`;
  await withClient(async (c) => {
    try {
      await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Search Elsewhere', $2)`, [elsewhere, `search-elsewhere-${elsewhere}`]);
      await c.query(`INSERT INTO projects (id, org_id, name, prefix, task_counter, is_archived, is_deleted, created_at, updated_at)
        VALUES ($1, $2, 'Elsewhere', 'ELSE', 1, false, false, NOW(), NOW())`, [foreignProject, elsewhere]);
      await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, description, status, priority, assignee_id, created_by, is_deleted, is_template, sort_order, created_at, updated_at)
        VALUES ($1, $2, $3, 90, $4, '', 'todo', 'p2', $5, $5, false, false, 1, NOW(), NOW())`, [task, ORG_ID, foreignProject, title, USER_ID]);
      assert.deepEqual((await callSearch(USER_ID, title)).tasks, []);
      await c.query('UPDATE tasks SET project_id = $2 WHERE id = $1', [task, projectId]);
      assert.deepEqual((await callSearch(USER_ID, title)).tasks.map((found: any) => found.id), [task], 'in a project of the own workspace it is found');
    } finally {
      await c.query('DELETE FROM tasks WHERE id = $1', [task]);
      await c.query('DELETE FROM projects WHERE id = $1', [foreignProject]);
      await c.query('DELETE FROM orgs WHERE id = $1', [elsewhere]);
    }
  });
});

async function callTaskRoute(path: string, userId = USER_ID): Promise<Response> {
  const { taskRoutes } = await import('../src/routes/tasks.js');
  const app = new Hono();

  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG_ID, email: USER_EMAIL, name: 'Search Privacy User' });
    await next();
  });
  app.route('/api/tasks', taskRoutes);

  return app.request(path, { method: 'GET' });
}

async function callProjectRoute(path: string, userId = USER_ID): Promise<Response> {
  const { projectRoutes } = await import('../src/routes/projects.js');
  const app = new Hono();

  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG_ID, email: USER_EMAIL, name: 'Search Privacy User' });
    await next();
  });
  app.route('/api/projects', projectRoutes);

  return app.request(path, { method: 'GET' });
}

test('global search only returns spaces and messages the caller can access', { skip: !canRun }, async () => {
  const body = await callSearch();

  assert.ok(body.spaces.some((s: any) => s.id === visibleSpaceId));
  assert.ok(!body.spaces.some((s: any) => s.id === privateSpaceId));

  assert.ok(body.messages.some((m: any) => m.id === visibleMessageId));
  assert.ok(!body.messages.some((m: any) => m.id === privateMessageId));
});

test('global search documents group respects private-note ownership', { skip: !canRun }, async () => {
  const body = await callSearch();

  assert.ok(body.documents.some((n: any) => n.id === ownNoteId));
  assert.ok(!body.documents.some((n: any) => n.id === otherPrivateNoteId));
  assert.deepEqual(body.notes, [], 'the legacy notes group is empty since F15');
});

test('global search retrieved privateNotes group respects private-note ownership', { skip: !canRun }, async () => {
  const body = await callSearch();

  assert.ok(body.privateNotes.some((n: any) => n.id === ownNoteId));
  assert.ok(!body.privateNotes.some((n: any) => n.id === otherPrivateNoteId));
});

test('global search hides restricted tasks unless caller has direct access', { skip: !canRun }, async () => {
  const memberBody = await callSearch(USER_ID);

  assert.ok(memberBody.tasks.some((t: any) => t.id === visibleTaskId));
  assert.ok(!memberBody.tasks.some((t: any) => t.id === restrictedTaskId));

  const assigneeBody = await callSearch(OTHER_USER_ID);
  assert.ok(assigneeBody.tasks.some((t: any) => t.id === restrictedTaskId));
});

test('task and project routes hide restricted tasks from unrelated members', { skip: !canRun }, async () => {
  const memberSearch = await callTaskRoute(`/api/tasks/search?q=${encodeURIComponent(SEARCH_TERM)}`, USER_ID);
  assert.equal(memberSearch.status, 200);
  const memberSearchBody = await memberSearch.json() as any[];
  assert.ok(memberSearchBody.some((t: any) => t.id === visibleTaskId));
  assert.ok(!memberSearchBody.some((t: any) => t.id === restrictedTaskId));

  const memberDetail = await callTaskRoute(`/api/tasks/${restrictedTaskId}`, USER_ID);
  assert.equal(memberDetail.status, 404);

  const assigneeDetail = await callTaskRoute(`/api/tasks/${restrictedTaskId}`, OTHER_USER_ID);
  assert.equal(assigneeDetail.status, 200);

  const memberProject = await callProjectRoute(`/api/projects/${projectId}/tasks`, USER_ID);
  assert.equal(memberProject.status, 200);
  const memberProjectBody = await memberProject.json() as any[];
  assert.ok(memberProjectBody.some((t: any) => t.id === visibleTaskId));
  assert.ok(!memberProjectBody.some((t: any) => t.id === restrictedTaskId));
});

test('task search resolves alphanumeric keys, guards task numbers, and keeps compact and trailing-hyphen lookups', { skip: !canRun }, async () => {
  const createdProjects: string[] = [];
  const createdTasks: string[] = [];
  const addProject = async (c: pg.Client, prefix: string, name: string) => {
    const id = `srp-proj-${randomUUID()}`;
    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter, is_archived, is_deleted, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 10, false, false, NOW(), NOW())`,
      [id, ORG_ID, name, prefix, OTHER_USER_ID],
    );
    createdProjects.push(id);
    return id;
  };
  const addTask = async (
    c: pg.Client,
    projId: string,
    num: number,
    title: string,
    opts: { offsetSec?: number; metadata?: Record<string, unknown> } = {},
  ) => {
    const id = `srp-task-${randomUUID()}`;
    const offsetSec = opts.offsetSec ?? 0;
    await c.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, description, status, priority, assignee_id, created_by, is_deleted, is_template, sort_order, metadata, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, '', 'todo', 'p2', $6, $6, false, false, 1, $7::jsonb, NOW() + make_interval(secs => $8), NOW() + make_interval(secs => $8))`,
      [id, ORG_ID, projId, num, title, OTHER_USER_ID, opts.metadata ? JSON.stringify(opts.metadata) : null, offsetSec],
    );
    createdTasks.push(id);
    return id;
  };

  try {
    let r9gTask1 = '';
    let numPrefixTask4 = '';
    let webTask1 = '';
    let webTask12 = '';
    let webTaskMax = '';
    let webLiteralTask = '';
    let abTask1 = '';
    let abRestrictedTask2 = '';
    let ab1Task1 = '';
    await withClient(async (c) => {
      const r9gProj = await addProject(c, 'R9G', 'Alphanumeric Prefix');
      const numProj = await addProject(c, '842', 'Numeric Prefix');
      const webProj = await addProject(c, 'WEB', 'Web Platform');
      const abProj = await addProject(c, 'AB', 'Short Prefix');
      const ab1Proj = await addProject(c, 'AB1', 'Ambiguous Prefix');

      r9gTask1 = await addTask(c, r9gProj, 1, 'Alpha rollout');
      await addTask(c, r9gProj, 2, 'Beta rollout');
      numPrefixTask4 = await addTask(c, numProj, 4, 'Numeric prefix task');

      webTask1 = await addTask(c, webProj, 1, 'Homepage refresh', { offsetSec: 10 });
      webTask12 = await addTask(c, webProj, 12, 'Billing form', { offsetSec: 20 });
      webTaskMax = await addTask(c, webProj, 2_147_483_647, 'Max int4 task', { offsetSec: 30 });
      webLiteralTask = await addTask(
        c,
        webProj,
        2,
        'Literal WEB-0 WEB0 WEB-2147483648 WEB-9999999999 WEB9999999999 WEB-99999999999999999999',
        { offsetSec: 5 },
      );

      abTask1 = await addTask(c, abProj, 1, 'Compact exact match', { offsetSec: 1 });
      abRestrictedTask2 = await addTask(c, abProj, 2, 'Restricted AB task', {
        offsetSec: 2,
        metadata: { visibility: 'restricted', visible_user_ids: [OTHER_USER_ID] },
      });
      ab1Task1 = await addTask(c, ab1Proj, 1, 'Bare AB1 task', { offsetSec: 100 });
    });

    assert.deepEqual((await callSearch(USER_ID, 'R9G-1')).tasks.map((t: any) => t.id), [r9gTask1]);
    const r9gTrailing = await callSearch(USER_ID, 'R9G-');
    assert.ok(r9gTrailing.tasks.length === 2 && r9gTrailing.tasks.every((t: any) => t.project_prefix === 'R9G'));
    assert.deepEqual((await callSearch(USER_ID, '842-4')).tasks.map((t: any) => t.id), [numPrefixTask4]);

    for (const q of ['WEB-12', 'WEB-012', 'WEB12', 'WEB012']) {
      assert.deepEqual((await callSearch(USER_ID, q)).tasks.map((t: any) => t.id), [webTask12], q);
    }
    const webTrailing = await callSearch(USER_ID, 'WEB-');
    assert.ok(webTrailing.tasks.every((t: any) => t.project_prefix === 'WEB'));
    assert.ok(webTrailing.tasks.some((t: any) => t.id === webTask1));
    assert.deepEqual((await callSearch(USER_ID, 'WEB-2147483647')).tasks.map((t: any) => t.id), [webTaskMax]);

    for (const invalidKey of ['WEB-0', 'WEB0', 'WEB-2147483648', 'WEB-9999999999', 'WEB9999999999', 'WEB-99999999999999999999']) {
      const res = await callSearch(USER_ID, invalidKey);
      assert.deepEqual(res.tasks.map((t: any) => t.id), [webLiteralTask], invalidKey);
    }

    const ambiguous = await callSearch(USER_ID, 'AB1');
    assert.deepEqual(ambiguous.tasks.map((t: any) => t.id), [abTask1, ab1Task1]);
    assert.deepEqual((await callSearch(USER_ID, 'AB-2')).tasks, []);
    assert.deepEqual((await callSearch(OTHER_USER_ID, 'AB-2')).tasks.map((t: any) => t.id), [abRestrictedTask2]);
  } finally {
    await withClient(async (c) => {
      if (createdTasks.length > 0) await c.query(`DELETE FROM tasks WHERE id = ANY($1::text[])`, [createdTasks]);
      if (createdProjects.length > 0) await c.query(`DELETE FROM projects WHERE id = ANY($1::text[])`, [createdProjects]);
    });
  }
});

test('task search skips archived and deleted prefixes and appends distinct title hits for a bare live prefix', { skip: !canRun }, async () => {
  const createdProjects: string[] = [];
  const createdTasks: string[] = [];
  try {
    let arcTitleTask = '';
    let delTitleTask = '';
    const kwdKeyIds: string[] = [];
    const othTitleIds: string[] = [];
    let restrictedKwdTitle = '';

    await withClient(async (c) => {
      const insertProj = async (prefix: string, archived: boolean, deleted: boolean) => {
        const id = `srp-proj-${randomUUID()}`;
        await c.query(
          `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter, is_archived, is_deleted, deleted_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 20, $6, $7, $8, NOW(), NOW())`,
          [id, ORG_ID, `Proj ${prefix}`, prefix, OTHER_USER_ID, archived, deleted, deleted ? new Date() : null],
        );
        createdProjects.push(id);
        return id;
      };
      const insertTask = async (
        projId: string,
        num: number,
        title: string,
        offsetSec: number,
        metadata?: Record<string, unknown>,
      ) => {
        const id = `srp-task-${randomUUID()}`;
        await c.query(
          `INSERT INTO tasks (id, org_id, project_id, number, title, description, status, priority, assignee_id, created_by, is_deleted, is_template, sort_order, metadata, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, '', 'todo', 'p2', $6, $6, false, false, 1, $7::jsonb, NOW() + make_interval(secs => $8), NOW() + make_interval(secs => $8))`,
          [id, ORG_ID, projId, num, title, OTHER_USER_ID, metadata ? JSON.stringify(metadata) : null, offsetSec],
        );
        createdTasks.push(id);
        return id;
      };

      const arcProj = await insertProj('ZQX', true, false);
      const delProj = await insertProj('DEL', false, true);
      const kwdProj = await insertProj('KWD', false, false);
      const othProj = await insertProj('OTH', false, false);

      await insertTask(arcProj, 1, 'Inside archived ZQX project', 100);
      await insertTask(delProj, 1, 'Inside deleted DEL project', 100);

      for (let i = 1; i <= 6; i += 1) {
        const title = i === 6 ? 'KWD duplicate title in own project' : `Key item ${i}`;
        kwdKeyIds.push(await insertTask(kwdProj, i, title, i * 10));
      }

      arcTitleTask = await insertTask(othProj, 1, 'Review ZQX migration', 10);
      delTitleTask = await insertTask(othProj, 2, 'Remove DEL leftovers', 10);
      for (let i = 1; i <= 6; i += 1) {
        othTitleIds.push(await insertTask(othProj, 10 + i, `Other KWD title ${i}`, i * 10));
      }
      restrictedKwdTitle = await insertTask(othProj, 99, 'Secret KWD title', 500, {
        visibility: 'restricted',
        visible_user_ids: [OTHER_USER_ID],
      });
    });

    assert.deepEqual((await callSearch(USER_ID, 'ZQX')).tasks.map((t: any) => t.id), [arcTitleTask]);
    assert.deepEqual((await callSearch(USER_ID, 'DEL')).tasks.map((t: any) => t.id), [delTitleTask]);

    const bare = await callSearch(USER_ID, 'KWD');
    const bareIds = bare.tasks.map((t: any) => t.id);
    const expectedKeyFive = [kwdKeyIds[5], kwdKeyIds[4], kwdKeyIds[3], kwdKeyIds[2], kwdKeyIds[1]];
    const expectedTitleFive = [othTitleIds[5], othTitleIds[4], othTitleIds[3], othTitleIds[2], othTitleIds[1]];
    assert.deepEqual(bareIds, [...expectedKeyFive, ...expectedTitleFive]);
    assert.equal(new Set(bareIds).size, 10, 'no duplicates between key hits and title hits');
    assert.ok(!bareIds.includes(restrictedKwdTitle));

    assert.deepEqual((await callSearch(USER_ID, 'KWD-')).tasks.map((t: any) => t.id), expectedKeyFive);
    assert.deepEqual((await callSearch(USER_ID, 'KWD-1')).tasks.map((t: any) => t.id), [kwdKeyIds[0]]);
  } finally {
    await withClient(async (c) => {
      if (createdTasks.length > 0) await c.query(`DELETE FROM tasks WHERE id = ANY($1::text[])`, [createdTasks]);
      if (createdProjects.length > 0) await c.query(`DELETE FROM projects WHERE id = ANY($1::text[])`, [createdProjects]);
    });
  }
});

test('task search keeps guest project and task visibility on bare keys and titles', { skip: !canRun }, async () => {
  const guestId = `srp-guest-${randomUUID()}`;
  const guestSpaceId = `srp-gspace-${randomUUID()}`;
  const guestMemberId = `srp-gmember-${randomUUID()}`;
  const projLinkId = `srp-plink-${randomUUID()}`;
  const visibleProjId = `srp-gok-${randomUUID()}`;
  const hiddenProjId = `srp-ghd-${randomUUID()}`;
  const createdTasks: string[] = [];

  try {
    let gokTask1 = '';
    let gokTask3 = '';
    await withClient(async (c) => {
      await c.query(`INSERT INTO users (id, email, name, is_agent) VALUES ($1, $2, 'Search Guest', false)`, [guestId, `${guestId}@test.local`]);
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'guest', true)`, [ORG_ID, guestId]);
      await c.query(
        `INSERT INTO spaces (id, org_id, name, type, is_default, is_archived, agent_enabled, created_at, updated_at)
         VALUES ($1, $2, 'Guest Search Room', 'private', false, false, true, NOW(), NOW())`,
        [guestSpaceId, ORG_ID],
      );
      await c.query(
        `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
         VALUES ($1, $2, $3, false, 'all', NOW())`,
        [guestMemberId, guestSpaceId, guestId],
      );
      for (const [id, prefix] of [[visibleProjId, 'GOK'], [hiddenProjId, 'GHD']] as const) {
        await c.query(
          `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter, is_archived, is_deleted, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 5, false, false, NOW(), NOW())`,
          [id, ORG_ID, `Project ${prefix}`, prefix, OTHER_USER_ID],
        );
      }
      await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)`, [projLinkId, visibleProjId, guestSpaceId]);

      const addTask = async (projId: string, num: number, title: string, offsetSec: number, metadata?: Record<string, unknown>) => {
        const id = `srp-gtask-${randomUUID()}`;
        await c.query(
          `INSERT INTO tasks (id, org_id, project_id, number, title, description, status, priority, assignee_id, created_by, is_deleted, is_template, sort_order, metadata, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, '', 'todo', 'p2', $6, $6, false, false, 1, $7::jsonb, NOW() + make_interval(secs => $8), NOW() + make_interval(secs => $8))`,
          [id, ORG_ID, projId, num, title, OTHER_USER_ID, metadata ? JSON.stringify(metadata) : null, offsetSec],
        );
        createdTasks.push(id);
        return id;
      };

      gokTask1 = await addTask(visibleProjId, 1, 'Guest visible item', 20);
      await addTask(visibleProjId, 2, 'GOK restricted item', 30, { visibility: 'restricted', visible_user_ids: [OTHER_USER_ID] });
      gokTask3 = await addTask(visibleProjId, 3, 'Notes referencing GHD', 10);
      await addTask(hiddenProjId, 1, 'Hidden project GOK title', 40);
      await addTask(hiddenProjId, 2, 'Hidden GHD task', 50);
    });

    assert.deepEqual((await callSearch(guestId, 'GHD')).tasks.map((t: any) => t.id), [gokTask3]);
    for (const q of ['GHD-', 'GHD-1', 'GHD1']) {
      assert.deepEqual((await callSearch(guestId, q)).tasks, [], q);
    }
    assert.deepEqual((await callSearch(guestId, 'GOK')).tasks.map((t: any) => t.id), [gokTask1, gokTask3]);
  } finally {
    await withClient(async (c) => {
      if (createdTasks.length > 0) await c.query(`DELETE FROM tasks WHERE id = ANY($1::text[])`, [createdTasks]);
      await c.query(`DELETE FROM project_spaces WHERE id = $1`, [projLinkId]);
      await c.query(`DELETE FROM projects WHERE id = ANY($1::text[])`, [[visibleProjId, hiddenProjId]]);
      await c.query(`DELETE FROM space_members WHERE id = $1`, [guestMemberId]);
      await c.query(`DELETE FROM spaces WHERE id = $1`, [guestSpaceId]);
      await c.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [ORG_ID, guestId]);
      await c.query(`DELETE FROM users WHERE id = $1`, [guestId]);
    });
  }
});
