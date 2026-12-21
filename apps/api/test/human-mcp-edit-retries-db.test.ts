import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { attentionItems, notifications } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import type { ToolResult } from '../src/lib/mcp-tools/types.js';
import type { HumanToolContext } from '../src/lib/mcp-tools/human/shared.js';
import { humanAttentionAcknowledge, humanAttentionResolve, humanAttentionSnooze, humanInboxMarkAllRead, humanInboxMarkRead } from '../src/lib/mcp-tools/human/domains/triage.js';
import { humanNoteArchive, humanNoteCreate, humanNoteUpdate } from '../src/lib/mcp-tools/human/domains/docs.js';
import { humanCalendarEventCreate, humanCalendarEventUpdate } from '../src/lib/mcp-tools/human/domains/calendar.js';
import { humanWikiUpsert } from '../src/lib/mcp-tools/human/domains/knowledge.js';
import { humanTaskBulkUpdate, humanTaskTransition, humanTaskUpdate, humanProjectArchive, humanProjectUpdate } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let ctx: HumanToolContext;
let owner: string;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Retries');
  owner = await ws.person('Owner', 'owner');
  ctx = { org_id: ws.orgId, user_id: owner, role: 'owner', client_id: randomUUID(),
    scopes: ['read:workspace', 'write:workspace', 'write:calendar', 'read:tasks', 'write:tasks', 'read:wiki', 'write:wiki'] };
});

after(async () => {
  if (ws) {
    for (const table of ['oauth_audit_events', 'attention_events', 'attention_items', 'notifications', 'events', 'wiki_citations', 'wiki_ops_log']) {
      await ws.run(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${ws.orgId}`);
    }
    await ws.run(sql`DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = ${ws.orgId})`);
    await ws.run(sql`DELETE FROM wiki_pages WHERE org_id = ${ws.orgId}`);
    await ws.drop();
  }
  await closeDb();
});

function answer(result: ToolResult) {
  assert.ok(!result.isError, result.content[0]?.text);
  return JSON.parse(result.content[0]!.text);
}

async function retry(call: () => Promise<ToolResult>) {
  const first = answer(await call());
  assert.deepEqual(answer(await call()), first);
  return first;
}

for (const [action, handler] of [
  ['acknowledge', humanAttentionAcknowledge], ['snooze', humanAttentionSnooze], ['resolve', humanAttentionResolve],
] as const) {
  test('retry attention ' + action + ' and handle a newer item under the same id', options, async () => {
    const id = randomUUID();
    await db.insert(attentionItems).values({
      id, org_id: ws.orgId, user_id: owner, kind: 'task_assigned', lane: 'needs_you', title: 'First',
      state: 'open_seen', source_type: 'task', source_id: await ws.task(owner), dedupe_key: id, last_event_at: new Date(),
    });
    const args = { attention_id: id, until: new Date(Date.now() + 3_600_000).toISOString() };
    const call = () => handler(args, ctx);
    const first = await retry(call);
    await ws.run(sql`UPDATE attention_items SET state = 'open_seen', title = 'Next', last_event_at = now(),
      snoozed_until = null, acknowledged_at = null, resolved_at = null WHERE id = ${id}`);
    const next = answer(await call());
    assert.equal(next.item.title, 'Next');
    assert.equal(next.item.state, first.item.state);
  });
}

test('an archived note replays the same receipt without keeping its text', options, async () => {
  const note_id = answer(await humanNoteCreate({ title: 'Private title', content: 'Private text' }, ctx)).document_id;
  const rename = (title: string) => humanNoteUpdate({ note_id, title }, ctx);
  await retry(() => rename('First'));
  answer(await rename('Next'));
  assert.equal(answer(await rename('First')).note.title, 'First');
  const receipt = await retry(() => humanNoteArchive({ note_id }, ctx));
  assert.equal(receipt.archived, true);
  const rows = await ws.run(sql`SELECT metadata FROM oauth_audit_events WHERE org_id = ${ws.orgId}
    AND metadata->>'tool_name' IN ('note_update', 'note_archive')`);
  assert.doesNotMatch(JSON.stringify(rows.rows), /Private title|Private text|First/);
});

test('wiki upserts replay sequential and concurrent retries until the page changes', options, async () => {
  const source_message_id = await ws.say(await ws.room('private', [owner]), owner, 'Source');
  const save = (content: string) => humanWikiUpsert({ title: 'Runbook', content, scope: 'org', source_message_id }, ctx);
  const first = await retry(() => save('First'));
  assert.equal(first.operation, 'created');
  const citations = await ws.run(sql`SELECT id FROM wiki_citations WHERE page_id = ${first.id}`);
  assert.equal(citations.rows.length, 1);
  const [a, b] = await Promise.all([save('Next'), save('Next')]);
  assert.deepEqual(answer(a), answer(b));
  assert.equal(answer(a).version, 2);
  assert.equal(answer(await save('First')).version, 3);
});

test('a task transition retains its key, reason and original status on retry', options, async () => {
  const task_id = await ws.task(owner);
  const move = () => humanTaskTransition({ task_id, status: 'in_progress', reason: 'Starting' }, ctx);
  const first = await retry(move);
  assert.ok(first.task_key);
  assert.equal(first.transition.reason, 'Starting');
  answer(await humanTaskUpdate({ task_id, patch: { status: 'in_review' } }, ctx));
  assert.equal(answer(await move()).transition.from, 'in_review');
});

test('a task retry writes activity once and respects intervening writes from another client', options, async () => {
  const task_id = await ws.task(owner);
  const save = () => humanTaskUpdate({ task_id, patch: { title: 'First' } }, ctx);
  await retry(save);
  const acts = await ws.run(sql`SELECT action FROM task_activity WHERE task_id = ${task_id}`);
  assert.deepEqual(acts.rows, [{ action: 'title_changed' }]);
  await ws.run(sql`UPDATE tasks SET title = 'Next' WHERE id = ${task_id}`);
  assert.equal(answer(await save()).title, 'First');
  const bulk = () => humanTaskBulkUpdate({ task_ids: [task_id], updates: { priority: 'p1' } }, ctx);
  assert.equal((await retry(bulk)).updated, 1);
  await ws.run(sql`UPDATE tasks SET priority = 'p2' WHERE id = ${task_id}`);
  assert.equal(answer(await bulk()).updated, 1);
});

test('a keyed task edit replays after another write without reverting that write', options, async () => {
  const task_id = await ws.task(owner);
  const idempotency_key = randomUUID();
  const first = () => humanTaskUpdate({ task_id, idempotency_key, patch: { title: 'First' } }, ctx);
  const original = answer(await first());
  answer(await humanTaskUpdate({ task_id, patch: { title: 'Next' } }, ctx));
  assert.deepEqual(answer(await first()), original);
  assert.equal((await ws.run(sql`SELECT title FROM tasks WHERE id = ${task_id}`)).rows[0]?.title, 'Next');
});

test('mark all read returns its original count until more notifications arrive', options, async () => {
  const add = async () => {
    const id = randomUUID();
    await db.insert(notifications).values({ id, org_id: ws.orgId, user_id: owner, type: 'system', title: 'News', is_read: false });
    return id;
  };
  const all = () => humanInboxMarkAllRead({}, ctx);
  answer(await all());
  await add();
  await add();
  assert.equal((await retry(all)).marked_read, 2);
  await add();
  assert.equal(answer(await all()).marked_read, 1);
  const notification_id = await add();
  await retry(() => humanInboxMarkRead({ notification_id }, ctx));
});

test('project changes and calendar edits distinguish a retry from a later identical edit', options, async () => {
  const taskId = await ws.task(owner);
  const project_id = String((await ws.run(sql`SELECT project_id FROM tasks WHERE id = ${taskId}`)).rows[0]!.project_id);
  const rename = (name: string) => humanProjectUpdate({ project_id, name }, ctx);
  await retry(() => rename('First'));
  answer(await rename('Next'));
  assert.equal(answer(await rename('First')).project.name, 'First');
  const archive = (archived: boolean) => humanProjectArchive({ project_id, archived }, ctx);
  await retry(() => archive(true));
  answer(await archive(false));
  assert.equal(answer(await archive(true)).archived, true);
  const created = answer(await humanCalendarEventCreate({
    title: 'Meeting', start: '2030-01-01T10:00:00Z', end: '2030-01-01T11:00:00Z',
  }, ctx));
  const edit = (title: string) => humanCalendarEventUpdate({ event_id: created.event.id, title }, ctx);
  await retry(() => edit('First'));
  answer(await edit('Next'));
  assert.equal(answer(await edit('First')).event.title, 'First');
});
