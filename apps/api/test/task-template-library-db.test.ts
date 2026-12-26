// A workspace's own task templates: made from a project's tasks, changed,
// duplicated, deleted and applied. Who may do each is asked of the real app
// with real sessions: owner, admin, member, guest, a removed person, an
// agent's key, an agent's user and another workspace.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { app } from '../src/index.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { getTeamProfile } from '../src/lib/mcp-tools/team-context.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID(), otherOrg = randomUUID();
const owner = randomUUID(), admin = randomUUID(), author = randomUUID(), member = randomUUID();
const guest = randomUUID(), removed = randomUUID(), outsider = randomUUID(), agent = randomUUID();
const people: Array<[string, string, string, string, 'human' | 'agent']> = [
  [owner, org, 'Olive Owner', 'owner', 'human'], [admin, org, 'Ada Admin', 'admin', 'human'],
  [author, org, 'Art Author', 'member', 'human'], [member, org, 'Mo Member', 'member', 'human'],
  [guest, org, 'Gus Guest', 'guest', 'human'], [removed, org, 'Rae Removed', 'member', 'human'],
  [agent, org, 'Aggie Agent', 'member', 'agent'], [outsider, otherOrg, 'Otto Outsider', 'owner', 'human'],
];
const room = randomUUID();
const source = randomUUID(), target = randomUUID(), gone = randomUUID(), guestProject = randomUUID(), foreignProject = randomUUID();
const T = { brief: randomUUID(), outline: randomUUID(), finished: randomUUID(), plain: randomUUID(), hidden: randomUUID(), foreign: randomUUID(), other: randomUUID() };
const labelId = randomUUID();
const oldShape = randomUUID();
const SECRET = `zqhidden${run}`;
const sessions = new Map<string, string>();

before(async () => {
  await c.connect();
  for (const [id, slug] of [[org, 'a'], [otherOrg, 'b']]) await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Fernway', $2)`, [id, `ttl-${slug}-${run}`]);
  for (const [id, where, name, role, kind] of people) {
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, $4, $5, 'hash')`, [id, `${id}@test.local`, name, kind, kind === 'agent']);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [where, id, role]);
    if (kind === 'human') sessions.set(id, (await createWebSession({ id, org_id: where, email: `${id}@test.local` })).accessToken);
  }
  await c.query(`UPDATE org_members SET is_active = false WHERE user_id = $1`, [removed]);
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'ttl room', 'private', $3)`, [room, org, owner]);
  for (const user of [guest, member]) await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, user]);
  for (const [id, where, name, prefix, deleted] of [
    [source, org, 'Source', 'SRC', false], [target, org, 'Target', 'TGT', false], [gone, org, 'Gone', 'GON', true],
    [guestProject, org, 'Shared with guest', 'GST', false], [foreignProject, otherOrg, 'Foreign', 'FOR', false],
  ] as const) await c.query(`INSERT INTO projects (id, org_id, name, prefix, is_deleted, task_counter) VALUES ($1, $2, $3, $4, $5, 0)`, [id, where, name, prefix, deleted]);
  await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [guestProject, room]);

  const task = (id: string, number: number, fields: Record<string, unknown>) => {
    const row = { id, org_id: org, project_id: source, number, created_by: author, sort_order: number, ...fields };
    const keys = Object.keys(row);
    return c.query(`INSERT INTO tasks (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
  };
  await task(T.brief, 1, {
    title: 'Write the brief', status: 'todo', priority: 'p1', estimation: '3h', assignee_id: member,
    start_date: '2026-03-02T00:00:00Z', due_date: '2026-03-05T00:00:00Z',
    description: `<p>Ask <span data-deft-ref-kind="person" data-deft-ref-id="${member}">@Person</span> and read <span data-deft-ref-kind="document" data-deft-ref-id="doc-${run}">@Document</span>.</p>`
      + `<p>See <a href="https://example.com/secret-link">the notes</a></p><ul><li><p>One</p></li><li><p>Two</p></li></ul><img src="/api/files/pic-${run}">`,
  });
  await task(T.outline, 2, { title: 'Outline', parent_task_id: T.brief, status: 'in_progress', priority: 'p3', due_date: '2026-03-04T00:00:00Z' });
  await task(T.finished, 3, { title: 'Kick-off held', status: 'done' });
  await task(T.plain, 4, { title: 'Publish', status: 'backlog', description: 'Line one\nLine <two>' });
  await task(T.hidden, 5, { title: SECRET, status: 'todo', created_by: owner, metadata: JSON.stringify({ visibility: 'restricted', visible_user_ids: [owner] }) });
  await task(T.other, 1, { title: 'In another project', project_id: target });
  await task(T.foreign, 1, { title: 'Foreign task', org_id: otherOrg, project_id: foreignProject, created_by: outsider });
  await c.query(`UPDATE projects SET task_counter = 1 WHERE id = $1`, [target]);
  await c.query(`INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, 'Launch', '#ff0000')`, [labelId, org]);
  await c.query(`INSERT INTO task_labels (task_id, label_id) VALUES ($1, $2)`, [T.brief, labelId]);
  await c.query(`INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES (gen_random_uuid()::text, $1, $2, $3, 'a private remark')`, [org, T.brief, member]);
  // As the picker's templates were stored before: no subtasks, no estimate, labels never applied.
  await c.query(`INSERT INTO task_templates (id, org_id, name, slug, source, tasks) VALUES ($1, $2, 'Old shape', $3, 'org', $4)`,
    [oldShape, org, `old-${run}`, JSON.stringify([{ title: 'Old one', due_offset_days: 2, labels: ['launch', `New ${run}`], description: 'Plain words' }, { title: 'Old two', status: 'nonsense' }])]);
});

after(async () => {
  const both = [[org, otherOrg]];
  for (const statement of [
    `DELETE FROM job_queue WHERE org_id = ANY($1)`, `DELETE FROM native_create_requests WHERE org_id = ANY($1)`, `DELETE FROM audit_log WHERE org_id = ANY($1)`,
    `DELETE FROM task_templates WHERE org_id = ANY($1)`, `DELETE FROM team_resources WHERE org_id = ANY($1)`, `DELETE FROM teams WHERE org_id = ANY($1)`,
    `DELETE FROM notifications WHERE org_id = ANY($1)`,
    `DELETE FROM task_activity WHERE org_id = ANY($1)`, `DELETE FROM task_comments WHERE org_id = ANY($1)`,
    `DELETE FROM task_labels WHERE label_id IN (SELECT id FROM labels WHERE org_id = ANY($1))`, `DELETE FROM labels WHERE org_id = ANY($1)`,
    `UPDATE tasks SET parent_task_id = NULL WHERE org_id = ANY($1)`, `DELETE FROM tasks WHERE org_id = ANY($1)`,
    `DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = ANY($1))`, `DELETE FROM projects WHERE org_id = ANY($1)`,
    `DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1))`, `DELETE FROM spaces WHERE org_id = ANY($1)`,
    `DELETE FROM web_sessions WHERE org_id = ANY($1)`, `DELETE FROM org_members WHERE org_id = ANY($1)`,
  ]) await c.query(statement, both);
  await c.query(`DELETE FROM users WHERE id = ANY($1)`, [people.map(([id]) => id)]);
  await c.query(`DELETE FROM orgs WHERE id = ANY($1)`, both);
  await c.end();
});

async function call(who: string, method: string, path: string, body?: unknown, key?: string) {
  const res = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${sessions.get(who) ?? who}`, 'content-type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as any };
}
const BASE = '/api/task-templates';
const ALL = [T.brief, T.outline, T.finished, T.plain];
const make = async (who = author, extra: object = {}, key?: string) => {
  const made = await call(who, 'POST', BASE, { name: 'Launch plan', project_id: source, task_ids: ALL, ...extra }, key);
  assert.equal(made.status, 201, made.text);
  return made.body.template;
};
const count = async (query: string, values: unknown[]) => (await c.query(`SELECT count(*)::int AS n FROM ${query}`, values)).rows[0].n as number;
const tasksIn = async (project: string) => (await c.query(
  `SELECT t.*, (SELECT array_agg(l.name ORDER BY l.name) FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = t.id) AS labels
   FROM tasks t WHERE t.project_id = $1 AND t.is_deleted = false ORDER BY number`, [project])).rows;
const newProject = async () => {
  const id = randomUUID();
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $2, 'Fresh', $3, 0)`, [id, org, `P${id.slice(0, 5)}`.toUpperCase()]);
  return id;
};
const day = (value: Date | null) => value && value.toISOString().slice(0, 10);

test('the tasks to choose from are the ones the person can see', async () => {
  const mine = await call(author, 'GET', `${BASE}/projects/${source}/tasks`);
  assert.equal(mine.status, 200, mine.text);
  assert.deepEqual(mine.body.tasks.map((task: any) => task.id), ALL);
  assert.equal(mine.body.tasks[1].parent_task_id, T.brief);
  assert.equal(mine.body.project.prefix, 'SRC');
  assert.ok(!mine.text.includes(SECRET));
  assert.ok((await call(owner, 'GET', `${BASE}/projects/${source}/tasks`)).text.includes(SECRET));
  for (const project of [gone, foreignProject, 'nothing']) assert.equal((await call(owner, 'GET', `${BASE}/projects/${project}/tasks`)).status, 404, project);
});

test('the preview is what is stored: text, status, priority, labels, estimate, subtasks and days, and nothing else', async () => {
  const preview = await call(author, 'POST', `${BASE}/preview`, { project_id: source, task_ids: ALL });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.body.start_date, '2026-03-02', 'the earliest start or due date');
  assert.equal(preview.body.restricted_count, 0);
  assert.deepEqual(preview.body.tasks, [
    {
      title: 'Write the brief', status: 'todo', priority: 'p1', labels: ['Launch'], estimation: '3h', due_offset_days: 3,
      description: '<p>Ask Mo Member and read document.</p><p>See the notes<br>- One<br>- Two</p>',
      subtasks: [{ title: 'Outline', status: 'in_progress', priority: 'p3', due_offset_days: 2 }],
    },
    { title: 'Kick-off held', status: 'done', priority: 'p2' },
    { title: 'Publish', status: 'backlog', priority: 'p2', description: '<p>Line one<br>Line &lt;two&gt;</p>' },
  ]);
  const template = await make(author, { description: '  For launches ', fingerprint: preview.body.fingerprint });
  assert.deepEqual(template.tasks, preview.body.tasks);
  assert.equal(template.description, 'For launches');
  assert.equal(template.created_by, author);
  assert.equal(template.org_id, org);
  for (const kept of [member, 'example.com', `pic-${run}`, `doc-${run}`, 'private remark']) assert.ok(!JSON.stringify(template.tasks).includes(kept), kept);
  const [entry] = (await c.query(`SELECT * FROM audit_log WHERE entity_id = $1`, [template.id])).rows;
  assert.equal(entry.action, 'task_template_created');
  assert.equal(entry.actor_id, author);
  assert.deepEqual(entry.after_state, { name: 'Launch plan', description: 'For launches', task_count: 4 });
});

test('the start can be changed, and a subtask chosen without its parent stands on its own', async () => {
  const moved = await call(author, 'POST', `${BASE}/preview`, { project_id: source, task_ids: [T.brief, T.outline], start_date: '2026-03-05' });
  assert.deepEqual([moved.body.tasks[0].due_offset_days, moved.body.tasks[0].subtasks[0].due_offset_days], [0, -1]);
  const alone = await call(author, 'POST', `${BASE}/preview`, { project_id: source, task_ids: [T.outline] });
  assert.deepEqual(alone.body.tasks, [{ title: 'Outline', status: 'in_progress', priority: 'p3', due_offset_days: 0 }]);
  const undated = await call(author, 'POST', `${BASE}/preview`, { project_id: source, task_ids: [T.plain] });
  assert.equal(undated.body.start_date, null);
});

test('without a due date there is no start day, even when a task has a start date', async () => {
  await c.query(`UPDATE tasks SET start_date = '2026-03-10' WHERE id = $1`, [T.plain]);
  try {
    const preview = await call(author, 'POST', `${BASE}/preview`, { project_id: source, task_ids: [T.plain] });
    assert.equal(preview.body.start_date, null);
    const both = await call(author, 'POST', `${BASE}/preview`, { project_id: source, task_ids: [T.plain, T.outline] });
    assert.equal(both.body.start_date, '2026-03-04', 'with one, the earliest start or due date');
  } finally { await c.query(`UPDATE tasks SET start_date = NULL WHERE id = $1`, [T.plain]); }
});

test('a due date more than 3,650 days from the start is refused at the preview, with what to change', async () => {
  const body = { project_id: source, task_ids: [T.brief, T.outline] };
  for (const [start, status] of [['2016-03-07', 200], ['2016-03-06', 400], ['2036-03-02', 400]] as const) {
    const answer = await call(author, 'POST', `${BASE}/preview`, { ...body, start_date: start });
    assert.equal(answer.status, status, `${start} ${answer.text}`);
    if (status === 200) continue;
    assert.equal(answer.body.code, 'DATES_TOO_FAR');
    assert.match(answer.body.error, /3,650 days.*Choose a start day closer/);
    assert.equal((await call(author, 'POST', BASE, { ...body, name: 'Far', start_date: start })).status, 400);
  }
  await c.query(`UPDATE tasks SET start_date = '2010-01-04' WHERE id = $1`, [T.brief]);
  try {
    const apart = await call(author, 'POST', `${BASE}/preview`, body);
    assert.equal(apart.status, 400, apart.text);
    assert.match(apart.body.error, /3,650 days.*Jan 4, 2010.*Mar 5, 2026.*Leave out/);
  } finally { await c.query(`UPDATE tasks SET start_date = '2026-03-02' WHERE id = $1`, [T.brief]); }
});

test('a task the person cannot see, from another project or another workspace is refused and nothing is stored', async () => {
  const before = await count('task_templates WHERE org_id = $1', [org]);
  for (const id of [T.hidden, T.other, T.foreign, 'nothing']) {
    for (const path of [`${BASE}/preview`, BASE]) {
      const refused = await call(author, 'POST', path, { ...(path === BASE ? { name: 'No' } : {}), project_id: source, task_ids: [T.brief, id] });
      assert.equal(refused.status, 409, `${id} ${path}`);
      assert.equal(refused.body.code, 'TASKS_CHANGED');
      assert.ok(!refused.text.includes(SECRET));
    }
  }
  assert.equal(await count('task_templates WHERE org_id = $1', [org]), before);
  // Someone named on a restricted task may store it, and is told it is one.
  assert.equal((await call(owner, 'POST', `${BASE}/preview`, { project_id: source, task_ids: [T.hidden, T.brief] })).body.restricted_count, 1);
});

test('bad input is refused with a code', async () => {
  for (const body of [
    {}, { name: ' ', project_id: source, task_ids: ALL }, { name: 'x', project_id: source, task_ids: [] },
    { name: 'x', project_id: source, task_ids: Array.from({ length: 201 }, () => T.brief) },
    { name: 'x', project_id: source, task_ids: ALL, start_date: '2026-02-30' },
    { name: 'x', project_id: source, task_ids: ALL, org_id: otherOrg },
  ]) {
    const refused = await call(author, 'POST', BASE, body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(refused.body.code, 'VALIDATION_ERROR');
  }
});

test('tasks that changed after the preview are not stored unseen', async () => {
  const preview = await call(author, 'POST', `${BASE}/preview`, { project_id: source, task_ids: [T.plain] });
  await c.query(`UPDATE tasks SET description = 'Something new' WHERE id = $1`, [T.plain]);
  try {
    const refused = await call(author, 'POST', BASE, { name: 'Late', project_id: source, task_ids: [T.plain], fingerprint: preview.body.fingerprint });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'TASKS_CHANGED');
  } finally { await c.query(`UPDATE tasks SET description = $2 WHERE id = $1`, [T.plain, 'Line one\nLine <two>']); }
});

test('saving or duplicating twice with one key makes one template', async () => {
  const key = randomUUID();
  const [first, second] = await Promise.all([make(author, { name: 'Once' }, key), make(author, { name: 'Once' }, key)]);
  assert.equal(first.id, second.id);
  assert.equal(await count(`task_templates WHERE org_id = $1 AND name = 'Once'`, [org]), 1);
  const copyKey = randomUUID();
  const copies = await Promise.all([1, 2].map(() => call(author, 'POST', `${BASE}/${first.id}/duplicate`, undefined, copyKey)));
  assert.deepEqual(copies.map((copy) => copy.status), [201, 201]);
  assert.equal(copies[0]!.body.template.id, copies[1]!.body.template.id);
  assert.equal(copies[0]!.body.template.name, 'Once (copy)');
});

test('who: members, admins and owners make templates; a guest, a removed person, an agent and a stranger do not', async () => {
  for (const who of [owner, admin, member]) await make(who, { name: `By ${who}` });
  const body = { name: 'No', project_id: source, task_ids: [T.brief] };
  const template = await make();
  const ways: Array<[string, string, unknown]> = [
    ['GET', `${BASE}/projects/${source}/tasks`, undefined], ['POST', `${BASE}/preview`, { project_id: source, task_ids: [T.brief] }], ['POST', BASE, body],
    ['POST', `${BASE}/${template.id}/duplicate`, {}], ['PATCH', `${BASE}/${template.id}`, { expected_updated_at: template.updated_at, name: 'Taken' }], ['DELETE', `${BASE}/${template.id}`, undefined],
  ];
  const total = await count('task_templates', []);
  // The role in the session is not what decides: the workspace's own record is.
  const asAgent = new Hono();
  const { taskTemplateLibraryRoutes } = await import('../src/routes/task-template-library.js');
  asAgent.use('*', async (ctx, next) => { ctx.set('user', { id: agent, org_id: org, email: 'a@test.local', sid: 's', role: 'owner' } as never); await next(); });
  asAgent.route(BASE, taskTemplateLibraryRoutes);
  for (const [method, path, sent] of ways) {
    assert.equal((await call(guest, method, path, sent)).status, 403, `guest ${method} ${path}`);
    assert.equal((await call(removed, method, path, sent)).status, 403, `removed ${method} ${path}`);
    assert.equal((await call('deft_agent_key_example', method, path, sent)).status, 401, `agent key ${method} ${path}`);
    const viaAgent = await asAgent.request(path, { method, headers: { 'content-type': 'application/json' }, ...(sent ? { body: JSON.stringify(sent) } : {}) });
    assert.equal(viaAgent.status, 403, `agent ${method} ${path}`);
    assert.equal((await call(outsider, method, path, sent)).status, 404, `another workspace ${method} ${path}`);
  }
  assert.equal(await count('task_templates', []), total);
  assert.equal((await call(author, 'GET', `${BASE}/${template.id}`)).body.template.name, 'Launch plan');
});

test('who: only the author, admins and owners change, duplicate and delete; everyone but guests sees it', async () => {
  const template = await make();
  const sees = async (who: string) => {
    const list = await call(who, 'GET', BASE);
    assert.equal(list.status, 200, list.text);
    const found = list.body.templates.find((row: any) => row.id === template.id);
    assert.equal((await call(who, 'GET', `${BASE}/${template.id}`)).status, found ? 200 : 404, who);
    return found ? found.can_manage : null;
  };
  assert.deepEqual(await Promise.all([owner, admin, author, member, guest, outsider].map(sees)), [true, true, true, false, null, null]);
  assert.equal((await call(removed, 'GET', BASE)).status, 403);
  const guestList = (await call(guest, 'GET', BASE)).body.templates;
  assert.ok(guestList.some((row: any) => row.slug === 'launch-campaign'), 'a guest still sees the built-in ones');
  assert.ok(guestList.every((row: any) => row.org_id === null && row.can_manage === false));

  for (const [method, suffix, body] of [['PATCH', '', { expected_updated_at: template.updated_at, name: 'Mine now' }], ['POST', '/duplicate', {}], ['DELETE', '', undefined]] as const) {
    const refused = await call(member, method, `${BASE}/${template.id}${suffix}`, body);
    assert.equal(refused.status, 403, `${method}${suffix}`);
    assert.equal(refused.body.code, 'FORBIDDEN');
  }
  let current = template;
  for (const who of [author, admin, owner]) {
    const renamed = await call(who, 'PATCH', `${BASE}/${template.id}`, { expected_updated_at: current.updated_at, name: `By ${who}` });
    assert.equal(renamed.status, 200, renamed.text);
    current = renamed.body.template;
  }
  assert.deepEqual(current.tasks, template.tasks, 'a new name leaves the tasks alone');
  assert.equal((await call(admin, 'POST', `${BASE}/${template.id}/duplicate`, {})).body.template.created_by, admin);
  assert.equal((await call(author, 'DELETE', `${BASE}/${template.id}`)).status, 200);
  assert.equal((await call(author, 'DELETE', `${BASE}/${template.id}`)).status, 404);
  assert.equal(await sees(owner), null);
  const { rows } = await c.query(`SELECT is_deleted, (SELECT array_agg(action ORDER BY created_at) FROM audit_log WHERE entity_id = $1) AS actions FROM task_templates WHERE id = $1`, [template.id]);
  assert.equal(rows[0].is_deleted, true, 'kept, hidden');
  assert.deepEqual(rows[0].actions, ['task_template_created', 'task_template_updated', 'task_template_updated', 'task_template_updated', 'task_template_deleted']);
});

test('a built-in template is only duplicated', async () => {
  const built = (await call(member, 'GET', BASE)).body.templates.find((row: any) => row.slug === 'launch-campaign');
  for (const who of [owner, member]) {
    const changed = await call(who, 'PATCH', `${BASE}/${built.id}`, { expected_updated_at: built.updated_at, name: 'Changed' });
    assert.equal(changed.status, 403);
    assert.equal(changed.body.code, 'BUILT_IN_TEMPLATE');
    assert.equal((await call(who, 'DELETE', `${BASE}/${built.id}`)).status, 403);
  }
  const copy = await call(member, 'POST', `${BASE}/${built.id}/duplicate`, {});
  assert.equal(copy.status, 201, copy.text);
  assert.deepEqual(copy.body.template.tasks, built.tasks);
  assert.equal(copy.body.template.source, 'org');
  assert.equal(copy.body.template.can_manage, true);
});

test('editing replaces the list; the second of two editors is told and overwrites nothing', async () => {
  const template = await make();
  const tasks = [
    { title: ' Second first ', description: 'One\n\nTwo <b>', status: 'todo', priority: 'p0', labels: ['a', 'A', 'b'], due_offset_days: 4, subtasks: [{ title: 'Child', due_offset_days: -1 }] },
    { title: 'New', description: `<p>Ask <span data-deft-ref-kind="person" data-deft-ref-id="${member}">@Person</span></p>`, due_offset_days: null },
  ];
  const [one, two] = await Promise.all(['One', 'Two'].map((name) =>
    call(author, 'PATCH', `${BASE}/${template.id}`, { expected_updated_at: template.updated_at, name, tasks })));
  assert.deepEqual([one!.status, two!.status].sort(), [200, 409]);
  const [saved, late] = one!.status === 200 ? [one!, two!] : [two!, one!];
  assert.equal(late.body.code, 'CONFLICT');
  assert.deepEqual(saved.body.template.tasks, [
    { title: 'Second first', description: '<p>One</p><p>Two &lt;b&gt;</p>', status: 'todo', priority: 'p0', labels: ['a', 'b'], due_offset_days: 4, subtasks: [{ title: 'Child', due_offset_days: -1 }] },
    { title: 'New', description: '<p>Ask person</p>' },
  ]);
  assert.equal((await call(author, 'GET', `${BASE}/${template.id}`)).body.template.name, saved.body.template.name);
  // Using a template is not a change to it.
  assert.equal((await call(author, 'POST', `/api/projects/${await newProject()}/apply-template`, { template_id: template.id })).status, 201);
  assert.equal((await call(author, 'PATCH', `${BASE}/${template.id}`, { expected_updated_at: saved.body.template.updated_at, name: 'After use' })).status, 200);
  const refusal = async (list: unknown) => (await call(author, 'PATCH', `${BASE}/${template.id}`, { expected_updated_at: template.updated_at, tasks: list })).body.error;
  assert.match(await refusal(Array.from({ length: 201 }, () => ({ title: 'x' }))), /up to 200 tasks/);
  assert.equal(await refusal([{ title: 'a\u0000b' }]), 'Invalid input');
  for (const bad of [
    [], [{ title: '' }], [{ title: 'x', status: 'nonsense' }], [{ title: 'x', due_offset_days: 1.5 }], [{ title: 'x', assignee_id: member }], [{ title: 'a\u0000b' }],
    Array.from({ length: 101 }, () => ({ title: 'x', subtasks: [{ title: 'y' }] })), [{ title: 'x', subtasks: [{ title: 'y', subtasks: [{ title: 'z' }] }] }],
  ]) assert.equal((await call(author, 'PATCH', `${BASE}/${template.id}`, { expected_updated_at: template.updated_at, tasks: bad })).status, 400, JSON.stringify(bad).slice(0, 80));
});

test('applying uses the start date and brings labels, estimates, statuses and subtasks', async () => {
  const template = await make();
  const project = await newProject();
  const applied = await call(member, 'POST', `/api/projects/${project}/apply-template`, { template_id: template.id, start_date: '2027-02-26' });
  assert.equal(applied.status, 201, applied.text);
  assert.equal(applied.body.count, 4);
  const rows = await tasksIn(project);
  assert.deepEqual(rows.map((row) => [row.number, row.title, row.status, row.priority, day(row.due_date), row.labels, row.estimation]), [
    [1, 'Write the brief', 'todo', 'p1', '2027-03-01', ['Launch'], '3h'],
    [2, 'Outline', 'in_progress', 'p3', '2027-02-28', null, null],
    [3, 'Kick-off held', 'done', 'p2', null, null, null],
    [4, 'Publish', 'backlog', 'p2', null, null, null],
  ]);
  assert.equal(rows[1].parent_task_id, rows[0].id);
  assert.ok(rows.every((row) => row.created_by === member && row.assignee_id === null && row.org_id === org));
  assert.equal(rows[0].due_date.toISOString(), '2027-03-01T00:00:00.000Z', 'a due date is a day, at midnight UTC');
  assert.equal(await count(`task_activity WHERE task_id = ANY($1) AND action = 'created' AND new_value = $2`, [rows.map((row) => row.id), template.id]), 4);
  // Deleting the template leaves the tasks.
  assert.equal((await call(author, 'DELETE', `${BASE}/${template.id}`)).status, 200);
  assert.equal((await tasksIn(project)).length, 4);
  assert.equal((await call(member, 'POST', `/api/projects/${project}/apply-template`, { template_id: template.id })).status, 404);
  assert.equal((await call(member, 'POST', `/api/projects/${project}/apply-template`, { template_id: oldShape, start_date: 'tomorrow' })).status, 400);
});

test('pressing twice applies once, also when a task was deleted in between', async () => {
  const project = await newProject();
  const key = randomUUID();
  const body = { template_id: oldShape, start_date: '2027-01-10' };
  const both = await Promise.all([1, 2].map(() => call(member, 'POST', `/api/projects/${project}/apply-template`, body, key)));
  assert.deepEqual(both.map((answer) => answer.status), [201, 201], both.map((answer) => answer.text).join());
  assert.deepEqual(both[0]!.body, both[1]!.body);
  assert.equal((await tasksIn(project)).length, 2);
  await c.query(`UPDATE tasks SET is_deleted = true WHERE project_id = $1 AND number = 1`, [project]);
  const again = await call(member, 'POST', `/api/projects/${project}/apply-template`, body, key);
  assert.equal(again.status, 201);
  assert.deepEqual(again.body, both[0]!.body);
  assert.equal((await tasksIn(project)).length, 1);
  // The same key for something else is refused, and a new key applies again.
  assert.equal((await call(member, 'POST', `/api/projects/${project}/apply-template`, { ...body, start_date: '2027-01-11' }, key)).status, 409);
  assert.equal((await call(member, 'POST', `/api/projects/${project}/apply-template`, body, randomUUID())).status, 201);
  assert.equal((await tasksIn(project)).length, 3);
});

test('a repeated apply answers with the tasks of that apply alone, also after its first task moved to another project', async () => {
  const project = await newProject();
  const body = { template_id: oldShape, start_date: '2027-01-10' };
  const apply = (key: string) => call(member, 'POST', `/api/projects/${project}/apply-template`, body, key);
  const [one, two] = [randomUUID(), randomUUID()];
  const [first, second] = [await apply(one), await apply(two)];
  assert.deepEqual([(await apply(one)).body, (await apply(two)).body], [first.body, second.body]);
  const elsewhere = await newProject();
  await c.query(`UPDATE tasks SET project_id = $2, number = 900 WHERE id = $1`, [first.body.tasks[0].id, elsewhere]);
  assert.deepEqual((await apply(one)).body.tasks, [first.body.tasks[1]]);
});

test('a template in the old shape still applies: existing labels are found by name, missing ones are made once', async () => {
  const name = `New ${run}`;
  await c.query(`DELETE FROM task_labels WHERE label_id IN (SELECT id FROM labels WHERE org_id = $1 AND name = $2)`, [org, name]);
  await c.query(`DELETE FROM labels WHERE org_id = $1 AND name = $2`, [org, name]);
  const [one, two] = [await newProject(), await newProject()];
  const answers = await Promise.all([one, two].map((project) => call(member, 'POST', `/api/projects/${project}/apply-template`, { template_id: oldShape })));
  assert.deepEqual(answers.map((answer) => [answer.status, answer.body.labels_not_added]), [[201, []], [201, []]]);
  for (const project of [one, two]) {
    const rows = await tasksIn(project);
    assert.deepEqual(rows.map((row) => [row.title, row.status, row.priority, row.labels, row.description]),
      [['Old one', 'backlog', 'p2', ['Launch', name], 'Plain words'], ['Old two', 'backlog', 'p2', null, null]]);
    assert.equal(rows[0].due_date.toISOString().slice(10), 'T00:00:00.000Z');
    const today = Date.parse(new Date().toISOString().slice(0, 10));
    assert.equal((rows[0].due_date.getTime() - today) / 86_400_000, 2, 'two days from today');
  }
  assert.equal(await count('labels WHERE org_id = $1 AND name = $2', [org, name]), 1);
});

test('a guest applies a built-in template only where they may add tasks, and never a workspace one', async () => {
  const builtIn = 'template_bundled_launch-campaign';
  const total = await count('tasks WHERE org_id = $1', [org]);
  assert.equal((await call(guest, 'POST', `/api/projects/${target}/apply-template`, { template_id: builtIn })).status, 404);
  const own = await call(guest, 'POST', `/api/projects/${guestProject}/apply-template`, { template_id: oldShape });
  assert.equal(own.status, 404);
  assert.equal(own.body.error, 'Template not found');
  assert.equal(await count('tasks WHERE org_id = $1', [org]), total);
  assert.equal((await call(guest, 'POST', `/api/projects/${guestProject}/apply-template`, { template_id: builtIn })).status, 201);
  // Another workspace's template and project are unknown.
  assert.equal((await call(outsider, 'POST', `/api/projects/${foreignProject}/apply-template`, { template_id: oldShape })).status, 404);
  assert.equal((await call(outsider, 'POST', `/api/projects/${target}/apply-template`, { template_id: builtIn })).status, 404);
  assert.equal((await call(removed, 'POST', `/api/projects/${target}/apply-template`, { template_id: builtIn })).status, 403);
});

test('a guest’s template puts on only labels they are told of, and says which it left out', async () => {
  const id = `ttl-built-in-${run}`;
  await c.query(`INSERT INTO task_templates (id, org_id, name, slug, source, tasks) VALUES ($1, NULL, 'Built-in with labels', $1, 'bundled', $2)`,
    [id, JSON.stringify([{ title: 'Labelled', labels: ['LAUNCH', `Guest ${run}`] }])]);
  try {
    const key = randomUUID();
    const applied = await call(guest, 'POST', `/api/projects/${guestProject}/apply-template`, { template_id: id }, key);
    assert.equal(applied.status, 201, applied.text);
    assert.deepEqual(applied.body.labels_not_added, ['LAUNCH', `Guest ${run}`], 'one the workspace has answers like one it has not');
    const repeated = await call(guest, 'POST', `/api/projects/${guestProject}/apply-template`, { template_id: id }, key);
    assert.deepEqual(repeated.body, applied.body, 'a repeated request gets the same answer');
    const made = (await tasksIn(guestProject)).at(-1);
    assert.equal(made.labels, null);
    // On a task the guest sees, they are told of it.
    await c.query(`INSERT INTO task_labels (task_id, label_id) VALUES ($1, $2)`, [applied.body.tasks[0].id, labelId]);
    const knowing = await call(guest, 'POST', `/api/projects/${guestProject}/apply-template`, { template_id: id }, randomUUID());
    assert.deepEqual([knowing.status, knowing.body.labels_not_added], [201, [`Guest ${run}`]]);
    assert.deepEqual((await tasksIn(guestProject)).at(-1).labels, ['Launch']);
    assert.equal(await count('labels WHERE org_id = $1 AND name = $2', [org, `Guest ${run}`]), 0);
  } finally { await c.query(`DELETE FROM task_templates WHERE id = $1`, [id]); }
});

test('a team that links a workspace template does not name it to a guest', async () => {
  const team = randomUUID();
  await c.query(`INSERT INTO teams (id, org_id, name, handle, visibility, created_by, default_space_id) VALUES ($1, $2, 'ttl team', $3, 'org', $4, $5)`, [team, org, `ttl-${run}`, owner, room]);
  await c.query(`INSERT INTO team_resources (id, org_id, team_id, resource_type, resource_id, label) VALUES (gen_random_uuid()::text, $1, $2, 'task_template', $3, $4), (gen_random_uuid()::text, $1, $2, 'task_template', 'template_bundled_launch-campaign', 'Campaign')`,
    [org, team, oldShape, `Linked ${run}`]);
  for (const [who, sees] of [[member, true], [guest, false]] as const) {
    const detail = await call(who, 'GET', `/api/teams/${team}`);
    assert.equal(detail.status, 200, detail.text);
    assert.equal(detail.text.includes(`Linked ${run}`), sees, `team page, ${who}`);
    assert.ok(detail.text.includes('Campaign'));
    const listed = (await call(who, 'GET', '/api/teams')).body.find((row: any) => row.id === team);
    assert.equal(listed.resource_count, sees ? 2 : 1);
    const context = JSON.stringify(await getTeamProfile({ org_id: org, user_id: who } as never, { team_id: team } as never));
    assert.equal(context.includes(`Linked ${run}`) || context.includes('Old shape'), sees, `assistant, ${who}`);
  }
});

test('a guest who leads a team gets for a workspace template what they get for an unknown id', async () => {
  const team = randomUUID();
  await c.query(`INSERT INTO teams (id, org_id, name, handle, visibility, created_by, lead_user_id) VALUES ($1, $2, 'ttl led', $3, 'org', $4, $5)`, [team, org, `ttl-led-${run}`, owner, guest]);
  await c.query(`INSERT INTO team_members (id, org_id, team_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, $3, 'lead')`, [org, team, guest]);
  const link = (who: string, id: string, label?: string) => call(who, 'POST', `/api/teams/${team}/resources`, { resource_type: 'task_template', resource_id: id, ...(label ? { label } : {}) });
  try {
    const unknown = await link(guest, 'nothing');
    assert.equal(unknown.status, 400);
    const refused = await link(guest, oldShape);
    assert.deepEqual([refused.status, refused.body], [unknown.status, unknown.body]);
    assert.equal(await count('team_resources WHERE team_id = $1', [team]), 0);
    assert.equal((await link(owner, oldShape, `Linked ${run}`)).status, 201);
    const linked = await link(guest, oldShape);
    assert.deepEqual([linked.status, linked.body], [unknown.status, unknown.body], 'also when it is linked');
    assert.equal((await link(owner, oldShape)).body.label, `Linked ${run}`);
    assert.equal((await link(guest, 'template_bundled_launch-campaign')).status, 201, 'a built-in one can be linked');
    const deleted = await make();
    assert.equal((await call(author, 'DELETE', `${BASE}/${deleted.id}`)).status, 200);
    assert.equal((await link(owner, deleted.id)).status, 400);
  } finally {
    await c.query(`DELETE FROM team_members WHERE team_id = $1`, [team]);
  }
});

test('the audit log says what happened to a template, also once it is deleted', async () => {
  const template = await make(author, { name: 'Logged' });
  const renamed = await call(author, 'PATCH', `${BASE}/${template.id}`, { expected_updated_at: template.updated_at, name: 'Logged again' });
  assert.equal(renamed.status, 200);
  assert.equal((await call(author, 'DELETE', `${BASE}/${template.id}`)).status, 200);
  for (const who of [owner, admin]) {
    const log = await call(who, 'GET', `/api/audit?entity_type=task_template&entity_id=${template.id}`);
    assert.equal(log.status, 200, log.text);
    assert.deepEqual(log.body.map((entry: any) => [entry.action, entry.before_state?.name, entry.after_state?.name, entry.content_omitted]), [
      ['task_template_deleted', 'Logged again', undefined, undefined],
      ['task_template_updated', 'Logged', 'Logged again', undefined],
      ['task_template_created', undefined, 'Logged', undefined],
    ]);
    assert.deepEqual(log.body[1].metadata, { changed: ['name'] });
  }
  assert.equal((await call(member, 'GET', '/api/audit?entity_type=task_template')).status, 403);
  assert.deepEqual((await call(outsider, 'GET', `/api/audit?entity_type=task_template&entity_id=${template.id}`)).body, []);
});
