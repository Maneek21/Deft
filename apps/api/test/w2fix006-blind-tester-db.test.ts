import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import test, { before, after } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Independent probes of the owner decision. No network services or agent runtime.
const org = uuid(), otherOrg = uuid();
const people = { owner: uuid(), admin: uuid(), reader: uuid(), member: uuid(), guest: uuid(), agent: uuid(), otherAgent: uuid(), foreignAgent: uuid() };
const employee = uuid(), otherEmployee = uuid(), foreignEmployee = uuid();
const roles = { owner: 'owner', admin: 'admin', reader: 'member', member: 'member', guest: 'guest', agent: 'member', otherAgent: 'member', foreignAgent: 'member' };
type Viewer = keyof typeof people;
const rooms: Record<string, string> = {}, events: Record<string, string> = {};
const project = uuid(), restrictedTask = uuid(), openTask = uuid(), turn = uuid();
let db: pg.Client;
let routes: Hono, taskRoutes: Hono;
const q = (sql: string, values: unknown[] = []) => db.query(sql, values);
async function room(name: string, type: string, members: string[], archived = false) {
  const id = uuid(); rooms[name] = id;
  await q('INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,$3,$4,$5,$6)', [id, org, `BLIND-ROOM-${name}`, type, people.reader, archived]);
  for (const member of members) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [uuid(), id, member]);
  return id;
}
async function event(name: string, space: string | null, sourceKind: string | null = null, source: string | null = null, kind = 'trigger.fired', emp = employee, orgId = org) {
  const id = uuid(); events[name] = id;
  await q(`INSERT INTO agent_channel_events(id,org_id,agent_employee_id,kind,source_kind,source_id,space_id,idempotency_key,status,outcome_detail,error)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'failed',$9,$10)`, [id, orgId, emp, kind, sourceKind, source, space, `blind:${id}`, `SECRET-${name}-DETAIL`, `SECRET-${name}-ERROR`]);
  return id;
}
async function record(name: string, metadata = {}, session: string | null = null, kind = 'outcome') {
  await q(`INSERT INTO agent_cooperative_log(id,org_id,employee_id,kind,summary,metadata,session_turn_id) VALUES($1,$2,$3,$4,$5,$6,$7)`, [uuid(), org, employee, kind, `SECRET-${name}`, JSON.stringify(metadata), session]);
}
async function read(viewer: Viewer, suffix: string, task = false) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: people[viewer], org_id: org, role: roles[viewer], email: `${viewer}@example.test` } as any); await next(); });
  app.route(task ? '/api/tasks' : '/api/agent-employees', task ? taskRoutes : routes);
  const response = await app.request(task ? `/api/tasks/${suffix}` : `/api/agent-employees/${employee}/${suffix}`);
  return { status: response.status, body: await response.text() };
}
before(async () => {
  const url = safeTestDatabaseUrl(); assert.ok(url, 'requires disposable test database');
  db = new pg.Client({ connectionString: url }); await db.connect();
  for (const id of [org, otherOrg]) await q('INSERT INTO orgs(id,name,slug) VALUES($1,\'Blind tester\',$2)', [id, `blind-${id}`]);
  for (const [name, id] of Object.entries(people)) {
    const agent = name.toLowerCase().includes('agent');
    const orgId = name === 'foreignAgent' ? otherOrg : org;
    await q('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,$4,$5)', [id, `${id}@example.test`, name, agent ? 'agent' : 'human', agent]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [uuid(), orgId, id, roles[name as Viewer]]);
  }
  for (const [id, user, orgId] of [[employee, people.agent, org], [otherEmployee, people.otherAgent, org], [foreignEmployee, people.foreignAgent, otherOrg]]) {
    await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_byoa,runtime_kind,wake_mode,created_by)
      VALUES($1,$2,$3,'Blind runner',$4,'custom','test','standard',true,'custom_mcp','manual',$3)`, [id, orgId, user, `blind-${id}`]);
    await q('UPDATE users SET agent_employee_id=$1 WHERE id=$2', [id, user]);
  }
  for (const [name, type, archived] of [['private','private',false], ['dm','dm',false], ['group','group_dm',false], ['archived','public',true], ['public','public',false]] as const) {
    await room(name, type, [people.agent, people.reader], archived);
    await event(name, rooms[name]);
  }
  await q('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,\'Blind\',\'BLIND\')', [project, org]);
  for (const [id, n, metadata] of [[restrictedTask, 1, { visibility: 'restricted' }], [openTask, 2, {}]] as const) await q(`INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by,metadata) VALUES($1,$2,$3,$4,'Blind work','in_progress',$5,$6,$7)`, [id, org, project, n, people.agent, people.reader, JSON.stringify(metadata)]);
  await event('restricted', null, 'task', restrictedTask, 'task.assigned');
  await event('open', null, 'task', openTask, 'task.assigned');
  await event('loose', null);
  const foreign = await event('foreign', null, null, null, 'trigger.fired', foreignEmployee, otherOrg);
  const other = await event('other', null, null, null, 'trigger.fired', otherEmployee);
  await q(`INSERT INTO agent_session_turns(id,org_id,employee_id,trigger_kind,space_id,input_messages_json,tool_calls_json,raw_reply_text,latency_ms,result,error)
    VALUES($1,$2,$3,'mention',$4,'[{"role":"user","content":"SECRET-TURN-INPUT"}]','[{"tool":"wiki_read","params":{"slug":"SECRET-TURN-TOOL"}}]','SECRET-TURN-REPLY',1,'error','SECRET-TURN-ERROR')`, [turn, org, employee, rooms.private]);
  await record('COOP-LOOSE');
  await record('COOP-PRIVATE', { channel_event_id: events.private });
  await record('COOP-TURN', {}, turn);
  await record('COOP-OTHER', { channel_event_id: other });
  await record('COOP-FOREIGN', { channel_event_id: foreign });
  await record('COOP-MIXED', { channel_event_id: events.public, bound_channel_event_id: events.private });
  await record('COOP-PUBLIC', { channel_event_id: events.public });
  const action = uuid();
  await q(`INSERT INTO agent_actions(id,org_id,user_id,agent_employee_id,action,params,approval_tier,approval_status,source,channel_event_id) VALUES($1,$2,$3,$4,'task_update','{}','quick','approved','mention',$5)`, [action, org, people.reader, employee, events.private]);
  await event('approval', null, null, null, 'approval.resolved');
  await q('UPDATE agent_channel_events SET idempotency_key=$1 WHERE id=$2', [`approval.resolved:${action}:approved`, events.approval]);
  await q(`INSERT INTO agent_mcp_call_audit(id,org_id,employee_id,tool_name,success,error) VALUES($1,$2,$3,'wiki_read',false,'SECRET-CALL')`, [uuid(), org, employee]);
  await q(`INSERT INTO agent_channel_connections(id,org_id,agent_employee_id,runtime_kind,status,last_error) VALUES($1,$2,$3,'custom_mcp','degraded','SECRET-CONNECTION')`, [uuid(), org, employee]);
  await q(`INSERT INTO agent_heartbeat_turns(id,org_id,agent_employee_id,cadence_minutes,prompt_sha,outcome,outcome_reason,summary) VALUES($1,$2,$3,30,'sha','error','SECRET-HEARTBEAT-REASON','SECRET-HEARTBEAT-SUMMARY')`, [uuid(), org, employee]);
  routes = (await import('../src/routes/agent-employees.js')).agentEmployeeRoutes;
  taskRoutes = (await import('../src/routes/tasks.js')).taskRoutes;
});

after(async () => {
  if (db) {
    // Child rows without org_id are selected through their owning org.
    for (const orgId of [org, otherOrg]) {
      await q('DELETE FROM task_watchers WHERE task_id IN (SELECT id FROM tasks WHERE org_id=$1)', [orgId]);
      await q('DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id=$1)', [orgId]);
      for (const table of ['agent_channel_delivery_attempts','agent_channel_cursors','agent_channel_connections','agent_channel_tokens','agent_cooperative_log','agent_session_turns','agent_mcp_call_audit','agent_heartbeat_turns','attention_events','attention_items','agent_actions','agent_channel_events','task_activity','tasks','projects']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
      const users = (await q('SELECT user_id FROM org_members WHERE org_id=$1', [orgId])).rows.map(row => row.user_id);
      await q('UPDATE users SET agent_employee_id=NULL WHERE id=ANY($1::text[])', [users]);
      await q('DELETE FROM agent_employees WHERE org_id=$1', [orgId]);
      await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
      await q('DELETE FROM messages WHERE org_id=$1', [orgId]);
      await q('DELETE FROM spaces WHERE org_id=$1', [orgId]);
      await q('DELETE FROM org_members WHERE org_id=$1', [orgId]);
      await q('DELETE FROM orgs WHERE id=$1', [orgId]);
      await q('DELETE FROM users WHERE id=ANY($1::text[])', [users]);
    }
    await db.end();
  }
  await closeDb();
});

for (const surface of ['activity', 'developer']) {
  for (const viewer of ['owner', 'admin'] as const) {
    test(`${surface}: ${viewer} private/DM/group/archived/task/approval events and cooperative ancestry`, async () => {
      const r = await read(viewer, surface); assert.equal(r.status, 200, r.body);
      for (const secret of ['private','dm','group','archived','restricted','approval','COOP-PRIVATE','COOP-TURN','COOP-OTHER','COOP-FOREIGN','COOP-MIXED','TURN']) assert.ok(!r.body.includes(`SECRET-${secret}`), `${surface} leaks SECRET-${secret}`);
      // Orchestrator decision (W2-FIX-006): text with no source fails closed for owners/admins too.
      for (const secret of ['loose-DETAIL','loose-ERROR','COOP-LOOSE','CALL']) assert.ok(!r.body.includes(`SECRET-${secret}`), `${surface} leaks unsourced SECRET-${secret}`);
      for (const secret of ['public-DETAIL','COOP-PUBLIC']) assert.ok(r.body.includes(`SECRET-${secret}`), `${surface} lost SECRET-${secret}`);
    });
  }
}
test('members and guests retain stricter diagnostics; developer denied; unshared guest gets 404 on hidden employee', async () => {
  const memberRes = await read('member', 'activity');
  assert.equal(memberRes.status, 200);
  for (const secret of ['private','dm','group','restricted','COOP','TURN','CALL','loose']) assert.ok(!memberRes.body.includes(`SECRET-${secret}`), `member leaks ${secret}`);
  assert.equal((await read('member', 'developer')).status, 403);
  // P8 (020): guest shares no space with this employee -> 404 on activity, 403 on developer.
  assert.equal((await read('guest', 'activity')).status, 404);
  assert.equal((await read('guest', 'developer')).status, 403);
});
test('source reader keeps room event/turn text but not cooperative diagnostics', async () => {
  const r = await read('reader', 'activity'); assert.equal(r.status, 200);
  assert.match(r.body, /SECRET-private-DETAIL/); assert.match(r.body, /SECRET-TURN-ERROR/); assert.doesNotMatch(r.body, /SECRET-COOP/);
});
test('turn payload and room name are hidden from outsiders and retained for reader', async () => {
  for (const viewer of ['owner','admin','member','reader'] as const) {
    const r = await read(viewer, 'turns'); assert.equal(r.status, 200);
    assert.equal(r.body.includes('SECRET-TURN-INPUT'), viewer === 'reader');
    for (const secret of ['TOOL','REPLY','ERROR']) assert.equal(r.body.includes(`SECRET-TURN-${secret}`), viewer === 'reader');
    if (viewer !== 'reader') assert.doesNotMatch(r.body, /BLIND-ROOM-private/);
  }
  // P8 (020): unshared guest gets 404 on hidden employee turns.
  assert.equal((await read('guest', 'turns')).status, 404);
});
test('heartbeat summary hidden; server-generated reason retained only for operators', async () => {
  assert.equal((await read('member', 'heartbeats')).status, 403);
  for (const viewer of ['owner','admin'] as const) {
    const r = await read(viewer, 'heartbeats'); assert.equal(r.status, 200);
    assert.doesNotMatch(r.body, /SECRET-HEARTBEAT-SUMMARY/);
    assert.ok(r.body.includes('SECRET-HEARTBEAT-REASON'));
  }
  // P8 (020): unshared guest gets 404 on hidden employee heartbeats.
  assert.equal((await read('guest', 'heartbeats')).status, 404);
});
test('message projection: private room tool arguments/citations hidden; public retained', async () => {
  const { projectMessagesForViewer } = await import('../src/lib/agent-message-run-details.js');
  for (const viewer of ['owner','admin'] as const) for (const name of ['private','dm','group','archived','public']) {
    const row = { id: uuid(), user_id: people.agent, space_id: rooms[name], metadata: { is_agent_reply: true, tool_calls: [{ tool: 'wiki_read', params: { slug: 'SECRET-META' } }], citations: [{ title: 'SECRET-CITATION' }] } };
    const output = JSON.stringify(await projectMessagesForViewer({ id: people[viewer], org_id: org, role: roles[viewer] }, [row]));
    assert.equal(output.includes('SECRET-META'), name === 'public', `${viewer} ${name}`);
    assert.equal(output.includes('SECRET-CITATION'), name === 'public', `${viewer} ${name}`);
  }
});
test('admin membership revocation immediately closes event and turn details', async () => {
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [uuid(), rooms.private, people.admin]);
  try { assert.match((await read('admin', 'activity')).body, /SECRET-private-DETAIL/); }
  finally { await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [rooms.private, people.admin]); }
  assert.doesNotMatch((await read('admin', 'activity')).body, /SECRET-private|SECRET-TURN/);
  assert.doesNotMatch((await read('admin', 'turns')).body, /SECRET-TURN/);
});
test('task read denies restricted task and retains readable-task progress', async () => {
  for (const viewer of ['owner','admin','member','guest'] as const) assert.equal((await read(viewer, restrictedTask, true)).status, 404);
  const own = await read('reader', restrictedTask, true); assert.equal(own.status, 200); assert.match(own.body, /SECRET-restricted-DETAIL/);
  const open = await read('admin', openTask, true); assert.equal(open.status, 200); assert.match(open.body, /SECRET-open-DETAIL/);
});
test('task progress must not expose a milestone sourced from a private session turn', async () => {
  await q('UPDATE agent_channel_events SET outcome_detail=NULL,error=NULL WHERE id=$1', [events.open]);
  await record('PRIVATE-MILESTONE', { channel_event_id: events.open }, turn, 'milestone');
  const r = await read('admin', openTask, true); assert.equal(r.status, 200);
  assert.doesNotMatch(r.body, /SECRET-PRIVATE-MILESTONE/);
});
test('message run details cannot reopen a room after requester loses membership', async () => {
  const ask = uuid();
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [uuid(), rooms.private, people.admin]);
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,\'ask\')', [ask, org, rooms.private, people.admin]);
  const { projectMessagesForViewer } = await import('../src/lib/agent-message-run-details.js');
  const row = { id: uuid(), user_id: people.agent, space_id: rooms.private, metadata: { is_agent_reply: true, reply_to_message_id: ask, citations: [{ title: 'SECRET-REVOKED' }] } };
  try {
    assert.match(JSON.stringify(await projectMessagesForViewer({ id: people.admin, org_id: org, role: 'admin' }, [row])), /SECRET-REVOKED/);
  } finally { await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [rooms.private, people.admin]); }
  const projected = await projectMessagesForViewer({ id: people.admin, org_id: org, role: 'admin' }, [row]);
  assert.doesNotMatch(JSON.stringify(projected), /SECRET-REVOKED/);
});
