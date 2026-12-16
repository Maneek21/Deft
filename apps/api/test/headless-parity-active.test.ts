import assert from 'node:assert/strict';
import {test} from 'node:test';
import pg from 'pg';
import {db} from '../src/lib/db.js';
import {humanMessagePost, humanSendMessage} from '../src/lib/mcp-tools/human/domains/chat.js';
import {humanTaskCreate} from '../src/lib/mcp-tools/human/domains/tasks.js';
import {humanAttentionGet, humanAttentionList, humanInboxMarkAllRead} from '../src/lib/mcp-tools/human/domains/triage.js';

const ctx = {org_id: 'org', user_id: 'writer', role: 'owner' as const,
  scopes: ['write:messages', 'write:tasks', 'read:workspace', 'write:workspace']};

for (const [name, run] of [
  ['post', () => humanMessagePost({space_id: 'room', content: 'Hello'}, ctx)],
  ['room', () => humanSendMessage({space_id: 'room', content: 'Hello'}, ctx)],
  ['thread', () => humanSendMessage({thread_id: 'parent', content: 'Hello'}, ctx)],
  ['person', () => humanSendMessage({user_id: 'other', content: 'Hello'}, ctx)],
  ['task', () => humanTaskCreate({project_id: 'led', title: 'New'}, ctx)],
  ['attention', () => humanAttentionList({}, ctx)],
] as const) {
  test('inactive initial ' + name + ' stops before retained access or effects', async t => {
    const queries: string[] = [];
    t.mock.method(db, 'transaction', async () => assert.fail('Unexpected transaction'));
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
      if (!q.text.includes('client_id')) queries.push(q.text);
      return {rows: []};
    });
    const result = await run();
    if (name === 'attention') {
      assert.notEqual(result.isError, true);
      assert.deepEqual(JSON.parse(result.content[0]!.text), {items: [], counts: {}});
    } else assert.equal(result.isError, true);
    assert.equal(queries.length, 1);
    assert.match(queries[0]!, /from "org_members".*"is_active"/s);
    assert.doesNotMatch(queries[0]!, /space_members|notifications|projects/);
  });
}

test('attention item and source type reads both require active membership', async t => {
  const queries: string[] = [];
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    return {rows: []};
  });
  assert.equal((await humanAttentionGet({attention_id: 'item'}, ctx)).isError, true);
  assert.equal(queries.length, 2);
  for (const q of queries) assert.match(q, /live_reader\.is_active/);
});

test('one statement distinguishes an active empty inbox from inactive access', async t => {
  let active = false;
  const queries: string[] = [];
  let receipts = 0;
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('client_id')) {
      if (q.text.startsWith('insert')) receipts++;
      return {rows: []};
    }
    queries.push(q.text);
    return {rows: active ? [{marked_read: 0}] : []};
  });
  assert.equal((await humanInboxMarkAllRead({idempotency_key: 'inactive'}, ctx)).isError, true);
  assert.equal(receipts, 0);
  active = true;
  const result = await humanInboxMarkAllRead({idempotency_key: 'active'}, ctx);
  assert.deepEqual(JSON.parse(result.content[0]!.text), {marked_read: 0});
  assert.equal(receipts, 1);
  assert.equal(queries.length, 2);
  for (const q of queries) assert.match(q, /org_members.*is_active.*for share.*update.*notifications/is);
});

test('a post losing room access during preparation stops under the delivery lock', async t => {
  const queries: string[] = [];
  let inside = false;
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => {
    inside = true;
    try { return await fn(db); } finally { inside = false; }
  });
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    if (inside) {
      assert.match(q.text, /from "spaces".*join "space_members".*join "org_members".*is_active.*for share/is);
      return {rows: []};
    }
    if (q.text.includes('from "org_members"')) return {rows: [['membership','guest']]};
    if (q.text.includes('from "space_members"')) return {rows: [[q.text.includes('"is_archived"') ? false : 'retained']]};
    return {rows: []};
  });
  const result = await humanMessagePost({space_id: 'room', content: 'Hello', idempotency_key: 'lost'}, ctx);
  assert.equal(result.isError, true);
  assert.equal(result.content[0]!.text, 'Message destination unavailable');
  assert.ok(!queries.some(q => /^(insert|update)/i.test(q.trim())));
  console.log({postBeforeDenial: queries.length, deliveryLocks: queries.filter(q => /for share/i.test(q)).length});
});

test('a direct message rechecks both people before creating a conversation', async t => {
  const statements: string[] = [];
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    statements.push(q.text);
    if (q.text.includes('from "org_members"')) return {rows: [['membership','member']]};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['member','human',false]]};
    if (q.text.includes('FROM org_members om')) return {rows: [{id: 'other', name: 'Person'}]};
    return {rows: []};
  });
  const result = await humanSendMessage({user_id: 'other', content: 'Hi'}, ctx);
  assert.equal(result.isError, true);
  assert.match(statements.at(-1)!, /sender.is_active.*recipient.is_active.*FOR SHARE OF sender, recipient/s);
  assert.ok(!statements.some(q => /^(insert|update)/i.test(q.trim())));
});
