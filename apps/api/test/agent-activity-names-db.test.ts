/**
 * Whoever checks what an agent did reads which task or document it was, by
 * name, in the agent's activity and in the workspace audit log: as it is
 * called now, and only for a reader who can open it.
 *
 *   pnpm --filter @deft/api test test/agent-activity-names-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { auditRoutes } = await import('../src/routes/audit.js');
const { loadAgentActivity } = await import('../src/lib/agent-activity.js');
const { closeDb } = await import('../src/lib/db.js');

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
let employeeId: string;
let openTask: string;
let closedTask: string;
let openDocument: string;
let privateDocument: string;

const q = (text: string, values: unknown[]) => fx.client.query(text, values);

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('names', { routes: [{ path: '/api/audit', app: auditRoutes }] });
  const { member, owner, agentUser } = fx.people;
  employeeId = (await q('SELECT id FROM agent_employees WHERE user_id = $1', [agentUser])).rows[0].id;
  const project = randomUUID();
  await q("INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, 'Harbour', 'HRB')", [project, fx.orgId]);
  const task = async (number: number, title: string, metadata: object) => {
    const id = randomUUID();
    await q("INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, metadata) VALUES ($1, $2, $3, $4, $5, 'todo', $6, $7)",
      [id, fx.orgId, project, number, title, member, JSON.stringify(metadata)]);
    return id;
  };
  openTask = await task(1, 'Book the pier', {});
  closedTask = await task(2, 'HIDDENTASK', { visibility: 'restricted' });
  openDocument = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Mooring plan', json: { type: 'doc', content: [] } });
  const drive = await fx.insertDrive({ kind: 'private', name: 'Closed' });
  await fx.addDriveMember(drive, { user: member }, 'full');
  privateDocument = await fx.insertDocument({ driveId: drive, title: 'HIDDENDOC', json: { type: 'doc', content: [] } });

  const act = (action: string, params: object, result: object | null) => q(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, params, result, approval_tier, approval_status, executed_at, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'quick', $8, $9, 'mcp')`,
    [randomUUID(), fx.orgId, owner, employeeId, action, JSON.stringify(params), result && JSON.stringify(result), result ? 'approved' : 'pending', result ? new Date() : null]);
  await act('task_create', { title: 'Old title' }, { id: openTask, title: 'Old title' });
  await act('task_update', { task_id: closedTask }, { task_id: closedTask });
  await act('create_document', { title: 'x' }, { document_id: openDocument });
  await act('create_task', { title: 'Paint the hut' }, null);
  for (const [type, id] of [['task', openTask], ['task', closedTask], ['document', openDocument], ['document', privateDocument]]) {
    await q(`INSERT INTO audit_log (id, org_id, actor_type, actor_id, action, entity_type, entity_id, metadata)
      VALUES ($1, $2, 'agent', $3, $4, $5, $6, '{}')`, [randomUUID(), fx.orgId, agentUser, `create_${type}`, type, id]);
  }
});

after(async () => {
  if (skip) return;
  for (const table of ['agent_actions', 'tasks', 'projects']) await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
  await fx.teardown();
  await closeDb();
});

test('the activity of an agent names the task or document of each action the reader can open', { skip }, async () => {
  const items = await loadAgentActivity({ orgId: fx.orgId, employeeId, viewer: { id: fx.people.owner, role: 'owner' } });
  const named = Object.fromEntries(items.filter((item) => item.kind === 'action').map((item) => [item.label, item.subject]));
  assert.deepEqual(named, {
    'task create': 'HRB-1 Book the pier', 'task update': undefined, 'create document': 'Mooring plan', 'create task': 'Paint the hut',
  });
  assert.doesNotMatch(JSON.stringify(items), /HIDDENTASK/);
});

test('the audit log says which document or task an entry is about, to those who can open it', { skip }, async () => {
  const read = async (viewer: string) => {
    const response = await fx.request(viewer, 'GET', '/api/audit?limit=200');
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.doesNotMatch(body, /HIDDENDOC|HIDDENTASK/);
    return new Map((JSON.parse(body) as Array<{ entity_id: string; entity_title?: string; content_omitted?: true }>).map((row) => [row.entity_id, row]));
  };
  const rows = await read(fx.people.owner);
  assert.equal(rows.get(openTask)?.entity_title, 'HRB-1 Book the pier');
  assert.equal(rows.get(openDocument)?.entity_title, 'Mooring plan');
  for (const id of [closedTask, privateDocument]) {
    assert.equal(rows.get(id)?.content_omitted, true);
    assert.equal(Object.hasOwn(rows.get(id)!, 'entity_title'), false);
  }
});
