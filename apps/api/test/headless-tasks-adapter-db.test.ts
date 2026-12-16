import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { and, eq } from 'drizzle-orm';
import {
  mcpTokens, messages, nativeCreateRequests, notifications, projects, taskActivity, tasks,
} from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { withIdempotency } from '../src/lib/mcp-tools/human/idempotency.js';
import { textResult } from '../src/lib/mcp-tools/types.js';
import { prepareHumanTaskBundle } from '../src/lib/task-bundle.js';
import { bulkUpdateHumanTasks, visibleHumanBulkTargets } from '../src/lib/task-bulk-update.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
if (process.env.DEFT_API_TEST_SHARD && !url) throw new Error('Task tests require a disposable database');
after(closeDb);

test('human task effects roll back with receipts and serialize equal and conflicting requests', {skip: !url}, async t => {
  const fixture = await setupDrivesFixture('task-effects');
  const { orgId, people, spaces } = fixture;
  t.after(async () => {
    try {
      await db.delete(nativeCreateRequests).where(eq(nativeCreateRequests.org_id, orgId));
      await db.delete(taskActivity).where(eq(taskActivity.org_id, orgId));
      await db.delete(tasks).where(eq(tasks.org_id, orgId));
      await db.delete(projects).where(eq(projects.org_id, orgId));
      await db.delete(messages).where(eq(messages.org_id, orgId));
      await db.delete(mcpTokens).where(eq(mcpTokens.org_id, orgId));
    } finally { await fixture.teardown(); }
  });
  const projectId = randomUUID();
  await db.insert(projects).values({id: projectId, org_id: orgId, name: 'Garden', prefix: 'GRD'});
  const actor = {orgId, userId: people.member};
  const scopes = ['write:tasks', 'read:messages'];
  const issued = await issuePersonalMcpToken({...actor, createdBy: people.member, name: 'Gardening', scopes});
  const ctx = {org_id: orgId, user_id: people.member, role: 'member' as const,
    scopes, principal_kind: 'human' as const, token_id: issued.tokenId};
  const sourceMessageId = randomUUID();
  await db.insert(messages).values({id: sourceMessageId, org_id: orgId, space_id: spaces.team,
    user_id: people.member, content: 'Plant vegetables'});
  const params = {orgId, createdBy: people.member, projectId, projectPrefix: 'GRD', sourceMessageId,
    title: 'Plant', subtasks: [{title: 'Beans'}, {title: 'Peas'}]};
  const save = await prepareHumanTaskBundle(params);
  const snapshot = async () => ({
    counter: (await db.select().from(projects).where(eq(projects.org_id, orgId)))[0]?.task_counter,
    tasks: (await db.select().from(tasks).where(eq(tasks.org_id, orgId))).length,
    activity: (await db.select().from(taskActivity).where(eq(taskActivity.org_id, orgId))).length,
    receipts: (await db.select().from(nativeCreateRequests).where(eq(nativeCreateRequests.org_id, orgId))).length,
    notices: (await db.select().from(notifications).where(eq(notifications.org_id, orgId))).length,
  });
  const before = await snapshot();
  // A second connection cannot delete the source between the effect and
  // receipt insertion. Roll the entire first write back after the probe.
  await assert.rejects(db.transaction(async tx => {
    await save(tx);
    await fixture.client.query('BEGIN');
    try {
      await fixture.client.query("SET LOCAL lock_timeout = '500ms'");
      await assert.rejects(fixture.client.query(
        'UPDATE messages SET is_deleted = true WHERE org_id = $1 AND id = $2', [orgId, sourceMessageId],
      ), {code: '55P03'});
    } finally { await fixture.client.query('ROLLBACK'); }
    throw new Error('Rollback probe');
  }), /Rollback probe/);
  assert.deepEqual(await snapshot(), before);
  const source = and(eq(messages.org_id, orgId), eq(messages.id, sourceMessageId));
  await db.update(messages).set({is_deleted: true}).where(source);
  await assert.rejects(db.transaction(save), /Source message/);
  await db.update(messages).set({is_deleted: false}).where(source);
  const guest = await prepareHumanTaskBundle({...params, createdBy: people.guest});
  await assert.rejects(db.transaction(guest), /project not found/);
  assert.deepEqual(await snapshot(), before);

  // A test-only operation in a new disposable org. Never assert legacy
  // absence for the production task_create operation.
  const run = (key: string, title = params.title, fault = false) =>
    withIdempotency('test_task_bundle', {...params, title, idempotency_key: key}, ctx,
      async () => assert.fail('Unexpected unkeyed effect'), {transaction: {
        compatibility: 'new',
        authorize: async () => ctx.scopes.includes('write:tasks'),
        effect: async tx => {
          const effect = title === params.title ? save : await prepareHumanTaskBundle({...params, title});
          const result = await effect(tx);
          return fault ? '' : result.parent.id;
        },
        project: async (tx, id) => await visibleHumanBulkTargets(tx, [id], actor) ? textResult({id}) : undefined,
      }});
  assert.match((await run('fault', params.title, true)).content[0]!.text, /INVALID_EFFECT_RESULT/);
  assert.deepEqual(await snapshot(), before);
  const concurrent = await Promise.all([run('same'), run('same'), run('same', 'Water')]);
  const saved = concurrent.find(result => !result.isError);
  assert.ok(saved);
  for (const result of concurrent) {
    if (result.isError) assert.match(result.content[0]!.text, /INTENT_BUSY|IDEMPOTENCY_CONFLICT/);
    else assert.deepEqual(result, saved);
  }
  const rows = await db.select().from(tasks).where(eq(tasks.org_id, orgId));
  const parent = rows.find(row => !row.parent_task_id)!;
  assert.deepEqual(await run('same', parent.title), saved);
  assert.match((await run('same', 'Other')).content[0]!.text, /IDEMPOTENCY_CONFLICT/);
  assert.deepEqual(await snapshot(), {...before, counter: 3, tasks: 3, activity: 3, receipts: 1});

  const ids = rows.map(row => row.id);
  const assign = {task_ids: ids, updates: {assignee_id: people.member2}};
  const committed = await snapshot();
  await assert.rejects(db.transaction(async tx => {
    const result = await bulkUpdateHumanTasks(tx, assign, actor);
    assert.equal(result.summary.updated, 3);
    throw new Error('Rollback assignment');
  }), /Rollback assignment/);
  assert.deepEqual(await snapshot(), committed);
  const updates = await Promise.all([1, 2].map(() => db.transaction(tx => bulkUpdateHumanTasks(tx, assign, actor))));
  assert.deepEqual(updates.map(r => r.summary.updated).sort(), [0, 3]);
  assert.deepEqual(await snapshot(), {...committed, activity: 6, notices: committed.notices + 1});
  for (const update of updates) await update.afterCommit();
  await db.update(projects).set({is_deleted: true}).where(and(eq(projects.org_id, orgId), eq(projects.id, projectId)));
  assert.equal(await db.transaction(tx => visibleHumanBulkTargets(tx, ids, actor)), false);
  await assert.rejects(db.transaction(tx => bulkUpdateHumanTasks(tx, assign, actor)), /not found/);
  const hidden = await run('same', parent.title);
  assert.match(hidden.content[0]!.text, /NOT_FOUND/);
  assert.ok(!hidden.content[0]!.text.includes(parent.id));
  await db.update(mcpTokens).set({revoked_at: new Date()}).where(and(eq(mcpTokens.org_id, orgId), eq(mcpTokens.id, issued.tokenId)));
  assert.match((await run('same', parent.title)).content[0]!.text, /FORBIDDEN/);
});
