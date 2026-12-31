/**
 * W2-FIX-006 (release 162): owners/admins read an agent's run text (channel
 * event details and errors, cooperative records, message run details,
 * connection and tool-call errors) only with a source they can read: the
 * room, task or turn it comes from. Text with no source fails closed.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const ids = { owner: randomUUID(), admin: randomUUID(), insider: randomUUID(), agent: randomUUID() };
const roles: Record<string, string> = { [ids.owner]: 'owner', [ids.admin]: 'admin', [ids.insider]: 'member', [ids.agent]: 'member' };
const employeeId = randomUUID();
const privateRoom = randomUUID(), publicRoom = randomUUID();
const privateMessage = randomUUID(), publicMessage = randomUUID();
const privateEvent = randomUUID(), publicEvent = randomUUID(), looseEvent = randomUUID();
const projectId = randomUUID(), restrictedTask = randomUUID(), privateTurn = randomUUID();
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
let routes: Hono | undefined;

async function asViewer(viewer: string, path: string) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: viewer, org_id: orgId, email: `${viewer}@example.test`, role: roles[viewer] } as any);
    await next();
  });
  hono.route('/api/agent-employees', routes!);
  const response = await hono.request(`/api/agent-employees${path}`);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return text;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Admin run text', `admin-run-text-${orgId}`]);
  for (const [name, id] of Object.entries(ids)) {
    const agent = name === 'agent';
    await q('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,$4,$5)', [id, `${id}@example.test`, name, agent ? 'agent' : 'human', agent]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, id, roles[id]]);
  }
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_byoa,runtime_kind,wake_mode,created_by)
    VALUES($1,$2,$3,'Runner',$4,'custom','test','standard',true,'custom_mcp','manual',$5)`, [employeeId, orgId, ids.agent, `runner-${employeeId.slice(0, 8)}`, ids.owner]);
  await q('UPDATE users SET agent_employee_id=$1 WHERE id=$2', [employeeId, ids.agent]);
  await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'private',$4),($5,$2,$6,'public',$4)`,
    [privateRoom, orgId, `private-${privateRoom}`, ids.insider, publicRoom, `public-${publicRoom}`]);
  for (const [room, user] of [[privateRoom, ids.insider], [privateRoom, ids.agent], [publicRoom, ids.insider], [publicRoom, ids.agent]]) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, user]);
  }
  for (const [id, room] of [[privateMessage, privateRoom], [publicMessage, publicRoom]]) {
    await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [id, orgId, room, ids.insider, '@Runner please']);
  }
  const event = (id: string, message: string | null, room: string | null, tag: string) => q(
    `INSERT INTO agent_channel_events(id,org_id,agent_employee_id,kind,source_kind,source_id,space_id,idempotency_key,status,work_outcome,outcome_detail,error,completed_at,outcome_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,'completed','needs_human',$9,$10,now(),now())`,
    [id, orgId, employeeId, message ? 'message.created' : 'trigger.fired', message ? 'message' : null, message, room, `w2fix006:${id}`, `${tag}-DETAIL`, `${tag}-ERROR`]);
  await event(privateEvent, privateMessage, privateRoom, 'CANARY-PRIVATE-EVENT');
  await event(publicEvent, publicMessage, publicRoom, 'CANARY-PUBLIC-EVENT');
  await event(looseEvent, null, null, 'CANARY-LOOSE-EVENT');
  const record = (summary: string, metadata: unknown) => q(
    `INSERT INTO agent_cooperative_log(id,org_id,employee_id,kind,summary,metadata) VALUES($1,$2,$3,'decision',$4,$5)`,
    [randomUUID(), orgId, employeeId, summary, metadata === null ? null : JSON.stringify(metadata)]);
  await record('CANARY-PRIVATE-RECORD', { channel_event_id: privateEvent });
  await record('CANARY-PUBLIC-RECORD', { channel_event_id: publicEvent });
  await record('CANARY-LOOSE-RECORD', null);
  await record('CANARY-UNKNOWN-REF-RECORD', { channel_event_id: publicEvent, document_id: randomUUID() });
  await q('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$3,$4)', [projectId, orgId, 'Run text', `W6${projectId.slice(0, 5).toUpperCase().replace(/[^A-Z0-9]/g, 'X')}`]);
  await q(`INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by,metadata)
    VALUES($1,$2,$3,1,'Restricted work','in_progress',$4,$5,'{"visibility":"restricted"}')`, [restrictedTask, orgId, projectId, ids.agent, ids.insider]);
  await record('CANARY-TASK-RECORD', { task_id: restrictedTask });
  await q(`INSERT INTO agent_session_turns(id,org_id,employee_id,trigger_kind,triggering_message_id,space_id,input_messages_json,latency_ms,result)
    VALUES($1,$2,$3,'mention',$4,$5,'[]',5,'success')`, [privateTurn, orgId, employeeId, privateMessage, privateRoom]);
  await q(`INSERT INTO agent_cooperative_log(id,org_id,employee_id,kind,summary,metadata,session_turn_id) VALUES($1,$2,$3,'decision','CANARY-TURN-RECORD',$4,$5)`,
    [randomUUID(), orgId, employeeId, JSON.stringify({ channel_event_id: publicEvent }), privateTurn]);
  await q(`INSERT INTO agent_channel_connections(id,org_id,agent_employee_id,runtime_kind,status,last_error) VALUES($1,$2,$3,'custom_mcp','degraded','CANARY-CONNECTION-ERROR')`, [randomUUID(), orgId, employeeId]);
  await q(`INSERT INTO agent_mcp_call_audit(id,org_id,employee_id,tool_name,success,error) VALUES($1,$2,$3,'task_update',false,'CANARY-CALL-ERROR')`, [randomUUID(), orgId, employeeId]);
  routes = (await import('../src/routes/agent-employees.js')).agentEmployeeRoutes;
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    for (const table of ['attention_events', 'attention_items', 'agent_cooperative_log', 'agent_channel_connections', 'agent_channel_events', 'agent_session_turns',
      'agent_mcp_call_audit', 'agent_actions', 'task_watchers', 'task_activity', 'tasks', 'projects', 'messages']) {
      if (table === 'task_watchers') await client.query('DELETE FROM task_watchers WHERE task_id=$1', [restrictedTask]);
      else await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await client.query('UPDATE users SET agent_employee_id=NULL WHERE id=$1', [ids.agent]);
    await client.query('DELETE FROM agent_employees WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    await client.query('DELETE FROM spaces WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(ids)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

const canaries = (body: string) => [...new Set(body.match(/CANARY-[A-Z-]+/g) ?? [])].sort();
const PUBLIC_ONLY = ['CANARY-PUBLIC-EVENT-DETAIL', 'CANARY-PUBLIC-EVENT-ERROR', 'CANARY-PUBLIC-RECORD'];

for (const role of ['owner', 'admin'] as const) {
  test(`${role}: the activity feed withholds run text from a private room it is not in`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    assert.deepEqual(canaries(await asViewer(ids[role], `/${employeeId}/activity`)), PUBLIC_ONLY,
      'public sources only: no private-room text, no text without a source');
  });

  test(`${role}: the developer page withholds channel event and cooperative text from a private room it is not in`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const body = await asViewer(ids[role], `/${employeeId}/developer`);
    assert.deepEqual(canaries(body), PUBLIC_ONLY);
    assert.ok(body.includes(privateEvent), 'the private event is still listed (status, timing)');
  });

  test(`${role}: once in the private room it reads that text`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const membership = randomUUID();
    await client!.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [membership, privateRoom, ids[role]]);
    try {
      const found = canaries(await asViewer(ids[role], `/${employeeId}/developer`));
      for (const canary of ['CANARY-PRIVATE-EVENT-DETAIL', 'CANARY-PRIVATE-EVENT-ERROR', 'CANARY-PRIVATE-RECORD']) assert.ok(found.includes(canary), canary);
    } finally {
      await client!.query('DELETE FROM space_members WHERE id=$1', [membership]);
    }
  });

  test(`${role}: message run details need a room it can read`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const { agentRunDetailAudience } = await import('../src/lib/agent-message-run-details.js');
    const row = (space: string) => ({
      id: randomUUID(), user_id: ids.agent, space_id: space,
      metadata: { is_agent_reply: true, reply_to_message_id: randomUUID(), citations: [{ type: 'task', id: 'x', title: 'CANARY-CITATION' }] },
    });
    const hidden = row(privateRoom), shown = row(publicRoom);
    const audience = await agentRunDetailAudience({ id: ids[role], org_id: orgId, role }, [hidden, shown]);
    assert.equal(audience.has(hidden.id), false, 'no run details from a private room it is not in');
    assert.equal(audience.has(shown.id), true, 'run details from a room it can read');
  });
}

test('member reader of the private room keeps the event text, never cooperative text (unchanged)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const found = canaries(await asViewer(ids.insider, `/${employeeId}/activity`));
  assert.ok(found.includes('CANARY-PRIVATE-EVENT-DETAIL'));
  for (const canary of found) assert.equal(canary.endsWith('-RECORD'), false, canary);
});

test('admin: a result row in a room it can read follows its action, not the room', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { agentRunDetailAudience } = await import('../src/lib/agent-message-run-details.js');
  const action = randomUUID();
  // A Defty action from the private room the admin is not in.
  await client!.query(`INSERT INTO agent_actions(id,org_id,user_id,conversation_id,action,params,approval_tier,approval_status,source)
    VALUES($1,$2,$3,$4,'create_task','{"title":"x"}','quick','approved','mention')`, [action, orgId, ids.insider, privateRoom]);
  const row = { id: randomUUID(), user_id: ids.agent, space_id: publicRoom,
    metadata: { is_agent_reply: true, approval_execution_result_for_action_id: action, citations: [{ type: 'task', id: 'x' }] } };
  assert.equal((await agentRunDetailAudience({ id: ids.admin, org_id: orgId, role: 'admin' }, [row])).has(row.id), false);
  assert.equal((await agentRunDetailAudience({ id: ids.insider, org_id: orgId, role: 'member' }, [row])).has(row.id), true, 'the requester keeps it');
});

test('admin: records naming an unknown reference, a restricted task or a private-room turn stay hidden; connection and tool errors too', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const path of [`/${employeeId}/activity`, `/${employeeId}/developer`, '?expand=stats']) {
    const found = canaries(await asViewer(ids.admin, path));
    for (const canary of ['CANARY-UNKNOWN-REF-RECORD', 'CANARY-TASK-RECORD', 'CANARY-TURN-RECORD', 'CANARY-CONNECTION-ERROR', 'CANARY-CALL-ERROR']) {
      assert.equal(found.includes(canary), false, `${path}: ${canary}`);
    }
  }
  const assignment = randomUUID();
  await client!.query('INSERT INTO task_assignees(id,task_id,user_id) VALUES($1,$2,$3)', [assignment, restrictedTask, ids.admin]);
  try {
    assert.ok(canaries(await asViewer(ids.admin, `/${employeeId}/activity`)).includes('CANARY-TASK-RECORD'), 'readable once the admin can see the task');
  } finally {
    await client!.query('DELETE FROM task_assignees WHERE id=$1', [assignment]);
  }
});

test('admin: an assistance Inbox item about a task it cannot see is not served', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const attentionRoutes = (await import('../src/routes/attention.js')).attentionRoutes;
  await client!.query(`INSERT INTO attention_items(id,org_id,user_id,lane,kind,dedupe_key,source_type,source_id,title,body,state,last_event_at,metadata)
    VALUES($1,$2,$3,'needs_you','agent_assistance',$4,'agent_channel_event',$5,'Runner needs help','CANARY-ASSIST-BODY','open_unseen',now(),$6)`,
    [randomUUID(), orgId, ids.admin, `agent-assistance:${privateEvent}`, privateEvent, JSON.stringify({ task_id: restrictedTask, channel_event_id: privateEvent })]);
  const read = async () => {
    const hono = new Hono();
    hono.use('*', async (c, next) => { c.set('user', { id: ids.admin, org_id: orgId, email: 'a@example.test', role: 'admin' } as any); await next(); });
    hono.route('/api/attention', attentionRoutes);
    const response = await hono.request('/api/attention?lane=needs_you');
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return text;
  };
  assert.equal((await read()).includes('CANARY-ASSIST-BODY'), false);
  const assignment = randomUUID();
  await client!.query('INSERT INTO task_assignees(id,task_id,user_id) VALUES($1,$2,$3)', [assignment, restrictedTask, ids.admin]);
  try {
    assert.equal((await read()).includes('CANARY-ASSIST-BODY'), true, 'served while the admin can see the task');
  } finally {
    await client!.query('DELETE FROM task_assignees WHERE id=$1', [assignment]);
  }
});

test('task read: a milestone also tied to a private-room turn keeps its text from a task reader outside that room', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const taskEvent = randomUUID();
  await client!.query(`INSERT INTO agent_channel_events(id,org_id,agent_employee_id,kind,source_kind,source_id,idempotency_key,status)
    VALUES($1,$2,$3,'task.assigned','task',$4,$5,'acknowledged')`, [taskEvent, orgId, employeeId, restrictedTask, `w2fix006:${taskEvent}`]);
  await client!.query(`INSERT INTO agent_cooperative_log(id,org_id,employee_id,kind,summary,metadata,session_turn_id) VALUES($1,$2,$3,'milestone','CANARY-MILESTONE-TURN',$4,$5)`,
    [randomUUID(), orgId, employeeId, JSON.stringify({ status: 'working', task_id: restrictedTask, channel_event_id: taskEvent }), privateTurn]);
  const taskRoutes = (await import('../src/routes/tasks.js')).taskRoutes;
  const readTask = async (viewer: string) => {
    const hono = new Hono();
    hono.use('*', async (c, next) => { c.set('user', { id: viewer, org_id: orgId, email: `${viewer}@example.test`, role: roles[viewer] } as any); await next(); });
    hono.route('/api/tasks', taskRoutes);
    const response = await hono.request(`/api/tasks/${restrictedTask}`);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return text;
  };
  const assignment = randomUUID();
  await client!.query('INSERT INTO task_assignees(id,task_id,user_id) VALUES($1,$2,$3)', [assignment, restrictedTask, ids.owner]);
  try {
    const ownerView = await readTask(ids.owner);
    assert.equal(ownerView.includes('CANARY-MILESTONE-TURN'), false, 'an owner who reads the task but not the turn\'s room');
    assert.equal(JSON.parse(ownerView).agent_progress.details_hidden, true, 'and is told the text is hidden');
    assert.equal((await readTask(ids.insider)).includes('CANARY-MILESTONE-TURN'), true, 'a reader of the task and the room');
  } finally {
    await client!.query('DELETE FROM task_assignees WHERE id=$1', [assignment]);
  }
});

test('admin: hidden text keeps its server-generated codes and says it is hidden', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const milestone = randomUUID();
  await client!.query(`INSERT INTO agent_cooperative_log(id,org_id,employee_id,kind,summary,metadata) VALUES($1,$2,$3,'milestone','CANARY-BLOCKED-MILESTONE',$4)`,
    [milestone, orgId, employeeId, JSON.stringify({ status: 'blocked', task_id: restrictedTask })]);
  const developer = JSON.parse(await asViewer(ids.admin, `/${employeeId}/developer`));
  const record = developer.diagnostics.recent_cooperative_log.find((row: any) => row.id === milestone);
  assert.deepEqual([record.summary, record.metadata, record.status, record.details_hidden], [null, null, 'blocked', true]);
  const privateEventRow = developer.diagnostics.recent_channel_events.find((row: any) => row.id === privateEvent);
  assert.equal(privateEventRow.work_outcome, 'needs_human', 'the outcome code stays');
  assert.equal(privateEventRow.details_hidden, true);
  const call = developer.diagnostics.recent_mcp_calls[0];
  assert.deepEqual([call.success, call.has_error, call.error, call.details_hidden], [false, true, null, true]);
  assert.equal(developer.channel.connection.status, 'degraded');
  assert.equal(developer.channel.connection.has_error, true);
  const turns = JSON.parse(await asViewer(ids.admin, `/${employeeId}/turns?limit=100`)).turns;
  assert.equal(turns.find((turn: any) => turn.id === privateTurn).content_hidden, true);
  const activity = JSON.parse(await asViewer(ids.admin, `/${employeeId}/activity`));
  const delivery = activity.find((item: any) => item.id === `delivery:${privateEvent}`);
  assert.deepEqual([delivery.error_code, delivery.details_hidden], ['needs_human', true]);
});

test('owner/admin: an employee turn with no source keeps its text from them (fails closed)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const loose = randomUUID();
  await client!.query(`INSERT INTO agent_session_turns(id,org_id,employee_id,trigger_kind,input_messages_json,raw_reply_text,latency_ms,result,error)
    VALUES($1,$2,$3,'cron',$4,'CANARY-LOOSE-TURN-REPLY',5,'error','CANARY-LOOSE-TURN-ERROR')`,
    [loose, orgId, employeeId, JSON.stringify([{ role: 'user', content: 'CANARY-LOOSE-TURN-INPUT' }])]);
  for (const role of ['owner', 'admin'] as const) {
    const body = await asViewer(ids[role], `/${employeeId}/turns?limit=100`);
    const turn = JSON.parse(body).turns.find((row: any) => row.id === loose);
    assert.deepEqual([turn.content_hidden, turn.result], [true, 'error'], `${role}: hidden, result code kept`);
    assert.equal(body.includes('CANARY-LOOSE-TURN'), false, `${role}: /turns`);
    assert.equal((await asViewer(ids[role], `/${employeeId}/activity`)).includes('CANARY-LOOSE-TURN'), false, `${role}: activity`);
  }
});
