// GET /api/tasks/table/export: the tasks that match the table's filters, with
// their subtasks, as a CSV file. Each person gets exactly the tasks they may
// see (lib/task-visibility.ts), signed in through the real middleware.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { parseCsvMatrix } from '@deft/sheet-schema';
import { taskRoutes } from '../src/routes/tasks.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { ordinaryPoolUsage } from '../src/lib/db.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';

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

test('10,000 rows are exported whole; one more is refused with advice', async () => {
  await c.query(`DELETE FROM tasks WHERE project_id = $1`, [bigProject]);
  await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, description, status, created_by)
    SELECT gen_random_uuid()::text, $1, $2, n, 'Task ' || n, '<p>' || repeat('words ', 10) || '</p>', 'todo', $3 FROM generate_series(1, 9999) n`, [org, bigProject, owner]);
  const child = (number: number) => c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, parent_task_id)
    SELECT gen_random_uuid()::text, $1, $2, $3, 'Sub', 'done', $4, id FROM tasks WHERE project_id = $2 AND number = 1`, [org, bigProject, number, owner]);
  await child(10000);
  // More than the spreadsheet parser reads, and these descriptions hold no line break.
  const lines = (await (await get('owner', `project_id=${bigProject}&status=todo`)).text()).trimEnd().split('\r\n').slice(1);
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
