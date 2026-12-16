import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { and, eq } from 'drizzle-orm';
import {
  mcpTokens, messages, nativeCreateRequests, notifications, projects, projectSpaces, taskActivity, tasks,
} from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { taskWritersWithHistory, humanTaskBulkUpdate, humanTaskCreate } from '../src/lib/mcp-tools/human/domains/tasks.js';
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

  const link = {project_id: projectId, space_id: spaces.team};
  await db.insert(projectSpaces).values(link);
  try {
    const linked = await prepareHumanTaskBundle({orgId, projectId, projectPrefix: 'GRD',
      createdBy: people.guest, title: 'Linked task', assigneeId: people.member});
    await assert.rejects(db.transaction(async tx => {
      await linked(tx);
      for (const [statement, values] of [
        ['DELETE FROM project_spaces WHERE project_id = $1 AND space_id = $2', [projectId, spaces.team]],
        ['DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [spaces.team, people.guest]],
        ['DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [spaces.team, people.member]],
      ] as const) {
        await fixture.client.query('BEGIN');
        try {
          await fixture.client.query("SET LOCAL lock_timeout = '500ms'");
          await assert.rejects(fixture.client.query(statement, [...values]), {code: '55P03'});
        } finally { await fixture.client.query('ROLLBACK'); }
      }
      await fixture.client.query('BEGIN');
      try {
        await fixture.client.query("SET LOCAL lock_timeout = '500ms'");
        const markers = await fixture.client.query(
          'UPDATE space_members SET last_read_at = now() WHERE space_id = $1 AND user_id IN ($2, $3)',
          [spaces.team, people.guest, people.member],
        );
        assert.equal(markers.rowCount, 2);
      } finally { await fixture.client.query('ROLLBACK'); }
      throw new Error('Rollback linked task');
    }), /Rollback linked task/);
  } finally {
    await db.delete(projectSpaces).where(and(eq(projectSpaces.project_id, projectId), eq(projectSpaces.space_id, spaces.team)));
  }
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
  // This disposable workspace and its credential were created above, by
  // this test only. The only writers are these handlers on the shared lock.
  const isolated = taskWritersWithHistory(async (_tx, scope) => {
    assert.equal(scope.orgId, orgId);
    assert.equal(scope.userId, actor.userId);
    assert.deepEqual(scope.credential, {family:'personal', tokenId:issued.tokenId});
    return {status:'absent', serialized:true};
  });
  const request = {title:params.title, project_id:projectId, source_message_id:sourceMessageId,
    subtasks:params.subtasks, idempotency_key:'same'};
  assert.match((await humanTaskCreate(request,ctx)).content[0]!.text, /UNKNOWN_COMPLETION/);
  const create = (title = params.title) => isolated.humanTaskCreate({...request,title}, ctx);
  const concurrent = await Promise.all([create(), create(), create('Water')]);
  const saved = concurrent.find(result => !result.isError);
  assert.ok(saved);
  for (const result of concurrent) {
    if (result.isError) assert.match(result.content[0]!.text, /INTENT_BUSY|IDEMPOTENCY_CONFLICT/);
    else assert.deepEqual(result, saved);
  }
  const rows = await db.select().from(tasks).where(eq(tasks.org_id, orgId));
  const parent = rows.find(row => !row.parent_task_id)!;
  assert.deepEqual(await humanTaskCreate({...request, title:parent.title}, ctx), saved);
  assert.match((await create('Other')).content[0]!.text, /IDEMPOTENCY_CONFLICT/);
  assert.deepEqual(await snapshot(), {...before, counter: 3, tasks: 3, activity: 3, receipts: 1});

  const ids = rows.map(row => row.id);
  const batch = {task_ids:ids, updates:{priority:'p3'}, idempotency_key:'priorities'};
  await db.update(tasks).set({priority:'p3'}).where(and(eq(tasks.org_id,orgId),eq(tasks.id,parent.id)));
  const partial = await isolated.humanTaskBulkUpdate(batch,ctx);
  assert.equal(partial.isError, false, partial.content[0]?.text);
  const summary = JSON.parse(partial.content[0]!.text);
  assert.equal(summary.updated, 2);
  assert.ok(!summary.updated_ids.includes(parent.id));
  const unchanged = {...batch, idempotency_key:'noop'};
  const noop = await isolated.humanTaskBulkUpdate(unchanged,ctx);
  assert.deepEqual(noop, textResult({success:true,requested:3,updated:0,updated_ids:[],fields:[]}));
  await db.update(tasks).set({priority:'p1'}).where(eq(tasks.org_id, orgId));
  assert.deepEqual(await humanTaskBulkUpdate(batch,ctx), partial);
  assert.deepEqual(await humanTaskBulkUpdate(unchanged,ctx), noop);
  assert.match((await humanTaskBulkUpdate({...batch, task_ids:ids.slice().reverse()},ctx)).content[0]!.text,
    /IDEMPOTENCY_CONFLICT/);
  assert.equal((await snapshot()).activity, 5);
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
  assert.deepEqual(await snapshot(), {...committed, activity: committed.activity + 3, notices: committed.notices + 1});
  for (const update of updates) await update.afterCommit();
  await db.update(projects).set({is_deleted: true}).where(and(eq(projects.org_id, orgId), eq(projects.id, projectId)));
  assert.equal(await db.transaction(tx => visibleHumanBulkTargets(tx, ids, actor)), false);
  await assert.rejects(db.transaction(tx => bulkUpdateHumanTasks(tx, assign, actor)), /not found/);
  for (const input of [batch, unchanged]) {
    assert.match((await humanTaskBulkUpdate(input,ctx)).content[0]!.text, /NOT_FOUND/);
  }
  const hidden = await create(parent.title);
  assert.match(hidden.content[0]!.text, /NOT_FOUND/);
  assert.ok(!hidden.content[0]!.text.includes(parent.id));
  await db.update(mcpTokens).set({revoked_at: new Date()}).where(and(eq(mcpTokens.org_id, orgId), eq(mcpTokens.id, issued.tokenId)));
  assert.match((await create(parent.title)).content[0]!.text, /FORBIDDEN/);
});
