// Task rules over HTTP (routes/workflows.ts): the starts, the project of a rule
// and who may read or change one.
// Run: DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-rules-api-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { workflowRoutes } from '../src/routes/workflows.js';
import { taskRulesWorkspace } from './fixtures/task-rules-workspace.js';

let w: Awaited<ReturnType<typeof taskRulesWorkspace>>;
before(async () => { w = await taskRulesWorkspace(); });
after(async () => { await w.clearRules(); await w.end(); await closeDb(); });
beforeEach(async () => { await w.clearRules(); });

const as = (who: string, orgId?: string) => w.as(who, { '/api/workflows': workflowRoutes }, orgId);
const rule = (fields: Record<string, unknown> = {}) => ({
  name: 'Closed', trigger_type: 'task.status_changed', trigger_config: { to_status: 'done' }, action_type: 'add_comment',
  action_config: { kind: 'add_comment', template: 'Done.' }, ...fields,
});
const settings = async (id: string) => (await w.q('SELECT * FROM workflow_rule_settings WHERE rule_id = $1', [id]))[0];

test('a rule can start from a new or an assigned task, in one project or in all', async () => {
  const api = await as(w.P.admin);
  for (const trigger_type of ['task.created', 'task.assigned']) {
    const made = await api('POST', '/api/workflows', rule({ trigger_type, trigger_config: {}, project_id: w.project }));
    assert.equal(made.status, 201, made.text);
    assert.deepEqual([made.body.trigger_type, made.body.project_id, made.body.project_name], [trigger_type, w.project, 'Launch']);
  }
  const everywhere = await api('POST', '/api/workflows', rule());
  assert.deepEqual([everywhere.body.project_id, everywhere.body.project_name], [null, null]);
  const refused: Array<[Record<string, unknown>, number, string]> = [
    [rule({ trigger_type: 'task.deleted' }), 400, 'VALIDATION_ERROR'], [rule({ trigger_config: { to_status: 'finished' } }), 400, 'VALIDATION_ERROR'],
    [rule({ project_id: w.otherProject }), 404, 'PROJECT_NOT_FOUND'], [rule({ project_id: randomUUID() }), 404, 'PROJECT_NOT_FOUND'],
    [rule({ project_id: 7 }), 400, 'VALIDATION_ERROR'], [rule({ name: '' }), 400, 'VALIDATION_ERROR'], [rule({ action_config: 'x' }), 400, 'VALIDATION_ERROR'],
  ];
  for (const [body, status, code] of refused) {
    const res = await api('POST', '/api/workflows', body);
    assert.deepEqual([res.status, res.body.code], [status, code], res.text);
  }
  assert.equal((await w.q('SELECT id FROM workflow_rules WHERE org_id = $1', [w.org])).length, 3);
});

test('an old rule gets a project, and an edit that does not name it keeps it', async () => {
  const id = await w.rule('task.status_changed', { trigger_config: { to_status: 'done' } });
  const api = await as(w.P.admin);
  assert.equal((await api('GET', '/api/workflows')).body[0].project_id, null);
  assert.equal((await api('PATCH', `/api/workflows/${id}`, { project_id: w.secondProject })).body.project_name, 'Website');
  assert.deepEqual([(await settings(id)).project_id, (await settings(id)).saved_by], [w.secondProject, w.P.admin]);
  const paused = await (await as(w.P.owner))('PATCH', `/api/workflows/${id}`, { is_active: false });
  assert.deepEqual([paused.body.is_active, paused.body.project_id], [false, w.secondProject]);
  assert.equal((await settings(id)).saved_by, w.P.owner);
  assert.equal((await api('PATCH', `/api/workflows/${id}`, { project_id: w.otherProject })).status, 404);
  assert.equal((await api('PATCH', `/api/workflows/${id}`, { project_id: null })).body.project_id, null);
  const audit = await w.q(`SELECT action, actor_id FROM audit_log WHERE entity_type = 'task_rule' AND entity_id = $1 ORDER BY created_at`, [id]);
  assert.deepEqual(audit.map((row) => row.action), ['task_rule.changed', 'task_rule.changed', 'task_rule.changed']);
});

test('only an owner or admin of the workspace changes a rule; a guest is shown none', async () => {
  const made = await (await as(w.P.owner))('POST', '/api/workflows', rule({ project_id: w.project }));
  const path = `/api/workflows/${made.body.id}`;
  for (const [name, who] of [['a member', w.P.member], ['a guest', w.P.guest], ['a removed admin', w.P.left], ['an agent', w.P.agent]] as const) {
    const api = await as(who);
    for (const [method, at, body] of [['POST', '/api/workflows', rule()], ['PATCH', path, { is_active: false }], ['DELETE', path, undefined]] as const) {
      assert.equal((await api(method, at, body)).status, 403, `${name}: ${method}`);
    }
  }
  const outside = await as(w.P.outsider, w.otherOrg);
  assert.equal((await outside('PATCH', path, { is_active: false })).status, 404);
  assert.equal((await outside('DELETE', path)).status, 404);
  assert.deepEqual((await outside('GET', '/api/workflows')).body, []);
  assert.deepEqual((await (await as(w.P.guest))('GET', '/api/workflows')).body, []);
  assert.equal((await (await as(w.P.member))('GET', '/api/workflows')).body.length, 1);
  assert.equal((await (await as(w.P.admin))('DELETE', path)).status, 200);
  assert.equal(await settings(made.body.id), undefined);
});
