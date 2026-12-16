import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HumanToolContext } from '../src/lib/mcp-tools/human/shared.js';
import { docFavorites, noteDocumentMap, documents, documentSpreadsheets, driveMembers, drives, documentShares } from '@deft/db/documents';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { mcpTokens, users, orgMembers } from '@deft/db/schema';
import { db, type DbTransaction } from '../src/lib/db.js';
import { docsTools, documentTransaction } from '../src/lib/mcp-tools/human/domains/docs.js';
import { mcpIntent } from '../src/lib/mcp-intent.js';
import { writeScope } from '../src/lib/mcp-tools/human/idempotency.js';
import { env } from '../src/lib/env.js';
import { createHmac } from 'node:crypto';

const ctx = { org_id: 'org', user_id: 'user', role: 'member' as const, principal_kind: 'human' as const,
  token_id: 'personal', scopes: ['write:workspace', 'read:workspace'] };
const args = { title: 'original', idempotency_key: 'create' };
const call = (name: string, input: Record<string, unknown>, actor: HumanToolContext = ctx) =>
  docsTools.find(tool => tool.name === name)!.handler(input, actor);

// Every read must go through the supplied transaction. No pool or live DB.
function fake(t: import('node:test').TestContext, reads: unknown[][], acquired = true) {
  const queries: string[] = [];
  const tx = {
    execute: async () => {
      queries.push('lock');
      return { rows: [{ acquired }] };
    },
    select: () => {
      const read = () => { queries.push('read'); return reads.shift() ?? []; };
      const query = { from: () => query, innerJoin: () => query, where: () => query, for: read,
        limit: () => ({ for: read, then: (resolve: (rows: unknown[]) => unknown) => resolve(read()) }) };
      return query;
    },
  };
  t.mock.method(db, 'transaction', async (run: (client: unknown) => Promise<unknown>) => run(tx));
  t.mock.method(db, 'select', () => { queries.push('pool'); throw new Error('unexpected pool read'); });
  return queries;
}
const member = [{ role: 'member' }];
const credential = [{ scopes: ctx.scopes }];

test('all person writers require a credential family before touching a target', async t => {
  const queries = fake(t, []);
  for (const name of ['document_create', 'note_create', 'note_update', 'note_archive',
    'document_edit', 'sheet_write_cells', 'document_comment']) {
    const result = await call(name, { ...args, note_id: 'note', document_id: 'doc', body_markdown: 'body' },
      { ...ctx, principal_kind: undefined });
    assert.match(result.content[0]!.text, /FORBIDDEN/, name);
  }
  assert.deepEqual(queries, []);
});

test('an unkeyed create checks live membership and token before calling the creator', async t => {
  const queries = fake(t, [member, []]);
  assert.match((await call('document_create', { title: 'new' })).content[0]!.text, /FORBIDDEN/);
  assert.deepEqual(queries, ['lock', 'lock', 'read', 'read']);
});

test('unknown legacy completion cannot enter the old writer or return an invented success', async t => {
  const queries = fake(t, [member, credential, []]);
  assert.match((await call('document_create', args)).content[0]!.text, /UNKNOWN_COMPLETION/);
  assert.deepEqual(queries, ['lock', 'read', 'read', 'read']);
});

test('busy requests still check role before returning lock status', async t => {
  const queries = fake(t, [[{ role: 'guest' }], member, credential], false);
  assert.match((await call('document_create', args)).content[0]!.text, /FORBIDDEN/);
  assert.match((await call('document_create', args)).content[0]!.text, /INTENT_BUSY/);
  assert.deepEqual(queries, ['lock', 'read', 'lock', 'read', 'read']);
});

test('create replay reprojects live title, hides revoked targets and checks input before target lookup', async t => {
  const secret = createHmac('sha256', env.JWT_SECRET).update('workspace-receipts-v1').digest();
  const receipt = [{ ...mcpIntent(secret, writeScope('document_create', 'create', ctx), { title: 'original' }), resource_id: 'doc' }];
  const base = [member, credential, receipt];
  const queries = fake(t, [...base, [{ id: 'doc', kind: 'document', title: 'renamed' }], ...base, [], ...base, ...base]);
  const visible = await call('document_create', args);
  assert.deepEqual(JSON.parse(visible.content[0]!.text), { created: true, title: 'renamed', document_id: 'doc', url: '/d/doc' });
  for (const actor of [ctx, { ...ctx, scopes: ['write:workspace'] }]) {
    assert.deepEqual(JSON.parse((await call('document_create', args, actor)).content[0]!.text), { created: true });
  }
  assert.match((await call('document_create', { ...args, drive_id: 'other' })).content[0]!.text, /IDEMPOTENCY_CONFLICT/);
  assert.equal(queries.length, 18);
});

test('OAuth refresh retains the same intent, rotation and actor changes do not', async t => {
  const actor = { ...ctx, principal_kind: 'oauth' as const, token_id: 'first', client_id: 'client', grant_id: 'grant' };
  const secret = createHmac('sha256', env.JWT_SECRET).update('workspace-receipts-v1').digest();
  const intent = (viewer: HumanToolContext) => mcpIntent(secret, writeScope('document_create', 'create', viewer), { title: args.title });
  const renewed = { ...actor, token_id: 'second' };
  assert.deepEqual(intent(actor), intent(renewed));
  for (const change of [{ grant_id: 'new' }, { client_id: 'new' }, { org_id: 'new' }, { user_id: 'new' }, ctx]) {
    assert.notEqual(intent(actor).id, intent({ ...actor, ...change }).id);
  }
  const grant = { scopes: ctx.scopes, grant: ctx.scopes, expires: new Date(Date.now() + 60_000) };
  fake(t, [member, [grant], [grant], [{ ...intent(actor), resource_id: 'sheet' }], [{ kind: 'spreadsheet', title: 'current' }],
    member, [{ ...grant, grant: ['read:workspace'] }], member, [{ ...grant, expires: new Date(0) }], member, []]);
  const replay = await call('document_create', args, renewed);
  assert.equal(JSON.parse(replay.content[0]!.text).kind, 'spreadsheet');
  for (let i = 0; i < 3; i++) assert.match((await call('document_create', args, renewed)).content[0]!.text, /FORBIDDEN/);
});

test('required keys are never trimmed or truncated and historical action misses never re-execute', async t => {
  const queries = fake(t, Array.from({ length: 3 }, () => [member, credential, []]).flat());
  for (const tool of ['document_edit', 'sheet_write_cells', 'document_comment']) {
    assert.match((await call(tool, {})).content[0]!.text, /IDEMPOTENCY_KEY_REQUIRED/);
    for (const key of [' bad', 'a'.repeat(129), '']) {
      assert.match((await call(tool, { idempotency_key: key })).content[0]!.text, /VALIDATION_ERROR/);
    }
    assert.match((await call(tool, args)).content[0]!.text, /UNKNOWN_COMPLETION/);
  }
  assert.equal(queries.length, 12);
});

test('unsupported mixed note edits do not commit a partial title, pin or suggestion', async t => {
  const queries = fake(t, [member, credential]);
  const result = await call('note_update', { note_id: 'doc', title: 'other', content: 'other', is_pinned: true });
  assert.match(result.content[0]!.text, /UNSUPPORTED_IN_CLIENT/);
  assert.deepEqual(queries, ['lock', 'lock', 'read', 'read']);
});

test('write-only no-op retries return only updated false', async t => {
  const secret = createHmac('sha256', env.JWT_SECRET).update('workspace-receipts-v1').digest();
  const input = { note_id: 'doc' };
  const receipt = { ...mcpIntent(secret, writeScope('note_update', 'noop', ctx), input), resource_id: 'doc' };
  const queries = fake(t, [member, credential, [receipt]]);
  const result = await call('note_update', { ...input, idempotency_key: 'noop' }, { ...ctx, scopes: ['write:workspace'] });
  assert.deepEqual(JSON.parse(result.content[0]!.text), { updated: false });
  assert.equal(queries.length, 4);
});

test('creation exercises the real drive guard, document and sheet writers in order', async t => {
  const previous = process.env.DEFT_SHEETS_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = previous;
  });
  for (const kind of ['document', 'spreadsheet']) {
    const writes: unknown[] = [];
    const trace: string[] = [];
    let role = 'view';
    const tx = {
      execute: async () => { trace.push('lock/role'); return { rows: [{ role, shared: false }] }; },
      select: () => {
        let current: unknown;
        const query = {
          from: (table: unknown) => { current = table; return query; }, where: () => query, limit: () => query,
          for: (lock: string) => {
            trace.push(lock);
            return lock === 'update' ? [{ id: 'drive', kind: 'personal', owner_user_id: 'user' }] : [{ role: 'member', scopes: ctx.scopes }];
          },
          then: (resolve: (rows: unknown[]) => unknown) => {
            trace.push('read');
            resolve(current === driveMembers ? [] : [{ last: 1, kind, title: 'created' }]);
          },
        };
        return query;
      },
      insert: (table: unknown) => ({
        values: (values: Record<string, unknown>) => {
          trace.push('insert');
          writes.push(table);
          if (table === documentSpreadsheets) assert.equal(values.document_id, 'doc');
          else assert.deepEqual([values.org_id, values.created_by, values.kind, values.icon, values.drive_id], ['org', 'user', kind, undefined, 'drive']);
          return { returning: () => [{ id: 'doc' }] };
        },
      }),
    } as unknown as DbTransaction;
    const adapter = documentTransaction('document_create', { title: 'created', icon: ' pin ', drive_id: ' drive ', folder_id: null, parent_document_id: null, kind }, ctx);
    if (kind === 'spreadsheet') {
      process.env.DEFT_SHEETS_ENABLED = 'false';
      await assert.rejects(adapter.effect(tx), { code: 'FEATURE_DISABLED' });
      assert.deepEqual(trace, []);
    }
    process.env.DEFT_SHEETS_ENABLED = 'true';
    assert.equal(await adapter.authorizeUnkeyed(tx), true);
    await assert.rejects(adapter.effect(tx), { code: 'FORBIDDEN_ROLE' });
    assert.deepEqual(writes, []);
    trace.length = 0;
    role = 'edit';
    assert.equal(await adapter.authorizeUnkeyed(tx), true);
    const id = await adapter.effect(tx);
    assert.equal(id, 'doc');
    const projected = JSON.parse((await adapter.project(tx, id)).content[0]!.text);
    assert.equal(projected.document_id, 'doc');
    assert.equal(projected.kind ?? 'document', kind);
    assert.deepEqual(writes, kind === 'document' ? [documents] : [documents, documentSpreadsheets]);
    assert.equal(trace.length, kind === 'document' ? 11 : 12);
    t.diagnostic(kind + ' explicit drive, no images, through projection: ' + trace.length + ' statements');
    writes.length = 0;
    let transactions = 0;
    const host = t.mock.method(db, 'transaction', async (run: (client: DbTransaction) => Promise<unknown>) => {
      transactions++;
      await run(tx);
      throw new Error('lost reply');
    });
    const lost = await call('document_create', { title: 'created', icon: ' pin ', drive_id: ' drive ', folder_id: null, parent_document_id: null, kind });
    assert.match(lost.content[0]!.text, /UNKEYED_COMPLETION_UNKNOWN/);
    assert.equal(transactions, 1);
    assert.equal(writes.filter(table => table === documents).length, 1);
    host.mock.restore();
  }
});

test('transaction faults return a fixed error without internal detail', async t => {
  t.mock.method(db, 'transaction', async () => { throw new Error('fixture private detail'); });
  for (const input of [args, { title: 'create' }]) {
    const result = await call('document_create', input);
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0]!.text, /fixture private detail/);
    assert.match(result.content[0]!.text, /UNKNOWN_COMPLETION|Server error/);
  }
});

test('credentials and intent comparison precede domain validation', async t => {
  const secret = createHmac('sha256', env.JWT_SECRET).update('workspace-receipts-v1').digest();
  const receipt = { ...mcpIntent(secret, writeScope('document_create', 'create', ctx), { title: 'original' }), resource_id: 'doc' };
  fake(t, [member, [], member, credential, [receipt]]);
  for (const [input, code] of [[{ title: 123 }, 'FORBIDDEN'], [{ ...args, title: 123 }, 'IDEMPOTENCY_CONFLICT']] as const) {
    const result = await call('document_create', input);
    assert.equal(JSON.parse(result.content[0]!.text).code, code);
  }
});

test('metadata validation matches web limits before locks', async () => {
  for (const tool of ['note_create', 'document_create', 'note_update'] as const) {
    for (const fields of [{ title: 'x'.repeat(501) }, { title: 7 }, { icon: ' ' }, { icon: 'a'.repeat(65) },
      { icon: 2 }, { is_pinned: 'true' }]) {
      if (tool === 'document_create' && !('title' in fields)) continue;
      await assert.rejects(documentTransaction(tool, { title: 'ok', note_id: 'id', ...fields }, ctx)
        .effect({} as DbTransaction), { code: 'VALIDATION_ERROR' });
    }
    for (const icon of [null, ' a ', ' ' + 'a'.repeat(64)]) {
      const stop = new Proxy({}, { get() { throw new Error('entered service'); } });
      await assert.rejects(documentTransaction(tool, { note_id: 'id', drive_id: 'drive', title: 'x'.repeat(500) + ' ', icon }, ctx)
        .effect(stop as DbTransaction), /entered service/);
    }
  }
});

test('dense note writes read only metadata and point to a separate content read', async () => {
  for (const kind of ['document', 'spreadsheet']) {
    const tx = { select(fields: object) {
      assert.deepEqual(Object.keys(fields).sort(), ['kind', 'title']);
      const query = { from: () => query, where: () => query, limit: () => [{ kind, title: '\u0001'.repeat(500) }] };
      return query;
    } } as unknown as DbTransaction;
    const answer = await documentTransaction('note_update', { is_pinned: true }, ctx).project(tx, 'doc');
    const text = answer.content[0]!.text;
    assert.ok(Buffer.byteLength(text) <= 750);
    assert.equal(JSON.parse(text).note.read_tool, kind === 'document' ? 'document_get' : 'sheet_read_range');
    assert.equal(JSON.parse(text).note.title_omitted, true);
  }
});

test('archive checks live authority but never enters a target transaction step', async t => {
  const trace = fake(t, [member, [], member, credential]);
  for (const code of ['FORBIDDEN', 'PREVIEW_REQUIRED']) {
    const answer = await call('note_archive', { note_id: 'doc', confirmed: true, title: 12 });
    assert.equal(answer.isError, true);
    assert.equal(JSON.parse(answer.content[0]!.text).code, code);
  }
  assert.deepEqual(trace, ['lock', 'lock', 'read', 'read', 'lock', 'lock', 'read', 'read']);
});

test('shared note placement requires trusted review before preparation or lookup', async t => {
  const trace = fake(t, Array.from({ length: 6 }, () => [member, credential]).flat());
  for (const visibility of ['org', 'space']) {
    for (const extra of [{}, { confirmed: true }, { dry_run: true, plan_token: 'untrusted' }]) {
      const result = await call('note_create', { visibility, visibility_space_id: 'chat', is_pinned: true,
        content: '<img src="file:private">', ...extra });
      assert.equal(JSON.parse(result.content[0]!.text).code, 'PREVIEW_REQUIRED');
    }
  }
  assert.deepEqual(trace, Array.from({ length: 6 }, () => ['lock', 'lock', 'read', 'read']).flat());
  await assert.rejects(documentTransaction('note_create', { visibility: 'org' }, { ...ctx, role: 'guest' })
    .effect({} as DbTransaction), { code: 'FORBIDDEN' });
});

test('legacy visibility clearing and missing scope return actionable failures', async t => {
  fake(t, [member, credential]);
  const result = await call('note_update', { note_id: 'doc', visibility_space_id: null });
  assert.match(JSON.parse(result.content[0]!.text).error, /sharing/);
  for (const tool of ['document_create', 'document_edit', 'note_update']) {
    const error = JSON.parse((await call(tool, {}, { ...ctx, scopes: [] })).content[0]!.text);
    assert.equal(error.code, 'SCOPE_MISSING');
    assert.match(error.error, /Missing MCP scope: write:workspace.*reconnect/i);
  }
});

test('escaping cannot displace an authorized note reference', async () => {
  const id = 'c925b8dc-0374-456d-8cf0-c3c68f5e1860';
  for (const title of ['"'.repeat(149), '\u0001'.repeat(49)]) {
    const tx = { select() {
      const query = { from: () => query, where: () => query, limit: () => [{ kind: 'document', title }] };
      return query;
    } } as unknown as DbTransaction;
    const result = await documentTransaction('note_create', {}, ctx).project(tx, id);
    const data = JSON.parse(result.content[0]!.text);
    assert.equal(data.document_id, id);
    assert.equal(data.note.read_tool, 'document_get');
    assert.equal(data.note.document_id, id);
    assert.equal(data.url, '/d/' + id);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 700);
  }
});

test('OAuth expiry during a projection rolls back the enclosing transaction', async t => {
  const actor = { ...ctx, principal_kind: 'oauth' as const, client_id: 'client', grant_id: 'grant' };
  const expires = new Date(Date.now() + 60_000);
  const clock = t.mock.method(Date, 'now', () => expires.getTime() - 1);
  const tx = {
    select() {
      const query = { from: () => query, innerJoin: () => query, where: () => query,
        for: () => [{ scopes: ctx.scopes, grant: ctx.scopes, expires }],
        limit: () => { clock.mock.mockImplementation(() => expires.getTime()); return [{ title: 'secret', kind: 'document' }]; } };
      return query;
    },
  } as unknown as DbTransaction;
  const adapter = documentTransaction('note_update', { note_id: 'id' }, actor);
  assert.equal(await adapter.authorize(tx), true);
  await assert.rejects(adapter.project(tx, 'id'), { code: 'FORBIDDEN' });
  await assert.rejects(adapter.effect(tx), { code: 'FORBIDDEN' });
});

test('disabled sheet creation refuses before parsing initial data or touching uploads', async t => {
  const previous = process.env.DEFT_SHEETS_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = previous;
  });
  process.env.DEFT_SHEETS_ENABLED = 'false';
  await assert.rejects(documentTransaction('document_create', { title: 'test', kind: 'spreadsheet',
    markdown: '<img src="file:private">', columns: 42 }, ctx).effect({} as DbTransaction), { code: 'FEATURE_DISABLED' });
});

test('expiry after a staged pin rolls back without starting projection', async t => {
  const actor = { ...ctx, principal_kind: 'oauth' as const, client_id: 'client', grant_id: 'grant' };
  const expires = new Date(Date.now() + 60_000);
  const clock = t.mock.method(Date, 'now', () => expires.getTime() - 1);
  const effects: string[] = [];
  const reads = [member, [{ scopes: ctx.scopes, grant: ctx.scopes, expires }], [], [{ id: 'drive' }], [{ id: 'doc' }]];
  const tx = {
    execute: async () => ({ rows: [] }),
    select: () => {
      const read = () => {
        if (!reads.length) throw new Error('projection must not run');
        return reads.shift();
      };
      const query = { from: () => query, innerJoin: () => query, where: () => query, for: read,
        limit: () => ({ for: read, then: (resolve: (rows: unknown) => unknown) => resolve(read()) }) };
      return query;
    },
    insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {
      effects.push('staged');
      clock.mock.mockImplementation(() => expires.getTime());
    } }) }),
  };
  t.mock.method(db, 'transaction', async (run: (client: unknown) => Promise<unknown>) => {
    try {
      const result = await run(tx);
      effects.push('commit');
      return result;
    } catch (error) {
      effects.push('rollback');
      throw error;
    }
  });
  const answer = await call('note_update', { note_id: 'doc', is_pinned: true }, actor);
  assert.equal(JSON.parse(answer.content[0]!.text).code, 'FORBIDDEN');
  assert.deepEqual(effects, ['staged', 'rollback']);
  assert.equal(reads.length, 0);
});

test('malformed placement never falls back to the default drive', async () => {
  for (const kind of ['document', 'spreadsheet']) {
    for (const key of ['drive_id', 'folder_id', 'parent_document_id']) {
      for (const value of ['', '   ', 5, false, 'x'.repeat(201), ...(key === 'drive_id' ? [null] : [])]) {
        const adapter = documentTransaction('document_create', { kind, title: 'new', [key]: value }, ctx);
        await assert.rejects(adapter.effect({} as DbTransaction), { code: 'VALIDATION_ERROR' });
      }
    }
    for (const value of [null, '', 'other']) {
      await assert.rejects(documentTransaction('document_create', { kind: value, title: 'new' }, ctx)
        .effect({} as DbTransaction), { code: 'VALIDATION_ERROR' });
    }
  }
});

function placementFixture(scenario: string) {
  const trace: string[] = [];
  const dialect = new PgDialect();
  const writes: Record<string, unknown>[] = [];
  const statements: string[] = [];
  const owner = scenario.startsWith('repair ') ? scenario.slice(7) : 'full';
  const hidden = ['hidden drive', 'linked only', 'unlinked', 'missing folder', 'view link'].includes(scenario);
  const tx = {
    execute: async (statement: SQL) => {
      const sql = dialect.sqlToQuery(statement).sql;
      statements.push(sql.includes('pg_advisory_xact_lock') ? 'room' : sql.includes('locked_account') ? 'account-share'
        : sql.includes('held_member') ? 'holder-membership' : sql.includes('held_employee') ? 'holder-employee'
        : sql.includes('AS can_hold') ? 'eligibility' : sql.includes('INSERT INTO drive_members') ? 'restore-owner'
        : sql.includes('AS shared') ? 'audience' : sql.includes('access_target_folder') ? 'folder-role'
        : sql.includes('AS role') ? 'writer-role' : 'other');
      if (sql.includes('AS can_hold')) return { rows: [{ can_hold: true }] };
      if (sql.includes('INSERT INTO drive_members')) trace.push('owner');
      if (sql.includes('private_path')) {
        trace.push('path');
        return { rows: [{ present: !scenario.includes('invalid'), private_path: scenario !== 'folder' }] };
      }
      if (sql.includes('access_folder_link.id AS link_id')) {
        trace.push('parent links');
        return { rows: scenario === 'linked parent' ? [{ link_id: 'link', space_id: 'team' }] : [] };
      }
      if (sql.includes('AS shared')) {
        trace.push('audience');
        const repaired = trace.includes('owner');
        const role = hidden ? null : ['read only', 'read link'].includes(scenario) ? 'view'
          : repaired || owner === 'team' ? 'full' : owner === 'missing' ? null : owner;
        return { rows: [{ role, owner_full: scenario !== 'downgraded during wait' && (repaired || owner === 'full'),
          shared: ['default', 'extra member', 'note', 'repair team'].includes(scenario) }] };
      }
      if (sql.includes('JOIN doc_folders access_target_folder')) {
        trace.push('folder role');
        const role = scenario === 'linked only' ? 'edit' : ['view link', 'read link'].includes(scenario) ? 'view' : null;
        return { rows: [{ role }] };
      }
      if (sql.includes('AS role')) return { rows: [{ role: 'full' }] };
      return { rows: [] };
    },
    select: (fields?: Record<string, unknown>) => {
      let table: unknown;
      let condition = '';
      const read = (lock?: string, config?: { skipLocked?: boolean }) => {
        statements.push(table === orgMembers ? 'actor-membership' : table === mcpTokens ? 'token' : table === users ? 'account-skip'
          : table === drives ? fields ? 'placement-lock' : 'drive-lock'
          : table === documents ? fields?.last ? 'position' : 'project' : 'other');
        if (table === orgMembers) return member;
        if (table === mcpTokens) return credential;
        if (table === users) {
          assert.equal(lock, 'no key update');
          assert.equal(config?.skipLocked, true);
          trace.push('account');
          return scenario === 'busy' ? [] : [{ id: 'user', has_home: scenario !== 'missing default' }];
        }
        if (table === drives) {
          trace.push('drive');
          assert.equal(lock, 'update');
          if (scenario === 'first' && !trace.includes('setup')) return [];
          if (condition.includes('owner_grant') && (owner !== 'full' || scenario === 'appeared')) return [];
          if (['busy', 'missing default', 'missing drive', 'frozen'].includes(scenario)) return [];
          return [{ id: 'drive', owner_user_id: 'user', kind: scenario.includes('open') ? 'open' : 'personal' }];
        }
        if (table === driveMembers) return ['default', 'extra member', 'note'].includes(scenario) ? [{ id: 'other' }] : [];
        if (table === documents) {
          trace.push('parent');
          if (scenario === 'hidden parent') return [];
          return [{ id: 'parent', title: 'private', last: 0, drive_id: scenario === 'wrong' || (scenario === 'moved' && trace.includes('drive')) ? 'other' : 'drive',
            kind: scenario === 'sheet parent' ? 'spreadsheet' : 'document' }];
        }
        if (table === documentShares) return scenario === 'parent' ? [{ id: 'share' }] : [];
        return [{ id: 'folder' }];
      };
      const query = { from: (value: unknown) => { table = value; return query; },
        where: (predicate: SQL) => { condition = dialect.sqlToQuery(predicate).sql; return query; },
        limit: () => query, for: read, then: (resolve: (rows: unknown[]) => unknown) => resolve(read()) };
      return query;
    },
    insert: (table: unknown) => ({ values: (input: Record<string, unknown>) => {
      statements.push(table === drives ? 'provision' : table === documentSpreadsheets ? 'sheet-insert' : 'document-insert');
      if (table === documentSpreadsheets) return {};
      if (table === drives) {
        assert.equal(scenario, 'first');
        assert.equal(input.owner_user_id, 'user');
        assert.equal(input.kind, 'personal');
        return { onConflictDoNothing: () => { trace.push('setup'); } };
      }
      assert.equal(table, documents);
      writes.push(input);
      return { returning: () => [{ id: 'new', ...input }] };
    } }),
  } as unknown as DbTransaction;
  return { tx, trace, writes, statements };
}

test('shared destinations stop before conversion and sheet setup, including inherited links', async () => {
  for (const scenario of ['open', 'extra member', 'default', 'parent', 'linked parent', 'folder', 'note', 'linked only']) {
    for (const kind of ['document', 'spreadsheet']) {
      if (kind === 'spreadsheet' && (scenario.includes('parent') || scenario === 'note')) continue;
      const { tx, trace, writes } = placementFixture(scenario);
      const input = { title: 'new', kind, confirmed: true, plan_token: 'untrusted',
        ...(scenario === 'default' || scenario === 'note' ? {} : { drive_id: 'drive' }),
        ...(scenario.includes('parent') ? { parent_document_id: 'parent' } : {}),
        ...(['folder', 'linked only'].includes(scenario) ? { folder_id: 'folder' } : {}),
        ...(kind === 'document' ? { markdown: '<img src="file:private">' } : { columns: 123 }) };
      await assert.rejects(documentTransaction(scenario === 'note' ? 'note_create' : 'document_create', input, ctx).effect(tx),
        { code: 'PREVIEW_REQUIRED', status: 409 }, scenario);
      assert.ok(trace.includes('drive'));
      if (scenario === 'folder') assert.ok(trace.includes('path'));
      if (scenario === 'linked parent') assert.ok(trace.includes('parent links'));
      assert.deepEqual(writes, []);
    }
  }
});

const placements = [
  ['read only', { drive_id: 'drive' }, 403, 'FORBIDDEN_ROLE', 'You need edit access to this drive'],
  ['missing drive', { drive_id: 'missing' }, 404, 'NOT_FOUND', 'Drive not found'],
  ['hidden drive', { drive_id: 'secret' }, 404, 'NOT_FOUND', 'Drive not found'],
  ['hidden parent', { drive_id: 'open', parent_document_id: 'secret' }, 404, 'NOT_FOUND', 'Document not found'],
  ['wrong', { drive_id: 'drive', parent_document_id: 'parent' }, 400, 'PARENT_NOT_IN_DRIVE'],
  ['moved', { parent_document_id: 'parent' }, 400, 'PARENT_NOT_IN_DRIVE'],
  ['invalid open', { drive_id: 'open', folder_id: 'missing' }, 400, 'FOLDER_NOT_IN_DRIVE'],
  ['missing default', { folder_id: 'missing' }, 400, 'FOLDER_NOT_IN_DRIVE'],
  ['sheet parent', { parent_document_id: 'parent' }, 400, 'WRONG_DOCUMENT_KIND'],
  ['busy', {}, 503, 'BUSY'],
  ['downgraded during wait', {}, 503, 'BUSY'],
  ['frozen', { drive_id: 'drive' }, 404, 'NOT_FOUND', 'Drive not found'],
  ['missing folder', { drive_id: 'drive', folder_id: 'absent' }, 404, 'NOT_FOUND', 'Drive not found'],
  ['unlinked', { drive_id: 'drive', folder_id: 'folder' }, 404, 'NOT_FOUND', 'Drive not found'],
  ['view link', { drive_id: 'drive', folder_id: 'folder' }, 403, 'FORBIDDEN_ROLE', 'You need edit access to this folder'],
  ['read link', { drive_id: 'drive', folder_id: 'folder' }, 403, 'FORBIDDEN_ROLE', 'You need edit access to this folder'],
] as const;

for (const [scenario, target, status, code, message] of placements) {
  test('placement refusal and serialized response for ' + scenario, async t => {
    const { tx, trace, writes } = placementFixture(scenario);
    const input = { ...target, title: 'new' };
    await assert.rejects(documentTransaction('document_create', input, ctx).effect(tx), { code, status, ...(message ? { message } : {}) });
    if (scenario === 'moved') assert.equal(trace.filter(x => x === 'parent').length, 2);
    t.mock.method(db, 'transaction', async (work: (reader: DbTransaction) => Promise<unknown>) => work(placementFixture(scenario).tx));
    const answer = await call('document_create', input);
    if (code === 'BUSY') assert.deepEqual(await call('note_create', input), answer);
    assert.ok(answer.isError);
    const body = JSON.parse(answer.content[0]!.text);
    assert.equal(body.code, code);
    if (message) assert.equal(body.error, message);
    if (code === 'BUSY') assert.deepEqual(body, { code, retryable: true,
      error: 'This attempt made no change. Retry with the same input and reuse the key if supplied.' });
    assert.doesNotMatch(answer.content[0]!.text, /secret/);
    assert.deepEqual(writes, []);
  });
}

test('private default, plain folder and parent bind the verified drive to the writer', async () => {
  for (const target of [{}, { folder_id: 'folder' }, { parent_document_id: 'parent' }]) {
    const { tx, trace, writes } = placementFixture('private');
    assert.equal(await documentTransaction('document_create', { title: 'new', ...target }, ctx).effect(tx), 'new');
    assert.equal(writes[0]?.drive_id, 'drive');
    if ('folder_id' in target) assert.ok(trace.includes('path'));
    if ('parent_document_id' in target) assert.ok(trace.includes('parent links'));
    assert.equal(trace.filter(x => x === 'drive').length, 2);
  }
});

test('first use provisions the personal drive once and subsequent notes reuse the locked destination', async t => {
  for (const tool of ['document_create', 'note_create'] as const) {
    const { tx, trace, writes, statements } = placementFixture('first');
    const adapter = documentTransaction(tool, { title: 'private' }, ctx);
    assert.ok(await adapter.authorizeUnkeyed(tx));
    assert.equal(await adapter.effect(tx), 'new');
    assert.deepEqual(trace, ['drive', 'account', 'drive', 'setup', 'drive', 'owner', 'audience', 'drive', 'parent']);
    assert.equal(writes[0]?.drive_id, 'drive');
    await adapter.project(tx, 'new');
    assert.equal(statements.length, 20);
    const existing = placementFixture('private');
    const again = documentTransaction(tool, { title: 'again' }, ctx);
    assert.ok(await again.authorizeUnkeyed(existing.tx));
    assert.equal(await again.effect(existing.tx), 'new');
    assert.deepEqual(existing.trace, ['drive', 'audience', 'drive', 'parent']);
    assert.equal(existing.writes[0]?.drive_id, 'drive');
    await again.project(existing.tx, 'new');
    assert.equal(existing.statements.length, 11);
    t.diagnostic(tool + ' first use / existing My drive through projection: ' + statements.length + ' / ' + existing.statements.length);
  }
});

test('nonempty spreadsheet markdown fails before placement locks', async () => {
  await assert.rejects(documentTransaction('document_create', { title: 'new', kind: 'spreadsheet', markdown: 'x' }, ctx)
    .effect({} as DbTransaction), { code: 'VALIDATION_ERROR' });
});

test('a pin effect locks the actor before drive visibility when no unkeyed guard ran', async () => {
  const trace: string[] = [];
  const tx = {
    execute: async () => { trace.push('actor'); return { rows: [] }; },
    select: () => {
      let table: unknown;
      const query = {
        from: (value: unknown) => { table = value; return query; }, where: () => query, innerJoin: () => query,
        limit: () => query, then: (resolve: (rows: unknown[]) => unknown) => resolve([]),
        for: (lock: string, config?: { of: unknown }) => {
          if (table === orgMembers) { trace.push('membership'); return member; }
          assert.equal(lock, 'update');
          assert.equal(config?.of, drives);
          trace.push('drive');
          return [];
        },
      };
      return query;
    },
  } as unknown as DbTransaction;
  // Only starring requires current visibility. Removing a star is scoped cleanup.
  await assert.rejects(documentTransaction('note_update', { note_id: 'doc', is_pinned: true }, ctx).effect(tx), { code: 'NOT_FOUND' });
  assert.deepEqual(trace, ['actor', 'actor', 'membership', 'drive']);
});

test('unpin clears only the caller document favorite and never projects the resolved target', async t => {
  const dialect = new PgDialect();
  for (const mapped of [true, false]) {
    const target = mapped ? 'resolved' : 'original';
    const tx = {
      execute: async () => ({ rows: [] }),
      select: () => {
        let table: unknown;
        const q = { from: (value: unknown) => { table = value; return q; },
          where: (predicate: SQL) => {
            if (table === noteDocumentMap) assert.deepEqual(dialect.sqlToQuery(predicate).params, ['org', 'note', 'original']);
            return q;
          }, limit: () => q,
          for: () => table === orgMembers ? member : credential,
          then: (resolve: (rows: unknown[]) => unknown) => {
            assert.equal(table, noteDocumentMap);
            resolve(mapped ? [{ target_id: target }] : []);
          } };
        return q;
      },
      delete: (table: unknown) => ({ where: (predicate: SQL) => {
        assert.equal(table, docFavorites);
        const { sql, params } = dialect.sqlToQuery(predicate);
        assert.deepEqual(params, ['org', 'user', 'document', target]);
        assert.match(sql, /org_id.*and.*user_id.*and.*target_type.*and.*target_id/i);
        return { rowCount: 0 };
      } }),
    };
    const mock = t.mock.method(db, 'transaction', async (run: (client: unknown) => Promise<unknown>) => run(tx));
    const input = { note_id: 'original', is_pinned: false };
    const result = await call('note_update', input);
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0]!.text), { updated: true });
    const replay = await documentTransaction('note_update', input, ctx).project({} as DbTransaction, target);
    assert.deepEqual(replay, result);
    mock.mock.restore();
  }
});

test('ordered create traces bind repair to implicit placement and keep both Web rechecks', async t => {
  for (const scenario of ['explicit', 'sheet', 'private', 'first', 'appeared', 'repair missing', 'repair view', 'repair comment', 'repair edit']) {
    for (const tool of ['document_create', 'note_create'] as const) {
      const explicit = ['explicit', 'sheet'].includes(scenario);
      if (explicit && tool === 'note_create') continue;
      const { tx, statements, writes } = placementFixture(scenario);
      const adapter = documentTransaction(tool, { title: 'private', ...(explicit ? { drive_id: 'drive' } : {}),
        ...(scenario === 'sheet' ? { kind: 'spreadsheet' } : {}) }, ctx);
      assert.ok(await adapter.authorizeUnkeyed(tx));
      const id = await adapter.effect(tx);
      await adapter.project(tx, id);
      t.diagnostic([tool, scenario, statements.length, ...statements].join(' '));
      const slow = scenario.startsWith('repair') || ['first', 'appeared'].includes(scenario);
      assert.deepEqual(statements, ['room', 'account-share', 'actor-membership', 'token', 'placement-lock',
        ...(slow ? ['account-skip', 'account-share', 'holder-membership', 'holder-employee', 'eligibility',
          'drive-lock', ...(scenario === 'first' ? ['provision', 'drive-lock'] : []), 'restore-owner'] : []),
        'audience', 'drive-lock', 'writer-role', 'position', 'document-insert',
        ...(scenario === 'sheet' ? ['sheet-insert'] : []), 'project']);
      assert.equal(writes[0]?.drive_id, 'drive');
    }
  }
});

test('an effective team grant cannot bypass private placement or repair an explicit target', async () => {
  for (const target of [{}, { drive_id: 'drive' }, { parent_document_id: 'parent' }]) {
    const { tx, trace, writes } = placementFixture('repair team');
    await assert.rejects(documentTransaction('document_create', { title: 'x', ...target }, ctx).effect(tx), { code: 'PREVIEW_REQUIRED' });
    assert.equal(trace.includes('owner'), !Object.keys(target).length);
    assert.deepEqual(writes, []);
  }
});

test('expired authority rolls back unpin and never returns a retry assurance', async t => {
  const actor = { ...ctx, principal_kind: 'oauth' as const, client_id: 'client', grant_id: 'grant' };
  const expires = new Date(Date.now() + 60_000);
  const clock = t.mock.method(Date, 'now', () => expires.getTime() - 1);
  const reads = [member, [{ scopes: ctx.scopes, grant: ctx.scopes, expires }], []];
  const effects: string[] = [];
  const tx = {
    execute: async () => ({ rows: [] }),
    select: () => {
      const q = { from: () => q, innerJoin: () => q, where: () => q,
        for: () => reads.shift(), limit: () => q,
        then: (resolve: (rows: unknown) => unknown) => resolve(reads.shift()) };
      return q;
    },
    delete: () => ({ where: () => {
      effects.push('delete');
      clock.mock.mockImplementation(() => expires.getTime());
    } }),
  };
  t.mock.method(db, 'transaction', async (run: (client: unknown) => Promise<unknown>) => {
    try { return await run(tx); }
    catch (error) { effects.push('rollback'); throw error; }
  });
  const result = await call('note_update', { note_id: 'doc', is_pinned: false }, actor);
  assert.equal(JSON.parse(result.content[0]!.text).code, 'FORBIDDEN');
  assert.doesNotMatch(result.content[0]!.text, /retryable|made no change/);
  assert.deepEqual(effects, ['delete', 'rollback']);
});
