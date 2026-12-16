import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { db } from '../src/lib/db.js';
import { humanMessagePost, humanSendMessage } from '../src/lib/mcp-tools/human/domains/chat.js';
import { humanNoteCreate } from '../src/lib/mcp-tools/human/domains/docs.js';
import { documentCreateReplay } from '../src/lib/mcp-tools/documents.js';
import { humanCalendarEventCancel, humanCalendarEventUpdate } from '../src/lib/mcp-tools/human/domains/calendar.js';
import { boundedAssignedTaskPage } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { textResult } from '../src/lib/mcp-tools/types.js';

const ctx = { org_id: 'org', user_id: 'writer', role: 'member' as const, scopes: ['write:messages', 'write:workspace'] };
const stored = textResult({ id: 'message-id', created: true, document_id: 'document-id', title: 'Old', url: '/d/document-id' });
const args = { space_id: 'room', content: 'Original', idempotency_key: 'test' };

for (const [name, call] of [
  ['post', () => humanMessagePost(args, ctx)],
  ['send', () => humanSendMessage(args, ctx)],
  ['note', () => humanNoteCreate(args, ctx)],
  ['document', () => documentCreateReplay(ctx)(stored)],
] as const) {
  test(name + ' replay after read scope removal returns only an outcome', async t => {
    const targetReads: string[] = [];
    t.mock.method(pg.Pool.prototype, 'query', async (query: {text: string}) => {
      if (query.text.includes('mcp_idempotency') || query.text.includes('client_id')) return {rows: [[{result: stored}]]};
      if (query.text.includes('from "messages"')) {
        assert.match(query.text, /is_active/);
        assert.doesNotMatch(query.text, /\"content\"/);
        return {rows: [['message-id']]};
      }
      if (name !== 'document' && query.text.includes('agent_employees') && query.text.includes('org_members')) return {rows: [['member', 'human', false]]};
      targetReads.push(query.text);
      return {rows: []};
    });
    const result = await call();
    assert.equal(targetReads.length, 0);
    assert.equal(result.isError, false);
    assert.doesNotMatch(result.content[0]!.text, /Old|Original|url|document-id/);
    if (name === 'post' || name === 'send') assert.deepEqual(JSON.parse(result.content[0]!.text), {id: 'message-id'});
  });
}

test('calendar mutation takes the transaction before reading a target', async t => {
  const tx = t.mock.method(db, 'transaction', async () => { throw new Error('transaction started'); });
  t.mock.method(pg.Pool.prototype, 'query', async () => ({rows: []}));
  for (const call of [humanCalendarEventUpdate, humanCalendarEventCancel]) {
    await assert.rejects(call({event_id: 'event', title: 'new'}, {...ctx, scopes: ['write:calendar']}), /transaction started/);
  }
  assert.equal(tx.mock.callCount(), 2);
});

test('worst-case Unicode and JSON escapes leave room for a signed continuation', async t => {
  const rows = Array.from({length: 9}, (_, i) => ({
    id: String(i).padStart(36, 'a'), project_id: 'p'.repeat(36), assignee_id: 'a'.repeat(36),
    number: i, title: ('\u0001"\\' + String.fromCodePoint(0x10ffff)).repeat(256), status: 'todo',
    priority: 'p1', due_date: null, parent_task_id: null, updated_at: '2026-12-16T00:00:00.000001Z',
  }));
  t.mock.method(pg.Pool.prototype, 'query', async () => ({rows}));
  const page = await boundedAssignedTaskPage({limit: 50}, {...ctx, scopes: ['read:tasks']});
  assert.ok(page.items.length > 0);
  assert.equal(page.next?.id, page.items.at(-1)?.id);
  assert.equal(page.items[0]?.title_truncated, true);
  // A byte-level tokenizer consumes at least one byte per token.
  assert.ok(Buffer.byteLength(JSON.stringify(page.items)) <= 1100);
});

test('registered handler uses platform continuation and never treats caller data as a verified keyset', async t => {
  const { tasksTools, humanListMyTasks } = await import('../src/lib/mcp-tools/human/domains/tasks.js');
  const rows = Array.from({length: 11}, (_, i) => ({
    id: String(i).padStart(36, 'a'), project_id: 'p'.repeat(36), assignee_id: 'a'.repeat(36),
    number: i, title: ('\u0001"\\' + String.fromCodePoint(0x10ffff)).repeat(256), status: 'todo',
    priority: 'p1', due_date: null, parent_task_id: null, updated_at: '2026-12-16T00:00:00.000001Z',
  }));
  let start = 0;
  const query = t.mock.method(pg.Pool.prototype, 'query', async () => ({rows: rows.slice(start, start + 9)}));
  const viewer = {...ctx, scopes: ['read:tasks']};
  const handler = tasksTools.find(tool => tool.name === 'list_my_tasks')!.handler;
  assert.equal(handler, humanListMyTasks);
  const verified = new Map<string, {id: string; updated_at: string}>();
  const withPaging = {...viewer, taskPaging: {
    verify: (cursor: string) => verified.get(cursor),
    sign: (position: {id: string; updated_at: string}) => {
      const opaque = String(position.id).padStart(320, 'z');
      verified.set(opaque, position);
      return opaque;
    },
  }};
  assert.equal((await handler({cursor: 'invalid'}, withPaging)).isError, true);
  assert.equal((await handler({cursor: 'invalid'}, viewer)).isError, true);
  assert.equal(query.mock.callCount(), 0);
  let cursor: string | undefined;
  do {
    const result = await handler({limit: 50, cursor}, withPaging);
    assert.equal(result.isError, false);
    const wire = JSON.stringify({jsonrpc: '2.0', id: 1, result});
    assert.ok(Buffer.byteLength(wire) <= 1500);
    const page = JSON.parse(result.content[0]!.text);
    assert.ok(page.items.length > 0);
    for (const item of page.items) assert.equal(item.id, rows[start++]!.id);
    cursor = page.page.next_cursor;
    if (cursor) assert.equal(verified.get(cursor)?.id, rows[start-1]!.id);
    assert.equal(page.page.has_more, !!cursor);
  } while (cursor);
  assert.equal(start, rows.length);
});
