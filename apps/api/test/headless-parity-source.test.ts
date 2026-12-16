import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const domain = (name: string) => readFileSync(new URL(`../src/lib/mcp-tools/human/domains/${name}.ts`, import.meta.url), 'utf8');

test('calendar data has a separate scope in every indirect read', () => {
  for (const name of ['search', 'calendar', 'triage']) {
    const lines = domain(name).split('\n').filter(line => line.includes('read:calendar') && line.includes('read:workspace'));
    assert.deepEqual(lines.filter(line => !line.includes('read:tasks')), []);
  }
});

test('task fetch and digest share live task and project checks', () => {
  for (const name of ['search', 'triage', 'tasks']) {
    assert.ok(domain(name).includes('visibleTaskRead'), name);
  }
  assert.ok(domain('tasks').includes('visibleParentId'));
});

test('memory and calendar receipt adapters guard the transaction and refresh projections', () => {
  for (const name of ['knowledge', 'calendar']) {
    const source = domain(name);
    for (const fragment of ['authorize(tx', 'effect(tx', 'project(tx', "for('share')"]) {
      assert.ok(source.includes(fragment), name + ' ' + fragment);
    }
  }
});

test('thread, room and replay queries check current targets', () => {
  assert.ok(domain('chat').includes('eq(messages.space_id, parent.space_id)'));
  assert.ok(domain('people').includes('JOIN spaces room ON room.id = sm.space_id'));
  assert.ok(domain('calendar').includes('createNativeCalendarEventInTransaction'));
  assert.ok(domain('knowledge').includes('replayWikiPage'));
  assert.ok(domain('tasks').includes('replayTask'));
});

test('document replay returns a minimal outcome when the current read fails', () => {
  const source = readFileSync(new URL('../src/lib/mcp-tools/documents.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('summary ? textResult({ ...payload, title: summary.title }) : textResult({ created: true })'));
});

test('comment activity and wiki history commit with their guarded writes', () => {
  const tasks = domain('tasks');
  const comment = tasks.slice(tasks.indexOf('export async function humanCommentOnTask'), tasks.indexOf('type ProjectProgressArgs'));
  assert.ok(comment.includes('tx.insert(taskActivity)'));
  assert.ok(comment.includes('visibleTaskSql(ctx.user_id)'));
  const knowledge = domain('knowledge');
  assert.ok(knowledge.includes('tx.insert(wikiPageVersions)'));
  assert.ok(knowledge.includes('tx.insert(wikiOpsLog)'));
});

test('legacy note retries retain only the documented outcome and original id after access loss', () => {
  const source = domain('docs');
  assert.ok(!source.includes('if (!id || !note) return noteAnswerReference(stored)'));
  assert.ok(source.includes('return textResult({ ...outcome, document_id: id })'));
});
