import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { db, type DbTransaction } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { mcpIntent } from '../src/lib/mcp-intent.js';
import { wasReplayed, withIdempotency, writeScope } from '../src/lib/mcp-tools/human/idempotency.js';
import { docsTools, documentTransaction } from '../src/lib/mcp-tools/human/domains/docs.js';
import * as tools from '../src/lib/mcp-tools/documents.js';
import { documentComments, documents, drives } from '@deft/db/documents';
import { users, agentActions } from '@deft/db/schema';
import { proposePersonalEdit } from '../src/lib/document-suggestions.js';
import { DocumentRefusal } from '../src/lib/documents.js';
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

const unavailable = { isError: true, content: [{ type: 'text', text: JSON.stringify({
  code: 'TOOL_UNAVAILABLE', error: 'This tool is not available yet.',
}) }] };

for (const [name, input, direct] of [
  ['document_edit', edit, tools.humanDocumentEdit],
  ['sheet_write_cells', sheet, tools.humanSheetWriteCells],
  ['document_comment', comment, tools.humanDocumentComment],
] as const) {
  test(name + ' is unavailable before input, receipts, effects or delivery', async t => {
    const handler = docsTools.find(tool => tool.name === name)!.handler;
    assert.equal(handler, direct);
    const stored = { ...mcpIntent(secret, writeScope(name, 'stored', ctx), input), resource_id: 'secret' };
    const rows = [[{ role: 'member' }], [{ scopes: ctx.scopes }], [stored], [{ id: 'secret' }]];
    const host = t.mock.method(db, 'transaction', async (work: (client: unknown) => Promise<unknown>) => work({
      execute: async () => ({ rows: [{ acquired: true }] }),
      select: () => {
        const q = { from: () => q, innerJoin: () => q, where: () => q, for: () => rows.shift(), limit: () => rows.shift() };
        return q;
      },
    }));
    const delivery = t.mock.method(db, 'select', () => assert.fail('unexpected delivery read'));
    const oauth = { ...ctx, principal_kind: 'oauth' as const, client_id: 'client', grant_id: 'grant' };
    for (const actor of [ctx, oauth, { ...ctx, scopes: ['write:workspace'] }]) {
      for (const args of [input, { ...input, idempotency_key: 'stored' }, { ...input, idempotency_key: 'new' },
        { ...input, mode: 'direct', confirmed: true, idempotency_key: 'stored' }, { idempotency_key: null },
        new Proxy({}, { get() { throw Error('input must not be inspected'); } })]) {
        const result = await handler(args, actor);
        assert.deepEqual(result, unavailable);
        assert.equal(wasReplayed(result), false);
      }
      const refused = await handler(input, { ...actor, scopes: ['read:workspace'] });
      assert.equal(JSON.parse(refused.content[0]!.text).code, 'SCOPE_MISSING');
    }
    assert.equal(host.mock.callCount(), 0);
    assert.equal(delivery.mock.callCount(), 0);
    assert.equal(rows.length, 4);
    assert.equal(rows[2]![0], stored);
  });
}

for (const [name, input] of [['document_comment', comment], ['note_archive', archive],
  ['document_edit', edit], ['sheet_write_cells', sheet]] as const) {
  test(name + ' independent adapter projects only a verified receipt under current access', async t => {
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
    // Keep the independent transaction tests even while public action calls are withheld.
    const handler = name === 'note_archive' ? docsTools.find(tool => tool.name === name)!.handler
      : (args: Record<string, unknown>, actor: typeof ctx) => withIdempotency(name, args, actor,
        async () => assert.fail('expected receipt'), { transaction: tools.documentActionTransaction(name, args, actor) });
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

test('archive refuses before traversal even with caller assertions', async () => {
  for (const extra of [{}, { title: 123 }, { preview: true }, { confirmed: true, manifest: 'unsigned' }]) {
    await assert.rejects(documentTransaction('note_archive', { ...archive, ...extra }, ctx).effect({} as DbTransaction),
      { code: 'PREVIEW_REQUIRED' });
  }
});

test('invalid comment anchors and bodies fail before target locks', async () => {
  for (const extra of [{ body_markdown: ' ' }, { range: 'A1', quote: 'x' }, { cell_ref: 'A1', block_id: 'b' },
    { range: 'A1', cell_ref: 'A1' }]) {
    await assert.rejects(tools.documentActionTransaction('document_comment', { ...comment, ...extra }, ctx)
      .effect({} as DbTransaction), { code: 'VALIDATION_ERROR' });
  }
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
  assert.equal(trace.length, 9);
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

test('a hidden spreadsheet never discloses its kind through either edit tool', async t => {
  const previous = process.env.DEFT_SHEETS_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = previous;
  });
  for (const enabled of ['false', 'true']) {
    process.env.DEFT_SHEETS_ENABLED = enabled;
    for (const [name, payload] of [['document_edit', edit], ['sheet_write_cells', sheet]] as const) {
      for (const role of ['view', 'edit']) {
        const tx = {
          execute: async () => ({ rows: [{ role }] }),
          select: () => {
            const row = { id: 'doc', drive_id: 'drive', kind: 'spreadsheet', role: 'member' };
            const query = { from: () => query, where: () => query, for: () => [row], limit: () => query,
              then: (resolve: (rows: unknown[]) => unknown) => resolve([row]) };
            return query;
          },
        } as unknown as DbTransaction;
        if (enabled === 'true' && name === 'sheet_write_cells' && role === 'edit') continue;
        await assert.rejects(tools.documentActionTransaction(name, payload, ctx).effect(tx),
          { code: enabled === 'false' ? 'NOT_FOUND' : role === 'view' ? 'FORBIDDEN_ROLE' : 'WRONG_DOCUMENT_KIND' });
      }
    }
  }
});

test('unreadable live content is a typed proposal refusal before any suggestion insert', async () => {
  const tx = {
    execute: async () => ({ rows: [{ role: 'edit' }] }),
    select: () => {
      let table: unknown;
      const read = () => {
        if (table === users) return [{ kind: 'human' }];
        if (table === drives) return [{ kind: 'open', id: 'drive' }];
        if (table === documents) return [{ kind: 'document', drive_id: 'drive', id: 'doc', revision: 3, ydoc_state: Buffer.from([255]) }];
        return [{ role: 'member' }];
      };
      const query = {
        from: (value: unknown) => { table = value; return query; },
        where: () => query, limit: () => query, for: read,
        then: (resolve: (rows: unknown[]) => unknown) => resolve(read()),
      };
      return query;
    },
    insert: (table: unknown) => {
      assert.equal(table, agentActions);
      return { values: () => ({ returning: () => [{ id: 'action' }] }) };
    },
  } as unknown as DbTransaction;
  await assert.rejects(proposePersonalEdit(tx, {
    orgId: 'org', userId: 'member', documentId: 'doc', edit: { kind: 'document', ops: [{ op: 'append', markdown: 'x' }] },
    decide: async () => ({ summary: 'change', mcp_landing_reason: 'request_suggest' }),
  }), error => error instanceof DocumentRefusal && error.code === 'INVALID_CONTENT' && error.status === 409);
});

test('escaped action titles and long references stay within a compact tool result', () => {
  for (const title of ['\u0001'.repeat(500), '\"'.repeat(130), 'a'.repeat(500)]) {
    const full = { ...tools.compactDocumentTitle(title), action_id: 'a'.repeat(256), url: 'b'.repeat(256) };
    const result = tools.compactDocumentAnswer(full, { landing: 'suggest' });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 750);
  }
});

test('only a still-authorized commenter can distinguish a move from lost access', async () => {
  let role: string | null = 'edit';
  const tx = {
    execute: async () => ({ rows: [{ role }] }),
    select: () => {
      let table: unknown;
      const query = {
        from: (value: unknown) => { table = value; return query; },
        where: () => query, limit: () => query,
        for: () => table === documents ? [{ id: 'doc', drive_id: 'new' }] : [{ role: 'member', id: 'old', kind: 'open' }],
        then: (resolve: (rows: unknown[]) => unknown) => resolve([{ drive_id: 'old' }]),
      };
      return query;
    },
  } as unknown as DbTransaction;
  await assert.rejects(tools.documentActionTransaction('document_comment', comment, ctx).effect(tx),
    { code: 'CONFLICT', status: 409 });
  role = null;
  await assert.rejects(tools.documentActionTransaction('document_comment', comment, ctx).effect(tx),
    { code: 'NOT_FOUND', status: 404 });
  role = 'view';
  await assert.rejects(tools.documentActionTransaction('document_comment', comment, ctx).effect(tx),
    { code: 'FORBIDDEN_ROLE', status: 403 });
});

test('malformed proposal operations fail before looking up a target', async () => {
  for (const kind of ['document', 'spreadsheet'] as const) {
    await assert.rejects(proposePersonalEdit({} as DbTransaction, {
      orgId: 'org', userId: 'member', documentId: 'doc', edit: { kind, ops: [] },
      decide: async () => assert.fail('unexpected landing'),
    }), error => error instanceof DocumentRefusal && error.status === 400);
  }
});

test('action replay keeps authorized IDs even when a title needs extensive escaping', async () => {
  const document_id = '75f7fb65-4911-461e-86d9-a45183516f10';
  const actionId = '1cbedf70-3d0a-4a97-bbba-3530da315aea';
  const tx = { select() {
    const query = { from: () => query, innerJoin: () => query, where: () => query,
      limit: () => [{ title: '"'.repeat(149), params: {} }] };
    return query;
  } } as unknown as DbTransaction;
  const result = await tools.documentActionTransaction('document_edit', { ...edit, document_id }, ctx).project(tx, actionId);
  const data = JSON.parse(result.content[0]!.text);
  assert.equal(data.document_id, document_id);
  assert.equal(data.action_id, actionId);
  assert.equal(data.url, '/d/' + document_id);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 700);
});

test('OAuth action replays check expiry after the target query', async t => {
  const actor = { ...ctx, principal_kind: 'oauth' as const, client_id: 'client', grant_id: 'grant' };
  const expires = new Date(Date.now() + 60_000);
  const clock = t.mock.method(Date, 'now', () => expires.getTime() - 1);
  for (const name of ['document_comment', 'document_edit', 'sheet_write_cells'] as const) {
    clock.mock.mockImplementation(() => expires.getTime() - 1);
    const tx = { select() {
      const query = { from: () => query, innerJoin: () => query, where: () => query,
        for: () => [{ scopes: ctx.scopes, grant: ctx.scopes, expires }],
        limit: () => { clock.mock.mockImplementation(() => expires.getTime()); return [{ title: 'secret' }]; } };
      return query;
    } } as unknown as DbTransaction;
    const adapter = tools.documentActionTransaction(name, edit, actor);
    assert.equal(await adapter.authorize(tx), true);
    await assert.rejects(adapter.project(tx, 'action'), { code: 'FORBIDDEN' });
  }
});

test('personal descriptions disclose held edits and retry limits without changing employee schemas', () => {
  for (const name of ['document_create', 'document_edit', 'sheet_write_cells', 'document_comment']) {
    const text = tools.HUMAN_DOCUMENT_TOOL_DESCRIPTIONS[name]!;
    if (name === 'document_create') {
      assert.match(text, /128/);
      assert.match(text, /UNKNOWN_COMPLETION/);
    } else {
      assert.equal(text, 'This tool is not available yet.');
    }
    assert.doesNotMatch(text, /straight in|posted now/);
    const original = tools.documentToolSchemas({}).find(tool => tool.name === name)!;
    assert.match(JSON.stringify(original.inputSchema), /"maxLength":300/);
  }
});

test('personal note guidance never recommends a withheld action', () => {
  for (const tool of docsTools.filter(tool => tool.name.startsWith('note_'))) {
    assert.doesNotMatch(JSON.stringify(tool.schema?.()), /document_edit|sheet_write_cells|document_comment/);
  }
});
