/** A file that the task export makes is read by the task import: every column, date, person, label and status comes back. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { closeDb } from '../src/lib/db.js';
import { OWN_EXPORT_HEADERS } from '../src/lib/task-csv.js';
import { exportTasksCsv, TASK_CSV_HEADERS } from '../src/lib/task-csv-export.js';
import { checkTaskImport, runTaskImport, taskImportOptionsSchema } from '../src/lib/task-imports.js';
import { parseTaskTableQuery } from '../src/lib/task-table-query.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string;
const people: Record<string, string> = {};
const source = randomUUID();

type Task = {
  title: string; description?: string; status?: string; priority?: string; assignee?: string; others?: string[];
  start?: string; due?: string; estimate?: string; labels?: string[]; parent?: number;
};
const TASKS: Task[] = [
  { title: '=HYPERLINK("http://x.test","Preise, Größe & Café")', status: 'in_progress', priority: 'p0', assignee: 'Zoë Müller', others: ['Lovelace, Ada', 'José Núñez'], start: '2026-02-03', due: '2026-03-04', estimate: '-2', labels: ['=Überfällig', 'Site, Copy', 'web'] },
  { title: 'A part of it; with a semicolon', status: 'in_review', priority: 'p1', assignee: 'Lovelace, Ada', due: '2026-12-31', parent: 0 },
  { title: '"Quoted", twice ""', description: '<p>First line, "quoted"</p><p>=1+1</p><p>Łódź; done</p>', status: 'done', priority: 'p2', others: ['Zoë Müller'], labels: ['Łódź'] },
  { title: '@mention first', description: '<p>- not a formula</p>', status: 'cancelled', priority: 'p3', assignee: '-Bo Ek', start: '2026-01-12', due: '2026-11-01' },
  { title: '+49 anrufen', status: 'todo', labels: ["it's", '日本語'] },
  { title: '-', status: 'backlog', estimate: '3 Tage' },
  // Titles from before spaces were trimmed.
  { title: ' =A1', status: 'todo' },
  { title: 'One line\nand another', status: 'todo' },
];

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Round trip');
  owner = await ws.person('Olive Owner', 'owner');
  for (const name of ['Zoë Müller', 'Lovelace, Ada', 'José Núñez', '-Bo Ek']) people[name] = await ws.person(name);
  await ws.run(sql`INSERT INTO projects (id, org_id, name, prefix) VALUES (${source}, ${ws.orgId}, 'Größe, "Preise"', 'GRO')`);
  const ids = TASKS.map(() => randomUUID()), labels = new Map<string, string>();
  for (const name of new Set(TASKS.flatMap((task) => task.labels ?? []))) {
    labels.set(name, randomUUID());
    await ws.run(sql`INSERT INTO labels (id, org_id, name, color) VALUES (${labels.get(name)}, ${ws.orgId}, ${name}, '#111111')`);
  }
  for (const [at, task] of TASKS.entries()) {
    await ws.run(sql`INSERT INTO tasks (id, org_id, project_id, number, title, description, status, priority, assignee_id, start_date, due_date, estimation, parent_task_id, created_by)
      VALUES (${ids[at]}, ${ws.orgId}, ${source}, ${at + 1}, ${task.title}, ${task.description ?? null}, ${task.status ?? 'todo'}, ${task.priority ?? 'p2'},
        ${task.assignee ? people[task.assignee] : null}, ${task.start ?? null}, ${task.due ?? null}, ${task.estimate ?? null}, ${task.parent === undefined ? null : ids[task.parent]}, ${owner})`);
    for (const name of task.others ?? []) await ws.run(sql`INSERT INTO task_assignees (id, task_id, user_id) VALUES (${randomUUID()}, ${ids[at]}, ${people[name]})`);
    for (const name of task.labels ?? []) await ws.run(sql`INSERT INTO task_labels (task_id, label_id) VALUES (${ids[at]}, ${labels.get(name)})`);
  }
});

after(async () => {
  if (ws) {
    await ws.run(sql`DELETE FROM task_labels WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ${ws.orgId})`);
    await ws.run(sql`DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ${ws.orgId})`);
    for (const table of ['task_imports', 'native_create_requests', 'labels']) await ws.run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`);
    await ws.drop();
  }
  await closeDb();
});

const stored = async (project: string) => (await ws.run(sql`SELECT t.title, t.status, t.priority, assignee.name AS assignee, to_char(t.start_date, 'YYYY-MM-DD') AS start, to_char(t.due_date, 'YYYY-MM-DD') AS due,
    t.estimation, parent.title AS parent,
    ARRAY(SELECT u.name FROM task_assignees a JOIN users u ON u.id = a.user_id WHERE a.task_id = t.id ORDER BY u.name) AS others,
    ARRAY(SELECT l.name FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = t.id ORDER BY l.name) AS labels
  FROM tasks t LEFT JOIN users assignee ON assignee.id = t.assignee_id LEFT JOIN tasks parent ON parent.id = t.parent_task_id
  WHERE t.project_id = ${project} ORDER BY t.number`)).rows as Array<{ title: string; parent: string | null }>;

async function exported(project: string): Promise<Uint8Array> {
  const query = parseTaskTableQuery({ project_id: project, sort: 'number:asc:last' });
  assert.ok(query.success);
  const file = await exportTasksCsv(query.data, { id: owner, org_id: ws.orgId }, 'America/Los_Angeles');
  return new Uint8Array(await new Response(file.body).arrayBuffer());
}
async function imported(bytes: Uint8Array, name: string, prefix: string) {
  const actor = { orgId: ws.orgId, userId: owner };
  const choices = taskImportOptionsSchema.parse({ new_project: { name, prefix } });
  const check = await checkTaskImport(actor, bytes, choices);
  const done = await runTaskImport(actor, bytes, 'tasks.csv', choices, check.digest, randomUUID());
  return { check, project: done.import.project.id };
}

test('the import knows the headers of the export', () => {
  assert.deepEqual([...TASK_CSV_HEADERS], [...OWN_EXPORT_HEADERS]);
});

test('a project comes back from its own file with every field, person, label, date and status', options, async () => {
  const file = await exported(source);
  const { check, project } = await imported(file, 'Back again', 'BCK');
  assert.equal(check.own_export, true);
  assert.deepEqual(check.columns.map((column) => column.field), ['key', 'title', 'description', 'status', 'priority', 'assignee', 'other_assignees', 'start_date', 'due_date',
    'estimate', 'labels', null, 'parent_key', null, null, null]);
  assert.deepEqual(check.missing, []);
  assert.deepEqual(check.problems, []);
  assert.deepEqual([check.counts.tasks, check.counts.subtasks, check.counts.new_labels], [TASKS.length, 1, 0]);
  // A title is one line, without spaces around it.
  const tidy = (row: { title: string; parent: string | null }) => ({ ...row, title: row.title.replace(/\s+/g, ' ').trim() });
  assert.deepEqual(await stored(project), (await stored(source)).map(tidy));

  // And once more: nothing gathers with each trip, descriptions included.
  const second = await imported(await exported(project), 'And again', 'AGN');
  assert.deepEqual(await stored(second.project), await stored(project));
  const text = async (id: string) => (await ws.run(sql`SELECT description FROM tasks WHERE project_id = ${id} ORDER BY number`)).rows;
  assert.deepEqual(await text(second.project), await text(project));
  const [, , quoted, minus] = await text(project) as Array<{ description: string }>;
  for (const line of ['First line, "quoted"', '=1+1', 'Łódź; done']) assert.ok(quoted!.description.replaceAll('&quot;', '"').includes(line), quoted!.description);
  assert.ok(minus!.description.includes('- not a formula') && !minus!.description.includes("'-"), minus!.description);
});
