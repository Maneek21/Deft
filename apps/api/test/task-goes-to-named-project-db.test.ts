/**
 * A new task goes to the project that is named, or to the only one there is.
 * With several and none named clearly, no task is made and the answer says how
 * to name one. The same for an agent, a person's own AI app and a plan's step.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-goes-to-named-project-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, beforeEach, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { approveAction } from '../src/lib/agent-approval-resolver.js';
import { executePlan } from '../src/lib/agent-plans.js';
import { closeDb } from '../src/lib/db.js';
import { deftyConversationAudience, taskAudience } from '../src/lib/defty-audience.js';
import { queueDeftyCreateTaskCapture } from '../src/lib/defty-capture.js';
import { pollPendingWork, requestHumanApproval } from '../src/lib/mcp-tools/cooperative.js';
import { humanApprovalGet, humanApprovalList, humanResolveProject, humanResolveTargets, humanTaskCreate, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { fetchUnread } from '../src/lib/mcp-tools/messages.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { executeTaskCreate, taskCreate } from '../src/lib/mcp-tools/writes.js';
import { resolveProjectTarget } from '../src/lib/resolve-project-target.js';
import { createTaskBundle } from '../src/lib/task-bundle.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;

let ws: Workspace;
let agent: Awaited<ReturnType<Workspace['agent']>>;
let mia: string;

beforeEach(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Projects');
  mia = await ws.person('Mia Member');
  agent = await ws.agent('Helper', mia);
});
afterEach(async () => {
  if (options.skip) return;
  await ws.run(sql`DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = ${ws.orgId})`);
  for (const table of ['action_receipts', 'agent_actions', 'work_intents', 'agent_plans', 'oauth_audit_events']) {
    await ws.run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`);
  }
  await ws.drop();
});
after(closeDb);

let made = 0;
async function project(name: string, more: { prefix?: string; rooms?: string[]; archived?: boolean; deleted?: boolean } = {}) {
  const id = randomUUID();
  await ws.run(sql`INSERT INTO projects (id, org_id, name, prefix, is_archived, is_deleted)
    VALUES (${id}, ${ws.orgId}, ${name}, ${more.prefix ?? `P${++made}`}, ${more.archived ?? false}, ${more.deleted ?? false})`);
  for (const room of more.rooms ?? []) await ws.run(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${id}, ${room})`);
  return id;
}

type Asked = { project_id?: string; project_name?: string; project_identifier?: string; idempotency_key?: string };
type Outcome = { project: string | null; text: string; named?: string };

async function tasksMade() {
  return (await ws.run(sql`SELECT id, project_id FROM tasks WHERE org_id = ${ws.orgId} ORDER BY created_at`)).rows as Array<{ id: string; project_id: string }>;
}
/** Where the new task went, and what the answer says. */
async function outcome(result: ToolResult, before: number): Promise<Outcome> {
  const text = result.content[0]?.text ?? '';
  const tasks = await tasksMade();
  if (result.isError) {
    assert.equal(tasks.length, before, `an error made a task: ${text}`);
    return { project: null, text };
  }
  return { project: tasks.length > before ? tasks.at(-1)!.project_id : null, text, named: JSON.parse(text).project_name };
}

const agentContext = async (more: { room?: string; trust?: ToolContext['trust_level'] } = {}): Promise<ToolContext> => ({
  org_id: ws.orgId, employee_id: agent.id, employee_slug: `helper-${agent.id}`, trust_level: more.trust ?? 'autonomous',
  ...(more.room ? { room: { audience: await deftyConversationAudience(ws.orgId, more.room, agent.userId), lookups: 'members' } } : {}),
} as ToolContext);
const title = 'Pick a name';

const byAgent = async (asked: Asked, room?: string) => {
  const before = (await tasksMade()).length;
  return outcome(await taskCreate({ caller_employee_slug: `helper-${agent.id}`, title, ...asked } as never, await agentContext({ room })), before);
};
const appContext = (userId = mia, role: HumanToolContext['role'] = 'member'): HumanToolContext => ({
  org_id: ws.orgId, user_id: userId, role, principal_kind: 'human', scopes: ['read:workspace', 'read:tasks', 'write:tasks'], token_id: `t-${ws.orgId}`,
});
const byApp = async (asked: Asked, userId = mia, role: HumanToolContext['role'] = 'member') => {
  const before = (await tasksMade()).length;
  return outcome(await humanTaskCreate({ title, idempotency_key: randomUUID(), ...asked } as never, appContext(userId, role)), before);
};
const byPlan = async (asked: Asked, runBy: string | null = agent.id, maker = mia): Promise<Outcome> => {
  const before = (await tasksMade()).length, id = randomUUID();
  const step = { id: 's1', description: 'Make the task', tool: 'create_task', status: 'pending', approved_by_user_id: maker, params: { title, ...asked } };
  await ws.run(sql`INSERT INTO agent_plans (id, org_id, user_id, agent_employee_id, status, steps, title, context)
    VALUES (${id}, ${ws.orgId}, ${maker}, ${runBy}, 'approved', ${JSON.stringify([step])}::jsonb, 'Tasks', '{"created_via":"api"}')`);
  const refusal = await executePlan(id, ws.orgId, maker).then(() => null, (error: Error) => error.message);
  const [plan] = (await ws.run(sql`SELECT steps FROM agent_plans WHERE id = ${id}`)).rows as Array<{ steps: Array<{ error?: string }> }>;
  const tasks = await tasksMade();
  return { project: tasks.length > before ? tasks.at(-1)!.project_id : null, text: refusal ?? plan!.steps[0]!.error ?? '' };
};

const roads: Array<[string, (asked: Asked) => Promise<Outcome>]> = [['an agent', byAgent], ["a person's own app", byApp], ["a plan's step", byPlan],
  ["a step of a person's own plan", (asked) => byPlan(asked, null)]];

for (const [who, make] of roads) {
  test(`${who}: the only project is taken without a name`, options, async () => {
    const shop = await project('Shop');
    await project('Old shop', { archived: true });
    await project('Gone shop', { deleted: true });
    assert.equal((await make({})).project, shop);
  });

  test(`${who}: with several projects and no name no task is made, in whatever order they were made`, options, async () => {
    const names = { Shop: await project('Shop', { prefix: 'ZZ' }), Bakery: await project('Bakery', { prefix: 'AA' }) };
    await ws.run(sql`UPDATE projects SET updated_at = now() + interval '1 hour' WHERE id = ${names.Shop}`);
    for (const asked of [{}, { project_name: '' }, { project_name: '  ' }, { project_name: '%' }, { project_name: '_' }, { project_name: 'Garden' }]) {
      const { project: went, text } = await make(asked);
      assert.equal(went, null, JSON.stringify(asked));
      assert.match(text, /Name the project/, JSON.stringify(asked));
      if (make === byAgent || make === byApp) assert.match(text, /Name the project .+Bakery .+Shop /, JSON.stringify(asked));
    }
  });

  test(`${who}: the exact name comes first, also when a longer one contains it`, options, async () => {
    await project('Website Bakery');
    const website = await project('Website');
    await project('New Website');
    assert.equal((await make({ project_name: 'Website' })).project, website);
    assert.equal((await make({ project_name: '  wEBSITE ' })).project, website);
  });

  test(`${who}: a part of a name is not taken for the project`, options, async () => {
    await project('Bakery website');
    await project('Innova');
    for (const project_name of ['bakery', 'website', 'nova', 'Bakery website 2']) {
      const { project: went, text } = await make({ project_name });
      assert.equal(went, null, project_name);
      assert.match(text, /Name the project/, project_name);
    }
  });

  test(`${who}: a name is not taken for the key of another project`, options, async () => {
    const acme = await project('SEO Acme', { prefix: 'SEO' });
    await project('SEO Birch', { prefix: 'SEOB' });
    assert.equal((await make({ project_name: 'SEO' })).project, null);
    assert.equal((await make({ project_name: 'SEO Acme' })).project, acme);
  });

  test(`${who}: two projects of the same name need the id`, options, async () => {
    await project('Shop');
    await project('shop');
    assert.equal((await make({ project_name: 'Shop' })).project, null);
  });

  test(`${who}: the name of an archived project is not taken for a longer one`, options, async () => {
    await project('Website', { archived: true });
    await project('Website Bakery');
    await project('Shop');
    assert.equal((await make({ project_name: 'Website' })).project, null);
  });

  test(`${who}: letters outside English are letters too`, options, async () => {
    const mueller = await project('Müller');
    await project('Möller');
    assert.equal((await make({ project_name: 'müller' })).project, mueller);
    assert.equal((await make({ project_name: 'mller' })).project, null);
  });
}

test('the answer says how to name the project, and works when it is followed at once', options, async () => {
  const shop = await project('Shop');
  await project('Bakery');
  for (const make of [byAgent, byApp]) {
    const key = randomUUID();
    const refused = await make({ idempotency_key: key });
    assert.match(refused.text, /^task_create: No task was made\. Name the project this task goes to: .+ send its id as project_id\. Here you can use: Bakery \(.+\), Shop \(.+\)\. If the project of the request is not in this list, do not choose another one: ask which project is meant/);
    assert.ok(refused.text.includes(shop));
    const done = await make({ idempotency_key: key, project_id: shop });
    assert.deepEqual([done.project, done.named], [shop, 'Shop']);
  }
});

test('a repeated request of an app keeps the project of the first one', options, async () => {
  const shop = await project('Shop');
  const key = randomUUID();
  assert.equal((await byApp({ idempotency_key: key })).project, shop);
  await project('Bakery');
  const again = await byApp({ idempotency_key: key });
  assert.equal(again.named, 'Shop');
  assert.equal((await tasksMade()).length, 1);
});

test('an app may name the key of a project', options, async () => {
  const shop = await project('Shop', { prefix: 'SHOP' });
  await project('Shop two', { prefix: 'TWO' });
  assert.equal((await byApp({ project_identifier: 'shop' })).project, shop);
  assert.equal((await byApp({ project_identifier: 'SHOP-12' })).project, shop);
  assert.equal((await byApp({ project_identifier: 'SHOP', project_name: 'shop' })).project, shop);
  assert.equal((await byApp({ project_identifier: 'SHOP', project_name: 'Shop two' })).project, null, 'the two do not agree');
  for (const project_identifier of ['SH', '-12', 'Shop two', 'Shop-two']) assert.equal((await byApp({ project_identifier })).project, null, project_identifier);
  // A key says one project only: not another whose name is the same word.
  await ws.run(sql`UPDATE projects SET is_archived = true WHERE id = ${shop}`);
  await ws.run(sql`UPDATE projects SET name = 'Shop' WHERE prefix = 'TWO' AND org_id = ${ws.orgId}`);
  for (const project_identifier of ['SHOP', 'SHOP-12', '-12']) assert.equal((await byApp({ project_identifier })).project, null, project_identifier);
});

test('a name with a number is not taken for a task of another project', options, async () => {
  const plan = await project('Q4-2026', { prefix: 'PLAN' });
  const quarter = await project('Quarter four', { prefix: 'Q4' });
  assert.equal((await byApp({ project_identifier: 'Q4-2026' })).project, null, 'the name of the one, or a task of the other');
  assert.equal((await byApp({ project_identifier: 'Q4-7' })).project, quarter);
  assert.equal((await byApp({ project_name: 'Q4-2026' })).project, plan);
  await ws.run(sql`UPDATE projects SET is_archived = true WHERE id = ${plan}`);
  assert.equal((await byApp({ project_identifier: 'Q4-2026' })).project, null, 'the closed one keeps its name');
});

test('an id and a name that are two projects make no task', options, async () => {
  const shop = await project('Shop', { prefix: 'SHOP' });
  const bakery = await project('Bakery', { prefix: 'BAK' });
  for (const [who, make] of roads) {
    assert.equal((await make({ project_id: shop, project_name: ' shop ' })).project, shop, who);
    for (const project_name of ['Bakery', 'Garden']) assert.equal((await make({ project_id: shop, project_name })).project, null, `${who}: ${project_name}`);
  }
  // The same words, whether the other name is a project or not.
  for (const make of [byAgent, byApp]) {
    const [known, unknown] = [await make({ project_id: shop, project_name: 'Bakery' }), await make({ project_id: shop, project_name: 'Garden' })];
    assert.equal(known.text, unknown.text);
    assert.match(known.text, /Send only the project_id/);
  }
  assert.equal((await byApp({ project_id: bakery, project_identifier: 'BAK-3' })).project, bakery);
  assert.equal((await byApp({ project_id: bakery, project_identifier: 'SHOP' })).project, null);
});

test("the id in a plan's step is followed", options, async () => {
  const shop = await project('Shop');
  const gone = await project('Old shop', { archived: true });
  for (const [who, make] of roads.slice(2)) {
    assert.equal((await make({ project_id: shop })).project, shop, who);
    for (const project_id of [gone, randomUUID()]) assert.equal((await make({ project_id })).project, null, `${who}: not the only one there is instead`);
  }
  const bakery = await project('Bakery');
  for (const [who, make] of roads.slice(2)) assert.equal((await make({ project_id: bakery })).project, bakery, who);
});

test('the name of one project that is the key of another is a name where a name is asked for', options, async () => {
  const birch = await project('SEO', { prefix: 'BIR' });
  const acme = await project('Acme pages', { prefix: 'SEO' });
  for (const make of [byAgent, byApp, byPlan]) assert.equal((await make({ project_name: 'SEO' })).project, birch);
  assert.equal((await byApp({ project_identifier: 'SEO' })).project, acme);
  const card = await resolveProjectTarget(ws.orgId, { projectName: 'SEO', requesterId: mia });
  assert.equal(card.status, 'ambiguous');
});

test('a new project with the name and the key of an archived one is found, and a picture is written either way', options, async () => {
  const old = await project('Harbour', { prefix: 'HARBOUR' });
  await ws.run(sql`UPDATE projects SET is_archived = true WHERE id = ${old}`);
  const now = await project('Harbour', { prefix: 'HAR2' });
  const found = JSON.parse((await humanResolveProject({ query: 'Harbour' }, appContext())).content[0]!.text);
  assert.deepEqual([found.status, found.selected?.id], ['resolved', now]);
  const tools = await project('\u{1F6E0}\uFE0F Tools', { prefix: 'TOOLS' });
  assert.equal((await byApp({ project_id: tools, project_name: '\u{1F6E0} Tools' })).project, tools);
  assert.equal((await byApp({ project_name: '\u{1F6E0} Tools' })).project, tools);
});

test('a lookup asks when the key of one project is a word in the name of another', options, async () => {
  const acme = await project('Acme search', { prefix: 'SEO' });
  const birch = await project('Birch SEO', { prefix: 'BIR' });
  const found = JSON.parse((await humanResolveProject({ query: 'SEO' }, appContext())).content[0]!.text);
  assert.deepEqual([found.status, found.selected, found.candidates.map((one: { id: string }) => one.id).sort()], ['ambiguous', null, [acme, birch].sort()]);
  assert.equal((await resolveProjectTarget(ws.orgId, { projectName: 'SEO', requesterId: mia })).status, 'ambiguous');
  assert.equal((await byApp({ project_identifier: 'SEO' })).project, acme, 'the field for keys');
});

test('the number of a task of an archived project is no name of another project', options, async () => {
  const acme = await project('Cedar search', { prefix: 'CED' });
  const twelve = await project('CED 12', { prefix: 'TWE' });
  const found = async (projectName: string) => {
    const answer = await resolveProjectTarget(ws.orgId, { projectName, requesterId: mia });
    return answer.status === 'resolved' ? answer.project.id : null;
  };
  assert.deepEqual([await found('CED-12'), await found('CED-13'), await found('ced 12')], [null, acme, twelve]);
  await ws.run(sql`UPDATE projects SET is_archived = true WHERE id = ${acme}`);
  assert.deepEqual([await found('CED-12'), await found('CED-13'), await found('ced 12')], [null, null, twelve]);
});

test('a key may have a hyphen and a number itself', options, async () => {
  const ab = await project('Abbey', { prefix: 'AB' });
  assert.equal((await byApp({ project_identifier: 'AB-1' })).project, ab, 'a task of it');
  const second = await project('Abbey two', { prefix: 'AB-1' });
  for (const project_identifier of ['AB-1', 'ab-1']) assert.equal((await byApp({ project_identifier })).project, null, 'the project, or a task of the other');
  assert.equal((await byApp({ project_identifier: 'AB-1-7' })).project, second);
  assert.equal((await byApp({ project_identifier: 'AB-2' })).project, ab);
  const look = async (query: string) => JSON.parse((await humanResolveProject({ query }, appContext())).content[0]!.text);
  assert.deepEqual([(await look('AB-1')).selected, (await look('AB-1')).candidates.length], [null, 2]);
  assert.equal((await look('AB-2')).selected.id, ab);
  await ws.run(sql`UPDATE projects SET is_archived = true WHERE id = ${second}`);
  assert.equal((await byApp({ project_identifier: 'AB-1' })).project, null, 'the archived one keeps its key');
  assert.equal((await look('AB-1')).selected, null);
  await ws.run(sql`UPDATE projects SET is_archived = (id = ${ab}) WHERE id IN (${ab}, ${second})`);
  assert.equal((await byApp({ project_identifier: 'AB-1' })).project, null, 'the shorter one keeps its key too');
  assert.equal((await look('AB-1')).selected, null);
  assert.equal((await look('Abbey two')).selected.id, second);
});

test('a new project is found by the name an archived one had', options, async () => {
  await project('Website', { archived: true });
  const website = await project('Website');
  const found = JSON.parse((await humanResolveProject({ query: 'Website' }, appContext())).content[0]!.text);
  assert.deepEqual([found.status, found.selected?.id], ['resolved', website]);
  for (const [who, make] of roads) assert.equal((await make({ project_name: 'Website' })).project, website, who);
});

test('an approved task goes to the project of its id, also when that was renamed since', options, async () => {
  const shop = await project('Shop');
  await project('Bakery');
  const before = (await tasksMade()).length;
  await ws.run(sql`UPDATE projects SET name = 'New shop' WHERE id = ${shop}`);
  const made = await outcome(await executeTaskCreate({ caller_employee_slug: '', title, project_id: shop } as never, await agentContext(), { skipReceipt: true }), before);
  assert.equal(made.project, shop);
});

test('an older card whose name and id are two projects makes no task', options, async () => {
  const shop = await project('Shop');
  const bakery = await project('Bakery');
  const owner = await ws.person('Olga Owner', 'owner');
  const waiting = await agentContext({ trust: 'conservative' });
  // Cards kept the name they came with, once. An id that was found for it could be the one of another project.
  const older = async (project_id: string, project_name: string) => {
    const { approval_id: id } = JSON.parse((await taskCreate({ caller_employee_slug: `helper-${agent.id}`, title, project_id }, waiting)).content[0]!.text) as { approval_id: string };
    await ws.run(sql`UPDATE agent_actions SET params = params || ${JSON.stringify({ project_name })}::jsonb WHERE id = ${id}`);
    await approveAction(id, owner);
    return (await ws.run(sql`SELECT approval_status, coalesce(error, result::text) AS text FROM agent_actions WHERE id = ${id}`)).rows[0] as { approval_status: string; text: string };
  };
  const refused = await older(shop, 'Bakery');
  assert.deepEqual(await tasksMade(), []);
  // Others than the agent read it: it names no project.
  assert.match(refused.text, /the project is not clear\. Ask the agent to propose the task again with its project\./);
  assert.doesNotMatch(refused.text, /Shop|Bakery/);
  await older(bakery, ' bakery ');
  assert.deepEqual((await tasksMade()).map((task) => task.project_id), [bakery]);
});

test('an agent with chosen projects is not given its waiting proposals about others', options, async () => {
  const shop = await project('Shop');
  const bakery = await project('Bakery', { prefix: 'BAKE' });
  const waiting = await agentContext({ trust: 'conservative' });
  const task = randomUUID();
  await ws.run(sql`INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES (${task}, ${ws.orgId}, ${bakery}, 1, 'Order flour', ${mia})`);
  for (const project_id of [shop, bakery]) await taskCreate({ caller_employee_slug: `helper-${agent.id}`, title: project_id === shop ? 'For Shop' : 'For Bakery', project_id }, waiting);
  const row = (action: string, params: object) => ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status)
    VALUES (${randomUUID()}, ${ws.orgId}, ${agent.userId}, ${agent.id}, 'mcp', ${action}, ${JSON.stringify(params)}::jsonb, 'full', 'pending')`);
  await row('task_update', { task_id: task, patch: { title: 'Order rye flour' } });
  await row('task_update', { task_id: 'BAKE-1', patch: { title: 'Order spelt flour' } });
  await row('wiki_create', { title: 'How to name a page', content: 'Words' });
  await row('trigger_dispatch', { trigger_kind: 'cron:standup' });
  const given = async () => {
    const lists = [await pollPendingWork({}, waiting), await fetchUnread({}, waiting)].map((answer) =>
      (JSON.parse(answer.content[0]!.text) as { pending_actions: Array<{ action: string; params: { title?: string; patch?: { title: string } } }> })
        .pending_actions.map(({ action, params }) => params.title ?? params.patch?.title ?? action).sort());
    assert.deepEqual(lists[0], lists[1]);
    return lists[0];
  };
  assert.deepEqual(await given(), ['For Bakery', 'For Shop', 'How to name a page', 'Order rye flour', 'Order spelt flour', 'trigger_dispatch']);
  await ws.run(sql`UPDATE agent_employees SET project_ids = ARRAY[${shop}]::text[] WHERE id = ${agent.id}`);
  assert.deepEqual(await given(), ['For Shop', 'How to name a page', 'trigger_dispatch']);
});

test('an older project of the same name is seen among many', options, async () => {
  const shop = await project('Shop');
  await ws.run(sql`UPDATE projects SET updated_at = now() - interval '1 year' WHERE id = ${shop}`);
  await ws.run(sql`INSERT INTO projects (id, org_id, name, prefix) SELECT gen_random_uuid()::text, ${ws.orgId}, 'Filler ' || n, 'F' || n FROM generate_series(1, 210) AS n`);
  await project('Shop');
  const found = JSON.parse((await humanResolveProject({ query: 'Shop' }, appContext())).content[0]!.text);
  assert.deepEqual([found.status, found.selected, found.candidates.length], ['ambiguous', null, 2]);
});

test('the name of an archived project is not taken for the key of another', options, async () => {
  await project('Nova', { archived: true });
  const mobile = await project('Nova Mobile', { prefix: 'NOVA' });
  assert.equal((await resolveProjectTarget(ws.orgId, { projectName: 'Nova', requesterId: mia })).status, 'missing');
  const look = async (query: string) => JSON.parse((await humanResolveProject({ query }, appContext())).content[0]!.text);
  assert.deepEqual([(await look('Nova')).status, (await look('Nova')).selected], ['ambiguous', null]);
  assert.equal((await look('NOVA-3')).selected.id, mobile);
});

test("a guest's own plan counts the projects the guest may add to", options, async () => {
  const gina = await ws.person('Gina Guest', 'guest');
  const room = await ws.room('private', [mia, gina]);
  const shop = await project('Shop', { rooms: [room] });
  const other = await project('Bakery');
  // Named on a task of the other project, the guest reads that project too.
  await ws.run(sql`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by, assignee_id)
    VALUES (${randomUUID()}, ${ws.orgId}, ${other}, 1, 'Bread', 'todo', 'p2', ${mia}, ${gina})`);
  assert.equal((await byPlan({}, null, gina)).project, shop);
});

test('Defty takes no similar project for the one that is named', options, async () => {
  await project('Website', { archived: true });
  await project('Website Bakery');
  const moeller = await project('Möller');
  const mueller = await project('Müller');
  await project('Отдел');
  const found = async (projectName: string) => {
    const answer = await resolveProjectTarget(ws.orgId, { projectName, requesterId: mia });
    return answer.status === 'resolved' ? answer.project.name : null;
  };
  assert.equal(await found('Website'), null);
  assert.equal(await found('website bakery'), 'Website Bakery');
  assert.deepEqual([await found('Müller'), await found('möller'), await found('отдел')], ['Müller', 'Möller', 'Отдел']);
  await ws.run(sql`UPDATE projects SET is_archived = true WHERE id = ${mueller}`);
  assert.equal(await found('Müller'), null, 'not Möller');
  assert.ok(moeller);
});

test('no task is made in a project that was archived meanwhile', options, async () => {
  const shop = await project('Shop', { archived: true });
  await assert.rejects(createTaskBundle({ orgId: ws.orgId, projectId: shop, projectPrefix: 'SHOP', projectName: 'Shop', createdBy: mia, title, priority: 'p2' } as never), /Project not found/);
  assert.deepEqual(await tasksMade(), []);
});

test('asked in a room, only the projects everybody there can open count and are named', options, async () => {
  const gina = await ws.person('Gina Guest', 'guest');
  const room = await ws.room('private', [mia, gina, agent.userId]);
  const team = await ws.room('private', [mia, agent.userId]);
  const shop = await project('Shop', { rooms: [room] });
  const inside = await project('Inside plans', { rooms: [team] });

  const unnamed = await byAgent({}, room);
  assert.equal(unnamed.project, null, 'the agent has another project: the task may be meant for that one');
  // One project in the list is not "send this one": the words are those for several, and say nothing of others.
  const words = (text: string) => text.replace(/you can use: .+?\)\. /, '');
  assert.match(unnamed.text, /Here you can use: Shop \([^)]+\)\. If the project of the request is not in this list, do not choose another one/);
  assert.equal(words(unnamed.text), words((await byAgent({}, team)).text));
  assert.equal((await byAgent({ project_id: shop }, room)).project, shop);
  assert.equal((await byAgent({ project_name: 'shop' }, room)).project, shop);
  assert.equal((await byAgent({}, team)).project, null);
  assert.match((await byAgent({}, team)).text, /Inside plans .+Shop /);
  for (const asked of [{ project_name: 'Inside plans' }, { project_name: 'Inside' }]) {
    const { project: went, text } = await byAgent(asked, room);
    assert.equal(went, null);
    assert.doesNotMatch(text, /Inside/);
  }
  const refused = await byAgent({ project_id: inside }, room);
  assert.equal(refused.project, null);
  assert.doesNotMatch(refused.text, /Inside/);

  // A guest's own app counts the guest's projects.
  const own = await byApp({}, gina, 'guest');
  assert.equal(own.project, shop);
  const other = await byApp({ project_name: 'Inside plans' }, gina, 'guest');
  assert.equal(other.project, null);
  assert.doesNotMatch(other.text, /Inside/);
});

test('asked in a room, a name two projects have says neither, also when the room can open only one', options, async () => {
  const gina = await ws.person('Gina Guest', 'guest');
  const guestRoom = await ws.room('private', [mia, gina, agent.userId]);
  const shared = await project('Shop', { rooms: [guestRoom] });
  const internal = await project('Shop');
  assert.equal((await byAgent({ project_name: 'Shop' }, guestRoom)).project, null);
  assert.equal((await byAgent({ project_id: shared }, guestRoom)).project, shared);
  await ws.run(sql`UPDATE projects SET is_archived = true WHERE id = ${internal}`);
  assert.equal((await byAgent({ project_name: 'Shop' }, guestRoom)).project, shared, 'the other one is archived');
});

test('the only project is taken in a room too, when the agent has no other', options, async () => {
  const gina = await ws.person('Gina Guest', 'guest');
  const room = await ws.room('private', [mia, gina, agent.userId]);
  const shop = await project('Shop', { rooms: [room] });
  assert.equal((await byAgent({}, room)).project, shop);
  await ws.run(sql`DELETE FROM project_spaces WHERE project_id = ${shop}`);
  const { project: went, text } = await byAgent({}, room);
  assert.equal(went, null);
  assert.doesNotMatch(text, /Shop/);
});

test('an agent is not sent to a longer name when the one asked for is not among its projects', options, async () => {
  const bakery = await project('Website Bakery');
  await project('Website');
  await ws.run(sql`UPDATE agent_employees SET project_ids = ARRAY[${bakery}]::text[] WHERE id = ${agent.id}`);
  for (const make of [byAgent, byPlan]) {
    assert.equal((await make({ project_name: 'Website' })).project, null);
    assert.equal((await make({ project_name: 'Website Bakery' })).project, bakery);
  }
});

test('a lookup says which project it is only for its exact name or key', options, async () => {
  await project('Acme', { prefix: 'ACME' });
  const beta = await project('Acme-Beta', { prefix: 'BETA' });
  await project('Launch', { prefix: 'LAU' });
  const launch = await project('Launch-2026', { prefix: 'NEXT' });
  await project('Website', { archived: true });
  const bakery = await project('Website Bakery', { prefix: 'WEB' });
  const acmeSeo = await project('SEO Acme', { prefix: 'SEO' });
  await project('SEO Birch', { prefix: 'SEOB' });
  await project('Radio', { prefix: 'RAD' });
  await project('Radio ads', { prefix: 'RADIO' });
  const look = async (query: string) => JSON.parse((await humanResolveProject({ query }, appContext())).content[0]!.text);
  for (const [query, id] of [['Acme-Beta', beta], ['acme-beta', beta], ['BETA-12', beta], ['Launch-2026', launch], ['WEB-3', bakery], ['next', launch], ['SEO-7', acmeSeo], ['seo acme', acmeSeo], ['website bakery', bakery]]) {
    const found = await look(query!);
    assert.deepEqual([found.status, found.selected?.id, found.needs_confirmation], ['resolved', id, false], query);
  }
  for (const query of ['Website', 'the Acme website', 'Bakery website', 'SEO', 'Radio']) {
    const found = await look(query);
    assert.deepEqual([found.status, found.selected, found.needs_confirmation], ['ambiguous', null, true], query);
    assert.ok(found.candidates.length > 0, query);
  }
  assert.equal((await look('Garden')).status, 'not_found');
  const several = JSON.parse((await humanResolveTargets({ projects: ['Website', 'Acme-Beta'] }, appContext())).content[0]!.text).projects;
  assert.deepEqual([several.Website.selected, several['Acme-Beta'].selected.id], [null, beta]);
});

test('a plan goes on after an approved task when a project was added meanwhile', options, async () => {
  const shop = await project('Shop');
  await ws.run(sql`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = ${agent.id}`);
  const id = randomUUID();
  const step = (name: string, after: string[]) => ({ id: name, description: name, tool: 'create_task', status: 'pending', depends_on: after, params: { title: name } });
  await ws.run(sql`INSERT INTO agent_plans (id, org_id, user_id, agent_employee_id, status, steps, title, context)
    VALUES (${id}, ${ws.orgId}, ${mia}, ${agent.id}, 'approved', ${JSON.stringify([step('first', []), step('second', ['first'])])}::jsonb, 'Tasks', '{"created_via":"api"}')`);
  const statuses = async () => ((await ws.run(sql`SELECT steps FROM agent_plans WHERE id = ${id}`)).rows[0] as { steps: Array<{ status: string }> }).steps.map((one) => one.status);
  await executePlan(id, ws.orgId, mia);
  assert.deepEqual(await statuses(), ['waiting_approval', 'pending']);
  const [waiting] = (await ws.run(sql`SELECT id FROM agent_actions WHERE plan_id = ${id}`)).rows as Array<{ id: string }>;
  await approveAction(waiting!.id, mia);
  await project('Bakery');
  // As the route that resumes a plan does.
  await ws.run(sql`UPDATE agent_plans SET status = 'approved', steps = replace(steps::text, 'waiting_approval', 'pending')::jsonb WHERE id = ${id}`);
  await executePlan(id, ws.orgId, mia).catch(() => undefined);
  assert.equal((await statuses())[0], 'completed');
  assert.deepEqual((await tasksMade()).map((task) => task.project_id), [shop]);
});

test('an agent with chosen projects uses and names only those', options, async () => {
  const [shop, bakery] = [await project('Shop'), await project('Bakery')];
  await project('Garden');
  const choose = (ids: string[]) => ws.run(sql`UPDATE agent_employees SET project_ids = ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[] WHERE id = ${agent.id}`);
  await choose([shop]);
  for (const make of [byAgent, byPlan]) {
    assert.equal((await make({})).project, shop);
    assert.equal((await make({ project_name: 'Garden' })).project, null);
  }
  await choose([shop, bakery]);
  const { project: went, text } = await byAgent({});
  assert.equal(went, null);
  assert.match(text, /Bakery .+Shop /);
  assert.doesNotMatch(text, /Garden/);
  assert.equal((await byPlan({})).project, null);
});

test('an agent that works in one of two projects with the same name asks which is meant', options, async () => {
  // Where people of the workspace read: an open room, one of their own, and a direct message.
  const rooms = [undefined, await ws.room('public', [mia, agent.userId]), await ws.room('private', [mia, agent.userId]), await ws.room('dm', [mia, agent.userId])];
  const gina = await ws.person('Gina Guest', 'guest');
  const withGina = [await ws.room('private', [gina, mia, agent.userId]), await ws.room('dm', [gina, agent.userId])];
  const acme = await project('Website', { rooms: [withGina[0]!] });
  const birch = await project('website', { archived: true });
  await ws.run(sql`UPDATE agent_employees SET project_ids = ARRAY[${acme}]::text[] WHERE id = ${agent.id}`);
  const goes = async (asked: Asked) => {
    const went = [];
    for (const room of [...rooms, ...withGina]) went.push((await byAgent(asked, room)).project);
    return [...went, (await byPlan(asked)).project];
  };
  assert.deepEqual(await goes({ project_name: 'Website' }), Array(7).fill(acme), 'the other one is closed');
  await ws.run(sql`UPDATE projects SET is_archived = false WHERE id = ${birch}`);
  // Where Gina reads, the other project can't be opened: nothing is said about it.
  assert.deepEqual(await goes({ project_name: 'Website' }), [null, null, null, null, acme, acme, null]);
  for (const room of rooms) {
    const { text } = await byAgent({ project_name: 'Website' }, room);
    assert.match(text, /more than one project has this name/);
    for (const id of [acme, birch]) assert.equal(text.includes(id), false, text);
  }
  for (const asked of [{ project_id: acme }, {}]) assert.deepEqual(await goes(asked), Array(7).fill(acme));
  // The same in the comments of a task: while Gina reads them, and when she does not any more.
  const inComments = async () => {
    const made = await tasksMade();
    const context = { ...await agentContext(), room: { audience: await taskAudience(ws.orgId, made.at(-1)!.id, agent.userId), lookups: 'members' } } as ToolContext;
    return outcome(await taskCreate({ caller_employee_slug: `helper-${agent.id}`, title, project_name: 'Website' } as never, context), made.length);
  };
  assert.equal((await inComments()).project, acme);
  await ws.run(sql`DELETE FROM project_spaces WHERE project_id = ${acme}`);
  const alone = await inComments();
  assert.equal(alone.project, null);
  assert.match(alone.text, /more than one project has this name/);
  const ownList = (await byAgent({ project_name: 'Garden' })).text;
  await project('Garden');
  assert.equal((await byAgent({ project_name: 'Garden' })).text, ownList, 'a project it has not is not told');
});

test('a proposal is stored with its project, or not at all', options, async () => {
  const shop = await project('Shop');
  await project('Bakery');
  const stored = async () => (await ws.run(sql`SELECT params FROM agent_actions WHERE org_id = ${ws.orgId} ORDER BY created_at`)).rows as Array<{ params: Record<string, any> }>;
  const waiting = await agentContext({ trust: 'conservative' });
  const slug = `helper-${agent.id}`;
  const ask = (params: object) => requestHumanApproval({ caller_employee_slug: slug, action: 'task_create', params, summary: 'The page needs a name' } as never, waiting);

  assert.match((await taskCreate({ caller_employee_slug: slug, title }, waiting)).content[0]!.text, /Name the project/);
  assert.match((await ask({ title })).content[0]!.text, /Name the project/);
  assert.deepEqual(await stored(), []);

  // The answer to the agent says where the task will go.
  assert.match((await taskCreate({ caller_employee_slug: slug, title, project_name: 'shop' }, waiting)).content[0]!.text, /The task goes to the project Shop\./);
  assert.equal(JSON.parse((await ask({ title: 'Pick a colour', project_name: 'shop' })).content[0]!.text).project_name, 'Shop');
  const rows = await stored();
  assert.equal(rows.length, 2);
  for (const { params } of rows) {
    const kept = params.params ?? params;
    assert.equal(kept.project_id, shop);
    assert.equal('project_name' in kept, false);
  }
  assert.deepEqual(await tasksMade(), []);
});

test('an approved task without a project follows the same rule', options, async () => {
  const shop = await project('Shop');
  const run = async (opts?: { actionId: string }) => executeTaskCreate({ caller_employee_slug: `helper-${agent.id}`, title }, await agentContext(), opts);
  assert.notEqual((await run()).isError, true);
  assert.deepEqual((await tasksMade()).map((task) => task.project_id), [shop]);
  await project('Bakery');
  assert.match((await run()).content[0]!.text, /Name the project/);
  // What an approval came to is kept and read by others: it names no project.
  const kept = (await run({ actionId: randomUUID() })).content[0]!.text;
  assert.match(kept, /the project is not clear/);
  assert.doesNotMatch(kept, /Shop|Bakery/);
  assert.equal((await tasksMade()).length, 1);
});

test('a card made from a chat message names its project to a connected AI app, and goes to it also when it was renamed since', options, async () => {
  const shop = await project('Shop');
  await project('Bakery');
  const room = await ws.room('public', [mia]);
  const content = 'We still have to print the menu';
  const { actionId } = await queueDeftyCreateTaskCapture({ orgId: ws.orgId, sourceUserId: mia, spaceId: room, messageId: await ws.say(room, mia, content), content, title: content, projectName: 'Shop', captureKind: 'task_candidate' });
  const listed = JSON.parse((await humanApprovalList({}, appContext())).content[0]!.text) as Array<{ id: string; params: Record<string, unknown> }>;
  const one = JSON.parse((await humanApprovalGet({ action_id: actionId! }, appContext())).content[0]!.text) as { params: Record<string, unknown> };
  for (const params of [listed.find((row) => row.id === actionId)?.params, one.params]) assert.deepEqual([params?.project_name, params?.project_id], ['Shop', shop]);
  await ws.run(sql`UPDATE projects SET name = 'New shop' WHERE id = ${shop}`);
  await approveAction(actionId!, mia);
  assert.deepEqual((await tasksMade()).map((task) => task.project_id), [shop]);
});

test('a card made from a chat message names the named project, or the only one, and guesses none', options, async () => {
  const room = await ws.room('public', [mia]), other = await ws.room('public', [mia]);
  const card = async (spaceId: string, projectName?: string) => {
    const content = `We still have to print the menu ${randomUUID()}`;
    const messageId = await ws.say(spaceId, mia, content);
    const made = await queueDeftyCreateTaskCapture({ orgId: ws.orgId, sourceUserId: mia, spaceId, messageId, content, title: content, projectName, captureKind: 'task_candidate' });
    if (!made.actionId) return made.skippedReason;
    return (await ws.run(sql`SELECT params->>'project_id' AS id FROM agent_actions WHERE id = ${made.actionId}`)).rows[0]!.id;
  };
  assert.equal(await card(room), 'project_missing');
  const acme = await project('Acme search', { prefix: 'SEO', rooms: [room] });
  assert.deepEqual([await card(room), await card(other), await card(room, 'acme search')], [acme, acme, acme]);
  assert.equal(await card(room, 'Birch site'), 'project_missing', 'another one is named');
  const birch = await project('Birch site', { prefix: 'BIR' });
  assert.deepEqual([await card(room), await card(room, 'Birch site'), await card(room, 'Birch')], [acme, birch, 'project_missing']);
  assert.equal(await card(other), 'project_missing', 'two, and the room has none');
  await ws.run(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${birch}, ${room})`);
  assert.equal(await card(room), 'project_missing', 'the room has two');
  await ws.run(sql`UPDATE projects SET is_archived = true WHERE id = ${acme}`);
  assert.deepEqual([await card(room), await card(room, 'Acme search')], [birch, 'project_missing']);

  // Renamed while the card waits: it is still the project that was approved.
  const content = `Order the paper ${randomUUID()}`;
  const waiting = await queueDeftyCreateTaskCapture({
    orgId: ws.orgId, sourceUserId: mia, spaceId: room, messageId: await ws.say(room, mia, content), content, title: content, captureKind: 'task_candidate',
  });
  await ws.run(sql`UPDATE projects SET name = 'Birch shop' WHERE id = ${birch}`);
  const answer = await approveAction(waiting.actionId!, mia);
  assert.deepEqual((await tasksMade()).map((task) => task.project_id), [birch], JSON.stringify(answer));
});
