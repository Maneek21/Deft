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
  await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1)', [fx.orgId]);
  for (const table of ['agent_actions', 'messages', 'tasks', 'projects']) await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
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

test('a deleted task, or one of a deleted project, has no name in the activity of an agent, and keeps it in the audit log', { skip }, async () => {
  const { owner, member, agentUser } = fx.people;
  const gone: string[] = [];
  for (const [n, deletedTask, deletedProject] of [[1, true, false], [2, false, true]] as const) {
    const project = randomUUID(), task = randomUUID();
    await q('INSERT INTO projects (id, org_id, name, prefix, is_deleted) VALUES ($1, $2, $3, $4, $5)', [project, fx.orgId, `Gone ${n}`, `GON${'AB'[n - 1]}`, deletedProject]);
    await q("INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, is_deleted) VALUES ($1, $2, $3, $4, 'Sold the boat', 'todo', $5, $6)", [task, fx.orgId, project, n, member, deletedTask]);
    await q(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, params, result, approval_tier, approval_status, executed_at, source)
      VALUES ($1, $2, $3, $4, 'delete_task', '{}', $5, 'quick', 'approved', NOW(), 'mcp')`, [randomUUID(), fx.orgId, owner, employeeId, JSON.stringify({ task_id: task })]);
    await q(`INSERT INTO audit_log (id, org_id, actor_type, actor_id, action, entity_type, entity_id, metadata) VALUES ($1, $2, 'agent', $3, 'delete_task', 'task', $4, '{}')`, [randomUUID(), fx.orgId, agentUser, task]);
    gone.push(task);
  }
  const items = (await loadAgentActivity({ orgId: fx.orgId, employeeId, viewer: { id: owner, role: 'owner' }, limit: 100 })).filter((item) => item.kind === 'action' && item.label === 'delete task');
  assert.deepEqual(items.map((item) => item.kind === 'action' && item.subject), [undefined, undefined]);
  const log = await (await fx.request(owner, 'GET', '/api/audit?limit=200')).json() as Array<{ entity_id: string; entity_title?: string }>;
  assert.deepEqual(gone.map((id) => log.find((row) => row.entity_id === id)?.entity_title), ['GONA-1 Sold the boat', 'GONB-2 Sold the boat']);
});

test('the title of a task an agent asks to make is read by the person who asked and those who can see its project', { skip }, async () => {
  const { owner, member, member2, guest, agentUser } = fx.people;
  const project = async (name: string, options: { space?: string; deleted?: boolean } = {}) => {
    const id = randomUUID();
    await q('INSERT INTO projects (id, org_id, name, prefix, is_deleted) VALUES ($1, $2, $3, $4, $5)', [id, fx.orgId, name, id.slice(0, 4).toUpperCase(), options.deleted ?? false]);
    if (options.space) await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), id, options.space]);
    return id;
  };
  // The guest is in `team` with the agent, and not in `other`.
  const shared = await project('Shared', { space: fx.spaces.team });
  const closed = await project('Closed', { space: fx.spaces.other });
  const gone = await project('Gone', { space: fx.spaces.team, deleted: true });
  // What the agent was asked for in `team`.
  const message = randomUUID();
  await q("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'Please')", [message, fx.orgId, fx.spaces.team, agentUser]);
  const ask = (title: string, params: object, { by = agentUser, status = 'pending', error = null as string | null } = {}) => q(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, action, params, approval_tier, approval_status, error, executed_at, source)
     VALUES ($1, $2, $3, $4, $5, 'task_create', $6, 'quick', $7, $8, $9, 'mcp')`,
    [randomUUID(), fx.orgId, by, employeeId, message, JSON.stringify({ title, ...params }), status, error, error ? new Date() : null]);
  await ask('In shared', { project_id: shared });
  await ask('In shared, refused', { resolved_project_id: shared }, { status: 'rejected' });
  await ask('In shared, failed', { project_id: shared }, { status: 'approved', error: 'Not made' });
  await ask('In closed', { project_id: closed });
  await ask('In gone', { project_id: gone });
  await ask('Nowhere named', {});
  await ask('Restricted', { project_id: shared, metadata: { visibility: 'restricted' } });
  await ask('Asked by member2', { project_id: shared, visibility: 'restricted' }, { by: member2 });
  await ask('Asked by member2, nowhere named', {}, { by: member2 });
  await ask('Asked by guest', {}, { by: guest });

  const titles = async (id: string, role: string) => (await loadAgentActivity({ orgId: fx.orgId, employeeId, viewer: { id, role }, limit: 100 }))
    .flatMap((item) => item.kind === 'action' && item.label === 'task create' && item.subject && !item.subject.startsWith('HRB-') ? [item.subject] : []).sort();
  const inShared = ['In shared', 'In shared, failed', 'In shared, refused'];
  assert.deepEqual(await titles(guest, 'guest'), ['Asked by guest', ...inShared]);
  assert.deepEqual(await titles(member2, 'member'), ['Asked by member2', 'Asked by member2, nowhere named', 'In closed', ...inShared]);
  // Everyone but a guest sees every project of the workspace.
  assert.deepEqual(await titles(member, 'member'), ['In closed', ...inShared]);
  assert.deepEqual(await titles(owner, 'owner'), ['In closed', ...inShared]);
});

test('a guest reads the title of a task an agent asks to make in a project they lead or share a room with', { skip }, async () => {
  const { owner, member, member2, agentUser } = fx.people;
  const guests = { task: await fx.addPerson({ role: 'guest' }), room: await fx.addPerson({ role: 'guest' }), lead: await fx.addPerson({ role: 'guest' }), asker: await fx.addPerson({ role: 'guest' }) };
  // Everyone here is in `team`, where the agent was asked; the project is linked to `other`.
  for (const [space, guest] of [...Object.values(guests).map((id) => [fx.spaces.team, id]), [fx.spaces.other, guests.room]]) {
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), space, guest]);
  }
  const message = randomUUID();
  await q("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'Please')", [message, fx.orgId, fx.spaces.team, agentUser]);
  const project = randomUUID();
  await q("INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Pier', 'PIR', $3)", [project, fx.orgId, guests.lead]);
  await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), project, fx.spaces.other]);
  // These two guests see the project through one task of their own.
  for (const [number, assignee] of [[1, guests.task], [2, guests.asker]] as const) {
    await q("INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, assignee_id) VALUES ($1, $2, $3, $4, 'Own task', 'todo', $5, $6)",
      [randomUUID(), fx.orgId, project, number, member, assignee]);
  }
  for (const [title, by] of [['Agent asks in Pier', agentUser], ['Guest asks in Pier', guests.asker]] as const) {
    await q(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, action, params, approval_tier, approval_status, source)
      VALUES ($1, $2, $3, $4, $5, 'task_create', $6, 'quick', 'pending', 'mcp')`, [randomUUID(), fx.orgId, by, employeeId, message, JSON.stringify({ title, project_id: project })]);
  }
  const titles = async (id: string, role: string) => (await loadAgentActivity({ orgId: fx.orgId, employeeId, viewer: { id, role }, limit: 100 }))
    .flatMap((item) => item.subject?.endsWith('asks in Pier') ? [item.subject] : []).sort();
  const both = ['Agent asks in Pier', 'Guest asks in Pier'];
  assert.deepEqual({
    task: await titles(guests.task, 'guest'), asker: await titles(guests.asker, 'guest'), room: await titles(guests.room, 'guest'),
    lead: await titles(guests.lead, 'guest'), member: await titles(member2, 'member'), owner: await titles(owner, 'owner'),
  }, { task: [], asker: ['Guest asks in Pier'], room: both, lead: both, member: both, owner: both });
});
