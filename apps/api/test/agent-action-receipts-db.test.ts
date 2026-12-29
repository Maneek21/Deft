/**
 * The receipt of an action (lib/agent-action-receipts.ts): who approved it,
 * when it ran, who undid it, and whether it can be undone now. The screen
 * offers Undo only where the undo route would accept it, and for five minutes.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import { UNDO_OFFER_MS, undoIsOffered, withActionReceipts } from '../src/lib/agent-action-receipts.js';
import { db } from '../src/lib/db.js';
import { generateReceipt } from '../src/lib/receipts.js';
import { durabilityDatabaseUrl, setupDurabilityFixture, type DurabilityFixture } from './fixtures/agent-action-durability-fixture.js';

const skip = { skip: !durabilityDatabaseUrl };
let f: DurabilityFixture;
let message = '';

before(async () => {
  if (!durabilityDatabaseUrl) return;
  f = await setupDurabilityFixture('RC');
  message = await f.insertMessage('Please post the news');
  await f.client.query(`UPDATE users SET name='Nadia' WHERE id=$1`, [f.adminId]);
  await f.client.query(`UPDATE users SET name='Asha' WHERE id=$1`, [f.requesterId]);
});

after(async () => { if (f) await f.teardown(); });

const NOW = Date.parse('2026-12-14T10:00:00.000Z');
const done = {
  action: 'post_message', params: {}, source: 'mention', agent_employee_id: null, mcp_connection_id: null, employee: null,
  approval_status: 'approved', executed_at: new Date(NOW - 60_000), undone_at: null, error: null,
};

test("Undo is offered for Defty's own finished action, for five minutes", () => {
  assert.equal(UNDO_OFFER_MS, 5 * 60_000);
  assert.equal(undoIsOffered(done, NOW), true);
  for (const action of ['create_task', 'update_task_status', 'close_task', 'reopen_task', 'assign_task']) assert.equal(undoIsOffered({ ...done, action }, NOW), true, action);
  for (const action of ['message_post', 'task_create', 'send_message', 'create_document', 'mcp__x__post_message', 'toString']) assert.equal(undoIsOffered({ ...done, action }, NOW), false, action);
  for (const [label, change] of Object.entries({
    'no Defty proof': { source: 'mcp_api' }, 'a connected agent': { agent_employee_id: 'emp', employee: { slug: 'hermes', runtime_kind: 'codex', is_byoa: true } },
    pending: { approval_status: 'pending' }, 'never ran': { executed_at: null }, failed: { error: 'no' }, undone: { undone_at: new Date(NOW) },
    'five minutes on': { executed_at: new Date(NOW - UNDO_OFFER_MS) },
  })) assert.equal(undoIsOffered({ ...done, ...change }, NOW), false, label);
});

type Receipt = { approved_by_name: string | null; ran_without_approval: boolean; executed_at: string | null; undone_at: string | null; undone_by_name: string | null; can_undo: boolean; undo_until: string | null };
type Settled = { id: string; message_id: string | null; viewer_can_approve: boolean; content_redacted?: true; params: Record<string, unknown>; receipt: Receipt; review_level: string };

async function settled(viewer: string, query = ''): Promise<Settled[]> {
  const response = await f.as(viewer, `/api/agent/actions/settled-by-space?space_id=${f.spaceId}${query}`);
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as Settled[];
}
const post = async (content: string, approver: string | null = f.adminId) => {
  const posted = await f.insertMessage(content);
  const id = await f.insertAction({ action: 'post_message', params: { space_id: f.spaceId, content }, result: { message_id: posted, space_id: f.spaceId }, afterState: { message_id: posted }, messageId: message });
  if (approver) await f.client.query('UPDATE agent_actions SET approved_by_user_id=$2 WHERE id=$1', [id, approver]);
  return { id, posted };
};
const receiptOf = async (id: string, viewer = f.requesterId) => {
  const row = (await settled(viewer)).find((entry) => entry.id === id);
  assert.ok(row, 'the action is listed');
  return row.receipt;
};

test('the receipt names who approved it, and offers Undo to the person who asked and an admin', skip, async () => {
  const { id } = await post('The news');
  for (const viewer of [f.requesterId, f.adminId]) {
    const receipt = await receiptOf(id, viewer);
    assert.equal(receipt.approved_by_name, 'Nadia');
    assert.equal(receipt.undone_at, null);
    assert.equal(receipt.can_undo, true);
    assert.equal(receipt.undo_until, new Date(Date.parse(receipt.executed_at!) + UNDO_OFFER_MS).toISOString());
  }
});

test("everyone who can read the room gets a connected agent's receipt, without Undo, and nobody else does", skip, async () => {
  const [agent, employee] = [randomUUID(), randomUUID()];
  await f.client.query(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Hermes','agent',true)`, [agent, `${agent}@example.test`]);
  await f.client.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), f.orgId, agent]);
  await f.client.query(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,created_by,is_active,is_byoa)
    VALUES($1,$2,$3,'Hermes',$4,'project_manager','test','conservative',$5,true,true)`, [employee, f.orgId, agent, `hermes-${agent.slice(0, 8)}`, f.adminId]);
  for (const person of [agent, f.otherId]) await f.client.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), f.spaceId, person]);
  const { id } = await post('From a connected agent');
  await f.client.query(`UPDATE agent_actions SET action='message_post', source='mcp', agent_employee_id=$2 WHERE id=$1`, [id, employee]);
  // What Defty did for one person stays between them, the reviewers and the admins.
  const mine = await post('For the person who asked');
  for (const viewer of [f.requesterId, f.adminId, f.otherId]) {
    const receipt = await receiptOf(id, viewer);
    assert.equal(receipt.approved_by_name, 'Nadia');
    assert.equal(receipt.can_undo, false);
  }
  assert.equal((await settled(f.otherId)).some((row) => row.id === mine.id), false);
  await f.client.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [f.spaceId, f.otherId]);
  assert.deepEqual(await settled(f.otherId), [], 'not for someone who cannot read the room');
});

test('the receipt of a decision on something outside Deft has the time of the yes, not of the report', skip, async () => {
  const { id } = await post('Publish the April price list');
  const times = ['2026-12-14T09:00:00.000Z', '2026-12-14T16:00:00.000Z'];
  await f.client.query(`UPDATE agent_actions SET approved_at=$2::timestamptz AT TIME ZONE 'UTC', executed_at=$3::timestamptz AT TIME ZONE 'UTC' WHERE id=$1`, [id, ...times]);
  assert.equal((await receiptOf(id)).executed_at, times[1], 'any other action: when it ran');
  await f.client.query(`UPDATE agent_actions SET action='external_decision' WHERE id=$1`, [id]);
  assert.equal((await receiptOf(id)).executed_at, times[0]);
});

test('a failed action has no receipt and is not in the list of the room, so nobody reads it as done', skip, async () => {
  for (const approver of [f.adminId, null]) {
    const { id } = await post('Never arrived', approver);
    assert.ok(await receiptOf(id), 'the same action has one while it stands as done');
    await f.client.query(`UPDATE agent_actions SET error='It did not complete' WHERE id=$1`, [id]);
    for (const viewer of [f.requesterId, f.adminId]) assert.equal((await settled(viewer)).some((row) => row.id === id), false);
    const [row] = await withActionReceipts({ id: f.requesterId, org_id: f.orgId, role: 'member' }, [{ id }]);
    assert.equal(row!.receipt, null);
  }
});

test('the message that says what people decided leaves out what an agent did by itself', skip, async () => {
  const source = await f.insertMessage('Two things please');
  const { rows: [employee] } = await f.client.query('SELECT id FROM agent_employees WHERE org_id=$1 LIMIT 1', [f.orgId]);
  const alone = await f.insertAction({ action: 'task_create', params: { title: 'Made by itself' }, result: { title: 'Made by itself' }, messageId: source });
  await f.client.query(`UPDATE agent_actions SET agent_employee_id=$2, source='mcp' WHERE id=$1`, [alone, employee.id]);
  const asked = await f.insertAction({ action: 'create_task', params: { title: 'Asked first' }, status: 'pending', executed: false, messageId: source });
  const response = await f.as(f.requesterId, `/api/agent/actions/${asked}/reject`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
  assert.equal(response.status, 200, await response.clone().text());
  const { rows } = await f.client.query(`SELECT content, metadata FROM messages WHERE org_id=$1 AND metadata->>'approval_confirmation_for_message_id'=$2`, [f.orgId, source]);
  assert.equal(rows.length, 1);
  assert.match(rows[0].content, /^Done - rejected 1 proposed action\./);
  assert.doesNotMatch(rows[0].content, /Made by itself/);
  assert.deepEqual([rows[0].metadata.confirmed_action_ids, rows[0].metadata.rejected_action_ids], [[], [asked]]);
});

test('an action that ran without approval names nobody', skip, async () => {
  const { id } = await post('Ran on its own', null);
  const alone = await receiptOf(id);
  assert.equal(alone.approved_by_name, null);
  assert.equal(alone.ran_without_approval, true);
  const approved = await receiptOf((await post('Approved')).id);
  assert.equal(approved.ran_without_approval, false);
  // A step of an approved plan from before its approver was kept: signed as approved, by nobody named.
  await generateReceipt({ actionId: id, orgId: f.orgId, proposer: 'defty', proposerId: f.requesterId, approverId: null, decision: 'approved', actionName: 'post_message', actionParams: {} });
  const unnamed = await receiptOf(id);
  assert.equal(unnamed.approved_by_name, null);
  assert.equal(unnamed.ran_without_approval, false);
});

test('Undo is not offered once it would be refused', skip, async () => {
  const { id, posted } = await post('Soon edited');
  assert.equal((await receiptOf(id)).can_undo, true);
  await f.client.query('UPDATE messages SET edited_at=now() WHERE id=$1', [posted]);
  const receipt = await receiptOf(id);
  assert.equal(receipt.can_undo, false);
  assert.equal(receipt.undo_until, null);
  const old = await post('Last week');
  await f.client.query(`UPDATE agent_actions SET executed_at=executed_at - interval '6 minutes' WHERE id=$1`, [old.id]);
  assert.equal((await receiptOf(old.id)).can_undo, false);
  // The five minutes are the screen's: the route's own check is the same at any age.
  assert.equal((await f.as(f.requesterId, `/api/agent/actions/${old.id}/undo`, { method: 'POST' })).status, 200);
});

test('an undone action says who undid it; an old one without an entry says only when', skip, async () => {
  const { id } = await post('Taken back');
  assert.equal((await f.as(f.adminId, `/api/agent/actions/${id}/undo`, { method: 'POST' })).status, 200);
  const receipt = await receiptOf(id);
  assert.equal(receipt.undone_by_name, 'Nadia');
  assert.ok(receipt.undone_at);
  assert.equal(receipt.can_undo, false);
  await f.client.query(`DELETE FROM audit_log WHERE org_id=$1 AND metadata->>'action_id'=$2`, [f.orgId, id]);
  const older = await receiptOf(id);
  assert.ok(older.undone_at);
  assert.equal(older.undone_by_name, null);
});

test('the list is the finished actions of the room, newest first, from the time asked for', skip, async () => {
  const first = await post('first');
  const second = await post('second');
  await f.client.query(`UPDATE agent_actions SET executed_at=executed_at - interval '2 hours' WHERE id=$1`, [first.id]);
  const waiting = await f.insertAction({ action: 'post_message', params: { content: 'waiting' }, status: 'pending', executed: false, messageId: message });
  const queued = await f.insertAction({ action: 'chat_mention', params: {}, messageId: message });
  const elsewhere = await f.insertAction({ action: 'create_task', params: {}, result: {} });
  const ids = (await settled(f.requesterId)).map((row) => row.id);
  assert.ok(ids.indexOf(second.id) >= 0 && ids.indexOf(second.id) < ids.indexOf(first.id));
  for (const [label, id] of Object.entries({ waiting, queued, elsewhere })) assert.equal(ids.includes(id), false, label);
  const recent = (await settled(f.requesterId, `&since=${encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString())}`)).map((row) => row.id);
  assert.ok(recent.includes(second.id) && !recent.includes(first.id));
  // Other tests answer other messages of this room.
  const made = (await settled(f.requesterId)).filter((row) => row.id === first.id || row.id === second.id);
  assert.deepEqual(made.map((row) => [row.message_id, typeof row.review_level, row.viewer_can_approve]), [[message, 'string', true], [message, 'string', true]]);
  assert.equal((await settled(f.adminId)).find((row) => row.id === second.id)?.viewer_can_approve, false, 'the review is for the person who asked');
  for (const query of ['?since=2026-12-14T10:00:00.000Z', `?space_id=${f.spaceId}&since=yesterday`]) {
    const response = await f.as(f.requesterId, `/api/agent/actions/settled-by-space${query}`);
    assert.equal(response.status, 400, query);
    assert.equal((await response.json() as { code: string }).code, 'VALIDATION_ERROR');
  }
});

test('a receipt hides what its reader may not see, as a pending action does', skip, async () => {
  const hidden = randomUUID();
  await f.client.query(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'secret-plans','private',$3)`, [hidden, f.orgId, f.requesterId]);
  await f.client.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), hidden, f.requesterId]);
  const inHidden = randomUUID();
  await f.client.query('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [inHidden, f.orgId, hidden, f.requesterId, 'The secret']);
  const id = await f.insertAction({ action: 'post_message', params: { space_id: hidden, content: 'The secret' }, result: { message_id: inHidden, space_id: hidden }, messageId: message });
  assert.ok((await settled(f.requesterId)).some((row) => row.id === id && JSON.stringify(row).includes('The secret')));
  const forAdmin = (await settled(f.adminId)).find((row) => row.id === id);
  assert.ok(forAdmin, 'an admin sees that it happened');
  assert.equal(forAdmin.content_redacted, true);
  assert.equal(/secret/i.test(JSON.stringify(forAdmin)), false);
  assert.equal(forAdmin.receipt.can_undo, false);
  const draft = await f.insertAction({ action: 'create_document', params: { title: 'Pay review', markdown: 'Private' }, result: { document_id: randomUUID() }, messageId: message });
  const draftForAdmin = (await settled(f.adminId)).find((row) => row.id === draft);
  assert.ok(draftForAdmin);
  assert.equal(/Pay review|Private/.test(JSON.stringify(draftForAdmin)), false);
});

test('Notifications, Activity: what was decided comes with its receipt, what waits without one', skip, async () => {
  const { attentionRoutes } = await import('../src/routes/attention.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: f.requesterId, org_id: f.orgId, email: 'asha@example.test', role: 'member' } as never);
    await next();
  });
  app.route('/api/attention', attentionRoutes);
  const made = await f.insertAction({ action: 'create_task', params: { title: 'Print the posters' }, result: { task_id: randomUUID() }, messageId: message });
  await f.client.query('UPDATE agent_actions SET approved_by_user_id=$2 WHERE id=$1', [made, f.adminId]);
  const failed = await f.insertAction({ action: 'create_task', params: { title: 'Never made' }, messageId: message });
  await f.client.query(`UPDATE agent_actions SET error='It did not complete' WHERE id=$1`, [failed]);
  const waits = await f.insertAction({ action: 'create_task', params: { title: 'Not yet' }, status: 'pending', executed: false, messageId: message });
  for (const [id, state] of [[made, 'resolved'], [failed, 'resolved'], [waits, 'open_unseen']]) {
    await f.client.query(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,state,dedupe_key,source_type,source_id,title,last_event_at)
      VALUES($1,$2,$3,'approval','needs_you',$4,$1,'agent_action',$5,'item',now())`, [randomUUID(), f.orgId, f.requesterId, state, id]);
  }
  const read = async (state: string) => {
    const response = await app.request(`/api/attention?limit=50&state=${state}`);
    assert.equal(response.status, 200, await response.clone().text());
    const { items } = await response.json() as { items: Array<{ source_id: string; approval: { params: { title?: string }; receipt: Receipt | null } }> };
    return new Map(items.map((item) => [item.source_id, item.approval]));
  };
  const closed = await read('resolved,expired,superseded');
  assert.equal(closed.get(made)!.params.title, 'Print the posters');
  assert.equal(closed.get(made)!.receipt!.approved_by_name, 'Nadia');
  assert.ok(closed.get(made)!.receipt!.executed_at);
  assert.equal(closed.get(failed)!.receipt, null, 'a failure is not said to be done');
  assert.equal((await read('open_unseen')).get(waits)!.receipt, null);
});

test('approving answers with the receipt', skip, async () => {
  const id = await f.insertAction({ action: 'post_message', params: { space_id: f.spaceId, content: 'Approved now' }, status: 'pending', executed: false, messageId: message });
  const response = await f.as(f.requesterId, `/api/agent/actions/${id}/approve`, { method: 'POST' });
  const body = await response.json() as { receipt: Receipt };
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.receipt.approved_by_name, 'Asha');
  assert.equal(body.receipt.can_undo, true);
  assert.ok(body.receipt.executed_at && body.receipt.undo_until);
});

test('an approval that worked is answered as it worked, also when its receipt cannot be read', skip, async () => {
  const id = await f.insertAction({ action: 'post_message', params: { space_id: f.spaceId, content: 'Out already' }, status: 'pending', executed: false, messageId: message });
  const read = db.select;
  let failed = 0;
  // Only the receipt reads an action together with its agent in this shape.
  db.select = ((fields?: Record<string, unknown>) => {
    if (fields && 'employee' in fields && 'action' in fields && 'dismissed_by' in fields) { failed += 1; throw new Error('the connection is gone'); }
    return (read as (fields?: unknown) => unknown).call(db, fields);
  }) as typeof db.select;
  try {
    const response = await f.as(f.requesterId, `/api/agent/actions/${id}/approve`, { method: 'POST' });
    const body = await response.json() as Record<string, unknown>;
    assert.equal(failed, 1);
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal('receipt' in body, false);
    assert.equal('review_level' in body, false);
  } finally {
    db.select = read;
  }
  const { rows } = await f.client.query(`SELECT count(*)::int AS n FROM messages WHERE org_id=$1 AND content='Out already'`, [f.orgId]);
  assert.equal(rows[0].n, 1);
});
