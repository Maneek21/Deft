/**
 * D-003 (release 162): owners and admins still see that an agent action
 * happened (type, actor, time, status), but for an action whose source room
 * or target they cannot read its params, result, before/after state and error
 * are replaced by a neutral placeholder. The requester keeps what they see
 * today; an assigned approver does while they read the rooms it came from,
 * without which the approve and reject routes refuse them.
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
const ids = { owner: randomUUID(), admin: randomUUID(), requester: randomUUID(), leaver: randomUUID() };
const roles: Record<string, string> = { [ids.owner]: 'owner', [ids.admin]: 'admin', [ids.requester]: 'member', [ids.leaver]: 'member' };
const room = { hidden: randomUUID(), readable: randomUUID(), hiddenTarget: randomUUID() };
const project = randomUUID();
const restrictedTask = randomUUID();
const actions = {
  hidden: randomUUID(), // Defty action from the requester's private room
  readable: randomUUID(), // Defty action from a public room
  target: randomUUID(), // from a public room, on a restricted task the admins cannot see
  roomTarget: randomUUID(), // from a public room, posting into a private room the admins are not in
  noRoom: randomUUID(), // Defty action that names no room
  approverHidden: randomUUID(), // leaver's action from a hidden room, assigned to the admin
  approverPending: randomUUID(), // leaver's pending action from a public room, assigned to the admin
  own: randomUUID(), // the admin's own action from a room it cannot read any more
};
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
let routes: Record<string, Hono> = {};

const canary = (key: string) => `CANARY-${key.toUpperCase()}`;

async function request(viewerId: string, mount: string, path: string) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: viewerId, org_id: orgId, email: `${viewerId}@example.test`, role: roles[viewerId] } as any);
    await next();
  });
  hono.route(mount, routes[mount]!);
  const response = await hono.request(`${mount}${path}`);
  const text = await response.text();
  assert.equal(response.status, 200, `${mount}${path}: ${text}`);
  return JSON.parse(text);
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Action redaction', `action-redaction-${orgId}`]);
  for (const [name, id] of Object.entries(ids)) {
    await q(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)`, [id, `${id}@example.test`, name]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)', [randomUUID(), orgId, id, roles[id]]);
  }
  const spaces: Array<[string, string, string[]]> = [
    [room.hidden, 'agent_conversation', [ids.requester, ids.leaver]],
    [room.readable, 'public', [ids.requester, ids.leaver, ids.owner, ids.admin]],
    [room.hiddenTarget, 'private', [ids.requester]],
  ];
  for (const [id, type, members] of spaces) {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, orgId, `room-${id}`, type, ids.requester]);
    for (const user of members) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, user]);
  }
  await q('INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,$3,$4,$5)', [project, orgId, 'Redaction', `X${project.slice(0, 6)}`.toUpperCase(), ids.requester]);
  await q(`INSERT INTO tasks(id,org_id,project_id,title,number,created_by,assignee_id,metadata) VALUES($1,$2,$3,'restricted target',1,$4,$4,$5)`,
    [restrictedTask, orgId, project, ids.requester, JSON.stringify({ visibility: 'restricted' })]);

  const insert = async (id: string, key: string, opts: { requester: string; conversation?: string | null; status?: string; params?: Record<string, unknown> }) => {
    const c = canary(key);
    await q(`INSERT INTO agent_actions(id,org_id,user_id,conversation_id,action,params,result,before_state,after_state,error,approval_tier,approval_status,executed_at,source)
      VALUES($1,$2,$3,$4,'create_task',$5,$6,$7,$8,$9,'quick',$10,$11,'mention')`, [
      id, orgId, opts.requester, opts.conversation ?? null,
      JSON.stringify({ title: `${c}-PARAMS`, ...opts.params }), JSON.stringify({ summary: `${c}-RESULT` }),
      JSON.stringify({ title: `${c}-BEFORE` }), JSON.stringify({ title: `${c}-AFTER` }), `${c}-ERROR`,
      opts.status ?? 'approved', (opts.status ?? 'approved') === 'pending' ? null : new Date(),
    ]);
  };
  await insert(actions.hidden, 'hidden', { requester: ids.requester, conversation: room.hidden });
  await insert(actions.readable, 'readable', { requester: ids.requester, conversation: room.readable });
  await insert(actions.target, 'target', { requester: ids.requester, conversation: room.readable, params: { task_id: restrictedTask } });
  await insert(actions.roomTarget, 'roomtarget', { requester: ids.requester, conversation: room.readable, params: { space_id: room.hiddenTarget } });
  await insert(actions.noRoom, 'noroom', { requester: ids.requester });
  await insert(actions.approverHidden, 'approverhidden', { requester: ids.leaver, conversation: room.hidden });
  await insert(actions.approverPending, 'approverpending', { requester: ids.leaver, conversation: room.readable, status: 'pending' });
  await insert(actions.own, 'own', { requester: ids.admin, conversation: room.hidden });
  for (const action of [actions.approverHidden, actions.approverPending]) {
    await q('INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, action, ids.admin]);
  }
  // The leaver left the workspace: owners/admins review its actions, and the assignment names the admin.
  await q('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [orgId, ids.leaver]);
  routes = {
    '/api/agent': (await import('../src/routes/agent.js')).agentRoutes,
    '/api/dashboard': (await import('../src/routes/dashboard.js')).dashboardRoutes,
    '/api/inbox': (await import('../src/routes/inbox.js')).inboxRoutes,
  };
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    for (const table of ['attention_events', 'attention_items', 'action_receipts', 'agent_action_approvers', 'agent_actions', 'agent_session_turns', 'tasks', 'projects', 'notifications', 'messages', 'wiki_pages']) {
      await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    await client.query('DELETE FROM spaces WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM agent_employees WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(ids)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

const REDACTED = ['PARAMS', 'RESULT', 'BEFORE', 'AFTER', 'ERROR'];

/** Every canary of `key` absent from `rows`, while the row itself is listed. */
function assertRedacted(rows: Array<Record<string, any>>, actionId: string, key: string, label: string) {
  const row = rows.find((r) => r.id === actionId || r.action_id === actionId);
  assert.ok(row, `${label}: the action is still listed (governance)`);
  const text = JSON.stringify(row);
  for (const part of REDACTED) assert.equal(text.includes(`${canary(key)}-${part}`), false, `${label}: ${part} redacted`);
  assert.equal(row.content_redacted, true, `${label}: marked redacted`);
  assert.ok(['create_task', 'wiki_write'].includes(row.action), `${label}: type kept`);
}

function assertFull(rows: Array<Record<string, any>>, actionId: string, key: string, label: string) {
  const row = rows.find((r) => r.id === actionId || r.action_id === actionId);
  assert.ok(row, `${label}: the action is listed`);
  assert.ok(JSON.stringify(row).includes(`${canary(key)}-PARAMS`), `${label}: params kept`);
  assert.notEqual(row.content_redacted, true, `${label}: not marked redacted`);
}

for (const role of ['owner', 'admin'] as const) {
  test(`${role}: GET /api/agent/actions redacts actions from unreadable rooms and targets`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const rows = await request(ids[role], '/api/agent', '/actions');
    assertRedacted(rows, actions.hidden, 'hidden', 'private room');
    assertRedacted(rows, actions.target, 'target', 'restricted task target');
    assertRedacted(rows, actions.roomTarget, 'roomtarget', 'private room target');
    assertRedacted(rows, actions.noRoom, 'noroom', 'no room');
    assertFull(rows, actions.readable, 'readable', 'readable room');
    const hidden = rows.find((r: any) => r.id === actions.hidden);
    assert.equal(hidden.approval_status, 'approved');
    assert.equal(hidden.user_id, ids.requester, 'the actor stays visible');
    assert.ok(hidden.created_at, 'time stays visible');
  });

  test(`${role}: recent actions and the dashboard feed apply the same redaction`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const recent = (await request(ids[role], '/api/agent', '/actions/recent?limit=50')).actions;
    assertRedacted(recent, actions.hidden, 'hidden', 'recent');
    assertFull(recent, actions.readable, 'readable', 'recent');
    const feed = await request(ids[role], '/api/dashboard', '/agent-activity');
    assertRedacted(feed, actions.hidden, 'hidden', 'dashboard feed');
    assertFull(feed, actions.readable, 'readable', 'dashboard feed');
  });

  test(`${role}: Defty's get_agent_activity read applies the same redaction`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const { executeToolCall } = await import('../src/lib/agent-context.js');
    const result = (await executeToolCall('get_agent_activity', { limit: 100 }, orgId, ids[role])).result as { actions: any[] };
    assertRedacted(result.actions, actions.hidden, 'hidden', 'agent tool');
    assertFull(result.actions, actions.readable, 'readable', 'agent tool');
  });
}

test('requester: sees its own actions in full, unchanged', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const rows = await request(ids.requester, '/api/agent', '/actions');
  for (const [key, id] of [['hidden', actions.hidden], ['target', actions.target], ['roomtarget', actions.roomTarget], ['noroom', actions.noRoom]] as const) {
    assertFull(rows, id, key, `requester ${key}`);
    const row = rows.find((r: any) => r.id === id);
    for (const part of REDACTED) assert.ok(JSON.stringify(row).includes(`${canary(key)}-${part}`), `requester keeps ${part}`);
  }
});

test('admin as requester: keeps its own action in full even from a room it cannot read', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assertFull(await request(ids.admin, '/api/agent', '/actions'), actions.own, 'own', 'own action');
  assertRedacted(await request(ids.owner, '/api/agent', '/actions'), actions.own, 'own', 'owner reading the admin\'s action');
});

test('admin as assigned approver: keeps the content it needs to decide, in a room it reads', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const history = await request(ids.admin, '/api/agent', '/actions');
  assertRedacted(history, actions.approverHidden, 'approverhidden', 'assigned approver, unreadable room');
  assertFull(history, actions.approverPending, 'approverpending', 'assigned approver, pending');
  // The owner is a reviewer too but holds no assignment: redacted where it cannot read the room.
  assertRedacted(await request(ids.owner, '/api/agent', '/actions'), actions.approverHidden, 'approverhidden', 'unassigned owner');
  const pending = (await request(ids.admin, '/api/agent', '/actions/pending')).actions;
  assertFull(pending, actions.approverPending, 'approverpending', 'pending queue');
  const inbox = (await request(ids.admin, '/api/inbox', '?kind=pending_approval')).items
    .filter((item: any) => item.approval).map((item: any) => ({ ...item.approval, id: item.approval.action_id }));
  assertFull(inbox, actions.approverPending, 'approverpending', 'inbox approval');
});

test('MCP: approval_list and approval_get keep content for the assigned admin approver', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { humanApprovalList, humanApprovalGet } = await import('../src/lib/mcp-tools/human.js');
  const ctx = { org_id: orgId, user_id: ids.admin, role: 'admin', scopes: ['read:workspace', 'write:workspace'] };
  const listed = JSON.parse((await humanApprovalList({ status: 'all' }, ctx as any)).content[0]!.text) as any[];
  assertFull(listed, actions.approverPending, 'approverpending', 'MCP approval_list');
  const got = await humanApprovalGet({ action_id: actions.approverPending }, ctx as any);
  assert.notEqual(got.isError, true);
  assertFull([JSON.parse(got.content[0]!.text)], actions.approverPending, 'approverpending', 'MCP approval_get');
});

test('W2-FIX-005: Defty turn text from a room an owner/admin cannot read stays hidden from them; the requester keeps it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  routes['/api/agent-employees'] ??= (await import('../src/routes/agent-employees.js')).agentEmployeeRoutes;
  const { ensureDeftyEmployee } = await import('../src/lib/ensure-defty-membership.js');
  const defty = (await ensureDeftyEmployee(orgId)).employeeId;
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  const turn = async (spaceId: string, tag: string) => {
    const ask = randomUUID();
    await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [ask, orgId, spaceId, ids.requester, `@Defty ${tag}`]);
    const id = randomUUID();
    await q(`INSERT INTO agent_session_turns(id,org_id,employee_id,trigger_kind,space_id,triggering_message_id,input_messages_json,raw_reply_text,latency_ms,result,error)
      VALUES($1,$2,$3,'mention',$4,$5,$6,$7,10,'error',$8)`,
      [id, orgId, defty, spaceId, ask, JSON.stringify([{ role: 'user', content: `${tag}-INPUT` }]), `${tag}-REPLY`, `${tag}-ERROR`]);
    return id;
  };
  const hiddenTurn = await turn(room.hidden, 'CANARY-TURN-HIDDEN');
  const readableTurn = await turn(room.readable, 'CANARY-TURN-READABLE');
  const turnsAs = async (viewer: string) => JSON.stringify((await request(viewer, '/api/agent-employees', `/${defty}/turns?limit=100`)).turns);
  const activityAs = async (viewer: string) => JSON.stringify(await request(viewer, '/api/agent-employees', `/${defty}/activity`));
  for (const viewer of [ids.owner, ids.admin]) {
    const turns = await turnsAs(viewer);
    assert.ok(turns.includes(hiddenTurn), `${roles[viewer]} still sees that the turn happened`);
    for (const part of ['INPUT', 'REPLY', 'ERROR']) {
      assert.equal(turns.includes(`CANARY-TURN-HIDDEN-${part}`), false, `${roles[viewer]}: hidden turn ${part}`);
      assert.ok(turns.includes(`CANARY-TURN-READABLE-${part}`), `${roles[viewer]}: readable turn ${part}`);
    }
    const activity = await activityAs(viewer);
    assert.equal(activity.includes('CANARY-TURN-HIDDEN-ERROR'), false, `${roles[viewer]}: activity hides the hidden turn's error`);
    assert.ok(activity.includes('CANARY-TURN-READABLE-ERROR'), `${roles[viewer]}: activity keeps the readable turn's error`);
  }
  const requesterTurns = await turnsAs(ids.requester);
  for (const part of ['INPUT', 'REPLY', 'ERROR']) assert.ok(requesterTurns.includes(`CANARY-TURN-HIDDEN-${part}`), `requester keeps ${part}`);
});

test('review fixes: wiki targets, room-name targets, receipts and employee-backed reads follow the rule', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  const tag = randomUUID().slice(0, 8);
  const add = async (key: string, fields: { params?: unknown; result?: unknown; before?: unknown; conversation?: string; employee?: string | null; error?: string | null }) => {
    const id = randomUUID();
    await q(`INSERT INTO agent_actions(id,org_id,user_id,conversation_id,agent_employee_id,action,params,result,before_state,error,approval_tier,approval_status,executed_at,source)
      VALUES($1,$2,$3,$4,$5,'wiki_write',$6,$7,$8,$9,'quick','approved',now(),'mention')`, [
      id, orgId, ids.requester, fields.conversation ?? room.readable, fields.employee ?? null,
      JSON.stringify({ content: `${canary(key)}-PARAMS`, ...(fields.params as object ?? {}) }),
      fields.result === undefined ? null : JSON.stringify(fields.result),
      fields.before === undefined ? null : JSON.stringify(fields.before), fields.error ?? null,
    ]);
    return id;
  };
  // A wiki page private to the requester.
  const page = randomUUID(), slug = `private-page-${tag}`;
  await q(`INSERT INTO wiki_pages(id,org_id,scope,user_id,type,title,slug,content) VALUES($1,$2,'user',$3,'fact','Private',$4,'x')`, [page, orgId, ids.requester, slug]);
  const frozen = await add('frozen', { before: { wiki_proposal_target: { v: 1, mode: 'update', slug, page_id: page, revision: null } } });
  const slugOnly = await add('slugonly', { result: { slug, action: 'updated' } });
  // A private room the admins are not in, named so that a partial name resolves to it.
  const secret = randomUUID();
  await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,\'private\',$4)', [secret, orgId, `Secret ${tag} Room`, ids.requester]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), secret, ids.requester]);
  const byName = await add('byname', { params: { space_name: `  #secret ${tag}` } });
  const byResolved = await add('byresolved', { params: { resolved_space_id: secret } });
  for (const viewer of [ids.owner, ids.admin]) {
    const rows = await request(viewer, '/api/agent', '/actions');
    assertRedacted(rows, frozen, 'frozen', `${roles[viewer]} frozen wiki target`);
    assertRedacted(rows, slugOnly, 'slugonly', `${roles[viewer]} slug-only wiki target`);
    assertRedacted(rows, byName, 'byname', `${roles[viewer]} partial space_name target`);
    assertRedacted(rows, byResolved, 'byresolved', `${roles[viewer]} resolved_space_id target`);
  }
  assertFull(await request(ids.requester, '/api/agent', '/actions'), frozen, 'frozen', 'requester keeps the wiki action');

  // A receipt's decision reason carries the execution error.
  await q(`INSERT INTO action_receipts(id,org_id,action_id,proposer,decision,decision_reason,action_name,action_params_json,result_json,signature_hmac)
    VALUES($1,$2,$3,'defty','approved',$4,'create_task',$5,$6,'sig')`,
    [randomUUID(), orgId, actions.hidden, 'CANARY-RECEIPT-REASON', JSON.stringify({ title: 'CANARY-RECEIPT-PARAMS' }), JSON.stringify({ x: 'CANARY-RECEIPT-RESULT' })]);
  for (const viewer of [ids.owner, ids.admin]) {
    const body = JSON.stringify(await request(viewer, '/api/agent', `/actions/${actions.hidden}/receipt`));
    for (const part of ['REASON', 'PARAMS', 'RESULT']) assert.equal(body.includes(`CANARY-RECEIPT-${part}`), false, `${roles[viewer]} receipt ${part}`);
  }
  assert.ok(JSON.stringify(await request(ids.requester, '/api/agent', `/actions/${actions.hidden}/receipt`)).includes('CANARY-RECEIPT-REASON'), 'requester keeps the receipt');

  // An employee-backed read (Defty envelope) on an admin's behalf.
  const { ensureDeftyEmployee } = await import('../src/lib/ensure-defty-membership.js');
  const defty = (await ensureDeftyEmployee(orgId)).employeeId;
  const envelope = await add('envelope', { conversation: room.hidden, employee: defty, error: `${canary('envelope')}-ERROR` });
  const { executeToolCall } = await import('../src/lib/agent-context.js');
  for (const viewer of [ids.owner, ids.admin]) {
    const read = (await executeToolCall('get_agent_activity', { limit: 100 }, orgId, viewer, undefined, defty)).result as { actions?: any[] };
    assert.ok(Array.isArray(read.actions), JSON.stringify(read));
    assertRedacted(read.actions!, envelope, 'envelope', `${roles[viewer]} employee-backed read`);
  }
});

test('a card about a document the viewer cannot open reads the same as one about a document that does not exist, for every action that names a document', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  // A document in the requester's private drive, one of them deleted, and an id that was never used.
  const drive = randomUUID(), hidden = randomUUID(), deleted = randomUUID(), missing = randomUUID();
  await q("INSERT INTO drives(id,org_id,name,kind,created_by) VALUES($1,$2,'Requester drive','private',$3)", [drive, orgId, ids.requester]);
  try {
    for (const id of [hidden, deleted]) {
      await q(`INSERT INTO documents(id,org_id,drive_id,title,content_json,content_text,size_bytes,created_by,is_deleted)
        VALUES($1,$2,$3,'Requester plan','{"type":"doc","content":[]}'::jsonb,'',0,$4,$5)`, [id, orgId, drive, ids.requester, id === deleted]);
    }
    const names: Array<[string, 'params' | 'result' | 'after_state', string]> = [
      ['note_to_wiki', 'params', 'note_id'], ['create_note', 'result', 'note_id'], ['create_note', 'after_state', 'document_id'],
      ['edit_document', 'params', 'document_id'], ['write_sheet_cells', 'params', 'document_id'], ['comment_on_document', 'params', 'document_id'],
      ['create_document', 'params', 'parent_document_id'], ['create_document', 'result', 'document_id'],
    ];
    const cards: Array<{ label: string; target: string; id: string }> = [];
    for (const [action, column, key] of names) {
      for (const target of [hidden, deleted, missing]) {
        const id = randomUUID();
        const value = (name: string) => JSON.stringify({ summary: 'Card text', ...(name === column ? { [key]: target } : {}) });
        await q(`INSERT INTO agent_actions(id,org_id,user_id,conversation_id,action,params,result,after_state,approval_tier,approval_status,executed_at,created_at,updated_at,source)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,'quick','approved','2026-12-01T09:00:00Z','2026-12-01T09:00:00Z','2026-12-01T09:00:00Z','mention')`,
        [id, orgId, ids.requester, room.readable, action, value('params'), value('result'), value('after_state')]);
        cards.push({ label: `${action} ${column}.${key}`, target, id });
      }
    }
    const { humanApprovalGet } = await import('../src/lib/mcp-tools/human.js');
    for (const viewer of [ids.owner, ids.admin]) {
      const listed = await request(viewer, '/api/agent', '/actions') as Array<Record<string, any>>;
      const ctx = { org_id: orgId, user_id: viewer, role: roles[viewer], scopes: ['read:workspace', 'write:workspace'] };
      const shown = async (card: { target: string; id: string }) => {
        const row = listed.find((r) => r.id === card.id);
        assert.ok(row, 'the action is listed');
        const got = (await humanApprovalGet({ action_id: card.id }, ctx as any)).content[0]!.text;
        return [JSON.stringify(row), got].map((text) => text.replaceAll(card.id, '<action>').replaceAll(card.target, '<document>'));
      };
      for (let i = 0; i < cards.length; i += 3) {
        const [cannotOpen, gone, neverExisted] = [await shown(cards[i]!), await shown(cards[i + 1]!), await shown(cards[i + 2]!)];
        assert.deepEqual(cannotOpen, neverExisted, `${roles[viewer]}: ${cards[i]!.label}, hidden against missing`);
        assert.deepEqual(gone, neverExisted, `${roles[viewer]}: ${cards[i]!.label}, deleted against missing`);
      }
    }
  } finally {
    await q('DELETE FROM documents WHERE drive_id=$1', [drive]);
    await q('DELETE FROM drives WHERE id=$1', [drive]);
  }
});

test('the result of an approved action goes to the people who are told about that action, also in the room', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { messageRoutes } = await import('../src/routes/messages.js');
  const { agentRoutes } = await import('../src/routes/agent.js');
  const as = (viewerId: string) => {
    const hono = new Hono();
    hono.use('*', async (c, next) => {
      c.set('user', { id: viewerId, org_id: orgId, email: `${viewerId}@example.test`, role: roles[viewerId] } as any);
      await next();
    });
    hono.route('/api/messages', messageRoutes);
    hono.route('/api/agent', agentRoutes);
    return hono;
  };
  const actionId = randomUUID(), toolUseId = `toolu_${randomUUID()}`;
  await client!.query(`INSERT INTO agent_actions(id,org_id,user_id,conversation_id,tool_use_id,action,params,approval_tier,approval_status,source)
    VALUES($1,$2,$3,$4,$5,'assign_task',$6,'quick','pending','mention')`,
  [actionId, orgId, ids.requester, room.readable, toolUseId, JSON.stringify({ task_id: restrictedTask, resolved_task_id: restrictedTask, assignee_name: 'CANARY-NOBODY' })]);
  const approved = await as(ids.requester).request(`/api/agent/actions/${actionId}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const answer = await approved.text();
  const block = async (viewerId: string) => {
    const response = await as(viewerId).request(`/api/messages/${room.readable}`);
    const { messages } = JSON.parse(await response.text()) as { messages: Array<{ metadata: any }> };
    return messages.flatMap((message) => message.metadata?.agent_blocks ?? []).find((found: any) => found.tool_use_id === toolUseId);
  };
  assert.match(String((await block(ids.requester))?.content), /CANARY-NOBODY/, answer);
  for (const viewer of [ids.owner, ids.admin]) assert.equal(await block(viewer), undefined, roles[viewer]);
});

test('the requests that wait in a room are shown as their cards are, with the controls of the reviewer', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  const msgId = randomUUID();
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)',
    [msgId, orgId, room.readable, ids.leaver, 'Room prompt']);
  const insertPending = async (key: string, extraParams: Record<string, unknown> = {}) => {
    const id = randomUUID();
    const c = canary(key);
    await q(`INSERT INTO agent_actions(id,org_id,user_id,conversation_id,message_id,action,params,before_state,after_state,approval_tier,approval_status,source)
      VALUES($1,$2,$3,$4,$5,'create_task',$6,$7,$8,'quick','pending','mention')`, [
      id, orgId, ids.leaver, room.readable, msgId,
      JSON.stringify({ title: `${c}-PARAMS`, ...extraParams }),
      JSON.stringify({ title: `${c}-BEFORE` }),
      JSON.stringify({ title: `${c}-AFTER` }),
    ]);
    return id;
  };
  const withRestricted = await insertPending('spacehidden', { task_id: restrictedTask });
  const open = await insertPending('spaceopen');

  const rows = await request(ids.admin, '/api/agent', `/actions/pending-by-space?space_id=${room.readable}`) as Array<Record<string, any>>;
  assertRedacted(rows, withRestricted, 'spacehidden', 'pending-by-space restricted target');
  const hiddenRow = rows.find((r) => r.id === withRestricted)!;
  assert.equal(hiddenRow.message_id, msgId);
  assert.equal(hiddenRow.approval_status, 'pending');
  assert.ok(hiddenRow.created_at);
  assert.equal(hiddenRow.source_message_content, 'Room prompt');
  assert.equal(hiddenRow.source_message_space_id, room.readable);
  assert.deepEqual(hiddenRow.params, { redacted: true });
  assert.equal(hiddenRow.viewer_can_approve, true);
  assert.equal(hiddenRow.viewer_can_reject, true);

  assertFull(rows, open, 'spaceopen', 'pending-by-space open target');
  const openRow = rows.find((r) => r.id === open)!;
  assert.equal(openRow.params.source_message_content, 'Room prompt');
  assert.equal(openRow.viewer_can_approve, true);
});

test('a page write shows the text before and after when it changes the text, and the version otherwise', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  const slug = `page-${randomUUID().slice(0, 8)}`;
  await q(`INSERT INTO wiki_pages(id,org_id,scope,type,title,slug,content) VALUES($1,$2,'org','fact','Notes',$3,'PAGE-BODY-ONE')`,
    [randomUUID(), orgId, slug]);
  const insertWrite = async (params: Record<string, unknown>, beforeState: Record<string, unknown>, afterState: Record<string, unknown>) => {
    const id = randomUUID();
    await q(`INSERT INTO agent_actions(id,org_id,user_id,conversation_id,action,params,result,before_state,after_state,approval_tier,approval_status,executed_at,source)
      VALUES($1,$2,$3,$4,'wiki_write',$5,$6,$7,$8,'quick','approved',now(),'mention')`, [
      id, orgId, ids.requester, room.readable,
      JSON.stringify(params), JSON.stringify({ slug, action: 'updated' }),
      JSON.stringify(beforeState), JSON.stringify(afterState),
    ]);
    return id;
  };
  const summaryOnly = await insertWrite(
    { slug, summary: 'Updated summary' },
    { content: 'PAGE-BODY-ONE', version: 1 },
    { content: 'PAGE-BODY-ONE', version: 2 },
  );
  const contentEdit = await insertWrite(
    { slug, content: 'PAGE-BODY-TWO' },
    { content: 'PAGE-BODY-ONE', version: 2 },
    { content: 'PAGE-BODY-TWO', version: 3 },
  );

  const listed = await request(ids.requester, '/api/agent', '/actions') as Array<Record<string, any>>;
  const { humanApprovalGet } = await import('../src/lib/mcp-tools/human.js');
  const ctx = { org_id: orgId, user_id: ids.requester, role: 'member', scopes: ['read:workspace', 'write:workspace'] };
  const mcpGet = async (actionId: string) => {
    const res = await humanApprovalGet({ action_id: actionId }, ctx as any);
    assert.notEqual(res.isError, true, res.content[0]?.text);
    return JSON.parse(res.content[0]!.text) as Record<string, any>;
  };

  for (const [label, summaryRow, contentRow] of [
    ['/actions', listed.find((r) => r.id === summaryOnly)!, listed.find((r) => r.id === contentEdit)!],
    ['MCP approval_get', await mcpGet(summaryOnly), await mcpGet(contentEdit)],
  ] as const) {
    assert.ok(summaryRow, `${label}: summary-only row listed`);
    assert.equal(JSON.stringify(summaryRow).includes('PAGE-BODY-ONE'), false, `${label}: summary-only omits page content`);
    assert.deepEqual(summaryRow.before_state, { version: 1 }, `${label}: summary-only keeps before version`);
    assert.deepEqual(summaryRow.after_state, { version: 2 }, `${label}: summary-only keeps after version`);

    assert.ok(contentRow, `${label}: content-edit row listed`);
    assert.deepEqual(contentRow.before_state, { content: 'PAGE-BODY-ONE', version: 2 }, `${label}: content-edit keeps before text`);
    assert.deepEqual(contentRow.after_state, { content: 'PAGE-BODY-TWO', version: 3 }, `${label}: content-edit keeps after text`);
  }

  const stored = (await q('SELECT before_state, after_state FROM agent_actions WHERE id=$1', [summaryOnly])).rows[0];
  assert.equal(stored.before_state.content, 'PAGE-BODY-ONE');
  assert.equal(stored.after_state.content, 'PAGE-BODY-ONE');
});
