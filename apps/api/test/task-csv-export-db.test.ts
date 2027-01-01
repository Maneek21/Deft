// GET /api/tasks/table/export: the tasks that match the table's filters, with
// their subtasks, as a CSV file. Each person gets exactly the tasks they may
// see (lib/task-visibility.ts), signed in through the real middleware.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { Hono } from 'hono';
import { parseCsvMatrix } from '@deft/sheet-schema';
import { auditRoutes } from '../src/routes/audit.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { ordinaryPoolUsage } from '../src/lib/db.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { _setPausedStartForTest } from '../src/lib/paused-start.js';
import { countStillReadableTasks, exporting } from '../src/lib/task-csv-export.js';
import { and, eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { projects, tasks } from '@deft/db/schema';
import { taskVisibilityConditions } from '../src/lib/task-table-sql.js';

const HEADERS = ['Key', 'Title', 'Description', 'Status', 'Priority', 'Assignee', 'Other assignees', 'Start date', 'Due date',
  'Estimate', 'Labels', 'Project', 'Parent key', 'Created', 'Updated', 'Completed'];

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID(), otherOrg = randomUUID();
const owner = randomUUID(), admin = randomUUID(), member = randomUUID(), guest = randomUUID(), gone = randomUUID(), removed = randomUUID(),
  outsider = randomUUID(), agent = randomUUID();
const PEOPLE = { owner, admin, member, guest, gone, removed } as const;
const room = randomUUID(), project = randomUUID(), closedProject = randomUUID(), bigProject = randomUUID(), otherProject = randomUUID();
const label = randomUUID(), label2 = randomUUID();
const id = {
  parent: randomUUID(), child: randomUUID(), secretChild: randomUUID(), grandchild: randomUUID(), secret: randomUUID(), secretsChild: randomUUID(),
  formula: randomUUID(), closed: randomUUID(), closedForGuest: randomUUID(), foreign: randomUUID(), deleted: randomUUID(), template: randomUUID(),
};
const tokens: Record<string, string> = {};
const employee = randomUUID();
let agentKey = '';

const app = new Hono();
app.use('/api/*', authMiddleware);
app.route('/api/tasks', taskRoutes);
app.route('/api/audit', auditRoutes);

const get = (who: string, query: string, signal?: AbortSignal) => app.request(`/api/tasks/table/export?${query}`, {
  headers: { Authorization: `Bearer ${tokens[who] ?? who}` }, signal,
});
type Row = Record<string, string>;
async function rowsOf(res: Response): Promise<Row[]> {
  assert.equal(res.status, 200, res.status === 200 ? '' : await res.clone().text());
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], 'starts with a byte order mark');
  const [head, ...rows] = parseCsvMatrix(new TextDecoder().decode(bytes));
  assert.deepEqual(head, HEADERS);
  return rows.map((row) => Object.fromEntries(HEADERS.map((name, i) => [name, row[i]!])));
}
const exported = async (who: string, query: string) => rowsOf(await get(who, query));
const keys = (rows: Row[]) => rows.map((row) => row.Key);
const newProject = async (name: string, prefix: string) => {
  const projectId = randomUUID();
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, null)`, [projectId, org, name, prefix]);
  return projectId;
};
const newTask = async (projectId: string, number: number, title: string, more: { description?: string; parent?: string } = {}) => {
  const taskId = randomUUID();
  await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, description, parent_task_id, status, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, 'todo', $8)`,
    [taskId, org, projectId, number, title, more.description ?? null, more.parent ?? null, owner]);
  return taskId;
};
/** Every export that reads labels waits while `run` runs, or until it calls `letGo`. */
async function holdingLabels(run: (hold: { waiting: (count: number) => Promise<void>; letGo: () => Promise<void> }) => Promise<void>) {
  const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  let held = true;
  const letGo = async () => { if (held) { held = false; await other.query('COMMIT'); } };
  try {
    await other.query('BEGIN');
    await other.query('LOCK TABLE task_labels IN ACCESS EXCLUSIVE MODE');
    await run({ letGo, waiting: async (count) => {
      for (let i = 0; ; i += 1) {
        const { rowCount } = await c.query(`SELECT 1 FROM pg_locks WHERE relation = 'task_labels'::regclass AND NOT granted`);
        if (rowCount === count) return;
        assert.ok(i < 200, `${count} exports reach the labels`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } });
  } finally {
    await letGo();
    await other.end();
  }
}
const audits = async (user: string) => (await c.query(`SELECT * FROM audit_log WHERE org_id = $1 AND actor_id = $2 AND action = 'tasks.exported' ORDER BY created_at`, [org, user])).rows;

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'CSV export', $2), ($3, 'CSV other', $4)`, [org, `csv-${run}`, otherOrg, `csv-other-${run}`]);
  for (const [name, user] of Object.entries({ ...PEOPLE, outsider })) {
    await c.query(`INSERT INTO users (id, email, name, email_verified, timezone) VALUES ($1, $2, $3, true, 'UTC')`, [user, `csv-${run}-${name}@test.local`, `${name} Pérez`]);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`,
      [name === 'outsider' ? otherOrg : org, user, name === 'outsider' ? 'owner' : ['gone', 'removed'].includes(name) ? 'member' : name]);
    tokens[name] = (await createWebSession({ id: user, email: `csv-${run}-${name}@test.local`, org_id: name === 'outsider' ? otherOrg : org })).accessToken;
  }
  await c.query(`UPDATE org_members SET is_active = false WHERE user_id = $1`, [gone]);
  await c.query(`DELETE FROM org_members WHERE user_id = $1`, [removed]);
  await c.query(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, 'Helper', 'agent', true)`, [agent, `csv-${run}-agent@test.local`]);
  await c.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by)
    VALUES ($5, $1, $2, 'Helper', $3, 'custom', 'x', true, true, $4)`, [org, agent, `helper-${run}`, owner, employee]);
  agentKey = (await issueScopedEmployeeMcpToken({ orgId: org, employeeId: employee })).raw;
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'csv room', 'private', $3)`, [room, org, owner]);
  await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, guest]);
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Café: Launch / 2', 'CAF', null), ($3, $2, 'Closed', 'CLO', null),
    ($4, $2, 'Big', 'BIG', null), ($5, $6, 'Foreign', 'FOR', null)`, [project, org, closedProject, bigProject, otherProject, otherOrg]);
  await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, room]);
  await c.query(`INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, 'web', '#111111'), ($3, $2, 'Bug', '#222222')`, [label, org, label2]);
  const restricted = JSON.stringify({ visibility: 'restricted', visible_user_ids: [] });
  const insert = (key: keyof typeof id, number: number, title: string, more: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = { id: id[key], org_id: org, project_id: project, number, title, created_by: owner, status: 'todo', ...more };
    const names = Object.keys(row);
    return c.query(`INSERT INTO tasks (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
  };
  await insert('parent', 1, 'Parent, "quoted"', {
    description: '<p>First &amp; line</p><ul><li>one</li><li>two</li></ul>', status: 'in_progress', priority: 'p1', assignee_id: member,
    start_date: '2026-03-01', due_date: '2026-03-09', estimation: 'm', created_at: '2026-03-01 23:30:00', updated_at: '2026-03-02 23:30:00',
  });
  await insert('child', 2, 'Child', { parent_task_id: id.parent, status: 'done', assignee_id: owner });
  await insert('secretChild', 3, 'Secret child', { parent_task_id: id.parent, metadata: restricted });
  await insert('grandchild', 4, 'Grandchild', { parent_task_id: id.child });
  await insert('secret', 5, 'Secret', { metadata: restricted });
  await insert('secretsChild', 6, 'Child of the secret one', { parent_task_id: id.secret, status: 'in_review' });
  await insert('formula', 7, '=HYPERLINK("http://x.test","y")', { description: '<p>+1</p>', estimation: '-2' });
  await insert('deleted', 8, 'Deleted', { is_deleted: true });
  await insert('template', 9, 'Template', { is_template: true });
  await insert('closed', 1, 'Closed one', { project_id: closedProject });
  await insert('closedForGuest', 2, 'Closed, for the guest', { project_id: closedProject, assignee_id: guest });
  await insert('foreign', 1, 'Foreign', { org_id: otherOrg, project_id: otherProject, created_by: outsider });
  await c.query(`INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2), (gen_random_uuid()::text, $1, $3)`, [id.parent, owner, admin]);
  await c.query(`INSERT INTO task_labels (task_id, label_id) VALUES ($1, $2), ($1, $3)`, [id.parent, label, label2]);
  await c.query(`INSERT INTO task_activity (id, org_id, task_id, user_id, action, field, old_value, new_value, created_at) VALUES
    (gen_random_uuid()::text, $1, $2, $3, 'status_changed', 'status', 'todo', 'done', '2026-04-01 10:00:00'),
    (gen_random_uuid()::text, $1, $2, $3, 'status_changed', 'status', 'todo', 'done', '2026-04-03 23:30:00'),
    (gen_random_uuid()::text, $1, $4, $3, 'status_changed', 'status', 'todo', 'done', '2026-04-02 10:00:00')`, [org, id.child, owner, id.parent]);
});

after(async () => {
  const orgs = [org, otherOrg];
  for (const table of ['task_labels', 'task_assignees']) await c.query(`DELETE FROM ${table} WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1))`, [orgs]);
  await c.query(`DELETE FROM project_spaces WHERE project_id = $1`, [project]);
  await c.query(`DELETE FROM space_members WHERE space_id = $1`, [room]);
  for (const table of ['task_activity', 'tasks', 'labels', 'projects', 'spaces', 'audit_log', 'agent_employees', 'web_sessions', 'org_members']) {
    await c.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [orgs]);
  }
  await c.query(`DELETE FROM users WHERE id = ANY($1)`, [[...Object.values(PEOPLE), outsider, agent]]);
  await c.query(`DELETE FROM orgs WHERE id = ANY($1)`, [orgs]);
  await c.end();
});

test('every column says what the screen says, in the timezone of the person', async () => {
  const res = await get('owner', `project_id=${project}&sort=number:asc:last&tz=Asia/Kolkata`);
  assert.match(res.headers.get('Content-Type') ?? '', /^text\/csv; charset=utf-8/);
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  assert.ok(decodeURIComponent(res.headers.get('Content-Disposition')!.split("UTF-8''")[1]!).endsWith(`café-launch-2-tasks-${day}.csv`));
  const text = await res.clone().text();
  assert.ok(!text.includes('@test.local'), 'no email address');
  assert.ok(text.includes('"Parent, ""quoted"""'));
  assert.equal(text.replace(/"(?:[^"]|"")*"/g, '').replace(/\r\n/g, '').includes('\n'), false, 'rows end with CRLF');
  const rows = await rowsOf(res);
  assert.deepEqual(rows.find((row) => row.Key === 'CAF-1'), {
    Key: 'CAF-1', Title: 'Parent, "quoted"', Description: 'First & line\none\ntwo', Status: 'In Progress', Priority: 'P1', Assignee: 'member Pérez',
    'Other assignees': 'admin Pérez; owner Pérez', 'Start date': '2026-03-01', 'Due date': '2026-03-09', Estimate: 'm', Labels: 'Bug; web',
    Project: 'Café: Launch / 2', 'Parent key': '', Created: '2026-03-02', Updated: '2026-03-03', Completed: '',
  });
  const child = rows.find((row) => row.Key === 'CAF-2')!;
  assert.equal(child['Parent key'], 'CAF-1');
  assert.equal(child.Completed, '2026-04-04', 'the last time it was done, and only while it is done');
});

test('subtasks come straight after their parent, also when only the parent matches', async () => {
  assert.deepEqual(keys(await exported('owner', `project_id=${project}&sort=number:desc:last`)), ['CAF-7', 'CAF-5', 'CAF-6', 'CAF-1', 'CAF-3', 'CAF-2', 'CAF-4']);
  assert.deepEqual(keys(await exported('owner', `project_id=${project}&status=in_progress&sort=number:asc:last`)), ['CAF-1', 'CAF-2', 'CAF-4', 'CAF-3']);
});

test('a subtask that matches without its parent is exported on its own', async () => {
  const rows = await exported('owner', `project_id=${project}&status=done`);
  assert.deepEqual(rows.map((row) => [row.Key, row['Parent key']]), [['CAF-2', 'CAF-1'], ['CAF-4', 'CAF-2']]);
});

test('text that a spreadsheet would run is neutralised', async () => {
  const row = (await exported('owner', `project_id=${project}`)).find((one) => one.Key === 'CAF-7')!;
  assert.equal(row.Title, `'=HYPERLINK("http://x.test","y")`);
  assert.equal(row.Description, "'+1");
  assert.equal(row.Estimate, "'-2");
});

test('each person exports what they may see, and nothing names what they may not', async () => {
  const query = `project_id=${project}&sort=number:asc:last`;
  assert.deepEqual(keys(await exported('owner', query)), ['CAF-1', 'CAF-2', 'CAF-4', 'CAF-3', 'CAF-5', 'CAF-6', 'CAF-7']);
  for (const who of ['admin', 'member', 'guest']) {
    const rows = await exported(who, query);
    assert.deepEqual(keys(rows), ['CAF-1', 'CAF-2', 'CAF-4', 'CAF-6', 'CAF-7'], who);
    assert.equal(rows.find((row) => row.Key === 'CAF-6')!['Parent key'], '', `${who} is not told the key of a hidden parent`);
    assert.ok(!JSON.stringify(rows).includes('Secret'), who);
  }
});

test('the other people on a task are named as the task names them', async () => {
  const others = async (who: string) => (await exported(who, `project_id=${project}`)).find((row) => row.Key === 'CAF-1')!['Other assignees'];
  assert.equal(await others('member'), 'admin Pérez; owner Pérez');
  assert.equal(await others('guest'), '', 'nobody the guest shares a room with');
  await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, admin]);
  try {
    assert.equal(await others('guest'), 'admin Pérez');
  } finally {
    await c.query(`DELETE FROM space_members WHERE space_id = $1 AND user_id = $2`, [room, admin]);
  }
});

test('a guest exports a closed project only as far as they see it', async () => {
  assert.deepEqual(keys(await exported('guest', `project_id=${closedProject}`)), ['CLO-2']);
  assert.deepEqual(keys(await exported('guest', 'mine=true')), ['CLO-2']);
  assert.equal((await get('guest', `project_id=${bigProject}`)).status, 404);
});

test('My Tasks holds tasks the person is on, also as a co-assignee', async () => {
  const res = await get('owner', 'mine=true&tz=UTC');
  assert.match(res.headers.get('Content-Disposition')!, /filename="my-tasks-tasks-\d{4}-\d{2}-\d{2}\.csv"/);
  assert.deepEqual(keys(await rowsOf(res)), ['CAF-1', 'CAF-3', 'CAF-2', 'CAF-4']);
});

test('someone without a place in the workspace, an agent key and another workspace get nothing', async () => {
  const query = `project_id=${project}`;
  for (const who of ['gone', 'removed', agentKey, 'nonsense']) {
    const res = await get(who, query);
    assert.ok([401, 403].includes(res.status), `${res.status}`);
    const body = await res.json() as { error: string; code: string };
    assert.ok(body.error && body.code);
  }
  assert.equal((await get('outsider', query)).status, 404);
  assert.equal((await get('owner', `project_id=${otherProject}`)).status, 404);
  assert.equal((await app.request(`/api/tasks/table/export?${query}`)).status, 401);
});

test('an invalid request and an empty result say so', async () => {
  assert.equal((await get('owner', '')).status, 400);
  assert.equal((await get('owner', `project_id=${project}&status=nope`)).status, 400);
  assert.equal((await get('owner', `project_id=${project}&date_from=yesterday`)).status, 400);
  const empty = await get('owner', `project_id=${project}&status=cancelled`);
  assert.equal(empty.status, 422);
  assert.equal((await empty.json() as { code: string }).code, 'NOTHING_TO_EXPORT');
});

test('each export is audited with its number of rows, and a refused one is not', async () => {
  const before = (await audits(admin)).length;
  await (await get('admin', `project_id=${project}`)).text();
  await (await get('admin', 'mine=true')).text();
  await get('admin', `project_id=${project}&status=cancelled`);
  const rows = (await audits(admin)).slice(before);
  assert.deepEqual(rows.map((row) => [row.actor_type, row.entity_type, row.entity_id, row.metadata]), [
    ['user', 'project', project, { rows: 5, list: 'project' }],
    ['user', 'user', admin, { rows: 3, list: 'my_tasks' }],
  ]);
});

test('one export at a time for each person, holding no database connection while it is downloaded', async () => {
  const query = `project_id=${project}`;
  const first = await get('owner', query);
  assert.equal(first.status, 200);
  const pool = ordinaryPoolUsage();
  assert.equal(pool.idle, pool.total, 'every connection is free before the file is read');
  const second = await get('owner', query);
  assert.equal(second.status, 409);
  assert.equal((await second.json() as { code: string }).code, 'EXPORT_RUNNING');
  assert.equal((await get('admin', query).then(async (res) => { await res.text(); return res; })).status, 200, 'someone else is not held up');
  await first.body!.cancel();
  assert.equal((await exported('owner', query)).length, 7, 'free again after a cancelled download');
  assert.equal((await exported('owner', query)).length, 7, 'and after a finished one');
});

test('the audit log that owners and admins read has the number of rows, and nothing more of other entries', async () => {
  await (await get('admin', `project_id=${project}`)).text();
  await (await get('admin', 'mine=true')).text();
  const more = { rows: 3, list: 'project', name: 'Hidden name' };
  await c.query(`INSERT INTO audit_log (id, org_id, actor_type, actor_id, action, entity_type, entity_id, before_state, metadata) VALUES
    (gen_random_uuid()::text, $1, 'user', $2, 'project.updated', 'project', $3, $4, $4), (gen_random_uuid()::text, $1, 'user', $2, 'user.updated', 'user', $2, $4, $4),
    (gen_random_uuid()::text, $1, 'user', $2, 'tasks.exported', 'document', $3, $4, $4), (gen_random_uuid()::text, $1, 'user', $2, 'tasks.exported', 'project', $5, $4, $4)`,
  [org, admin, project, JSON.stringify(more), closedProject]);
  const read = async (who: string) => app.request(`/api/audit?actor_id=${admin}`, { headers: { Authorization: `Bearer ${tokens[who]}` } });
  const entries = await (await read('owner')).json() as Array<Record<string, any>>;
  const shown = (entity: string, action = 'tasks.exported', kind = 'project') => {
    const { metadata, before_state, content_omitted } = entries.find((entry) => entry.entity_id === entity && entry.action === action && entry.entity_type === kind)!;
    return { metadata, before_state, content_omitted };
  };
  assert.deepEqual(shown(project), { metadata: { rows: 5, list: 'project' }, before_state: null, content_omitted: undefined });
  assert.deepEqual(shown(admin, 'tasks.exported', 'user'), { metadata: { rows: 3, list: 'my_tasks' }, before_state: null, content_omitted: undefined });
  assert.deepEqual(shown(closedProject), { metadata: { rows: 3, list: 'project' }, before_state: null, content_omitted: undefined }, 'only these two details');
  const nothing = { metadata: null, before_state: null, content_omitted: true };
  assert.deepEqual(shown(project, 'project.updated'), nothing);
  assert.deepEqual(shown(admin, 'user.updated', 'user'), nothing);
  assert.deepEqual(shown(project, 'tasks.exported', 'document'), nothing);
  for (const who of ['member', 'guest']) assert.equal((await read(who)).status, 403, who);
});

test('a plain description stays as it was written, and a rich one becomes text', async () => {
  const texts = await newProject('Texts', 'TXT');
  const plain = ['Sanitize <script> tags before saving', 'Close the <div> first', 'Write &amp; for an ampersand', 'One\n\n\n  two'];
  for (const [i, description] of plain.entries()) await newTask(texts, i + 1, 'Plain', { description });
  await newTask(texts, 5, 'Rich', { description: '<h2>Plan</h2><p>Salt &amp; <strong>pepper</strong></p><ul><li>one</li></ul>' });
  const rows = await exported('owner', `project_id=${texts}&sort=number:asc:last`);
  assert.deepEqual(rows.map((row) => row.Description), [...plain, 'Plan\nSalt & pepper\none']);
});

test('a deleted project is not found and not named; an archived one still works', async () => {
  const going = await newProject('Going away', 'GON'), staying = await newProject('Staying', 'STA');
  const parent = await newTask(going, 1, 'Parent');
  const above = await newTask(staying, 1, 'Above');
  await newTask(staying, 2, 'Below the deleted', { parent });
  await newTask(going, 2, 'In the deleted', { parent: above });
  const table = (projectId: string) => app.request(`/api/tasks/table?project_id=${projectId}`, { headers: { Authorization: `Bearer ${tokens.owner}` } });
  await c.query(`UPDATE projects SET is_archived = true WHERE id = ANY($1)`, [[going, staying]]);
  assert.deepEqual(keys(await exported('owner', `project_id=${going}&sort=number:asc:last`)), ['GON-1', 'STA-2', 'GON-2']);
  assert.equal((await table(going)).status, 200);
  await c.query(`UPDATE projects SET is_deleted = true WHERE id = $1`, [going]);
  for (const res of [await get('owner', `project_id=${going}`), await get('owner', `project_id=${going}&mine=true`), await table(going)]) {
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('Content-Disposition'), null);
    assert.equal((await res.json() as { code: string }).code, 'NOT_FOUND');
  }
  const rows = await exported('owner', `project_id=${staying}&sort=number:asc:last`);
  assert.deepEqual(rows.map((row) => [row.Key, row['Parent key']]), [['STA-1', ''], ['STA-2', '']]);
});

test('My Tasks lists the same tasks as its file', async () => {
  const mine = await newProject('Shared work', 'SHA');
  const [first, second] = [await newTask(mine, 1, 'First'), await newTask(mine, 2, 'Second')];
  await newTask(mine, 3, 'Of nobody');
  await c.query(`UPDATE tasks SET assignee_id = $1 WHERE id = $2`, [owner, first]);
  await c.query(`UPDATE tasks SET assignee_id = $1 WHERE id = $2`, [member, second]);
  await c.query(`INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [second, owner]);
  const listed = await (await app.request('/api/tasks/my', { headers: { Authorization: `Bearer ${tokens.owner}` } })).json() as Array<{ project_prefix: string; number: number }>;
  const file = await exported('owner', 'mine=true');
  assert.deepEqual(listed.map((task) => `${task.project_prefix}-${task.number}`).sort(), file.filter((row) => !row['Parent key']).map((row) => row.Key).sort());
  assert.ok(listed.some((task) => task.project_prefix === 'SHA' && task.number === 2));
});

test('a paused install exports, and writes no entry', async () => {
  const before = (await audits(admin)).length;
  _setPausedStartForTest(true);
  try {
    assert.equal((await exported('admin', `project_id=${project}`)).length, 5);
  } finally {
    _setPausedStartForTest(false);
  }
  assert.equal((await audits(admin)).length, before);
});

test('where an open file cannot be deleted, it is deleted once it is closed', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'csv-export-test-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  // os.tmpdir() reads TEMP or TMP on Windows even when TMPDIR is set.
  const previous = ['TMPDIR', 'TEMP', 'TMP'].map(key => [key, process.env[key]] as const);
  try {
    for (const [key] of previous) process.env[key] = folder;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const res = await get('owner', `project_id=${project}`);
    try {
      assert.equal((await readdir(folder)).length, 1, 'still there while it is open');
      assert.equal((await rowsOf(res)).length, 7);
    } finally {
      if (!res.bodyUsed) await res.body?.cancel();
    }
    assert.deepEqual(await readdir(folder), [], 'gone after the download');
    await (await get('owner', `project_id=${project}`)).body!.cancel();
    assert.deepEqual(await readdir(folder), [], 'gone after a cancelled download');
    assert.equal((await get('owner', `project_id=${project}&status=cancelled`)).status, 422);
    assert.deepEqual(await readdir(folder), [], 'gone after a refusal');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(folder, { recursive: true, force: true });
  }
});

test('two exports are made at a time; a third waits without a connection and is then asked to come back', async () => {
  const query = `project_id=${project}`;
  await holdingLabels(async ({ waiting, letGo }) => {
    const running = [get('owner', query), get('admin', query)];
    await waiting(2);
    const third = get('member', query);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const pool = ordinaryPoolUsage();
    assert.deepEqual([pool.total - pool.idle, pool.waiting], [2, 0], 'only the two that run hold a connection');
    const res = await Promise.race([third, new Promise<null>((resolve) => { setTimeout(resolve, 10_000, null).unref(); })]);
    assert.ok(res, 'the third is answered while the two still run');
    assert.equal(res.status, 503);
    assert.match(res.headers.get('Retry-After') ?? '', /^[1-9]\d*$/);
    assert.deepEqual(await res.json(), { error: 'Other exports are running. Wait a moment, then try again.', code: 'EXPORT_BUSY' });
    const next = get('member', query);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await letGo();
    for (const one of [...running, next]) assert.ok((await rowsOf(await one)).length > 0, 'one that waits goes on when there is room');
  });
});

test('the file is one moment in time, over several pages', async () => {
  await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by)
    SELECT gen_random_uuid()::text, $1, $2, n, 'Before', 'todo', $3 FROM generate_series(1, 700) n`, [org, bigProject, owner]);
  const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  try {
    // The export waits here for the labels of its first page.
    await other.query('BEGIN');
    await other.query('LOCK TABLE task_labels IN ACCESS EXCLUSIVE MODE');
    const running = get('owner', `project_id=${bigProject}&sort=number:asc:last`);
    for (let i = 0; ; i += 1) {
      const waiting = await c.query(`SELECT 1 FROM pg_locks WHERE relation = 'task_labels'::regclass AND NOT granted`);
      if (waiting.rowCount) break;
      assert.ok(i < 200, 'the export reaches the labels');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await c.query(`UPDATE tasks SET title = 'After' WHERE project_id = $1`, [bigProject]);
    await c.query(`UPDATE tasks SET is_deleted = true WHERE project_id = $1 AND number > 600`, [bigProject]);
    await other.query('COMMIT');
    const rows = await rowsOf(await running);
    assert.deepEqual(keys(rows), Array.from({ length: 700 }, (_, i) => `BIG-${i + 1}`));
    assert.ok(rows.every((row) => row.Title === 'Before'));
  } finally {
    await other.end();
  }
});

test('an export that nobody waits for any more stops: no error, no entry', async (t) => {
  const errors = t.mock.method(console, 'error', () => undefined);
  const before = (await audits(owner)).length;
  // One page only: it stops before the entry. Several pages: it stops between them. In the queue: it leaves.
  for (const query of [`project_id=${project}`, `project_id=${bigProject}`]) {
    await holdingLabels(async ({ waiting, letGo }) => {
      const closed = new AbortController();
      const running = get('owner', query, closed.signal);
      await waiting(1);
      closed.abort();
      await letGo();
      assert.notEqual((await running).status, 200);
    });
  }
  await holdingLabels(async ({ waiting, letGo }) => {
    const running = [get('admin', `project_id=${project}`), get('member', `project_id=${project}`)];
    await waiting(2);
    const closed = new AbortController();
    const queued = get('owner', `project_id=${project}`, closed.signal);
    await new Promise((resolve) => setTimeout(resolve, 200));
    closed.abort();
    const began = Date.now();
    assert.notEqual((await queued).status, 200);
    assert.ok(Date.now() - began < 1_000, 'at once');
    await letGo();
    for (const one of running) await (await one).text();
  });
  assert.deepEqual(errors.mock.calls.map((call) => call.arguments), []);
  assert.equal((await audits(owner)).length, before);
  assert.equal((await exported('owner', `project_id=${project}`)).length, 7, 'the next one runs');
});

test('10,000 rows are exported whole; one more is refused with advice', async (t) => {
  await c.query(`DELETE FROM tasks WHERE project_id = $1`, [bigProject]);
  await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, description, status, created_by)
    SELECT gen_random_uuid()::text, $1, $2, n, 'Task ' || n, '<p>' || repeat('words ', 10) || '</p>', 'todo', $3 FROM generate_series(1, 9999) n`, [org, bigProject, owner]);
  const child = (number: number) => c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, parent_task_id)
    SELECT gen_random_uuid()::text, $1, $2, $3, 'Sub', 'done', $4, id FROM tasks WHERE project_id = $2 AND number = 1`, [org, bigProject, number, owner]);
  await child(10000);
  // More than the spreadsheet parser reads, and these descriptions hold no line break.
  const query = pg.Client.prototype.query as (...args: any[]) => any;
  let most = 0;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    most = Math.max(most, (Array.isArray(args[1]) ? args[1] : args[0]?.values ?? []).length);
    return query.apply(this, args);
  });
  const lines = (await (await get('owner', `project_id=${bigProject}&status=todo`)).text()).trimEnd().split('\r\n').slice(1);
  t.mock.restoreAll();
  assert.ok(most > 0 && most < 1_000, `a query has ${most} parameters at most`);
  assert.equal(lines.length, 10_000);
  assert.equal(new Set(lines.map((line) => line.split(',')[0])).size, 10_000);
  await child(10001);
  // Only the subtasks take it over the limit.
  const res = await get('owner', `project_id=${bigProject}&status=todo`);
  assert.equal(res.status, 422);
  const body = await res.json() as { error: string; code: string };
  assert.equal(body.code, 'EXPORT_TOO_LARGE');
  assert.match(body.error, /10,000.*filter/i);
});

test('a task export re-checks row access at the end and passes when access does not narrow', async () => {
  // Clear any handles left open if an earlier test aborted before draining its stream.
  for (const person of [owner, admin, member, guest]) exporting.delete(person);
  const extraRoom = randomUUID();
  const unrelatedRoom = randomUUID();
  await c.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $3, 'csv extra room', 'private', $4), ($2, $3, 'csv unrelated room', 'private', $4)`,
    [extraRoom, unrelatedRoom, org, owner],
  );
  await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [unrelatedRoom, member]);

  /** Runs `meanwhile` on `c` while the export snapshot is reading `task_labels`. */
  const runWhileReading = async (meanwhile: () => Promise<unknown>, run: () => Promise<Response>) => {
    const orig = pg.Client.prototype.query as any;
    let did = false;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
      const answered = orig.apply(this, args);
      if (this === c || did || !text.includes('"task_labels"')) return answered;
      did = true;
      return answered.then(async (rows: unknown) => {
        await meanwhile();
        return rows;
      });
    } as any;
    try {
      const res = await run();
      assert.equal(did, true, 'change ran while rows were being read');
      return res;
    } finally {
      pg.Client.prototype.query = orig;
    }
  };

  try {
    // 1. Member made a guest while reading a project (still assigned to one task, so project stays open, other rows drop): 409.
    const memberAudits0 = (await audits(member)).length;
    const becameGuest = await runWhileReading(
      () => c.query(`UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2`, [org, member]),
      () => get('member', `project_id=${project}`),
    );
    assert.equal(becameGuest.status, 409, await becameGuest.clone().text());
    assert.equal((await becameGuest.json() as { code: string }).code, 'CONFLICT');
    assert.equal((await audits(member)).length, memberAudits0, 'refused export writes no audit entry');
    await c.query(`UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [org, member]);

    // 2. Lead of the asked project is taken away while reading restricted tasks: 409.
    await c.query(`UPDATE projects SET lead_id = $1 WHERE id = $2`, [member, project]);
    const leadLost = await runWhileReading(
      () => c.query(`UPDATE projects SET lead_id = NULL WHERE id = $1`, [project]),
      () => get('member', `project_id=${project}`),
    );
    assert.equal(leadLost.status, 409, await leadLost.clone().text());
    assert.equal((await leadLost.json() as { code: string }).code, 'CONFLICT');
    assert.equal((await audits(member)).length, memberAudits0);

    // 3. Guest's room is unlinked from the project while reading: refused as a fresh request (404), no audit entry.
    const guestAudits0 = (await audits(guest)).length;
    const unlinked = await runWhileReading(
      () => c.query(`DELETE FROM project_spaces WHERE project_id = $1 AND space_id = $2`, [project, room]),
      () => get('guest', `project_id=${project}`),
    );
    assert.equal(unlinked.status, 404, await unlinked.clone().text());
    assert.equal((await unlinked.json() as { code: string }).code, 'NOT_FOUND');
    assert.equal((await audits(guest)).length, guestAudits0);
    await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, room]);

    // 4. Guest is taken out of the room while reading: refused as a fresh request (404), no audit entry.
    const removedFromRoom = await runWhileReading(
      () => c.query(`DELETE FROM space_members WHERE space_id = $1 AND user_id = $2`, [room, guest]),
      () => get('guest', `project_id=${project}`),
    );
    assert.equal(removedFromRoom.status, 404, await removedFromRoom.clone().text());
    assert.equal((await removedFromRoom.json() as { code: string }).code, 'NOT_FOUND');
    assert.equal((await audits(guest)).length, guestAudits0);
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, guest]);

    // 5. One task becomes restricted while the file is read: 409, no audit entry.
    const restrictedMid = await runWhileReading(
      () => c.query(`UPDATE tasks SET metadata = '{"visibility":"restricted","visible_user_ids":[]}'::jsonb WHERE id = $1`, [id.formula]),
      () => get('member', `project_id=${project}`),
    );
    assert.equal(restrictedMid.status, 409, await restrictedMid.clone().text());
    assert.equal((await restrictedMid.json() as { code: string }).code, 'CONFLICT');
    assert.equal((await audits(member)).length, memberAudits0);
    await c.query(`UPDATE tasks SET metadata = '{}'::jsonb WHERE id = $1`, [id.formula]);

    // 6. Person is taken off a restricted task while the file is read: 409, no audit entry.
    await c.query(`UPDATE tasks SET assignee_id = $1 WHERE id = $2`, [member, id.secret]);
    const unassignedMid = await runWhileReading(
      () => c.query(`UPDATE tasks SET assignee_id = NULL WHERE id = $1`, [id.secret]),
      () => get('member', `project_id=${project}`),
    );
    assert.equal(unassignedMid.status, 409, await unassignedMid.clone().text());
    assert.equal((await unassignedMid.json() as { code: string }).code, 'CONFLICT');
    assert.equal((await audits(member)).length, memberAudits0);

    // 7. Administrator made a member while another person's list is read: refused with 403, no audit entry.
    const adminAudits0 = (await audits(admin)).length;
    const demotedAdmin = await runWhileReading(
      () => c.query(`UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [org, admin]),
      () => get('admin', `mine=true&person=${member}`),
    );
    assert.equal(demotedAdmin.status, 403, await demotedAdmin.clone().text());
    assert.equal((await demotedAdmin.json() as { code: string }).code, 'FORBIDDEN');
    assert.equal((await audits(admin)).length, adminAudits0);
    await c.query(`UPDATE org_members SET role = 'admin' WHERE org_id = $1 AND user_id = $2`, [org, admin]);

    // 8. Passes: owner made an admin while reading.
    const ownerAudits0 = (await audits(owner)).length;
    const ownerToAdmin = await runWhileReading(
      () => c.query(`UPDATE org_members SET role = 'admin' WHERE org_id = $1 AND user_id = $2`, [org, owner]),
      () => get('owner', `project_id=${project}`),
    );
    assert.ok((await rowsOf(ownerToAdmin)).length > 0);
    assert.equal((await audits(owner)).length, ownerAudits0 + 1);
    await c.query(`UPDATE org_members SET role = 'owner' WHERE org_id = $1 AND user_id = $2`, [org, owner]);

    // 9. Passes: member leaves a room that has nothing to do with the exported tasks.
    const leftUnrelated = await runWhileReading(
      () => c.query(`DELETE FROM space_members WHERE space_id = $1 AND user_id = $2`, [unrelatedRoom, member]),
      () => get('member', `project_id=${project}`),
    );
    assert.ok((await rowsOf(leftUnrelated)).length > 0);
    assert.equal((await audits(member)).length, memberAudits0 + 1);

    // 10. Passes: guest gains a new room while reading.
    const gainedRoom = await runWhileReading(
      () => c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [extraRoom, guest]),
      () => get('guest', `project_id=${project}`),
    );
    assert.ok((await rowsOf(gainedRoom)).length > 0);
    assert.equal((await audits(guest)).length, guestAudits0 + 1);

    // 11. Passes: project renamed while reading.
    const renamed = await runWhileReading(
      () => c.query(`UPDATE projects SET name = 'Café: Launch / Renamed' WHERE id = $1`, [project]),
      () => get('member', `project_id=${project}`),
    );
    assert.ok((await rowsOf(renamed)).length > 0);
    assert.equal((await audits(member)).length, memberAudits0 + 2);
  } finally {
    await c.query(`UPDATE org_members SET role = 'owner' WHERE org_id = $1 AND user_id = $2`, [org, owner]);
    await c.query(`UPDATE org_members SET role = 'admin' WHERE org_id = $1 AND user_id = $2`, [org, admin]);
    await c.query(`UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [org, member]);
    await c.query(`UPDATE projects SET lead_id = NULL, name = 'Café: Launch / 2' WHERE id = $1`, [project]);
    await c.query(`UPDATE tasks SET metadata = '{}'::jsonb WHERE id = $1`, [id.formula]);
    await c.query(`UPDATE tasks SET assignee_id = NULL WHERE id = $1`, [id.secret]);
    await c.query(`DELETE FROM space_members WHERE space_id IN ($1, $2)`, [extraRoom, unrelatedRoom]);
    await c.query(`DELETE FROM spaces WHERE id IN ($1, $2)`, [extraRoom, unrelatedRoom]);
    await c.query(
      `INSERT INTO project_spaces (id, project_id, space_id)
       SELECT gen_random_uuid()::text, $1, $2
       WHERE NOT EXISTS (SELECT 1 FROM project_spaces WHERE project_id = $1 AND space_id = $2)`,
      [project, room],
    );
    await c.query(
      `INSERT INTO space_members (id, space_id, user_id)
       SELECT gen_random_uuid()::text, $1, $2
       WHERE NOT EXISTS (SELECT 1 FROM space_members WHERE space_id = $1 AND user_id = $2)`,
      [room, guest],
    );
  }
});

test('the final export check agrees with the task table for every reader and task', async () => {
  const reader = drizzle(c);
  const guests = { noRoom: randomUUID(), named: randomUUID(), lead: randomUUID() };
  await c.query('BEGIN');
  try {
    for (const [name, userId] of Object.entries(guests)) {
      await c.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $3)', [userId, userId + '@example.test', name]);
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active)
        VALUES (gen_random_uuid()::text, $1, $2, 'guest', true)`, [org, userId]);
    }
    await c.query(`UPDATE tasks SET metadata = $2 WHERE id = $1`,
      [id.secret, { visibility: 'restricted', visible_user_ids: [guests.named] }]);
    await c.query('INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)',
      [id.secretChild, guests.named]);
    await c.query('UPDATE projects SET lead_id = $1 WHERE id = $2', [guests.lead, closedProject]);
    await c.query(`UPDATE tasks SET metadata = '{"visibility":"restricted"}' WHERE id = $1`, [id.closed]);

    // The room's project has no lead. The other has a guest lead but no room.
    const viewers = { ...PEOPLE, ...guests, agent, outsider };
    for (const archived of [false, true]) {
      await c.query('UPDATE spaces SET is_archived = $2 WHERE id = $1', [room, archived]);
      for (const [name, userId] of Object.entries(viewers)) {
        const viewer = { id: userId, org_id: userId === outsider ? otherOrg : org };
        const visible = await reader.select({ id: tasks.id }).from(tasks)
          .innerJoin(projects, eq(tasks.project_id, projects.id))
          .where(and(...taskVisibilityConditions(viewer), inArray(tasks.id, Object.values(id))));
        const expected = new Set(visible.map(row => row.id));
        assert.equal(await countStillReadableTasks(reader, viewer, Object.values(id)), expected.size,
          `${name} reading the whole batch, archived room = ${archived}`);
        for (const [key, taskId] of Object.entries(id)) {
          assert.equal(await countStillReadableTasks(reader, viewer, [taskId]), Number(expected.has(taskId)),
            `${name} reading ${key}, archived room = ${archived}`);
        }
      }
    }
  } finally {
    await c.query('ROLLBACK');
  }
});

test('a guest export checks room membership once for many tasks in one project', async () => {
  const statements: Array<{ text: string; values: unknown[] }> = [];
  const reader = drizzle(c, { logger: { logQuery(text, values) { statements.push({ text, values }); } } });
  await c.query('BEGIN');
  try {
    const { rows } = await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by)
      SELECT gen_random_uuid()::text, $1, $2, 20000 + n, 'Task ' || n, $3
      FROM generate_series(1, 500) n RETURNING id`, [org, project, owner]);
    const sent = [...rows.map(row => row.id), id.closedForGuest, id.closed, id.secret, id.foreign];
    assert.equal(await countStillReadableTasks(reader, { id: guest, org_id: org }, sent), 501);
    assert.equal(statements.length, 1);
    const [{ text, values }] = statements;
    const { rows: explain } = await c.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, values);
    type Node = { 'Relation Name'?: string; 'Actual Loops': number; Plans?: Node[] };
    const roomScans = (node: Node): number => node['Relation Name'] === 'project_spaces'
      ? node['Actual Loops'] : (node.Plans ?? []).reduce((sum, child) => sum + roomScans(child), 0);
    const scans = roomScans(explain[0]['QUERY PLAN'][0].Plan);
    assert.ok(scans > 0 && scans < 50, `project room scans for 500 tasks: ${scans}`);
  } finally {
    await c.query('ROLLBACK');
  }
});

test('re-checking 5,000 exported tasks costs at most a quarter of reading them', async (t) => {
  const benchProject = await newProject('Bench 5k', 'BNK');
  try {
    await c.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by)
       SELECT gen_random_uuid()::text, $1, $2, n, 'Row ' || n, 'todo', $3 FROM generate_series(1, 5000) n`,
      [org, benchProject, owner],
    );
    // As in a workspace that has been running for a while: the plan is made from real numbers.
    await c.query('ANALYZE tasks, projects, org_members');
    const readQueries: Array<{ text: string; values: unknown[] }> = [];
    let recheckQuery: { text: string; values: unknown[] } | null = null;
    const orig = pg.Client.prototype.query as any;
    let inTx = false;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      if (this !== c) {
        const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
        const values = Array.isArray(args[1]) ? args[1] : args[0]?.values ?? [];
        const low = text.trim().toLowerCase();
        if (low.startsWith('begin')) inTx = true;
        else if (low.startsWith('commit') || low.startsWith('rollback')) inTx = false;
        else if (inTx && low.startsWith('select')) readQueries.push({ text, values });
        else if (!inTx && low.includes('count(*)::int') && low.includes('any(')) recheckQuery = { text, values };
      }
      return orig.apply(this, args);
    } as any;
    try {
      const res = await get('member', `project_id=${benchProject}`);
      assert.equal(res.status, 200);
      await res.text();
    } finally {
      pg.Client.prototype.query = orig;
    }

    assert.ok(readQueries.length > 0, 'captured reading queries');
    assert.ok(recheckQuery !== null, 'captured end re-check query');
    const recheck = recheckQuery as { text: string; values: unknown[] };
    assert.ok(recheck.values.some((v) => Array.isArray(v) && v.length === 5000), 're-check passes all 5,000 ids as one array parameter');

    const explainOne = async (stmt: { text: string; values: unknown[] }) => {
      const res = await c.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.text}`, stmt.values);
      const doc = res.rows[0]['QUERY PLAN'][0];
      return { cost: Number(doc.Plan['Total Cost']), ms: Number(doc['Execution Time']) };
    };
    let readCost = 0;
    let readMs = 0;
    for (const stmt of readQueries) {
      const stat = await explainOne(stmt);
      readCost += stat.cost;
      readMs += stat.ms;
    }
    const check = await explainOne(recheck);
    t.diagnostic(
      `tasks 5000: readCost=${readCost.toFixed(1)} checkCost=${check.cost.toFixed(1)} ratio=${(check.cost / readCost).toFixed(4)} | readMs=${readMs.toFixed(2)} checkMs=${check.ms.toFixed(2)} ratio=${(check.ms / readMs).toFixed(4)}`,
    );
    assert.ok(check.cost <= readCost / 4, `recheck cost ${check.cost.toFixed(1)} > 1/4 of read cost ${readCost.toFixed(1)}`);
  } finally {
    await c.query(`DELETE FROM tasks WHERE project_id = $1`, [benchProject]);
    await c.query(`DELETE FROM projects WHERE id = $1`, [benchProject]);
  }
});

test('a task export refuses when a written parent key becomes restricted or the person is deactivated mid-read', async () => {
  for (const person of [owner, admin, member, guest]) exporting.delete(person);
  const runWhileReading = async (meanwhile: () => Promise<unknown>, run: () => Promise<Response>) => {
    const orig = pg.Client.prototype.query as any;
    let did = false;
    pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
      const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
      const answered = orig.apply(this, args);
      if (this === c || did || !text.includes('"task_labels"')) return answered;
      did = true;
      return answered.then(async (rows: unknown) => {
        await meanwhile();
        return rows;
      });
    } as any;
    try {
      const res = await run();
      assert.equal(did, true, 'change ran while rows were being read');
      return res;
    } finally {
      pg.Client.prototype.query = orig;
    }
  };

  try {
    const auditsBefore = (await audits(member)).length;

    // 1. Parent outside the export (CAF-2, status=done) whose key was written on its child (CAF-4, status=todo) becomes restricted: 409, no audit entry.
    const baselineRows = await exported('member', `project_id=${project}&status=todo`);
    const childRow = baselineRows.find((row) => row.Key === 'CAF-4');
    assert.equal(childRow?.['Parent key'], 'CAF-2');
    assert.equal(baselineRows.some((row) => row.Key === 'CAF-2'), false);
    const auditsAfterBaseline = (await audits(member)).length;
    assert.equal(auditsAfterBaseline, auditsBefore + 1);

    const parentRestricted = await runWhileReading(
      () => c.query(`UPDATE tasks SET metadata = '{"visibility":"restricted","visible_user_ids":[]}'::jsonb WHERE id = $1`, [id.child]),
      () => get('member', `project_id=${project}&status=todo`),
    );
    assert.equal(parentRestricted.status, 409, await parentRestricted.clone().text());
    assert.equal((await parentRestricted.json() as { code: string }).code, 'CONFLICT');
    assert.equal((await audits(member)).length, auditsAfterBaseline);
    await c.query(`UPDATE tasks SET metadata = '{}'::jsonb WHERE id = $1`, [id.child]);

    // 2. Person is deactivated while the file is read: 403, no audit entry.
    const deactivated = await runWhileReading(
      () => c.query(`UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2`, [org, member]),
      () => get('member', `project_id=${project}`),
    );
    assert.equal(deactivated.status, 403, await deactivated.clone().text());
    assert.equal((await deactivated.json() as { code: string }).code, 'ORG_MEMBERSHIP_INACTIVE');
    assert.equal((await audits(member)).length, auditsAfterBaseline);
  } finally {
    await c.query(`UPDATE tasks SET metadata = '{}'::jsonb WHERE id = $1`, [id.child]);
    await c.query(`UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2`, [org, member]);
  }
});
