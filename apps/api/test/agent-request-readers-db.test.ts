/**
 * Who reads what an agent asks to do. The person it asks for, whoever decides
 * it, owners and admins read it at any time; the others in the room read it
 * once it was done and its result names what it touched, and before that only
 * that there was a request.
 *
 * Run: pnpm --filter @deft/api test test/agent-request-readers-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const people = { olga: ['owner', randomUUID()], ada: ['admin', randomUUID()], ana: ['member', randomUUID()], ben: ['member', randomUUID()], rio: ['member', randomUUID()], gus: ['guest', randomUUID()] } as const;
type Person = keyof typeof people;
const id = (person: Person) => people[person][1];
/** Rio runs Scout, who answers Ana. */
const scout = { user: randomUUID(), employee: randomUUID(), slug: `scout-${orgId.slice(0, 8)}` };
/** All sit in the hall. Ana, Olga and Scout sit at the desk, and Ana has a direct chat with Scout. The closed task is told to Ana and Scout only, and Gus is in no project. */
const [hall, desk, direct, project, openTask, thread, closedTask] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
/** Names that Ben, Rio and Gus have no way to: a room, a task and a message, and their ids. */
const closedNames = ['desk', 'Lock it', 'a thread at the desk'].map((name) => `${name} ${orgId.slice(0, 8)}`);
const closed = [...closedNames, desk, closedTask, thread];
/** The words of each request, looked for in everything a reader gets. */
const words = (name: string) => `words of ${name}`;

let client: pg.Client;
let app: (person: Person) => Hono;
const q = (text: string, values: unknown[] = []) => client.query(text, values);
/** A person asks Scout in the hall, and Deft records whom it handed the message to (workers/handlers/agent-employee-message.ts). */
const deliveries = new Map<string, string>();
const say = async (person: Person = 'ana', room = hall) => {
  const message = randomUUID(), delivery = randomUUID();
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [message, orgId, room, id(person), '@Scout please']);
  await q(`INSERT INTO agent_channel_events(id,org_id,agent_employee_id,actor_user_id,kind,source_kind,source_id,space_id,idempotency_key,status,payload)
    VALUES($1,$2,$3,$4,'message.created','message',$5,$6,$7,'completed',$8)`,
  [delivery, orgId, scout.employee, id(person), message, room, `message:${message}:employee:${scout.employee}`, JSON.stringify({ author_role: people[person][0] })]);
  deliveries.set(message, delivery);
  return message;
};
async function get(person: Person, path: string, init?: RequestInit) {
  const response = await app(person).request(path, init);
  const text = await response.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* words */ }
  return { status: response.status, body };
}

type Action = { id: string; name: string };
/** Every place a person can read these actions from: whether each is there, and where its words are. */
async function reads(person: Person, actions: Action[]) {
  const { executeToolCall } = await import('../src/lib/agent-context.js');
  const human = await import('../src/lib/mcp-tools/human.js') as any;
  const ctx = { org_id: orgId, user_id: id(person), role: people[person][0], scopes: ['read:workspace', 'write:workspace'] };
  const lists: Record<string, unknown> = {
    list: (await get(person, '/api/agent/actions')).body,
    recent: (await get(person, '/api/agent/actions/recent?limit=100')).body,
    settled: (await get(person, `/api/agent/actions/settled-by-space?space_id=${hall}`)).body,
    waiting: (await get(person, `/api/agent/actions/pending-by-space?space_id=${hall}`)).body,
    inbox: (await get(person, '/api/inbox?limit=100')).body,
    dashboard: (await get(person, '/api/dashboard/agent-activity')).body,
    home: (await get(person, '/api/dashboard')).body,
    agent: (await get(person, `/api/agent-employees/${scout.employee}/activity?limit=100`)).body,
    asked: (await executeToolCall('get_agent_activity', { limit: 100 }, orgId, id(person))).result,
    approvals: await human.humanApprovalList({ status: 'all', limit: 100 }, ctx),
  };
  return Promise.all(actions.map(async (action) => {
    const one = (await get(person, `/api/agent/actions/${action.id}`)).body;
    const places: Record<string, unknown> = {
      ...lists, one, receipt: (await get(person, `/api/agent/actions/${action.id}/receipt`)).body,
      approval: await human.humanApprovalGet({ action_id: action.id }, ctx),
    };
    const where = (...looked: string[]) => Object.entries(places).filter(([, body]) => looked.some((said) => JSON.stringify(body ?? null).includes(said))).map(([place]) => place);
    return { action, told: where(words(action.name)), named: where(...closed), listed: JSON.stringify(lists.list).includes(action.id), withheld: one.content_redacted === true };
  }));
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Request readers', `request-readers-${orgId}`]);
  for (const [role, person] of Object.values(people)) {
    await q(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1::text,$1||'@example.test',$2,'human',false)`, [person, `Person ${role}`]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)', [randomUUID(), orgId, person, role]);
  }
  await q(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1::text,$1||'@example.test','Scout','agent',true)`, [scout.user]);
  await q(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), orgId, scout.user]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
    VALUES($1,$2,$3,'Scout',$4,'custom','Test.','conservative',true,true,'custom_mcp',$5)`, [scout.employee, orgId, scout.user, scout.slug, id('rio')]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'dm','dm',$3)", [direct, orgId, id('ana')]);
  for (const user of [id('ana'), scout.user]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), direct, user]);
  for (const [room, name, seated] of [[hall, 'hall', [...Object.values(people).map(([, person]) => person), scout.user]], [desk, closedNames[0], [id('ana'), id('olga'), scout.user]]] as const) {
    await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'private',$4)`, [room, orgId, name, id('ana')]);
    for (const user of seated) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, user]);
  }
  await q("INSERT INTO projects(id,org_id,name,prefix,lead_id,task_counter) VALUES($1,$2,'Garden','GRD',$3,2)", [project, orgId, id('ana')]);
  await q("INSERT INTO tasks(id,org_id,project_id,title,number,created_by,assignee_id,status) VALUES($1,$2,$3,'Water it',1,$4,$5,'todo')", [openTask, orgId, project, id('ana'), scout.user]);
  await q(`INSERT INTO tasks(id,org_id,project_id,title,number,created_by,assignee_id,status,metadata) VALUES($1,$2,$3,$6,2,$4,$5,'todo','{"visibility":"restricted"}')`, [closedTask, orgId, project, id('ana'), scout.user, closedNames[1]]);
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [thread, orgId, desk, id('olga'), closedNames[2]]);
  const routes = {
    '/api/agent': (await import('../src/routes/agent.js')).agentRoutes,
    '/api/dashboard': (await import('../src/routes/dashboard.js')).dashboardRoutes,
    '/api/inbox': (await import('../src/routes/inbox.js')).inboxRoutes,
    '/api/agent-employees': (await import('../src/routes/agent-employees.js')).agentEmployeeRoutes,
  };
  app = (person) => {
    const mounted = new Hono();
    mounted.use('*', async (c, next) => { c.set('user' as never, { id: id(person), org_id: orgId, email: `${id(person)}@example.test`, role: people[person][0] } as never); await next(); });
    for (const [path, route] of Object.entries(routes)) mounted.route(path, route as never);
    return mounted;
  };
});

after(async () => {
  if (skip) return;
  try {
    await q('SET session_replication_role = replica');
    const { rows } = await q(`SELECT table_name FROM information_schema.columns JOIN information_schema.tables USING (table_schema, table_name)
      WHERE table_schema = 'public' AND column_name = 'org_id' AND table_type = 'BASE TABLE'`);
    await q('DELETE FROM space_members WHERE space_id = ANY($1)', [[hall, desk, direct]]);
    for (const { table_name: table } of rows) await q(`DELETE FROM "${table}" WHERE org_id = $1`, [orgId]);
    await q('DELETE FROM users WHERE id = ANY($1)', [[...Object.values(people).map(([, person]) => person), scout.user]]);
    await q('DELETE FROM orgs WHERE id = $1', [orgId]);
  } finally {
    await client.end();
    await closeDb();
  }
});

type Ask = (name: string, message: string) => Promise<unknown>;
const agent = (trust = 'conservative') => ({ org_id: orgId, employee_id: scout.employee, employee_slug: scout.slug, trust_level: trust }) as any;
/** What Scout asks for in the hall, each as an agent asks it. */
async function requests(): Promise<Record<string, Ask>> {
  const { requestHumanApproval } = await import('../src/lib/mcp-tools/cooperative.js');
  const { taskCreate, taskUpdate } = await import('../src/lib/mcp-tools/writes.js');
  const ask = (action: string, params: (name: string) => Record<string, unknown>): Ask =>
    (name, message) => requestHumanApproval({ action, summary: words(name), params: { ...params(name), source_message_id: message } }, agent());
  const comment = (task: string): Ask => (name, message) =>
    taskUpdate({ task_id: task, patch: { comment: words(name) }, source_message_id: message, caller_employee_slug: scout.slug } as any, agent());
  return {
    comment: comment(openTask),
    'asked comment': ask('add_task_comment', (name) => ({ task_id: openTask, comment: words(name) })),
    'closed comment': comment(closedTask),
    task: (name, message) => taskCreate({ project_id: project, title: words(name), source_message_id: message } as any, agent()),
    'asked task': ask('task_create', (name) => ({ project_id: project, title: words(name) })),
    'message to a room': ask('send_message', (name) => ({ target: { space_id: desk }, content: words(name) })),
    'message to a thread': ask('send_message', (name) => ({ target: { thread_id: thread }, content: words(name) })),
    'message to a person': ask('send_message', (name) => ({ target: { user_id: id('olga') }, content: words(name) })),
    post: ask('message_post', (name) => ({ space_id: desk, content: words(name) })),
    'post here': ask('message_post', (name) => ({ space_id: hall, content: words(name) })),
    page: ask('wiki_create', (name) => ({ title: words(name), content: words(name), type: 'concept' })),
  };
}
async function file(name: string, ask: Ask, person: Person = 'ana', room = hall): Promise<Action & { message: string }> {
  const message = await say(person, room);
  const answer = await ask(name, message);
  const { rows } = await q('SELECT id FROM agent_actions WHERE org_id=$1 AND message_id=$2', [orgId, message]);
  assert.equal(rows.length, 1, `${name}: ${JSON.stringify(answer)}`);
  return { id: rows[0].id as string, name, message };
}
const decide = async (action: Action, how: 'approve' | 'reject', person: Person = 'ana') => {
  const answer = await get(person, `/api/agent/actions/${action.id}/${how}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: how === 'reject' ? JSON.stringify({ reason: 'no' }) : '{}' });
  assert.equal(answer.status, 200, `${action.name}: ${JSON.stringify(answer.body)}`);
};
/** An action as a tool of another version or kind would store it, filed under Ana's message. */
async function stored(name: string, action: string, params: Record<string, unknown>, result: Record<string, unknown> | null, at = 'now()'): Promise<Action> {
  const row = { id: randomUUID(), name };
  await q(`INSERT INTO agent_actions(id,org_id,user_id,agent_employee_id,message_id,source,action,params,result,approval_tier,approval_status,approved_at,executed_at)
    VALUES($1,$2,$3,$4,$5,'mcp',$6,$7,$8,'full','approved',now(),${at})`,
  [row.id, orgId, scout.user, scout.employee, await say(), action, JSON.stringify({ ...params, content: words(name) }), result && JSON.stringify(result)]);
  return row;
}
/** Others in the room, Rio among them, read that there is an action and not what it holds. */
async function hidden(actions: Action[], readers: Person[] = ['ben', 'rio', 'gus']) {
  const found = await Promise.all(readers.map((person) => reads(person, actions)));
  for (const [index, person] of readers.entries()) for (const { action, told, named, listed, withheld } of found[index]!) {
    assert.deepEqual({ told, named, listed, withheld }, { told: [], named: [], listed: true, withheld: true }, `${action.name}: ${person} reads that there is one`);
  }
}
async function told(actions: Action[], readers: Person[], places = ['list', 'one']) {
  const found = await Promise.all(readers.map((person) => reads(person, actions)));
  for (const [index, person] of readers.entries()) for (const { action, told: where } of found[index]!) {
    for (const place of places) assert.ok(where.includes(place), `${action.name}: ${person} reads it in ${place}, has ${where.join(', ')}`);
  }
}

test('a request that waits, is being run, was dismissed, ran out or failed is read by who asked and by owners and admins', { skip }, async () => {
  const all: Action[] = [];
  for (const [name, ask] of Object.entries(await requests())) {
    const [waiting, running, dismissed, late, failed] = await Promise.all(['waiting', 'being run', 'dismissed', 'ran out', 'failed'].map((state) => file(`${name}, ${state}`, ask)));
    await decide(dismissed!, 'reject');
    await q("UPDATE agent_actions SET approval_status='approved', approved_at=now(), approved_by_user_id=$2 WHERE id=$1", [running!.id, id('ana')]);
    await q("UPDATE agent_actions SET approval_status='expired', error='Nobody answered' WHERE id=$1", [late!.id]);
    // It failed half way: its result names a task and a room that everybody here reads.
    await q("UPDATE agent_actions SET approval_status='approved', approved_at=now(), executed_at=now(), error=$3, approved_by_user_id=$2, result=$4 WHERE id=$1",
      [failed!.id, id('ana'), `It could not be done: ${words(failed!.name)}`, JSON.stringify({ id: openTask, task_id: openTask, space_id: hall })]);
    all.push(waiting!, running!, dismissed!, late!, failed!);
  }
  await hidden(all);
  await told(all, ['ana']);
  await told(all.slice(-5), ['ana', 'olga', 'ada'], ['recent', 'asked']);
  // The closed task is not open to them either, whoever asks for it, and Ada is not at the desk.
  const rest = all.filter(({ name }) => !name.startsWith('closed'));
  await told(rest, ['olga']);
  const atTheDesk = rest.filter(({ name }) => /^(post|message to a room|message to a thread),/.test(name));
  assert.equal(atTheDesk.length, 15);
  await told(rest.filter((action) => !atTheDesk.includes(action)), ['ada']);
  await hidden(atTheDesk, ['ada']);
});

test('once it was done, everybody who may see what it touched reads it', { skip }, async () => {
  const all = await requests();
  const done = async (names: string[]) => Promise.all(names.map(async (name) => {
    const action = await file(`${name}, done`, all[name]!);
    await decide(action, 'approve');
    return action;
  }));
  const [garden, elsewhere, here, page] = [await done(['comment', 'asked comment', 'task', 'asked task']), await done(['closed comment', 'message to a room', 'post']), await done(['post here']), await done(['page'])];
  await told([...garden, ...elsewhere, ...here, ...page], ['ana']);
  await told([...garden, ...here, ...page], ['ben', 'rio']);
  await told(here, ['gus']);
  await hidden(elsewhere);
  await hidden(garden, ['gus']);
});

test('a page that was written for one person or one room is read by them', { skip }, async () => {
  const written = async (name: string, scope: 'user' | 'space', by: 'page_id' | 'slug') => {
    const page = { page_id: randomUUID(), slug: `${scope}-${by}-${orgId.slice(0, 8)}` };
    await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,type,title,slug,content,created_at) VALUES($1,$2,$3,$4,$5,'fact',$6,$7,'x',now()-interval '1 day')`,
      [page.page_id, orgId, scope, scope === 'space' ? desk : null, id('ana'), words(name), page.slug]);
    return stored(name, 'wiki_create', { title: words(name), scope }, { [by]: page[by] });
  };
  const pages = [await written('own page', 'user', 'page_id'), await written('own page by slug', 'user', 'slug'), await written('page of the desk', 'space', 'page_id'), await written('page of the desk by slug', 'space', 'slug')];
  await told(pages, ['ana']);
  await hidden(pages);
});

test('what an agent did without asking is read by the same rule', { skip }, async () => {
  const { taskUpdate, sendMessage } = await import('../src/lib/mcp-tools/writes.js');
  // It runs by itself while it handles the delivery of the message.
  const free = (message: string) => ({ ...agent('autonomous'), channel_event_id: deliveries.get(message) }) as any;
  await q("UPDATE agent_employees SET trust_level='autonomous' WHERE id=$1", [scout.employee]);
  try {
    const comment = (task: string): Ask => (name, message) => taskUpdate({ task_id: task, patch: { comment: words(name) }, source_message_id: message, caller_employee_slug: scout.slug } as any, free(message));
    const send = (target: Record<string, unknown>): Ask => (name, message) => sendMessage({ target, content: words(name), source_message_id: message } as any, free(message));
    const open = [await file('own comment', comment(openTask)), await file('own message here', send({ space_id: hall }))];
    const elsewhere = [await file('own closed comment', comment(closedTask)), await file('own message to a room', send({ space_id: desk })), await file('own message to a thread', send({ thread_id: thread }))];
    await told(open, ['ana', 'ben', 'rio']);
    await told(elsewhere, ['ana']);
    await hidden(elsewhere);
  } finally { await q("UPDATE agent_employees SET trust_level='conservative' WHERE id=$1", [scout.employee]); }
});

test('what an agent does by itself and cites a message for follows the room of that message', { skip }, async () => {
  const { taskCreate, taskUpdate } = await import('../src/lib/mcp-tools/writes.js');
  await q("UPDATE agent_employees SET trust_level='autonomous' WHERE id=$1", [scout.employee]);
  try {
    // It answers nobody here: the message is one it read before.
    const comment: Ask = (name, message) => taskUpdate({ task_id: openTask, patch: { comment: words(name) }, source_message_id: message, caller_employee_slug: scout.slug } as any, agent('autonomous'));
    const task: Ask = (name, message) => taskCreate({ project_id: project, title: 'A bench', description: words(name), source_message_id: message } as any, agent('autonomous'));
    const cite = async (name: string, ask: Ask, room: string): Promise<Action> => {
      const message = await say('olga', room), answer = await ask(name, message);
      const { rows } = await q("SELECT id, message_id, executed_at FROM agent_actions WHERE org_id=$1 AND params->>'source_message_id'=$2", [orgId, message]);
      assert.equal(rows.length, 1, `${name}: ${JSON.stringify(answer)}`);
      assert.deepEqual([rows[0].message_id, rows[0].executed_at === null], [null, false], `${name}: it ran by itself`);
      return { id: rows[0].id as string, name };
    };
    const atTheDesk = [await cite('comment from the desk', comment, desk), await cite('task from the desk', task, desk)];
    const inTheHall = [await cite('comment from the hall', comment, hall), await cite('task from the hall', task, hall)];
    // Nobody asked, so owners and admins read it. Olga is at the desk, Ada is not.
    await told([...atTheDesk, ...inTheHall], ['olga']);
    await told(inTheHall, ['ada']);
    await hidden(atTheDesk, ['ada']);
  } finally { await q("UPDATE agent_employees SET trust_level='conservative' WHERE id=$1", [scout.employee]); }
});

test('an action that was done and does not say in its result what it touched stays with who asked, owners and admins', { skip }, async () => {
  const both = [openTask, closedTask], ran = { relationship_id: 'r', source_task_id: closedTask, target_task_id: openTask, type: 'blocks' };
  const all = [
    await stored('bulk change', 'bulk_update_tasks', { task_ids: both }, { updated_ids: both, fields: ['status'], task_identifiers: ['GRD-1', 'GRD-2'] }),
    await stored('bulk change by key', 'bulk_update_tasks', { task_identifiers: ['GRD-1', 'GRD-2'] }, { updated_ids: both, task_id: openTask }),
    await stored('link', 'add_dependency', { source_task_id: closedTask, target_task_id: openTask }, ran),
    await stored('unlink', 'remove_dependency', { source_task_identifier: 'GRD-2', target_task_identifier: 'GRD-1' }, { ...ran, removed: true }),
    await stored('a kind of another day', 'task_merge', { task_id: openTask }, { task_id: openTask }),
    await stored('comment without a result', 'task_update', { task_id: openTask }, null),
    await stored('comment on nothing', 'task_update', { task_id: 'GRD-2' }, { id: randomUUID() }),
    await stored('comment by key', 'task_update', { task_id: 'GRD-2' }, { id: closedTask, title: closedNames[1] }),
    await stored('comment being written', 'task_update', { task_id: openTask }, { id: openTask }, 'NULL'),
    await stored('message whose result names no room', 'send_message', { target: { space_id: desk } }, { message_id: randomUUID() }),
  ];
  await hidden(all);
  await told(all, ['ana']);
  // The restricted task is Ana's: an owner or admin does not read an action that names it under any key.
  const namesIt = ['bulk change', 'bulk change by key', 'link', 'unlink', 'comment on nothing', 'comment by key'];
  for (const person of ['olga', 'ada'] as const) for (const { action, told: where, named, withheld } of await reads(person, all.filter(({ name }) => namesIt.includes(name)))) {
    // The lists hold other requests too, whose names they may read.
    const inIt = named.filter((place) => ['one', 'receipt', 'approval'].includes(place));
    assert.deepEqual([where, inIt, withheld], [[], [], true], `${action.name}: ${person} reads that there is one`);
  }
  const others = all.filter(({ name }) => !namesIt.includes(name)), atTheDesk = others.splice(-1);
  await told(others, ['olga', 'ada']);
  await told(atTheDesk, ['olga']);
  await hidden(atTheDesk, ['ada']);
});

test('a guest who asks does not decide, and reads it once it was done; an agent reads its own', { skip }, async () => {
  const all = await requests();
  const [here, there] = [await file('post for Gus', all['post here']!, 'gus'), await file('message elsewhere for Gus', all['message to a room']!, 'gus')];
  await told([here, there], ['olga', 'ada']);
  await hidden([here, there]);
  // Ana knows the desk by name and did not ask this.
  for (const { told: where, withheld } of await reads('ana', [here, there])) assert.deepEqual([where, withheld], [[], true], 'Ana did not ask');
  for (const action of [here, there]) await decide(action, 'approve', 'olga');
  await told([here], ['gus', 'ben', 'rio', 'ana']);
  await hidden([there]);
  const own = await file('a task of its own', all.task!);
  const { withContentVisible } = await import('../src/lib/action-content.js');
  const [row] = await withContentVisible({ id: scout.user, org_id: orgId, role: 'member' } as any, [{ id: own.id }]);
  assert.equal(row!.content_visible, true, 'the agent');
});

test('the line that a room reads after a yes or no says what kind of thing it was, and a direct chat which', { skip }, async () => {
  const all = await requests();
  const line = async (name: string, how: 'approve' | 'reject', room = hall) => {
    const action = await file(`${name}, ${how}`, all[name]!, 'ana', room);
    await decide(action, how);
    const { rows } = await q("SELECT content FROM messages WHERE org_id=$1 AND metadata->>'approval_confirmation_for_message_id'=$2", [orgId, action.message]);
    return rows.map((row) => row.content as string).join('|');
  };
  assert.equal(await line('task', 'approve'), 'Done - Created the task.');
  assert.equal(await line('task', 'reject'), 'Done - rejected 1 proposed action.\n- task create.');
  assert.equal(await line('page', 'reject'), 'Done - rejected 1 proposed action.\n- wiki create.');
  assert.match(await line('task', 'approve', direct), /^Done - Created GRD-\d+: words of task, approve\.$/);
  assert.equal(await line('task', 'reject', direct), 'Done - rejected 1 proposed action.\n- task create "words of task, reject".');
});

test('work an agent is handed is no request: the room reads it as before', { skip }, async () => {
  const message = await say(), action = { id: randomUUID(), name: 'a mention' };
  await q(`INSERT INTO agent_actions(id,org_id,user_id,agent_employee_id,message_id,source,action,params,approval_tier,approval_status) VALUES($1,$2,$3,$4,$5,'mention','chat_mention',$6,'auto','pending')`,
    [action.id, orgId, id('ana'), scout.employee, message, JSON.stringify({ message_id: message, content: words('a mention') })]);
  await told([action], ['ben', 'gus', 'rio', 'ana'], ['one']);
});
