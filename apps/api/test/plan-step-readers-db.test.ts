// A step of a plan is told to the people who read where the plan came from: its room, the message it was made for and
// the task it was made for. The same whether the plan runs as Defty or was given to an agent. Whoever decides a waiting
// step reads what it asks for.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { agentActions } from '@deft/db/schema';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { contentVisibleActionIds } from '../src/lib/action-content.js';
import { executePlan } from '../src/lib/agent-plans.js';
import { syncApprovalToAttention } from '../src/lib/attention.js';
import { closeDb, db } from '../src/lib/db.js';
import { agentPlanRoutes } from '../src/routes/agent-plans.js';
import { agentRoutes } from '../src/routes/agent.js';
import { handlePlanExecutor } from '../src/workers/handlers/plan-executor.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const org = randomUUID();
/** Mia makes the plans. Adam is in her private room, Theo is given the restricted task; Olive, Una and Max are in neither. Lea has left. */
const people = {
  olive: { id: randomUUID(), role: 'owner', active: true }, una: { id: randomUUID(), role: 'admin', active: true },
  adam: { id: randomUUID(), role: 'admin', active: true }, theo: { id: randomUUID(), role: 'admin', active: true },
  mia: { id: randomUUID(), role: 'member', active: true }, max: { id: randomUUID(), role: 'member', active: true },
  gina: { id: randomUUID(), role: 'guest', active: true }, lea: { id: randomUUID(), role: 'member', active: false },
};
type Person = keyof typeof people;
const readers = (Object.keys(people) as Person[]).filter((name) => people[name].active);
const scout = { employee: randomUUID(), user: randomUUID() };
const rooms = { den: randomUUID(), hall: randomUUID() };
const message = randomUUID(), project = randomUUID(), task = randomUUID();
/** Where a plan came from. */
const origins = {
  room: { conversation: rooms.den, context: {} },
  message: { conversation: null, context: { source_message_id: message } },
  task: { conversation: null, context: { task_id: task, created_via: 'api' } },
  hall: { conversation: rooms.hall, context: { created_via: 'api' } },
  nothing: { conversation: null, context: { created_via: 'api' } },
} as const;
type Origin = keyof typeof origins;
let client: pg.Client;
let seeded = false;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q("INSERT INTO orgs(id,name,slug) VALUES($1,'Plan steps',$2)", [org, `plan-steps-${org}`]);
  seeded = true;
  for (const [name, { id, role, active }] of Object.entries(people)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, name]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,$5)', [randomUUID(), org, id, role, active]);
  }
  await q("INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,'Scout','agent',true,$3)", [scout.user, `${scout.user}@example.test`, scout.employee]);
  await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), org, scout.user, 'member']);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by,max_daily_actions)
    VALUES($1,$2,$3,'Scout',$4,'custom','Made-up agent.','standard',true,true,'custom_mcp',$5,500)`, [scout.employee, org, scout.user, `scout-${scout.employee}`, people.olive.id]);
  for (const [name, id] of Object.entries(rooms)) {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, org, name, name === 'hall' ? 'public' : 'private', people.mia.id]);
    const seats = [people.mia.id, people.adam.id, people.lea.id, scout.user, ...(name === 'hall' ? [people.gina.id] : [])];
    for (const seat of seats) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, seat]);
  }
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Please plan this.')", [message, org, rooms.den, people.mia.id]);
  await q("INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Garden',$3,$4)", [project, org, `G${org.slice(0, 5).toUpperCase()}`, people.mia.id]);
  await q(`INSERT INTO tasks(id,org_id,project_id,title,number,created_by,assignee_id,metadata) VALUES($1,$2,$3,'Restricted',1,$4,$5,'{"visibility":"restricted"}')`,
    [task, org, project, people.mia.id, people.theo.id]);
});

after(async () => {
  if (seeded) {
    await q('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [Object.values(rooms)]);
    await q('DELETE FROM task_activity WHERE org_id=$1', [org]);
    for (const table of ['attention_items', 'agent_action_approvers', 'action_receipts', 'agent_actions', 'agent_plans', 'notifications', 'job_queue', 'tasks', 'projects', 'messages', 'spaces', 'org_members', 'agent_employees']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    }
    await q('DELETE FROM orgs WHERE id=$1', [org]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[...Object.values(people).map(({ id }) => id), scout.user]]);
  }
  await client?.end();
  await closeDb();
});

const viewer = (name: Person) => ({ id: people[name].id, org_id: org, role: people[name].role });
const words = 'Words of the step';

async function step(kind: { by?: 'agent' | 'defty'; origin: Origin; status?: 'pending' | 'approved' | 'rejected'; asker?: 'mia' | 'lea' | 'gina'; stored?: object; names?: object }): Promise<string> {
  const { by = 'agent', origin, status = 'approved', asker = 'mia', stored, names } = kind;
  const [plan, id] = [randomUUID(), randomUUID()];
  const employee = by === 'agent' ? scout.employee : null;
  const { conversation, context } = origins[origin];
  await q(`INSERT INTO agent_plans(id,org_id,user_id,agent_employee_id,conversation_id,title,steps,status,current_step,context)
    VALUES($1,$2,$3,$4,$5,'A plan','[]','paused',0,$6)`, [plan, org, people[asker].id, employee, conversation, JSON.stringify(stored ?? context)]);
  // The step's own row names the plan's conversation, never the message or the task the plan was made for.
  await q(`INSERT INTO agent_actions(id,org_id,user_id,agent_employee_id,conversation_id,source,plan_id,plan_step_id,action,params,approval_tier,approval_status,executed_at)
    VALUES($1,$2,$3,$4,$5,'plan',$6,'one','create_task',$7,'quick',$8,$9)`, [id, org, people[asker].id, employee, conversation, plan,
    JSON.stringify({ title: words, resolved_project_id: project, ...names }), status, status === 'pending' ? null : new Date()]);
  return id;
}
const told = async (id: string) => {
  const answers = await Promise.all(readers.map(async (name) => (await contentVisibleActionIds(viewer(name), [id])).has(id)));
  return readers.filter((_, i) => answers[i]);
};

test('a step is told to who reads where its plan came from, whoever it runs as', { skip }, async (t) => {
  // Members other than its maker are told an agent's step only by a result that names what it made, and Defty's only as people who read its room.
  const expected: Record<Origin, { agent: Person[]; defty: Person[] }> = {
    room: { agent: ['adam', 'mia'], defty: ['adam', 'mia'] },
    message: { agent: ['adam', 'mia'], defty: ['adam', 'mia'] },
    task: { agent: ['theo', 'mia'], defty: ['theo', 'mia'] },
    hall: { agent: ['olive', 'una', 'adam', 'theo', 'mia'], defty: ['olive', 'una', 'adam', 'theo', 'mia', 'max', 'gina'] },
    nothing: { agent: ['olive', 'una', 'adam', 'theo', 'mia'], defty: ['olive', 'una', 'adam', 'theo', 'mia', 'max', 'gina'] },
  };
  for (const origin of Object.keys(origins) as Origin[]) for (const by of ['agent', 'defty'] as const) for (const status of ['approved', 'rejected', 'pending'] as const) {
    await t.test(`${by}, ${origin}, ${status}`, async () => assert.deepEqual(await told(await step({ by, origin, status })), expected[origin][by]));
  }
});

function appAs(name: Person) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user' as never, { ...viewer(name), email: `${name}@example.test` } as never); await next(); });
  app.route('/api/agent-plans', agentPlanRoutes);
  app.route('/api/agent', agentRoutes);
  return app;
}
const post = (name: Person, path: string, body: unknown = {}) => appAs(name).request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function absentFromLists(ids: string[]) {
  for (const name of ['gina', 'max'] as const) {
    const response = await appAs(name).request('/api/agent/actions');
    assert.equal(response.status, 200);
    const rows = await response.json() as { id: string }[];
    assert.deepEqual(rows.filter(row => ids.includes(row.id)).map(row => row.id), [], name);
  }
}

test('when Lea leaves, the owner and admins decide her task step and only Adam decides her private room step', { skip }, async () => {
  const waiting = (origin: Origin) => step({ origin, status: 'pending', asker: 'lea' });
  const forTask = await waiting('task'), inRoom = await waiting('room'), assigned = await waiting('task');
  await q('INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) VALUES($1,$2,$3,$4)', [randomUUID(), org, assigned, people.una.id]);
  const admins: Person[] = ['olive', 'una', 'adam', 'theo'];
  assert.deepEqual(await told(forTask), admins);
  assert.deepEqual(await told(inRoom), ['adam']);
  assert.deepEqual(await told(assigned), ['una', 'theo']);
  for (const name of readers) {
    const response = await appAs(name).request('/api/agent/actions/pending');
    assert.equal(response.status, 200);
    const { actions } = await response.json() as { actions: { id: string; params: { title?: string } }[] };
    for (const [id, decides] of [[forTask, admins.includes(name)], [inRoom, name === 'adam'], [assigned, name === 'una']] as const) {
      const row = actions.find(action => action.id === id);
      assert.equal(row?.params.title, decides ? words : undefined, name);
    }
  }
  await absentFromLists([forTask, inRoom, assigned]);
});

test('an owner or admin who decides on somebody\'s plan is answered with its id and status, its maker with the plan', { skip }, async (t) => {
  const steps = JSON.stringify([{ id: 'one', tool: 'create_task', description: words, params: { title: words, resolved_project_id: project }, status: 'pending' }]);
  // Una is in neither the room nor the task, Theo is not in the room, Adam cannot open the task.
  for (const [origin, name] of [['room', 'una'], ['room', 'theo'], ['message', 'una'], ['task', 'una'], ['task', 'adam'], ['hall', 'olive']] as const) await t.test(`${origin}, ${name}`, async () => {
    const plan = randomUUID();
    const { conversation, context } = origins[origin];
    await q(`INSERT INTO agent_plans(id,org_id,user_id,conversation_id,title,description,steps,status,current_step,error,context)
      VALUES($1,$2,$3,$4,$5,$5,$6,'paused',0,$5,$7)`, [plan, org, people.mia.id, conversation, words, steps, JSON.stringify(context)]);
    for (const [verb, status] of [['approve', 'approved'], ['abort', 'failed']] as const) {
      const answer = await post(name, `/api/agent-plans/${plan}/${verb}`);
      assert.equal(answer.status, 200, await answer.clone().text());
      assert.deepEqual(await answer.json(), { id: plan, status }, verb);
    }
    await q("UPDATE agent_plans SET status='paused' WHERE id=$1", [plan]);
    for (const verb of ['approve', 'abort'] as const) {
      const answer = await (await post('mia', `/api/agent-plans/${plan}/${verb}`)).json() as { title: string; steps: { description: string }[] };
      assert.deepEqual([answer.title, answer.steps[0]?.description], [words, words], verb);
    }
  });
});

test('Mia and Theo read the steps of child plans made for the restricted task', { skip }, async () => {
  const write = { id: 'order', tool: 'create_task', description: 'Order', params: { title: words, resolved_project_id: project } };
  const child = (steps: unknown[]) => ({ id: 'next', tool: 'create_plan', description: 'Plan',
    params: { title: 'Next plan', steps, task_id: randomUUID(), origin_task_id: randomUUID() } });
  let plan: string = randomUUID();
  await q(`INSERT INTO agent_plans(id,org_id,user_id,title,steps,status,current_step,context)
    VALUES($1,$2,$3,'Garden',$4,'approved',0,$5)`, [plan, org, people.mia.id, JSON.stringify([child([child([write])])]), origins.task.context]);
  for (let depth = 0; depth < 2; depth++) {
    await executePlan(plan, org, people.mia.id);
    const { rows: [made] } = await q(`SELECT context->'next'->'result'->>'plan_id' AS id FROM agent_plans WHERE id=$1`, [plan]);
    assert.ok(made.id);
    plan = made.id;
    const { rows: [draft] } = await q("UPDATE agent_plans SET status='approved' WHERE id=$1 RETURNING context", [plan]);
    assert.deepEqual(draft.context, { created_via: 'api', origin_task_id: task });
  }
  await executePlan(plan, org, people.mia.id);
  const { rows } = await q('SELECT id FROM agent_actions WHERE plan_id=$1', [plan]);
  assert.equal(rows.length, 1);
  assert.deepEqual(await told(rows[0].id), ['theo', 'mia']);
  await absentFromLists([rows[0].id]);
});

test('every address that shows a step holds its words back alike', { skip }, async (t) => {
  for (const origin of ['room', 'task'] as const) await t.test(origin, async () => {
    const title = `Order seeds ${randomUUID()}`;
    const made = await post('mia', '/api/agent-plans', {
      title: 'Spring', agent_employee_id: scout.employee, ...(origin === 'room' ? { conversation_id: rooms.den } : { task_id: task }),
      steps: [{ id: 'one', description: 'Order', tool: 'create_task', params: { title, project_id: project, project_name: 'Garden' } }],
    });
    assert.equal(made.status, 201, await made.clone().text());
    const { id: plan } = await made.json() as { id: string };
    const approved = await post('mia', `/api/agent-plans/${plan}/approve`);
    assert.equal(approved.status, 200, await approved.text());
    await handlePlanExecutor({ id: randomUUID(), name: 'plan-executor', data: { planId: plan, orgId: org, userId: people.mia.id }, attempts: 1 } as never);
    const { rows: [run] } = await q('SELECT id, approval_status, error, agent_employee_id FROM agent_actions WHERE plan_id=$1', [plan]);
    assert.equal(run?.agent_employee_id, scout.employee, JSON.stringify(run));
    const allowed: Person = origin === 'room' ? 'adam' : 'theo';
    for (const path of ['/api/agent/actions', `/api/agent/actions/${run.id}`, `/api/agent/actions/${run.id}/receipt`]) {
      const answers = await Promise.all((['olive', 'una', 'mia', allowed] as const).map(async (name) => {
        const answer = await appAs(name).request(path);
        return [name, answer.status, (await answer.text()).includes(title)];
      }));
      assert.deepEqual(answers, [['olive', 200, false], ['una', 200, false], ['mia', 200, true], [allowed, 200, true]], path);
    }
  });
});

test('a waiting step is assigned to the owner and admins, and told to those of them who read its rooms', { skip }, async (t) => {
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), rooms.den, people.gina.id]);
  for (const [by, asker] of [['agent', 'lea'], ['defty', 'lea'], ['defty', 'gina']] as const) await t.test(`${by}, asked by ${asker}`, async () => {
    for (const origin of ['room', 'message'] as const) {
      const id = await step({ by, origin, asker, status: 'pending', names: { task_id: task } });
      const [action] = await db.select().from(agentActions).where(eq(agentActions.id, id));
      await syncApprovalToAttention(action!, { deliver: false });
      const { rows } = await q('SELECT user_id FROM agent_action_approvers WHERE action_id=$1', [id]);
      assert.deepEqual(rows.map((row) => row.user_id).sort(), (['olive', 'una', 'adam', 'theo'] as const).map((name) => people[name].id).sort());
      // Adam cannot open the task it names: he reads it as one of those who decide it.
      const expected: Person[] = [...(by === 'defty' ? ['adam', 'mia'] as const : ['adam'] as const), ...(asker === 'gina' ? ['gina'] as const : [])];
      assert.deepEqual(await told(id), expected, `${origin}, waiting`);
      // The workspace's own list of members says who decides, not the role a session still carries.
      for (const role of ['guest', undefined]) assert.ok((await contentVisibleActionIds({ ...viewer('adam'), role }, [id])).has(id), `${origin}, ${role}`);
      await q("UPDATE agent_actions SET approval_status='rejected' WHERE id=$1", [id]);
      assert.deepEqual(await told(id), expected, `${origin}, decided`);
    }
  });
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [rooms.den, people.gina.id]);
});

test('a step does not replace what its plan was made for', { skip }, async () => {
  const write = { id: 'write', tool: 'create_task', description: 'Order', params: { title: words, resolved_project_id: project } };
  for (const key of ['task_id', 'origin_task_id'] as const) for (const tool of ['read_document', 'create_task'] as const) {
    const plan = randomUUID();
    const context = { [key]: task, created_via: 'api' };
    await q(`INSERT INTO agent_plans(id,org_id,user_id,title,steps,status,current_step,context) VALUES($1,$2,$3,'Garden',$4,'approved',0,$5)`,
      [plan, org, people.mia.id, JSON.stringify([write, { id: key, tool, description: 'Next', params: {} }]), context]);
    await executePlan(plan, org, people.mia.id);
    const { rows: [after] } = await q('SELECT context, status FROM agent_plans WHERE id=$1', [plan]);
    assert.equal(after.context[key], task, `${key}, ${tool}`);
    const { rows } = await q('SELECT id FROM agent_actions WHERE plan_id=$1', [plan]);
    assert.equal(rows.length, 1);
    assert.deepEqual(await told(rows[0].id), ['theo', 'mia'], `${key}, ${tool}`);
  }
  for (const [key, value] of [['source_message_id', message], ['created_via', 'api']] as const) {
    const plan = randomUUID();
    await q(`INSERT INTO agent_plans(id,org_id,user_id,title,steps,status,current_step,context) VALUES($1,$2,$3,'Garden',$4,'approved',0,$5)`,
      [plan, org, people.mia.id, JSON.stringify([{ id: key, tool: 'read_document', description: 'Next', params: {} }]), { source_message_id: message, created_via: 'api' }]);
    await executePlan(plan, org, people.mia.id);
    const { rows: [after] } = await q('SELECT context FROM agent_plans WHERE id=$1', [plan]);
    assert.equal(after.context[key], value, key);
  }
  for (const by of ['agent', 'defty'] as const) {
    for (const key of ['task_id', 'origin_task_id']) for (const value of [{ result: null }, [task], null, 7]) {
      assert.deepEqual(await told(await step({ by, origin: 'task', stored: { [key]: value, created_via: 'api' } })), ['mia'], `${by}, ${key}, ${JSON.stringify(value)}`);
    }
  }
});
