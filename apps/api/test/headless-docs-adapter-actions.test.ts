import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { db, type DbTransaction } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { mcpIntent } from '../src/lib/mcp-intent.js';
import { writeScope } from '../src/lib/mcp-tools/human/idempotency.js';
import { docsTools, documentTransaction } from '../src/lib/mcp-tools/human/domains/docs.js';
import * as tools from '../src/lib/mcp-tools/documents.js';
import { documentComments, documents, drives } from '@deft/db/documents';
import { commentRequestKey } from '../src/lib/document-comments.js';

const ctx = { org_id: 'org', user_id: 'member', role: 'member' as const, principal_kind: 'human' as const,
  token_id: 'token', scopes: ['write:workspace', 'read:workspace'] };
const secret = createHmac('sha256', env.JWT_SECRET).update('workspace-receipts-v1').digest();
const comment = { document_id: 'doc', body_markdown: 'private' };
const edit = { document_id: 'doc', summary: 'private', ops: [{ op: 'append', markdown: 'text' }] };
const sheet = { document_id: 'doc', summary: 'private', ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 2 }] }] };
const archive = { note_id: 'doc' };

test('an arbitrary legacy comment key is payload-dependent and cannot prove absence for a changed request', () => {
  const scope = ['person', 'member', 'client', 'any phrase / arbitrary:α'];
  const key = commentRequestKey('org', scope, comment);
  assert.ok(key);
  assert.notEqual(key, commentRequestKey('org', scope, { ...comment, body_markdown: 'changed' }));
});

for (const [name, input] of [['document_comment', comment], ['note_archive', archive],
  ['document_edit', edit], ['sheet_write_cells', sheet]] as const) {
  test(name + ' projects only a verified receipt under current access', async t => {
    const id = name === 'note_archive' ? 'doc' : 'resource';
    const receipt = { ...mcpIntent(secret, writeScope(name, 'retry', ctx), input), resource_id: id };
    const base = [[{ role: 'member' }], [{ scopes: ctx.scopes }], [receipt]];
    const rows: unknown[][] = [...base, ...(name === 'note_archive' ? [] : [[{
      id, document_id: 'doc', title: 'live', reason: 'request_suggest', params: { mcp_landing_reason: 'request_suggest' },
    }]]), ...base, ...(name === 'note_archive' ? [] : [[]]), ...base, ...base];
    const tx = {
      execute: async () => ({ rows: [{ acquired: true }] }),
      select: () => {
        const query = { from: () => query, innerJoin: () => query, where: () => query,
          for: () => rows.shift(), limit: () => rows.shift() };
        return query;
      },
    };
    t.mock.method(db, 'transaction', async (fn: (client: unknown) => Promise<unknown>) => fn(tx));
    const handler = docsTools.find(tool => tool.name === name)!.handler;
    const args = { ...input, idempotency_key: 'retry' };
    const visible = await handler(args, ctx);
    assert.equal(visible.isError, false, visible.content[0]!.text);
    const data = JSON.parse(visible.content[0]!.text);
    if (name === 'note_archive') assert.deepEqual(data, { archived: true });
    else if (name === 'document_comment') assert.equal(data.comment_id, id);
    else assert.deepEqual([data.landing, data.action_id, data.reason], ['suggest', id, 'request_suggest']);
    for (const actor of [ctx, { ...ctx, scopes: ['write:workspace'] }]) {
      const answer = await handler(args, actor);
      assert.doesNotMatch(answer.content[0]!.text, /resource|private|live|document_id|action_id|url/);
    }
    assert.match((await handler({ ...args, extra: 1 }, ctx)).content[0]!.text, /IDEMPOTENCY_CONFLICT/);
    assert.equal(rows.length, 0);
  });
}

test('archive enters the locked domain writer and refuses a missing target', async () => {
  const reads: string[] = [];
  const tx = { select() {
    const query = { from: () => query, where: () => query, limit: () => { reads.push('read'); return []; } };
    return query;
  } } as unknown as DbTransaction;
  await assert.rejects(documentTransaction('note_archive', archive, ctx).effect(tx), { code: 'NOT_FOUND' });
  assert.equal(reads.length, 2);
});

test('action effects reject malformed inputs before any write', async () => {
  for (const tool of ['document_edit', 'sheet_write_cells', 'document_comment'] as const) {
    const adapter = tools.documentActionTransaction(tool, {}, ctx);
    await assert.rejects(adapter.effect({} as DbTransaction), { code: 'VALIDATION_ERROR' });
    assert.deepEqual(await adapter.compatibility(), { status: 'unknown' });
  }
});

test('thread creation locks the actor, drive and document, then checks the role before inserting', async t => {
  const trace: string[] = [];
  let role = 'view';
  let inserted: Record<string, unknown> | undefined;
  const tx = {
    execute: async () => {
      trace.push('execute');
      return { rows: [{ role }] };
    },
    select: () => {
      let table: unknown;
      const read = () => {
        trace.push('select');
        if (table === documents) return [{ id: 'doc', drive_id: 'drive', kind: 'document', created_by: 'member' }];
        if (table === drives) return [{ id: 'drive', kind: 'open' }];
        if (table === documentComments) return [{ author: 'member' }];
        return [{ role: 'member' }];
      };
      const query = {
        from: (value: unknown) => { table = value; return query; },
        where: () => query, leftJoin: () => query, limit: () => query,
        for: read, then: (resolve: (rows: unknown[]) => unknown) => resolve(read()),
      };
      return query;
    },
    insert: (table: unknown) => ({ values: (row: Record<string, unknown>) => {
      assert.equal(table, documentComments);
      trace.push('insert');
      inserted = row;
    } }),
  } as unknown as DbTransaction;
  const adapter = tools.documentActionTransaction('document_comment', comment, ctx);
  await assert.rejects(adapter.effect(tx), { code: 'FORBIDDEN_ROLE' });
  assert.equal(inserted, undefined);
  assert.equal(trace.length, 8);
  role = 'comment';
  trace.length = 0;
  const id = await adapter.effect(tx);
  assert.ok(id);
  assert.deepEqual({ ...(inserted as Record<string, unknown> | undefined) }, {
    id, org_id: 'org', document_id: 'doc', block_id: null, anchor: null, author_user_id: 'member',
    body_text: 'private', body_json: (inserted as Record<string, unknown> | undefined)?.body_json, request_key: null,
  });
  assert.equal(trace.indexOf('insert'), 8);
  assert.equal(trace.length, 13);
  t.diagnostic('comment, own document, zero recipients, effect only: ' + trace.length);
});

test('a human edit cannot insert an action before obtaining edit access', async () => {
  for (const [tool, payload] of [['document_edit', edit], ['sheet_write_cells', sheet]] as const) {
    const tx = {
      execute: async () => ({ rows: [{ role: 'comment' }] }),
      select: () => {
        const query = { from: () => query, where: () => query,
          limit: () => ({ for: () => [{ role: 'member' }], then: (resolve: (rows: unknown[]) => unknown) => resolve([{ drive_id: 'drive' }]) }),
          for: () => [{ id: 'doc', drive_id: 'drive', kind: tool === 'document_edit' ? 'document' : 'spreadsheet' }] };
        return query;
      },
    } as unknown as DbTransaction;
    await assert.rejects(tools.documentActionTransaction(tool, payload, ctx).effect(tx), { code: 'FORBIDDEN_ROLE' });
  }
});
