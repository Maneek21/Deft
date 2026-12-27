// Task rules over HTTP (routes/workflows.ts): the starts, the project of a rule
// and who may read or change one.
// Run: DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-rules-api-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { publicFetchDeps } from '../src/lib/public-http-fetch.js';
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

test('the list takes as many queries for one rule as for twenty-five', async () => {
  const api = await as(w.P.admin);
  publicFetchDeps.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const make = async () => {
    const made = await api('POST', '/api/workflows', rule({ web_address: 'https://hooks.example.com/deft' }));
    assert.equal(made.status, 201, made.text);
  };
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  const count = async () => {
    let queries = 0;
    proto.query = function (this: pg.Client, ...args: unknown[]) {
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string }).text ?? '';
      if (!text.startsWith('SET ')) queries += 1;
      return original.apply(this, args);
    };
    try {
      const { body } = await api('GET', '/api/workflows');
      return { rules: body.length, stopped: [...new Set(body.map((one: any) => one.web_address.stopped))], queries };
    } finally {
      proto.query = original;
    }
  };
  await make();
  const one = await count();
  for (let more = 0; more < 24; more += 1) await make();
  assert.deepEqual(await count(), { rules: 25, stopped: [null], queries: one.queries });
  assert.equal(one.rules, 1);
  await w.q(`UPDATE workflow_rule_settings SET saved_by = $2 WHERE org_id = $1`, [w.org, w.P.member]);
  assert.deepEqual((await count()).stopped, ['saver'], 'and still says when who saved it is no longer an owner or admin');
});

test('a rule says which of its steps lost their person or label, as the worker would find it', async () => {
  const api = await as(w.P.admin);
  const label = randomUUID();
  await w.q(`INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, 'Stage', '#333333')`, [label, w.org]);
  const steps = (...actions: object[]) => rule({ action_type: 'composite', action_config: { actions } });
  const whole = await api('POST', '/api/workflows', steps({ kind: 'assign_to', user_id: w.P.member }, { kind: 'add_label', label_id: label }, { kind: 'add_comment', template: 'Hello' }));
  assert.equal(whole.status, 201, whole.text);
  assert.deepEqual(whole.body.gone_steps, []);
  const mixed = await api('POST', '/api/workflows', steps({ kind: 'notify', user_id: label }));
  assert.deepEqual(mixed.body.gone_steps, ['notify'], 'a label is not a person');
  const gone = await api('POST', '/api/workflows', steps({ kind: 'notify', user_id: w.P.left }, { kind: 'assign_to', user_id: w.P.member }));
  assert.equal(gone.status, 201, gone.text);
  await w.q('DELETE FROM labels WHERE id = $1', [label]);
  const listed = new Map<string, string[]>((await api('GET', '/api/workflows')).body.map((one: any) => [one.id, one.gone_steps]));
  assert.deepEqual([listed.get(whole.body.id), listed.get(gone.body.id)], [['add_label'], ['notify']]);
});

test('a rule of a deleted project can be edited and given another one', async () => {
  const api = await as(w.P.admin);
  const [gone, alsoGone] = [randomUUID(), randomUUID()];
  await w.q(`INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $3, 'Old', 'RUO'), ($2, $3, 'Older', 'RUP')`, [gone, alsoGone, w.org]);
  const { body: made } = await api('POST', '/api/workflows', rule({ project_id: gone }));
  assert.equal(made.project_deleted, false);
  await w.q('UPDATE projects SET is_deleted = true WHERE id = ANY($1)', [[gone, alsoGone]]);
  const path = `/api/workflows/${made.id}`;
  const renamed = await api('PATCH', path, { ...rule({ name: 'Renamed' }), project_id: gone });
  assert.equal(renamed.status, 200, renamed.text);
  assert.deepEqual([renamed.body.name, renamed.body.project_id, renamed.body.project_name, renamed.body.project_deleted], ['Renamed', gone, 'Old', true]);
  assert.deepEqual([(await api('PATCH', path, { project_id: alsoGone })).status, (await settings(made.id)).project_id], [404, gone], 'another deleted project');
  assert.equal((await api('POST', '/api/workflows', rule({ project_id: gone }))).status, 404, 'a new rule');
  const moved = await api('PATCH', path, { project_id: w.project });
  assert.deepEqual([moved.body.project_name, moved.body.project_deleted], ['Launch', false]);
});
