import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { and, eq, sql } from 'drizzle-orm';
import {
  agentActions,
  agentEmployees,
  actionReceipts,
  db,
  messages,
  orgMembers,
  orgs,
  projects,
  projectSpaces,
  spaceMembers,
  spaces,
  tasks,
  users,
  wikiOpsLog,
  wikiPages,
  workIntents,
} from '@deft/db';
import {
  queueDeftyCreateTaskCapture,
  queueDeftyKnowledgeCapture,
} from '../src/lib/defty-capture.js';
import { approveAction } from '../src/lib/agent-approval-resolver.js';

const RUN_ID = crypto.randomUUID().slice(0, 8);
const ORG_ID = `defty-capture-org-${RUN_ID}`;
const USER_ID = `defty-capture-user-${RUN_ID}`;
const SPACE_ID = `defty-capture-space-${RUN_ID}`;
const PROJECT_ID = `defty-capture-project-${RUN_ID}`;
const PROJECT_PREFIX = `DC${RUN_ID.replace(/-/g, '').slice(0, 5).toUpperCase()}`;

async function seedMessage(content: string): Promise<string> {
  const id = `defty-capture-message-${crypto.randomUUID()}`;
  await db.insert(messages).values({
    id,
    org_id: ORG_ID,
    space_id: SPACE_ID,
    user_id: USER_ID,
    content,
  });
  return id;
}

for (const interveningChange of ['human edit', 'another capture'] as const) {
  test(`background append approval preserves an intervening ${interveningChange}`, async () => {
    const pageId = `capture-preservation-${crypto.randomUUID()}`;
    const title = `Demo approval schedule ${crypto.randomUUID()}`;
    const original = '# Demo schedule\n\nOriginal schedule and notes.';
    await db.insert(wikiPages).values({
      id: pageId, org_id: ORG_ID, user_id: USER_ID,
      title, slug: pageId, content: original, summary: 'Demo schedule.',
      type: 'decision', scope: 'org',
    });
    async function queue(content: string) {
      const messageId = await seedMessage(content);
      const result = await queueDeftyKnowledgeCapture({
        orgId: ORG_ID, sourceUserId: USER_ID, spaceId: SPACE_ID, messageId,
        title, content, wikiType: 'decision', captureKind: 'decision_candidate',
        preferUpdate: true, autoApprove: false,
      });
      assert.equal(result.queued, true);
      assert.ok(result.actionId);
      return result.actionId;
    }
    const firstUpdate = 'The demo moves to Friday at 3pm.';
    const firstActionId = await queue(firstUpdate);
    const pendingActionId = interveningChange === 'another capture'
      ? await queue('The rehearsal moves to Thursday at 2pm.')
      : firstActionId;
    let preservedContent: string;
    if (interveningChange === 'human edit') {
      preservedContent = `${original}\n\nHuman edit made while approval was pending.`;
      await db.update(wikiPages).set({ content: preservedContent, version: 2 })
        .where(and(eq(wikiPages.id, pageId), eq(wikiPages.org_id, ORG_ID)));
    } else {
      const firstResult = await approveAction(firstActionId, USER_ID);
      assert.equal(firstResult.status, 'approved');
      const [firstPage] = await db.select().from(wikiPages).where(eq(wikiPages.id, pageId));
      assert.ok(firstPage.content.includes(firstUpdate));
      preservedContent = firstPage.content;
    }
    const result = await approveAction(pendingActionId, USER_ID);
    const [page] = await db.select().from(wikiPages).where(eq(wikiPages.id, pageId));
    assert.equal(page.content, preservedContent, 'a stale approval must preserve the newer page body');
    assert.equal(page.version, 2, 'a rejected stale approval must not advance the page version');
    assert.equal(result.status, 'error');
    assert.equal(result.code, 'EXECUTE_FAILED');
  });
}

before(async () => {
  await db.insert(orgs).values({
    id: ORG_ID,
    name: 'Defty Capture Dedupe Test Org',
    slug: ORG_ID,
  });
  await db.insert(users).values({
    id: USER_ID,
    email: `${USER_ID}@test.local`,
    name: 'Defty Capture User',
  });
  await db.insert(orgMembers).values({
    id: crypto.randomUUID(),
    org_id: ORG_ID,
    user_id: USER_ID,
    role: 'admin',
  });
  await db.insert(spaces).values({
    id: SPACE_ID,
    org_id: ORG_ID,
    name: 'defty-capture',
    type: 'public',
    created_by: USER_ID,
  });
  await db.insert(spaceMembers).values({
    id: crypto.randomUUID(),
    space_id: SPACE_ID,
    user_id: USER_ID,
  });
  await db.insert(projects).values({
    id: PROJECT_ID,
    org_id: ORG_ID,
    name: 'Defty Capture Launch',
    prefix: PROJECT_PREFIX,
    lead_id: USER_ID,
    task_counter: 30,
  });
  await db.insert(projectSpaces).values({
    id: crypto.randomUUID(),
    project_id: PROJECT_ID,
    space_id: SPACE_ID,
  });
});

after(async () => {
  await db.delete(actionReceipts).where(eq(actionReceipts.org_id, ORG_ID));
  await db.delete(agentActions).where(eq(agentActions.org_id, ORG_ID));
  await db.delete(workIntents).where(eq(workIntents.org_id, ORG_ID));
  await db.delete(agentEmployees).where(eq(agentEmployees.org_id, ORG_ID));
  await db.delete(wikiOpsLog).where(eq(wikiOpsLog.org_id, ORG_ID));
  await db.delete(wikiPages).where(eq(wikiPages.org_id, ORG_ID));
  await db.delete(tasks).where(eq(tasks.org_id, ORG_ID));
  await db.delete(messages).where(eq(messages.org_id, ORG_ID));
  await db.delete(projectSpaces).where(eq(projectSpaces.project_id, PROJECT_ID));
  await db.delete(projects).where(eq(projects.id, PROJECT_ID));
  await db.delete(spaceMembers).where(eq(spaceMembers.space_id, SPACE_ID));
  await db.delete(spaces).where(eq(spaces.id, SPACE_ID));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, ORG_ID));
  await db.delete(users).where(eq(users.id, USER_ID));
  await db.delete(orgs).where(eq(orgs.id, ORG_ID));
});

test('explicit task reference plus status language queues task_update, not duplicate task_create', async () => {
  const taskId = `defty-capture-task-${crypto.randomUUID()}`;
  await db.insert(tasks).values({
    id: taskId,
    org_id: ORG_ID,
    project_id: PROJECT_ID,
    number: 17,
    title: 'Finish blue crate label proof',
    description: 'Label proof for Saturday market crates.',
    status: 'in_progress',
    priority: 'p2',
    created_by: USER_ID,
  });
  const content = `${PROJECT_PREFIX}-17 is done now; please close it out.`;
  const messageId = await seedMessage(content);

  const queued = await queueDeftyCreateTaskCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    captureKind: 'task_candidate',
    captureReason: 'Test status update from chat.',
    extraction: 'deterministic',
  });

  assert.equal(queued.queued, true);

  const [intent] = await db
    .select({
      proposed_action: workIntents.proposed_action,
      proposed_params: workIntents.proposed_params,
      metadata: workIntents.metadata,
    })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, ORG_ID),
      eq(workIntents.source_message_id, messageId),
    ))
    .limit(1);

  assert.ok(intent, 'expected a work intent for the status update');
  assert.equal(intent.proposed_action, 'task_update');
  const params = intent.proposed_params as Record<string, any>;
  assert.equal(params.task_id, taskId);
  assert.equal(params.patch.status, 'done');
  assert.equal(params.target_task_ref, `${PROJECT_PREFIX}-17`);
  const metadata = intent.metadata as Record<string, any>;
  assert.equal(metadata.update_kind, 'task_status');
  assert.equal(metadata.target_task_id, taskId);

  const [action] = await db
    .select({ action: agentActions.action, params: agentActions.params })
    .from(agentActions)
    .where(and(
      eq(agentActions.org_id, ORG_ID),
      eq(agentActions.message_id, messageId),
    ))
    .limit(1);

  assert.ok(action, 'expected a pending task_update approval');
  assert.equal(action.action, 'task_update');
  assert.equal((action.params as Record<string, any>).patch.status, 'done');
});

test('explicit task reference queues richer task_update fields', async () => {
  const taskId = `defty-capture-task-${crypto.randomUUID()}`;
  await db.insert(tasks).values({
    id: taskId,
    org_id: ORG_ID,
    project_id: PROJECT_ID,
    number: 19,
    title: 'Confirm chef sample delivery',
    description: 'Initial delivery plan.',
    status: 'todo',
    priority: 'p2',
    created_by: USER_ID,
  });
  const taskRef = `${PROJECT_PREFIX}-19`;
  const content = `${taskRef} priority to p1 and due 2026-08-20. assign ${taskRef} to Defty Capture User. add task comment: Vendor confirmed the delivery window.`;
  const messageId = await seedMessage(content);

  const queued = await queueDeftyCreateTaskCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    captureKind: 'task_candidate',
    captureReason: 'Test richer task update from chat.',
    extraction: 'deterministic',
  });

  assert.equal(queued.queued, true);

  const [intent] = await db
    .select({
      proposed_action: workIntents.proposed_action,
      proposed_params: workIntents.proposed_params,
      metadata: workIntents.metadata,
    })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, ORG_ID),
      eq(workIntents.source_message_id, messageId),
    ))
    .limit(1);

  assert.ok(intent, 'expected a work intent for the richer update');
  assert.equal(intent.proposed_action, 'task_update');
  const params = intent.proposed_params as Record<string, any>;
  assert.equal(params.task_id, taskId);
  assert.equal(params.patch.priority, 'p1');
  assert.equal(params.patch.due_date, '2026-08-20');
  assert.equal(params.patch.assignee_id, USER_ID);
  assert.equal(params.patch.comment, 'Vendor confirmed the delivery window.');
  const metadata = intent.metadata as Record<string, any>;
  assert.deepEqual(metadata.update_fields, ['assignee_id', 'comment', 'due_date', 'priority']);
  assert.equal(metadata.proposed_due_date, '2026-08-20');
  assert.equal(metadata.proposed_assignee_id, USER_ID);

  const [action] = await db
    .select({ action: agentActions.action, params: agentActions.params })
    .from(agentActions)
    .where(and(
      eq(agentActions.org_id, ORG_ID),
      eq(agentActions.message_id, messageId),
    ))
    .limit(1);

  assert.ok(action, 'expected a pending task_update approval');
  assert.equal(action.action, 'task_update');
  assert.equal((action.params as Record<string, any>).patch.comment, 'Vendor confirmed the delivery window.');
});

test('repeated status capture for the same message reuses the existing task_update approval', async () => {
  const taskId = `defty-capture-task-${crypto.randomUUID()}`;
  await db.insert(tasks).values({
    id: taskId,
    org_id: ORG_ID,
    project_id: PROJECT_ID,
    number: 21,
    title: 'Pack the wholesale rescue crate',
    description: 'Rescue crate for the Saturday wholesale buyer.',
    status: 'todo',
    priority: 'p2',
    created_by: USER_ID,
  });
  const content = `${PROJECT_PREFIX}-21 is in progress now.`;
  const messageId = await seedMessage(content);

  const first = await queueDeftyCreateTaskCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    captureKind: 'task_candidate',
    extraction: 'deterministic',
  });
  const second = await queueDeftyCreateTaskCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    captureKind: 'task_candidate',
    extraction: 'deterministic',
  });

  assert.equal(first.queued, true);
  assert.equal(second.queued, false);
  assert.equal(second.skippedReason, 'duplicate');
  assert.equal(second.actionId, first.actionId);

  const intentCount = await db.execute(sql`
    SELECT COUNT(*)::int AS count
    FROM work_intents
    WHERE org_id = ${ORG_ID}
      AND source_message_id = ${messageId}
      AND proposed_action = 'task_update'
  `);
  assert.equal(Number(intentCount.rows[0]?.count ?? 0), 1);

  const actionCount = await db.execute(sql`
    SELECT COUNT(*)::int AS count
    FROM agent_actions
    WHERE org_id = ${ORG_ID}
      AND message_id = ${messageId}
      AND action = 'task_update'
  `);
  assert.equal(Number(actionCount.rows[0]?.count ?? 0), 1);
});

test('status chatter for a task already in that status is ignored as noise', async () => {
  const taskId = `defty-capture-task-${crypto.randomUUID()}`;
  await db.insert(tasks).values({
    id: taskId,
    org_id: ORG_ID,
    project_id: PROJECT_ID,
    number: 20,
    title: 'Close the sample invoice loop',
    description: 'Invoice loop is already closed out.',
    status: 'done',
    priority: 'p2',
    created_by: USER_ID,
  });
  const content = `${PROJECT_PREFIX}-20 is done; closing the loop here.`;
  const messageId = await seedMessage(content);

  const queued = await queueDeftyCreateTaskCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    captureKind: 'task_candidate',
    extraction: 'deterministic',
  });

  assert.equal(queued.queued, false);
  assert.equal(queued.skippedReason, 'task_status_already_current');

  const rows = await db
    .select({ id: workIntents.id })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, ORG_ID),
      eq(workIntents.source_message_id, messageId),
    ));
  assert.equal(rows.length, 0, 'same-status chatter should not become a create/update proposal');
});

test('fresh task capture skips when the same active task already exists', async () => {
  await db.insert(tasks).values({
    id: `defty-capture-task-${crypto.randomUUID()}`,
    org_id: ORG_ID,
    project_id: PROJECT_ID,
    number: 18,
    title: 'Print blue crate labels',
    description: 'Print the blue crate labels before Saturday market prep.',
    status: 'todo',
    priority: 'p2',
    created_by: USER_ID,
  });
  const content = 'Please create task: Print blue crate labels';
  const messageId = await seedMessage(content);

  const queued = await queueDeftyCreateTaskCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    title: 'Print blue crate labels',
    captureKind: 'task_candidate',
    extraction: 'deterministic',
  });

  assert.equal(queued.queued, false);
  assert.equal(queued.skippedReason, 'task_already_captured');

  const rows = await db
    .select({ id: workIntents.id })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, ORG_ID),
      eq(workIntents.source_message_id, messageId),
    ));
  assert.equal(rows.length, 0, 'duplicate task chatter should not create a work intent');
});

test('similar task capture with a different reference code still queues a fresh proposal', async () => {
  await db.insert(tasks).values({
    id: `defty-capture-task-${crypto.randomUUID()}`,
    org_id: ORG_ID,
    project_id: PROJECT_ID,
    number: 22,
    title: 'Print blue crate labels for TT-4101',
    description: 'Print blue crate labels for wholesale batch TT-4101 before Saturday prep.',
    status: 'todo',
    priority: 'p2',
    created_by: USER_ID,
  });
  const content = 'Please create task: Print blue crate labels for wholesale batch TT-4102';
  const messageId = await seedMessage(content);

  const queued = await queueDeftyCreateTaskCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    title: 'Print blue crate labels for TT-4102',
    description: 'Print blue crate labels for wholesale batch TT-4102 before Saturday prep.',
    captureKind: 'task_candidate',
    extraction: 'deterministic',
  });

  assert.equal(queued.queued, true);
  assert.ok(queued.actionId);

  const [intent] = await db
    .select({
      proposed_action: workIntents.proposed_action,
      proposed_params: workIntents.proposed_params,
    })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, ORG_ID),
      eq(workIntents.source_message_id, messageId),
    ))
    .limit(1);

  assert.ok(intent, 'expected a fresh work intent for the second reference code');
  assert.equal(intent.proposed_action, 'task_create');
  assert.equal((intent.proposed_params as Record<string, any>).title, 'Print blue crate labels for TT-4102');
});

test('blocker capture still queues even when a similar active task exists', async () => {
  await db.insert(tasks).values({
    id: `defty-capture-task-${crypto.randomUUID()}`,
    org_id: ORG_ID,
    project_id: PROJECT_ID,
    number: 23,
    title: 'Resolve cooler label printer issue',
    description: 'Printer issue for cooler labels.',
    status: 'in_progress',
    priority: 'p1',
    created_by: USER_ID,
  });
  const content = 'I am blocked: cooler label printer issue is stopping the Saturday packing run.';
  const messageId = await seedMessage(content);

  const queued = await queueDeftyCreateTaskCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    title: 'Resolve cooler label printer issue',
    description: 'Cooler label printer issue is stopping the Saturday packing run.',
    captureKind: 'blocker_candidate',
    captureReason: 'Test blocker should surface even if related work already exists.',
    extraction: 'deterministic',
  });

  assert.equal(queued.queued, true);
  assert.ok(queued.actionId);

  const [intent] = await db
    .select({
      kind: workIntents.kind,
      proposed_action: workIntents.proposed_action,
    })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, ORG_ID),
      eq(workIntents.source_message_id, messageId),
    ))
    .limit(1);

  assert.ok(intent, 'expected a blocker work intent');
  assert.equal(intent.kind, 'blocker_candidate');
  assert.equal(intent.proposed_action, 'task_create');
});

test('fresh knowledge capture skips when equivalent wiki knowledge already exists', async () => {
  await db.insert(wikiPages).values({
    id: `defty-capture-wiki-${crypto.randomUUID()}`,
    org_id: ORG_ID,
    scope: 'org',
    type: 'decision',
    title: 'Keep chef sample boxes as launch priority',
    slug: `chef-sample-boxes-${RUN_ID}`,
    summary: 'Chef sample boxes are the launch priority.',
    content: 'Decision: keep chef sample boxes as the launch priority.',
    confidence: 0.9,
  });
  const content = 'Decision: keep chef sample boxes as the launch priority.';
  const messageId = await seedMessage(content);

  const queued = await queueDeftyKnowledgeCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    title: 'Keep chef sample boxes as launch priority',
    wikiType: 'decision',
    captureKind: 'decision_candidate',
    captureReason: 'Test duplicate decision.',
    extraction: 'classifier',
    tags: ['decision', 'defty-capture'],
  });

  assert.equal(queued.queued, false);
  assert.equal(queued.skippedReason, 'knowledge_already_captured');

  const actionCount = await db.execute(sql`
    SELECT COUNT(*)::int AS count
    FROM agent_actions
    WHERE org_id = ${ORG_ID}
      AND message_id = ${messageId}
  `);
  assert.equal(Number(actionCount.rows[0]?.count ?? 0), 0);
});

for (const status of ['converted', 'dismissed'] as const) test(`batch evidence that was ${status} is not captured again, even when a later classifier changes its kind`, async () => {
  const content = 'Chef Amara confirmed the 12-count sample format and dependable Tuesday arrival.';
  const messageId = await seedMessage(content);
  const firstIntentId = `defty-capture-intent-${crypto.randomUUID()}`;
  await db.insert(workIntents).values({
    id: firstIntentId,
    org_id: ORG_ID,
    space_id: SPACE_ID,
    source_message_id: messageId,
    source_user_id: USER_ID,
    kind: 'note_candidate',
    status,
    title: 'Chef Amara trial preferences',
    proposed_action: 'wiki_create',
    dedupe_key: `defty_capture:note_candidate:wiki_create:${messageId}`,
    metadata: {
      source: 'chat_knowledge_batch',
      batch_capture: true,
      batch_message_ids: [messageId],
      converted_wiki_slug: `chef-amara-trial-${RUN_ID}`,
    },
  });

  const second = await queueDeftyKnowledgeCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    title: 'Chef Amara trial preferences',
    wikiType: 'decision',
    captureKind: 'decision_candidate',
    extraction: 'llm',
    metadata: {
      source: 'chat_knowledge_batch',
      batch_capture: true,
      batch_message_ids: [messageId],
    },
    preferUpdate: true,
    autoApprove: true,
  });

  assert.equal(second.queued, false);
  assert.equal(second.skippedReason, 'knowledge_batch_already_captured');

  const intents = await db
    .select({ id: workIntents.id })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, ORG_ID),
      eq(workIntents.source_message_id, messageId),
    ));
  assert.deepEqual(intents, [{ id: firstIntentId }]);
});

test('a draft that was dismissed is proposed again when new messages arrive', async () => {
  const reference = `CELLAR-${crypto.randomUUID().slice(0, 8)}`;
  const first = await seedMessage(`${reference}: the cellar key hangs behind the bar.`);
  const propose = (messageIds: string[], content: string) => queueDeftyKnowledgeCapture({
    orgId: ORG_ID, sourceUserId: USER_ID, spaceId: SPACE_ID, messageId: messageIds.at(-1)!, content,
    title: `${reference} cellar key`, wikiType: 'fact', captureKind: 'note_candidate', extraction: 'llm',
    metadata: { source: 'chat_knowledge_batch', batch_capture: true, batch_message_ids: messageIds },
  });
  const draft = await propose([first], `${reference}: the cellar key hangs behind the bar.`);
  assert.equal(draft.queued, true);
  await db.update(workIntents).set({ status: 'dismissed' }).where(and(eq(workIntents.org_id, ORG_ID), eq(workIntents.source_message_id, first)));
  await db.update(agentActions).set({ approval_status: 'rejected' }).where(eq(agentActions.id, draft.actionId!));
  assert.equal((await propose([first], `${reference}: the cellar key hangs behind the bar.`)).skippedReason, 'knowledge_batch_already_captured');

  const second = await seedMessage(`${reference}: since May the cellar key is with the night porter.`);
  const again = await propose([first, second], `${reference}: since May the cellar key is with the night porter.`);
  assert.equal(again.queued, true, again.skippedReason);
  assert.ok(again.actionId);
  assert.notEqual(again.actionId, draft.actionId);
});

test('concurrent batch classifiers share one evidence-level intent and approval', async () => {
  const reference = `BATCH-${crypto.randomUUID().slice(0, 8)}`;
  const content = `The tasting team settled ${reference} as the single launch packing reference.`;
  const messageId = await seedMessage(content);
  const metadata = {
    source: 'chat_knowledge_batch',
    batch_capture: true,
    batch_message_ids: [messageId],
  };

  const [decisionResult, noteResult] = await Promise.all([
    queueDeftyKnowledgeCapture({
      orgId: ORG_ID,
      sourceUserId: USER_ID,
      spaceId: SPACE_ID,
      messageId,
      content,
      title: `${reference} launch packing decision`,
      wikiType: 'decision',
      captureKind: 'decision_candidate',
      extraction: 'llm',
      metadata,
    }),
    queueDeftyKnowledgeCapture({
      orgId: ORG_ID,
      sourceUserId: USER_ID,
      spaceId: SPACE_ID,
      messageId,
      content,
      title: `${reference} launch packing note`,
      wikiType: 'fact',
      captureKind: 'note_candidate',
      extraction: 'classifier',
      metadata,
    }),
  ]);

  assert.equal([decisionResult, noteResult].filter((result) => result.queued).length, 1);

  const intents = await db
    .select({ id: workIntents.id, dedupeKey: workIntents.dedupe_key })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, ORG_ID),
      eq(workIntents.source_message_id, messageId),
    ));
  assert.equal(intents.length, 1);
  assert.match(intents[0]!.dedupeKey, /^defty_capture:knowledge_batch:[a-f0-9]{64}$/);

  const actions = await db
    .select({ id: agentActions.id })
    .from(agentActions)
    .where(and(
      eq(agentActions.org_id, ORG_ID),
      eq(agentActions.message_id, messageId),
      eq(agentActions.source, 'defty_capture'),
    ));
  assert.equal(actions.length, 1);
});

test('similar knowledge with a different reference code still queues a fresh proposal', async () => {
  await db.insert(wikiPages).values({
    id: `defty-capture-wiki-${crypto.randomUUID()}`,
    org_id: ORG_ID,
    scope: 'org',
    type: 'decision',
    title: 'Use TT-4101 for chef sample boxes',
    slug: `chef-sample-tt-4101-${RUN_ID}`,
    summary: 'Use batch TT-4101 for chef sample boxes.',
    content: 'Decision: use batch TT-4101 for chef sample boxes.',
    confidence: 0.9,
  });
  const content = 'Decision: use batch TT-4102 for chef sample boxes.';
  const messageId = await seedMessage(content);

  const queued = await queueDeftyKnowledgeCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    title: 'Use TT-4102 for chef sample boxes',
    wikiType: 'decision',
    captureKind: 'decision_candidate',
    captureReason: 'Test similar decision with a different reference code.',
    extraction: 'classifier',
    tags: ['decision', 'defty-capture'],
  });

  assert.equal(queued.queued, true);
  assert.ok(queued.actionId);

  const [action] = await db
    .select({ action: agentActions.action, params: agentActions.params })
    .from(agentActions)
    .where(and(
      eq(agentActions.org_id, ORG_ID),
      eq(agentActions.message_id, messageId),
    ))
    .limit(1);

  assert.ok(action, 'expected a fresh pending approval for TT-4102');
  assert.equal(action.action, 'wiki_create');
  assert.equal((action.params as Record<string, any>).title, 'Use TT-4102 for chef sample boxes');
});

test('preferUpdate queues wiki_update for related existing knowledge instead of duplicate create', async () => {
  const slug = `brightmart-delivery-window-${RUN_ID}`;
  await db.insert(wikiPages).values({
    id: `defty-capture-wiki-${crypto.randomUUID()}`,
    org_id: ORG_ID,
    scope: 'org',
    type: 'decision',
    title: 'BrightMart delivery window stays Friday',
    slug,
    summary: 'BrightMart delivery window stays Friday.',
    content: 'Decision: BrightMart delivery window stays Friday.',
    confidence: 0.9,
  });
  const content = 'Decision: BrightMart delivery window stays Friday, and Maya owns buyer confirmation before the route sheet is sent.';
  const messageId = await seedMessage(content);

  const queued = await queueDeftyKnowledgeCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    title: 'BrightMart delivery window stays Friday',
    wikiType: 'decision',
    captureKind: 'decision_candidate',
    captureReason: 'Test related decision update.',
    extraction: 'classifier',
    tags: ['decision', 'defty-capture'],
    preferUpdate: true,
  });

  assert.equal(queued.queued, true);

  const [intent] = await db
    .select({
      proposed_action: workIntents.proposed_action,
      proposed_params: workIntents.proposed_params,
      metadata: workIntents.metadata,
    })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, ORG_ID),
      eq(workIntents.source_message_id, messageId),
    ))
    .limit(1);

  assert.ok(intent, 'expected a related knowledge update intent');
  assert.equal(intent.proposed_action, 'wiki_update');
  assert.equal((intent.proposed_params as Record<string, any>).slug, slug);
  assert.equal((intent.metadata as Record<string, any>).related_wiki_update, true);

  const [action] = await db
    .select({ action: agentActions.action, params: agentActions.params })
    .from(agentActions)
    .where(and(
      eq(agentActions.org_id, ORG_ID),
      eq(agentActions.message_id, messageId),
    ))
    .limit(1);

  assert.ok(action, 'expected a pending wiki_update approval');
  assert.equal(action.action, 'wiki_update');
  assert.equal((action.params as Record<string, any>).slug, slug);
});

test('explicit correction to existing knowledge queues wiki_update instead of duplicate wiki_create', async () => {
  const slug = `chef-sample-correction-${RUN_ID}`;
  const title = `Correct chef sample boxes ${RUN_ID}`;
  await db.insert(wikiPages).values({
    id: `defty-capture-wiki-${crypto.randomUUID()}`,
    org_id: ORG_ID,
    scope: 'org',
    type: 'decision',
    title,
    slug,
    summary: `${title} is the launch priority.`,
    content: `Decision: ${title} is the launch priority.`,
    confidence: 0.9,
  });
  const content = `Update decision: ${title} with the red lid insert.`;
  const messageId = await seedMessage(content);

  const queued = await queueDeftyKnowledgeCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    title,
    wikiType: 'decision',
    captureKind: 'decision_candidate',
    captureReason: 'Test correction to existing decision.',
    extraction: 'classifier',
    tags: ['decision', 'defty-capture'],
  });

  assert.equal(queued.queued, true);

  const [intent] = await db
    .select({
      proposed_action: workIntents.proposed_action,
      proposed_params: workIntents.proposed_params,
      metadata: workIntents.metadata,
    })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, ORG_ID),
      eq(workIntents.source_message_id, messageId),
    ))
    .limit(1);

  assert.ok(intent, 'expected a work intent for the knowledge update');
  assert.equal(intent.proposed_action, 'wiki_update');
  const params = intent.proposed_params as Record<string, any>;
  assert.ok(params.page_id);
  assert.equal(params.slug, slug);
  assert.equal(params.patch.content, `${title} with the red lid insert.`);
  assert.equal(params.patch.summary, `${title} with the red lid insert.`);
  assert.equal(params.target_wiki_slug, slug);
  const metadata = intent.metadata as Record<string, any>;
  assert.equal(metadata.update_kind, 'wiki_content');

  const [action] = await db
    .select({ action: agentActions.action, params: agentActions.params })
    .from(agentActions)
    .where(and(
      eq(agentActions.org_id, ORG_ID),
      eq(agentActions.message_id, messageId),
    ))
    .limit(1);

  assert.ok(action, 'expected a pending wiki_update approval');
  assert.equal(action.action, 'wiki_update');
  assert.equal((action.params as Record<string, any>).slug, slug);
});

test('similar but materially different knowledge still queues a fresh proposal', async () => {
  await db.insert(wikiPages).values({
    id: `defty-capture-wiki-${crypto.randomUUID()}`,
    org_id: ORG_ID,
    scope: 'org',
    type: 'decision',
    title: 'Use blue crate checklist codeword alpha',
    slug: `blue-crate-alpha-${RUN_ID}`,
    summary: 'Use blue crate checklist codeword alpha.',
    content: 'Decision: use blue crate checklist codeword alpha.',
    confidence: 0.9,
  });
  const content = 'Decision: use blue crate checklist codeword beta.';
  const messageId = await seedMessage(content);

  const queued = await queueDeftyKnowledgeCapture({
    orgId: ORG_ID,
    sourceUserId: USER_ID,
    spaceId: SPACE_ID,
    messageId,
    content,
    title: 'Use blue crate checklist codeword beta',
    wikiType: 'decision',
    captureKind: 'decision_candidate',
    captureReason: 'Test materially different decision.',
    extraction: 'classifier',
    tags: ['decision', 'defty-capture'],
  });

  assert.equal(queued.queued, true);
  assert.ok(queued.actionId);

  const [action] = await db
    .select({ action: agentActions.action, params: agentActions.params })
    .from(agentActions)
    .where(and(
      eq(agentActions.org_id, ORG_ID),
      eq(agentActions.message_id, messageId),
    ))
    .limit(1);

  assert.ok(action, 'expected a fresh pending approval for the beta decision');
  assert.equal(action.action, 'wiki_create');
  assert.equal((action.params as Record<string, any>).title, 'Use blue crate checklist codeword beta');
});
