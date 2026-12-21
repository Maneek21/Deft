import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { readAttentionWithSourceTypes, visibleAttentionCondition } from '../src/lib/attention.js';
import { agentActions, attentionItems } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { loadActionReviewers } from '../src/lib/agent-action-requester.js';
import { currentRoleReviewableActionSql } from '../src/lib/agent-action-review-gate.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string, admin: string, member: string, maker: string;
let robin: Awaited<ReturnType<typeof ws.agent>>;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Proposal reviewers');
  owner = await ws.person('Dana', 'owner');
  admin = await ws.person('Kai', 'admin');
  member = await ws.person('Petra');
  maker = await ws.person('Omar');
  robin = await ws.agent('Robin', maker);
});

after(async () => {
  if (ws) await ws.drop();
  await closeDb();
});

async function delivery(kind: string, source: string, sourceId: string, spaceId: string | null = null, employee = robin) {
  const id = randomUUID();
  await ws.run(sql`INSERT INTO agent_channel_events
    (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, payload)
    VALUES (${id}, ${ws.orgId}, ${employee.id}, ${kind}, ${source}, ${sourceId}, ${spaceId}, ${member},
      ${kind === 'message.created' ? `message:${sourceId}:employee:${employee.id}` : id}, '{"author_role":"member"}')`);
  return id;
}

async function propose(event: string | null, task?: string, legacy = false) {
  const id = randomUUID();
  const params = { task_id: task, ...(legacy ? { requested_by_agent: 'robin' } : {}) };
  await ws.run(sql`INSERT INTO agent_actions
    (id, org_id, user_id, agent_employee_id, source, action, params, channel_event_id, approval_tier, approval_status)
    VALUES (${id}, ${ws.orgId}, ${legacy ? maker : robin.userId}, ${robin.id},
      'mcp', 'task_update',
      ${JSON.stringify(params)}::jsonb, ${event}, 'full', 'pending')`);
  return id;
}

// Always check the actual Inbox gate. A gone source blocks even fallback reviewers.
async function check(ids: string[], expected: string[], label: string, visible = expected) {
  const where = and(eq(agentActions.org_id, ws.orgId), inArray(agentActions.id, ids));
  const reviewers = await loadActionReviewers(await db.select().from(agentActions).where(where));
  for (const id of ids) assert.deepEqual(reviewers.get(id)?.sort(), [...expected].sort(), label);
  const viewer = sql`person.user_id`;
  const rule = currentRoleReviewableActionSql(viewer);
  const rows = await ws.run(sql`SELECT agent_actions.id, person.user_id FROM agent_actions
    JOIN org_members person ON person.org_id = agent_actions.org_id
    WHERE ${where} AND ${rule}`);
  for (const id of ids) {
    assert.deepEqual(rows.rows.filter(row => row.id === id).map(row => row.user_id).sort(), [...visible].sort(), label);
  }
}

test('every request keeps a reviewer when the asker leaves, becomes a guest or loses the source', options, async () => {
  const room = await ws.room('private', [member, robin.userId, owner, admin]);
  const message = await ws.say(room, member);
  const task = await ws.task(owner, { assigneeId: robin.userId });
  const doc = await ws.commentedDocument(member, [member, owner, admin, robin.userId]);
  const chat = await propose(await delivery('message.created', 'message', message, room));
  const comment = await propose(await delivery('document.commented', 'document_comment', doc.commentId));
  const tasks = [
    await propose(await delivery('task.assigned', 'task', task)),
    await propose(await delivery('task.commented', 'task', task)),
    await propose(await delivery('task.status_changed', 'task', task)),
    await propose(null, task),
  ];
  const all = [chat, comment, ...tasks];
  await check(all, [member], 'original request');
  const membership = sql`org_id = ${ws.orgId} AND user_id = ${member}`;
  try {
    await ws.run(sql`UPDATE org_members SET role = 'guest' WHERE ${membership}`);
    await check(all, [owner, admin], 'guest');
    await ws.run(sql`UPDATE org_members SET role = 'member', is_active = false WHERE ${membership}`);
    await check(all, [owner, admin], 'left');
  } finally {
    await ws.run(sql`UPDATE org_members SET role = 'member', is_active = true WHERE ${membership}`);
  }
  await ws.run(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${member}`);
  await ws.run(sql`UPDATE tasks SET metadata = ${JSON.stringify({ visibility: 'restricted', visible_user_ids: [admin] })}::jsonb
    WHERE id = ${task} AND org_id = ${ws.orgId}`);
  await ws.run(sql`DELETE FROM drive_members WHERE drive_id = ${doc.driveId} AND principal_id = ${member}`);
  await check(all, [owner, admin], 'lost access');
  await ws.run(sql`UPDATE messages SET is_deleted = true WHERE org_id = ${ws.orgId} AND id = ${message}`);
  await ws.run(sql`UPDATE tasks SET is_deleted = true WHERE org_id = ${ws.orgId} AND id = ${task}`);
  await ws.run(sql`UPDATE documents SET is_deleted = true WHERE org_id = ${ws.orgId} AND id = ${doc.documentId}`);
  await check(all.slice(0, -1), [owner, admin], 'deleted sources', []);
  await check([all.at(-1)!], [owner, admin], 'no source binding');
});

test('the requester must still be allowed to ask the agent', options, async () => {
  const task = await ws.task(owner, { assigneeId: robin.userId });
  const doc = await ws.commentedDocument(member, [member, owner, admin, robin.userId]);
  const room = await ws.room('private', [member, owner, admin, robin.userId]);
  const ids = [
    await propose(await delivery('message.created', 'message', await ws.say(room, member), room)),
    await propose(await delivery('task.assigned', 'task', task)),
    await propose(await delivery('task.commented', 'task', task)),
    await propose(await delivery('document.commented', 'document_comment', doc.commentId)),
    await propose(null, task),
  ];
  try {
    await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"private"}}'
      WHERE org_id = ${ws.orgId} AND id = ${robin.id}`);
    await check(ids, [owner, admin], 'lost agent access');
  } finally {
    await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = NULL WHERE org_id = ${ws.orgId} AND id = ${robin.id}`);
  }
});

async function assertClosed(id: string) {
  const [row] = await db.select({ status: agentActions.approval_status }).from(agentActions)
    .where(and(eq(agentActions.org_id, ws.orgId), eq(agentActions.id, id)));
  assert.equal(row?.status, 'expired');
  const pending = await ws.run(sql`SELECT agent_actions.id FROM agent_actions
    JOIN org_members person ON person.org_id = agent_actions.org_id
    WHERE agent_actions.org_id = ${ws.orgId} AND agent_actions.id = ${id} AND agent_actions.approval_status = 'pending'
      AND ${currentRoleReviewableActionSql(sql`person.user_id`)}`);
  assert.equal(pending.rows.length, 0);
}

test('a deleted comment no longer chooses a reviewer even when the document is still shared', options, async () => {
  const doc = await ws.commentedDocument(member, [member, owner, admin, robin.userId]);
  const id = await propose(await delivery('document.commented', 'document_comment', doc.commentId));
  const { deleteComment } = await import('../src/lib/document-comments.js');
  await deleteComment(member, ws.orgId, doc.documentId, doc.commentId);
  await assertClosed(id);
  const older = await ws.commentedDocument(member, [member, robin.userId]);
  const old = await propose(await delivery('document.commented', 'document_comment', older.commentId));
  await ws.run(sql`UPDATE document_comments SET is_deleted = true WHERE org_id = ${ws.orgId} AND id = ${older.commentId}`);
  const { sweepStoppedAgentWork } = await import('../src/lib/agent-stopped-work.js');
  await sweepStoppedAgentWork();
  await assertClosed(old);
});

test('a task in a deleted project cannot supply an asker', options, async () => {
  const task = await ws.task(owner, { assigneeId: robin.userId });
  const id = await delivery('task.assigned', 'task', task);
  const proposals = [await propose(null, task), await propose(id)];
  await check(proposals, [member], 'live project');
  try {
    await ws.run(sql`UPDATE projects SET is_deleted = true WHERE org_id = ${ws.orgId}`);
    const rows = await db.select().from(agentActions).where(inArray(agentActions.id, proposals));
    for (const people of (await loadActionReviewers(rows)).values()) assert.deepEqual(people.sort(), [owner, admin].sort());
  } finally {
    await ws.run(sql`UPDATE projects SET is_deleted = false WHERE org_id = ${ws.orgId}`);
  }
});

test('making the asker a guest closes private work and keeps work a manager can review', options, async () => {
  const { closeStoppedAgentWorkInTx, finishStoppedAgentWork, sweepStoppedAgentWork } = await import('../src/lib/agent-stopped-work.js');
  const room = await ws.room('dm', [member, robin.userId]);
  const shared = await ws.room('public', [member]);
  const message = await ws.say(room, member);
  const chat = await propose(await delivery('message.created', 'message', message, room));
  const defty = await propose(null);
  const capture = await propose(null);
  await ws.run(sql`UPDATE agent_actions SET agent_employee_id = null, source = 'mention', user_id = ${member}, message_id = ${message}
    WHERE org_id = ${ws.orgId} AND id = ${defty}`);
  await ws.run(sql`UPDATE agent_actions SET agent_employee_id = null, source = 'defty_capture',
    params = ${JSON.stringify({ source_space_id: room, source_user_id: member })}::jsonb
    WHERE org_id = ${ws.orgId} AND id = ${capture}`);
  const publicEvent = await delivery('message.created', 'message', await ws.say(shared, member), shared);
  const open = await propose(publicEvent);
  const edit = await propose(publicEvent);
  await ws.run(sql`UPDATE agent_actions SET action = 'edit_document', user_id = ${member}
    WHERE org_id = ${ws.orgId} AND id = ${edit}`);
  const doc = await ws.commentedDocument(member, [member, robin.userId]);
  const privateDoc = await propose(await delivery('document.commented', 'document_comment', doc.commentId));
  const privateTask = await ws.task(member, { assigneeId: robin.userId, visibleTo: [member] });
  const task = await propose(await delivery('task.commented', 'task', privateTask));
  const membership = sql`org_id = ${ws.orgId} AND user_id = ${member}`;
  try {
    const stopped = await db.transaction(async tx => {
      await tx.execute(sql`UPDATE org_members SET role = 'guest' WHERE ${membership}`);
      const work = await closeStoppedAgentWorkInTx(tx, { orgId: ws.orgId, askerId: member, checkReviewers: true });
      for (const id of [chat, defty, capture, edit, privateDoc, task]) assert.ok(work.actionIds.includes(id), id);
      assert.ok(work.notices.some(n => n.user_id === member));
      return work;
    });
    await finishStoppedAgentWork(stopped);
    for (const id of [chat, defty, capture, edit, privateDoc, task]) await assertClosed(id);
    await check([open], [owner, admin], 'managers can open the public room');
    const legacy = await propose(await delivery('message.created', 'message', await ws.say(room, member), room));
    await sweepStoppedAgentWork();
    await assertClosed(legacy);
    await check([open], [owner, admin], 'still reviewable after sweep');
  } finally {
    await ws.run(sql`UPDATE org_members SET role = 'member' WHERE ${membership}`);
  }
});

test('the maker can decide their own document suggestion even after the chat binding expires', options, async () => {
  const room = await ws.room('public', [maker]);
  const message = await ws.say(room, maker);
  const event = await delivery('message.created', 'message', message, room);
  await ws.run(sql`UPDATE agent_channel_events SET actor_user_id = ${maker} WHERE id = ${event}`);
  const id = await propose(event);
  await ws.run(sql`UPDATE agent_actions SET action = 'edit_document', user_id = ${maker}, message_id = ${message}
    WHERE id = ${id} AND org_id = ${ws.orgId}`);
  await check([id], [maker], 'public room');
  await ws.run(sql`UPDATE agent_channel_events SET created_at = now() - interval '2 days' WHERE id = ${event}`);
  await check([id], [maker], 'the stored suggestion names its human asker');
});

test('older approval requests belong to their asker or to owners and admins, even after the maker becomes a guest', options, async () => {
  const id = await propose(null, undefined, true);
  const task = await ws.task(owner);
  const asked = await propose(await delivery('task.commented', 'task', task), task, true);
  await check([asked], [member], 'asked');
  await check([id], [owner, admin], 'unasked');
  await ws.run(sql`UPDATE org_members SET role = 'guest' WHERE org_id = ${ws.orgId} AND user_id = ${maker}`);
  await check([id], [owner, admin], 'maker became a guest');
});

test('a delivery for a different agent cannot supply the task behind a status change', options, async () => {
  const task = await ws.task(owner, { assigneeId: robin.userId });
  await delivery('task.assigned', 'task', task);
  const other = await ws.agent('Wren', owner);
  const event = await delivery('task.status_changed', 'task', task, null, other);
  await check([await propose(event)], [owner, admin], 'unrelated delivery', []);
});

test('Inbox approval pages keep their order and limit with 5,000 proposals', options, async (t) => {
  const N = 5000;
  await ws.run(sql`
    WITH gen AS (
      SELECT gen_random_uuid()::text AS action_id, gen_random_uuid()::text AS item_id, i
      FROM generate_series(1, ${N}) AS i
    ),
    ins_actions AS (
      INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status, created_at)
      SELECT action_id, ${ws.orgId}, ${robin.userId}, ${robin.id}, 'mcp', 'task_create', '{"title":"perf"}'::jsonb, 'quick', 'pending',
        now() - (i * interval '1 second')
      FROM gen
      RETURNING id
    )
    INSERT INTO attention_items (id, org_id, user_id, kind, lane, priority, state, dedupe_key, source_type, source_id, title, last_event_at)
    SELECT item_id, ${ws.orgId}, ${owner}, 'approval', 'needs_you', 'normal', 'open_unseen',
      'perf-approval:' || action_id, 'agent_action', action_id, 'Perf approval', now() - (i * interval '1 second')
    FROM gen`);

  const where = and(
    eq(attentionItems.org_id, ws.orgId),
    eq(attentionItems.user_id, owner),
    eq(attentionItems.lane, 'needs_you'),
    inArray(attentionItems.state, ['open_unseen', 'open_seen', 'acknowledged']),
  );
  const page = (size: number) => readAttentionWithSourceTypes(where, (tx, scope) => tx.select({ id: attentionItems.id })
    .from(attentionItems).where(and(where, visibleAttentionCondition(owner, scope)))
    .orderBy(desc(attentionItems.last_event_at), desc(attentionItems.id)).limit(size), size);
  for (const size of [51, 2]) {
    const expected = await db.select({ id: attentionItems.id }).from(attentionItems).where(where)
      .orderBy(desc(attentionItems.last_event_at), desc(attentionItems.id)).limit(size);
    const start = performance.now();
    const actual = await page(size);
    t.diagnostic(`5,000 proposals, ${size} rows including lookahead took ${Math.round(performance.now() - start)} ms`);
    assert.deepEqual(actual, expected);
    assert.equal(actual.length, size);
  }
});
