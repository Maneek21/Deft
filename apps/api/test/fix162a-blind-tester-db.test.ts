/** Blind adversarial tests derived from the owner rule and production routes. */
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import test, { before, after } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { closeDb } from '../src/lib/db.js';

const url = safeTestDatabaseUrl();
const org = uuid();
const users = { owner: uuid(), admin: uuid(), requester: uuid(), member: uuid(), guest: uuid(), departing: uuid() };
const roles = Object.fromEntries(Object.entries(users).map(([role, id]) => [id, ['requester', 'departing'].includes(role) ? 'member' : role]));
const rooms = Object.fromEntries(['public', 'private', 'dm', 'group_dm', 'agent_conversation', 'archived'].map(type => [type, uuid()]));
const note = uuid(), wiki = uuid(), project = uuid(), hiddenTask = uuid(), visibleTask = uuid(), msg = uuid(), plan = uuid(), turn = uuid();
let db: pg.Client;
let employee: string;
const routes: Record<string, Hono> = {};
const cases: Record<string, { id: string; canary: string }> = {};
const roomName = (id: string) => `BLIND-ROOM-${id}`;
const q = (sql: string, values: unknown[] = []) => db.query(sql, values);
async function request(viewer: string, mount: string, path: string, init?: RequestInit) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: viewer, org_id: org, role: roles[viewer], email: `${viewer}@example.test` } as never); await next(); });
  app.route(mount, routes[mount]!);
  return app.request(mount + path, init);
}
async function read(viewer: string, mount: string, path: string) {
  const response = await request(viewer, mount, path);
  const text = await response.text();
  assert.equal(response.status, 200, `${mount}${path}: ${text}`);
  return JSON.parse(text);
}
async function action(name: string, params: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const id = uuid(), canary = `BLIND-CONTENT[${name}]`;
  await q(`INSERT INTO agent_actions(id,org_id,user_id,agent_employee_id,conversation_id,plan_id,action,params,result,before_state,after_state,error,approval_tier,approval_status,source)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'quick','pending',$13)`,
  [id, org, extra.user ?? users.requester, employee, extra.room ?? rooms.public, extra.plan ?? null, extra.action ?? 'create_task',
    JSON.stringify({ title: canary, ...params }), JSON.stringify({ content: canary, ...(extra.result as object ?? {}) }),
    JSON.stringify({ content: canary, ...(extra.before as object ?? {}) }), JSON.stringify({ content: canary, ...(extra.after as object ?? {}) }), canary,
    extra.source ?? 'mention']);
  cases[name] = { id, canary };
  return id;
}
before(async () => {
  if (!url) return;
  db = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 }); await db.connect();
  await q(`INSERT INTO orgs(id,name,slug) VALUES($1,'Blind privacy tester',$1)`, [org]);
  for (const [name, id] of Object.entries(users)) {
    await q(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)`, [id, `${id}@example.test`, name]);
    await q(`INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)`, [uuid(), org, id, roles[id]]);
  }
  employee = (await (await import('../src/lib/ensure-defty-membership.js')).ensureDeftyEmployee(org)).employeeId;
  for (const [type, id] of Object.entries(rooms)) {
    await q(`INSERT INTO spaces(id,org_id,name,type,is_archived,created_by) VALUES($1,$2,$3,$4,$5,$6)`, [id, org, roomName(id), type === 'archived' ? 'public' : type, type === 'archived', users.requester]);
    for (const user of [users.requester, users.departing, ...(type === 'agent_conversation' ? [users.admin, users.owner] : [])])
      await q(`INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)`, [uuid(), id, user]);
  }
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'BLIND-TURN-ASK')`, [msg, org, rooms.private, users.requester]);
  await q(`INSERT INTO notes(id,org_id,user_id,title,visibility) VALUES($1,$2,$3,'BLIND-NOTE','private')`, [note, org, users.requester]);
  await q(`INSERT INTO wiki_pages(id,org_id,user_id,scope,type,title,slug,content) VALUES($1,$2,$3,'user','fact','BLIND-WIKI',$1,'private')`, [wiki, org, users.requester]);
  await q(`INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,'Project','BLIND')`, [project, org]);
  for (const [i, id] of [hiddenTask, visibleTask].entries()) await q(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by,assignee_id,metadata)
    VALUES($1,$2,$3,$4,$5,$6,$6,$7)`, [id, org, project, i + 1, `BLIND-TASK-${id}`, users.departing, JSON.stringify(i === 0 ? { visibility: 'restricted' } : {})]);
  await q(`INSERT INTO agent_plans(id,org_id,user_id,conversation_id,title,steps) VALUES($1,$2,$3,$4,'Private plan','[]')`, [plan, org, users.requester, rooms.private]);
  await action('source-private', {}, { room: rooms.private });
  await action('note', { note_id: note });
  await action('wiki', { page_id: wiki });
  await action('task', { task_id: hiddenTask });
  await action('space-name', { space_name: roomName(rooms.private!) });
  await action('parent-message', { parent_message_id: msg }, { action: 'post_thread_reply' });
  await action('result-message', {}, { result: { message_id: msg } });
  await action('plan-step', {}, { plan });
  await action('archived', {}, { room: rooms.archived });
  await action('capture', { source_space_id: rooms.private, source_message_id: msg, source_user_id: users.requester }, { source: 'defty_capture' });
  // Actual native-tool target encodings beyond the common *_id fields.
  await action('wiki-slug', { slug: wiki, content: 'private replacement' }, { action: 'wiki_write' });
  await action('note-space', { visibility: 'space', visibility_space_id: rooms.private }, { action: 'create_note' });
  await action('before-message', {}, { before: { message_id: msg } });
  await action('trace-target', { note_id: note }, { room: rooms.agent_conversation });
  const conversationMessage = uuid();
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Review this')`, [conversationMessage, org, rooms.agent_conversation, users.requester]);
  await q('UPDATE agent_actions SET message_id=$1 WHERE id=$2', [conversationMessage, cases['trace-target']!.id]);
  // A non-human requester makes owners/admins the eligible reviewers; leave the guest control active.
  const agentUser = (await q('SELECT user_id FROM agent_employees WHERE id=$1', [employee])).rows[0].user_id;
  const approved = await action('admin-approver', { note_id: note, content: 'Approved private note', remind_at: new Date(Date.now() + 3600000).toISOString() }, { user: agentUser, action: 'create_reminder' });
  await q(`INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) VALUES($1,$2,$3,$4)`, [uuid(), org, approved, users.admin]);
  await q(`INSERT INTO agent_session_turns(id,org_id,employee_id,trigger_kind,space_id,triggering_message_id,input_messages_json,tool_calls_json,raw_reply_text,error,latency_ms,result)
    VALUES($1,$2,$3,'mention',$4,$5,$6,$7,'BLIND-TURN-REPLY','BLIND-TURN-ERROR',10,'success')`, [turn, org, employee, rooms.private, msg, JSON.stringify([{ role: 'user', content: 'BLIND-TURN-INPUT' }]), JSON.stringify([{ tool: 'read_note', params: { text: 'BLIND-TURN-TOOL' } }])]);
  await q(`INSERT INTO action_receipts(id,org_id,action_id,employee_id,proposer,decision,action_name,action_params_json,result_json,signature_hmac,created_at)
    VALUES($1,$2,$3,$4,'defty','approved','create_task',$5,$5,'sig',now()+interval '1 second')`, [uuid(), org, cases['source-private']!.id, employee, JSON.stringify({ text: cases['source-private']!.canary })]);
  routes['/api/agent'] = (await import('../src/routes/agent.js')).agentRoutes;
  routes['/api/members'] = (await import('../src/routes/members.js')).memberRoutes;
  routes['/api/agent-employees'] = (await import('../src/routes/agent-employees.js')).agentEmployeeRoutes;
  routes['/api/dashboard'] = (await import('../src/routes/dashboard.js')).dashboardRoutes;
  routes['/api/inbox'] = (await import('../src/routes/inbox.js')).inboxRoutes;
  routes['/api/attention'] = (await import('../src/routes/attention.js')).attentionRoutes;
});
after(async () => {
  if (db) {
    try {
      for (const table of ['action_receipts', 'agent_action_approvers', 'attention_events', 'attention_items', 'agent_actions', 'agent_plans', 'agent_session_turns',
        'notifications', 'messages', 'notes', 'wiki_pages', 'task_activity', 'tasks', 'projects']) {
        await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
      }
      await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [org]);
      await q('DELETE FROM spaces WHERE org_id=$1', [org]);
      await q('DELETE FROM agent_employees WHERE org_id=$1', [org]);
      await q('DELETE FROM org_members WHERE org_id=$1', [org]);
      await q('DELETE FROM orgs WHERE id=$1', [org]);
      await q('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(users)]);
    } finally {
      await db.end();
    }
  }
  await closeDb();
});
const opts = { skip: !url };
// A capture action from a room the viewer is not in is not listed at all
// (visibleCaptureActionSql, since before release 162): stricter than redaction.
test('history does not list a capture from an unreadable room to owner/admin; requester retains it', opts, async () => {
  const fixture = cases.capture!;
  const own = (await read(users.requester, '/api/agent', '/actions')).find((r: any) => r.id === fixture.id);
  assert.ok(own && JSON.stringify(own).includes(fixture.canary), 'requester retains the capture');
  for (const viewer of [users.owner, users.admin]) {
    const body = JSON.stringify(await read(viewer, '/api/agent', '/actions'));
    assert.equal(body.includes(fixture.id), false, 'no capture row');
    assert.equal(body.includes(fixture.canary), false, 'no capture content');
  }
});
for (const name of ['source-private', 'note', 'wiki', 'task', 'space-name', 'parent-message', 'result-message', 'plan-step', 'archived', 'wiki-slug', 'note-space', 'before-message']) {
  test(`history redacts ${name} for owner/admin; requester retains content`, opts, async () => {
    const fixture = cases[name]!;
    const own = (await read(users.requester, '/api/agent', '/actions')).find((r: any) => r.id === fixture.id);
    assert.ok(own, 'requester retains row'); assert.ok(JSON.stringify(own).includes(fixture.canary), 'requester retains content');
    for (const viewer of [users.owner, users.admin]) {
      const row = (await read(viewer, '/api/agent', '/actions')).find((r: any) => r.id === fixture.id);
      assert.ok(row, 'governance row survives');
      assert.equal(row.action, own.action); assert.equal(row.user_id, own.user_id); assert.equal(row.created_at, own.created_at); assert.equal(row.approval_status, 'pending');
      assert.equal(JSON.stringify(row).includes(fixture.canary), false, `${name}: private content leaked`);
      for (const field of ['params', 'result', 'before_state', 'after_state']) assert.deepEqual(row[field], { redacted: true }, field);
      assert.equal(row.error, 'Details hidden');
    }
  });
}
test('offboarding counts hidden room types and tasks without ids or names', opts, async () => {
  const body = await read(users.admin, '/api/members', `/${users.departing}/offboarding-preview`);
  const text = JSON.stringify(body);
  for (const type of ['private', 'dm', 'group_dm', 'archived']) {
    assert.equal(text.includes(rooms[type]!), false); assert.equal(text.includes(roomName(rooms[type]!)), false);
  }
  assert.deepEqual(body.revoke_now.hidden_spaces, { private: 1, dm: 1, group_dm: 1, public: 1 });
  assert.equal(body.needs_reassignment.hidden_primary_open_tasks, 1);
  assert.equal(text.includes(hiddenTask), false); assert.equal(text.includes(visibleTask), true);
});
test('membership revocation immediately closes action and turn text', opts, async () => {
  await q(`INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)`, [uuid(), rooms.private, users.admin]);
  try {
    assert.ok(JSON.stringify(await read(users.admin, '/api/agent', '/actions')).includes(cases['source-private']!.canary));
  } finally { await q(`DELETE FROM space_members WHERE space_id=$1 AND user_id=$2`, [rooms.private, users.admin]); }
  assert.equal(JSON.stringify(await read(users.admin, '/api/agent', '/actions')).includes(cases['source-private']!.canary), false);
  for (const endpoint of ['turns', 'activity']) {
    const admin = JSON.stringify(await read(users.admin, '/api/agent-employees', `/${employee}/${endpoint}`));
    assert.ok(admin.includes(turn), 'turn envelope survives'); assert.equal(admin.includes('BLIND-TURN-'), false);
    const own = JSON.stringify(await read(users.requester, '/api/agent-employees', `/${employee}/${endpoint}`));
    assert.ok(own.includes(endpoint === 'turns' ? 'BLIND-TURN-REPLY' : 'BLIND-TURN-ERROR'), 'requester keeps turn content');
  }
});
for (const path of ['/actions/recent', '/actions/pending']) test(`agent ${path} hides unreadable content`, opts, async () => {
  const text = JSON.stringify(await read(users.admin, '/api/agent', path));
  for (const name of ['source-private', 'note', 'wiki', 'task', 'plan-step', 'capture']) assert.equal(text.includes(cases[name]!.canary), false, name);
});
for (const path of ['/actions/' + 'RECEIPT', 'TURN-RECEIPT']) test(path, opts, async () => {
  // Bind the timestamp using pg's Date encoding, as the route does for its window.
  const at = (await q('SELECT created_at::text AS at FROM agent_session_turns WHERE id=$1', [turn])).rows[0].at;
  await q('UPDATE action_receipts SET created_at=$1::timestamp WHERE org_id=$2', [new Date(at.replace(' ', 'T') + 'Z'), org]);
  const turnReceipt = path === 'TURN-RECEIPT';
  const mount = turnReceipt ? '/api/agent-employees' : '/api/agent';
  const target = turnReceipt ? `/${employee}/turns/${turn}/receipt` : `/actions/${cases['source-private']!.id}/receipt`;
  const own = await read(users.requester, mount, target); assert.ok(JSON.stringify(own).includes(cases['source-private']!.canary));
  const admin = await read(users.admin, mount, target); assert.equal(JSON.stringify(admin).includes(cases['source-private']!.canary), false);
});
test('conversation actions and trace redact hidden note target', opts, async () => {
  for (const suffix of ['messages', 'trace.json']) {
    const path = `/conversations/${rooms.agent_conversation}/${suffix}`;
    const own = JSON.stringify(await read(users.requester, '/api/agent', path)); assert.ok(own.includes(cases['trace-target']!.canary));
    const admin = JSON.stringify(await read(users.admin, '/api/agent', path)); assert.ok(admin.includes(cases['trace-target']!.id)); assert.equal(admin.includes(cases['trace-target']!.canary), false);
  }
});
for (const mount of ['/api/dashboard', '/api/inbox', '/api/attention']) test(`${mount} contains no hidden action content`, opts, async () => {
  const text = JSON.stringify(await read(users.admin, mount, mount === '/api/attention' ? '?lane=needs_you' : ''));
  for (const name of ['source-private', 'note', 'wiki', 'task', 'plan-step', 'capture']) assert.equal(text.includes(cases[name]!.canary), false, name);
});
test('MCP approval tools preserve assigned admin content and reject unrelated members', opts, async () => {
  const { humanApprovalList, humanApprovalGet } = await import('../src/lib/mcp-tools/human.js');
  const ctx = (id: string) => ({ org_id: org, user_id: id, role: roles[id]!, scopes: ['read:workspace', 'write:workspace'] });
  const fixture = cases['admin-approver']!;
  assert.ok(JSON.stringify(await humanApprovalList({ status: 'pending' }, ctx(users.admin))).includes(fixture.canary));
  assert.ok(JSON.stringify(await humanApprovalGet({ action_id: fixture.id }, ctx(users.admin))).includes(fixture.canary));
  for (const viewer of [users.member, users.guest]) assert.equal(JSON.stringify(await humanApprovalList({ status: 'pending' }, ctx(viewer))).includes(cases.note!.canary), false);
});
test('assigned admin successfully approves full private payload', opts, async () => {
  const response = await request(users.admin, '/api/agent', `/actions/${cases['admin-approver']!.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 200, await response.text());
  assert.equal((await q('SELECT approval_status FROM agent_actions WHERE id=$1', [cases['admin-approver']!.id])).rows[0].approval_status, 'approved');
});
test('unrelated members and guests do not acquire private action history', opts, async () => {
  for (const viewer of [users.member, users.guest]) {
    const text = JSON.stringify(await read(viewer, '/api/agent', '/actions'));
    for (const name of ['source-private', 'note', 'wiki', 'task']) assert.equal(text.includes(cases[name]!.id), false, name);
  }
});
test('Defty get_agent_activity hides private action content', opts, async () => {
  const { executeToolCall } = await import('../src/lib/agent-context.js');
  const result = await executeToolCall('get_agent_activity', { limit: 100 }, org, users.admin);
  const text = JSON.stringify(result);
  for (const name of ['source-private', 'note', 'wiki', 'task', 'plan-step']) {
    assert.ok(text.includes(cases[name]!.id), 'governance row survives');
    assert.equal(text.includes(cases[name]!.canary), false, name);
  }
});
test('offboarding replacement receives visible AND restricted open tasks', opts, async () => {
  const response = await request(users.admin, '/api/members', `/${users.departing}`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ replacement_user_id: users.member }) });
  assert.equal(response.status, 200, await response.text());
  const rows = (await q('SELECT assignee_id FROM tasks WHERE id=ANY($1::text[])', [[hiddenTask, visibleTask]])).rows;
  assert.equal(rows.length, 2); assert.ok(rows.every(row => row.assignee_id === users.member));
});

