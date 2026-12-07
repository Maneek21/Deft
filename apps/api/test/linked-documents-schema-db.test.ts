/**
 * The tables behind a project's Docs tab and a task's linked docs (upgrade
 * 0.3.0-preview.162; db:push-full and db:upgrade both apply it): the drives
 * and documents linked to a project, and the documents linked to a task.
 * A row is a pointer and carries no role.
 *
 * Run:
 *   DATABASE_URL=... pnpm --filter @deft/api test test/linked-documents-schema-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { getTableConfig } from 'drizzle-orm/pg-core';
import pg from 'pg';
import * as documentsSchema from '@deft/db/documents';
import { buildChecks } from '../src/scripts/audit-mixed-org-rows.js';

const LINK_TABLES = ['project_document_links', 'project_drive_links', 'task_document_links'];
const EMPTY_DOC = '{"type":"doc","content":[]}';

const newId = () => crypto.randomUUID();
const tag = newId().replace(/-/g, '').slice(0, 12);
const orgA = newId();
const orgB = newId();
const alice = newId();
const bob = newId();
const projectA = newId();
const projectB = newId();
const taskA = newId();
const taskB = newId();
const driveA = newId();
const driveB = newId();
const documentA = newId();
const documentB = newId();
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });

async function rejectsWith(code: string, text: string, values: unknown[] = []) {
  await assert.rejects(client.query(text, values), (error: Error & { code?: string }) => {
    assert.equal(error.code, code, error.message);
    return true;
  });
}

const driveLink = 'INSERT INTO project_drive_links (id, org_id, project_id, drive_id, linked_by) VALUES ($1, $2, $3, $4, $5)';
const projectLink = 'INSERT INTO project_document_links (id, org_id, project_id, document_id, linked_by) VALUES ($1, $2, $3, $4, $5)';
const taskLink = 'INSERT INTO task_document_links (id, org_id, task_id, document_id, linked_by) VALUES ($1, $2, $3, $4, $5)';
const clearLinks = async () => {
  for (const table of LINK_TABLES) await client.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [[orgA, orgB]]);
};

before(async () => {
  await client.connect();
  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Links A', $2), ($3, 'Links B', $4)`,
    [orgA, `links-a-${tag}`, orgB, `links-b-${tag}`]);
  await client.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'Alice'), ($3, $4, 'Bob')`,
    [alice, `links-alice-${tag}@test.local`, bob, `links-bob-${tag}@test.local`]);
  await client.query('INSERT INTO org_members (id, org_id, user_id) VALUES ($1, $2, $3), ($4, $5, $6)',
    [newId(), orgA, alice, newId(), orgB, bob]);
  for (const [org, project, task, drive, document, person, prefix] of [
    [orgA, projectA, taskA, driveA, documentA, alice, 'A'], [orgB, projectB, taskB, driveB, documentB, bob, 'B'],
  ] as const) {
    await client.query('INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, $3, $4)', [project, org, `Links ${prefix}`, `L${prefix}${tag.slice(0, 6)}`]);
    await client.query("INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1, $2, $3, 1, 'Task', $4)", [task, org, project, person]);
    await client.query("INSERT INTO drives (id, org_id, name, kind, default_role) VALUES ($1, $2, 'Drive', 'open', 'edit')", [drive, org]);
    await client.query("INSERT INTO documents (id, org_id, drive_id, title, content_json) VALUES ($1, $2, $3, 'Document', $4)", [document, org, drive, EMPTY_DOC]);
  }
});

after(async () => {
  const orgIds = [orgA, orgB];
  for (const table of [...LINK_TABLES, 'tasks', 'projects', 'documents', 'drives', 'org_members']) {
    await client.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [orgIds]);
  }
  await client.query('DELETE FROM users WHERE id = ANY($1)', [[alice, bob]]);
  await client.query('DELETE FROM orgs WHERE id = ANY($1)', [orgIds]);
  await client.end();
});

test('the upgrade creates the three link tables, and none carries a role', async () => {
  const { rows } = await client.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name = ANY($1) ORDER BY 1`, [LINK_TABLES]);
  assert.deepEqual(rows.map((row) => row.table_name), LINK_TABLES);
  const columns = await client.query<{ table_name: string; column_name: string }>(`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY table_name, ordinal_position`, [LINK_TABLES]);
  const byTable = (table: string) => columns.rows.filter((row) => row.table_name === table).map((row) => row.column_name);
  assert.deepEqual(byTable('project_drive_links'), ['id', 'org_id', 'project_id', 'drive_id', 'linked_by', 'created_at']);
  assert.deepEqual(byTable('project_document_links'), ['id', 'org_id', 'project_id', 'document_id', 'linked_by', 'created_at']);
  assert.deepEqual(byTable('task_document_links'), ['id', 'org_id', 'task_id', 'document_id', 'linked_by', 'created_at']);
});

test('the Drizzle mirror matches every column the upgrade creates', async () => {
  const mirrors = [documentsSchema.projectDocumentLinks, documentsSchema.projectDriveLinks, documentsSchema.taskDocumentLinks];
  const sqlType = (type: string) => (type === 'timestamp' ? 'timestamp without time zone' : type);
  const mirrored = mirrors.map(getTableConfig);
  assert.deepEqual(mirrored.map((table) => table.name).sort(), LINK_TABLES);
  for (const table of mirrored) {
    const { rows } = await client.query<{ column_name: string; type: string; is_nullable: string }>(`SELECT column_name,
        format_type(a.atttypid, a.atttypmod) AS type, c.is_nullable
      FROM information_schema.columns c
      JOIN pg_attribute a ON a.attrelid = ('public.' || c.table_name)::regclass AND a.attname = c.column_name
      WHERE c.table_schema = 'public' AND c.table_name = $1`, [table.name]);
    const live = rows.map((row) => `${row.column_name}:${row.type}:${row.is_nullable === 'NO' ? 'not null' : 'null'}`).sort();
    const mirror = table.columns.map((column) => `${column.name}:${sqlType(column.getSQLType())}:${column.notNull ? 'not null' : 'null'}`).sort();
    assert.deepEqual(mirror, live, table.name);
  }
});

// The same strings the upgrade job compares after db:upgrade (.github/workflows/ci.yml).
const constraintsSql = `SELECT string_agg(conname || ': ' || pg_get_constraintdef(oid), ' | ' ORDER BY conname) AS v
  FROM pg_constraint WHERE conrelid = $1::regclass AND contype IN ('c', 'f')`;
const indexesSql = `SELECT string_agg(pg_get_indexdef(i.indexrelid), ' | ' ORDER BY c.relname) AS v
  FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = $1::regclass AND NOT i.indisprimary`;
const DEFINITIONS: Record<string, { constraints: string; indexes: string }> = {
  project_drive_links: {
    constraints: 'project_drive_links_drive_fk: FOREIGN KEY (org_id, drive_id) REFERENCES drives(org_id, id) ON DELETE CASCADE | project_drive_links_linked_by_fkey: FOREIGN KEY (linked_by) REFERENCES users(id) ON DELETE SET NULL | project_drive_links_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id) | project_drive_links_project_id_fkey: FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE',
    indexes: 'CREATE INDEX project_drive_links_drive_idx ON public.project_drive_links USING btree (org_id, drive_id) | CREATE UNIQUE INDEX project_drive_links_project_drive_key ON public.project_drive_links USING btree (project_id, drive_id)',
  },
  project_document_links: {
    constraints: 'project_document_links_document_fk: FOREIGN KEY (org_id, document_id) REFERENCES documents(org_id, id) ON DELETE CASCADE | project_document_links_linked_by_fkey: FOREIGN KEY (linked_by) REFERENCES users(id) ON DELETE SET NULL | project_document_links_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id) | project_document_links_project_id_fkey: FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE',
    indexes: 'CREATE INDEX project_document_links_document_idx ON public.project_document_links USING btree (org_id, document_id) | CREATE UNIQUE INDEX project_document_links_project_document_key ON public.project_document_links USING btree (project_id, document_id)',
  },
  task_document_links: {
    constraints: 'task_document_links_document_fk: FOREIGN KEY (org_id, document_id) REFERENCES documents(org_id, id) ON DELETE CASCADE | task_document_links_linked_by_fkey: FOREIGN KEY (linked_by) REFERENCES users(id) ON DELETE SET NULL | task_document_links_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id) | task_document_links_task_fk: FOREIGN KEY (org_id, task_id) REFERENCES tasks(org_id, id) ON DELETE CASCADE',
    indexes: 'CREATE INDEX task_document_links_document_idx ON public.task_document_links USING btree (org_id, document_id) | CREATE UNIQUE INDEX task_document_links_task_document_key ON public.task_document_links USING btree (task_id, document_id)',
  },
};

test('the three link tables have the definitions the upgrade job checks', async () => {
  for (const [table, expected] of Object.entries(DEFINITIONS)) {
    const constraints = await client.query<{ v: string }>(constraintsSql, [`public.${table}`]);
    const indexes = await client.query<{ v: string }>(indexesSql, [`public.${table}`]);
    assert.equal(constraints.rows[0]?.v, expected.constraints, `${table} foreign keys and checks`);
    assert.equal(indexes.rows[0]?.v, expected.indexes, `${table} indexes`);
  }
});

test('each link table has its triggers, on functions with a fixed search_path', async () => {
  const { rows } = await client.query<{ def: string; config: string[] | null }>(`SELECT pg_get_triggerdef(t.oid) AS def, p.proconfig AS config
    FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = ANY($1::regclass[]) AND NOT t.tgisinternal ORDER BY t.tgname`, [LINK_TABLES.map((table) => `public.${table}`)]);
  const fn = (name: string) => `EXECUTE FUNCTION (public\\.)?${name}\\(\\)$`;
  const expected: Array<[string, RegExp]> = [
    ['project_document_links_member_check', new RegExp(`BEFORE INSERT OR UPDATE OF org_id, linked_by ON public\\.project_document_links FOR EACH ROW ${fn('document_link_member_check')}`)],
    ['project_document_links_project_check', new RegExp(`BEFORE INSERT OR UPDATE OF org_id, project_id ON public\\.project_document_links FOR EACH ROW ${fn('project_link_org_check')}`)],
    ['project_drive_links_member_check', new RegExp(`BEFORE INSERT OR UPDATE OF org_id, linked_by ON public\\.project_drive_links FOR EACH ROW ${fn('document_link_member_check')}`)],
    ['project_drive_links_project_check', new RegExp(`BEFORE INSERT OR UPDATE OF org_id, project_id ON public\\.project_drive_links FOR EACH ROW ${fn('project_link_org_check')}`)],
    ['task_document_links_member_check', new RegExp(`BEFORE INSERT OR UPDATE OF org_id, linked_by ON public\\.task_document_links FOR EACH ROW ${fn('document_link_member_check')}`)],
  ];
  assert.equal(rows.length, expected.length, rows.map((row) => row.def).join('\n'));
  rows.forEach((row, i) => {
    assert.match(row.def, new RegExp(`^CREATE TRIGGER ${expected[i]![0]} `));
    assert.match(row.def, expected[i]![1]);
    assert.deepEqual(row.config, ['search_path=pg_catalog, public, pg_temp']);
  });
});

test('one link per project and drive, per project and document, and per task and document', async () => {
  await clearLinks();
  await client.query(driveLink, [newId(), orgA, projectA, driveA, alice]);
  await client.query(projectLink, [newId(), orgA, projectA, documentA, alice]);
  await client.query(taskLink, [newId(), orgA, taskA, documentA, alice]);
  await rejectsWith('23505', driveLink, [newId(), orgA, projectA, driveA, alice]);
  await rejectsWith('23505', projectLink, [newId(), orgA, projectA, documentA, null]);
  await rejectsWith('23505', taskLink, [newId(), orgA, taskA, documentA, null]);
  // A project can have several linked drives, and a drive can serve several projects.
  const secondDrive = newId();
  const secondProject = newId();
  await client.query("INSERT INTO drives (id, org_id, name, kind, default_role) VALUES ($1, $2, 'Second', 'open', 'view')", [secondDrive, orgA]);
  await client.query('INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, $3, $4)', [secondProject, orgA, 'Second', `S${tag.slice(0, 7)}`]);
  await client.query(driveLink, [newId(), orgA, projectA, secondDrive, alice]);
  await client.query(driveLink, [newId(), orgA, secondProject, driveA, alice]);
  const { rows } = await client.query('SELECT count(*)::int AS n FROM project_drive_links WHERE org_id = $1', [orgA]);
  assert.equal(rows[0].n, 3);
  await client.query('DELETE FROM projects WHERE id = $1', [secondProject]);
  await client.query('DELETE FROM drives WHERE id = $1', [secondDrive]);
});

test("a link to another workspace's project, task, drive or document is refused", async () => {
  await clearLinks();
  // The project: a trigger, since projects has no (org_id, id) key to point a foreign key at.
  await rejectsWith('23503', driveLink, [newId(), orgA, projectB, driveA, alice]);
  await rejectsWith('23503', projectLink, [newId(), orgA, projectB, documentA, alice]);
  await rejectsWith('23503', driveLink, [newId(), orgA, newId(), driveA, alice]);
  // The drive, the document and the task: org-qualified foreign keys.
  await rejectsWith('23503', driveLink, [newId(), orgA, projectA, driveB, alice]);
  await rejectsWith('23503', projectLink, [newId(), orgA, projectA, documentB, alice]);
  await rejectsWith('23503', taskLink, [newId(), orgA, taskB, documentA, alice]);
  await rejectsWith('23503', taskLink, [newId(), orgA, taskA, documentB, alice]);
  // The row's own workspace can't be moved from under it either.
  const drive = newId();
  const document = newId();
  await client.query(driveLink, [drive, orgA, projectA, driveA, alice]);
  await client.query(projectLink, [document, orgA, projectA, documentA, alice]);
  await rejectsWith('23503', 'UPDATE project_drive_links SET project_id = $2 WHERE id = $1', [drive, projectB]);
  await rejectsWith('23503', 'UPDATE project_document_links SET project_id = $2 WHERE id = $1', [document, projectB]);
  await rejectsWith('23503', 'UPDATE project_drive_links SET org_id = $2 WHERE id = $1', [drive, orgB]);
  await rejectsWith('23503', 'UPDATE project_document_links SET org_id = $2 WHERE id = $1', [document, orgB]);
});

test('whoever linked it belongs to the workspace, or is nobody', async () => {
  await clearLinks();
  await rejectsWith('23503', driveLink, [newId(), orgA, projectA, driveA, bob]);
  await rejectsWith('23503', projectLink, [newId(), orgA, projectA, documentA, bob]);
  await rejectsWith('23503', taskLink, [newId(), orgA, taskA, documentA, bob]);
  const id = newId();
  await client.query(taskLink, [id, orgA, taskA, documentA, null]);
  await rejectsWith('23503', 'UPDATE task_document_links SET linked_by = $2 WHERE id = $1', [id, bob]);
  await client.query('UPDATE task_document_links SET linked_by = $2 WHERE id = $1', [id, alice]);
  // A person who is deleted leaves the link, naming nobody.
  const carol = newId();
  await client.query("INSERT INTO users (id, email, name) VALUES ($1, $2, 'Carol')", [carol, `links-carol-${tag}@test.local`]);
  await client.query('INSERT INTO org_members (id, org_id, user_id) VALUES ($1, $2, $3)', [newId(), orgA, carol]);
  await client.query(driveLink, [newId(), orgA, projectA, driveA, carol]);
  await client.query(projectLink, [newId(), orgA, projectA, documentA, carol]);
  await client.query('UPDATE task_document_links SET linked_by = $2 WHERE id = $1', [id, carol]);
  await client.query('DELETE FROM org_members WHERE user_id = $1', [carol]);
  await client.query('DELETE FROM users WHERE id = $1', [carol]);
  for (const table of LINK_TABLES) {
    const { rows } = await client.query(`SELECT linked_by FROM ${table} WHERE org_id = $1`, [orgA]);
    assert.deepEqual(rows, [{ linked_by: null }], table);
  }
});

test('deleting the project, task, drive or document deletes its links, and nothing else', async () => {
  await clearLinks();
  const project = newId();
  const task = newId();
  const drive = newId();
  const document = newId();
  await client.query('INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, $3, $4)', [project, orgA, 'Gone', `G${tag.slice(0, 7)}`]);
  await client.query("INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1, $2, $3, 1, 'Gone', $4)", [task, orgA, project, alice]);
  await client.query("INSERT INTO drives (id, org_id, name, kind, default_role) VALUES ($1, $2, 'Gone', 'open', 'edit')", [drive, orgA]);
  await client.query("INSERT INTO documents (id, org_id, drive_id, title, content_json) VALUES ($1, $2, $3, 'Gone', $4)", [document, orgA, drive, EMPTY_DOC]);
  await client.query(driveLink, [newId(), orgA, project, drive, alice]);
  await client.query(driveLink, [newId(), orgA, project, driveA, alice]);
  await client.query(projectLink, [newId(), orgA, project, document, alice]);
  await client.query(projectLink, [newId(), orgA, project, documentA, alice]);
  await client.query(taskLink, [newId(), orgA, task, document, alice]);
  await client.query(taskLink, [newId(), orgA, task, documentA, alice]);
  const counts = async () => {
    const { rows } = await client.query(`SELECT (SELECT count(*)::int FROM project_drive_links WHERE org_id = $1) AS drives,
      (SELECT count(*)::int FROM project_document_links WHERE org_id = $1) AS project,
      (SELECT count(*)::int FROM task_document_links WHERE org_id = $1) AS task`, [orgA]);
    return rows[0];
  };
  assert.deepEqual(await counts(), { drives: 2, project: 2, task: 2 });
  await client.query('DELETE FROM documents WHERE id = $1', [document]);
  assert.deepEqual(await counts(), { drives: 2, project: 1, task: 1 });
  await client.query('DELETE FROM drives WHERE id = $1', [drive]);
  assert.deepEqual(await counts(), { drives: 1, project: 1, task: 1 });
  await client.query('DELETE FROM tasks WHERE id = $1', [task]);
  assert.deepEqual(await counts(), { drives: 1, project: 1, task: 0 });
  await client.query('DELETE FROM projects WHERE id = $1', [project]);
  assert.deepEqual(await counts(), { drives: 0, project: 0, task: 0 });
  const kept = await client.query('SELECT (SELECT count(*)::int FROM documents WHERE id = $1) AS document, (SELECT count(*)::int FROM drives WHERE id = $2) AS drive', [documentA, driveA]);
  assert.deepEqual(kept.rows[0], { document: 1, drive: 1 });
});

test('the mixed-org audit checks the linked project and who linked it', () => {
  const checks = buildChecks();
  const members = new Set(checks.filter((c) => c.orgB === null && c.severity === 'mismatch').map((c) => c.columns[0]));
  for (const table of LINK_TABLES) assert.ok(members.has(`${table}.linked_by`), `${table}.linked_by`);
  const columns = new Set(checks.flatMap((c) => c.columns));
  assert.ok(columns.has('project_drive_links.project_id'), 'project_drive_links.project_id');
  assert.ok(columns.has('project_document_links.project_id'), 'project_document_links.project_id');
});
