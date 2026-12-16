/**
 * The call that raises a pending approval's Needs-you items as soon as the
 * approval is saved (lib/speed-inbox-refresh.ts): it delivers quietly, reads
 * only the caller's org, never fails the write it follows, and every place
 * that saves a pending approval makes it. No database here; the rows it makes
 * are compared with the back-fill's in speed-inbox-attention-db.test.ts.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { mock } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';

let rows: unknown[] = [];
let failing: 'read' | 'sync' | null = null;
const reads: Array<{ params: unknown[] }> = [];
const synced: unknown[][] = [];

mock.module(new URL('../src/lib/db.js', import.meta.url).href, {
  namedExports: {
    db: {
      select: () => ({
        from: () => ({
          where: (condition: Parameters<PgDialect['sqlToQuery']>[0]) => ({
            limit: async () => {
              if (failing === 'read') throw new Error('database is away');
              reads.push({ params: new PgDialect().sqlToQuery(condition).params });
              return rows;
            },
          }),
        }),
      }),
    },
  },
});
mock.module(new URL('../src/lib/attention.js', import.meta.url).href, {
  namedExports: {
    syncApprovalToAttention: async (...args: unknown[]) => {
      synced.push(args);
      if (failing === 'sync') throw new Error('attention is away');
      return [];
    },
  },
});

const { raiseApprovalAttention } = await import('../src/lib/speed-inbox-refresh.js');

function reset(next: unknown[] = [], fail: typeof failing = null) {
  rows = next;
  failing = fail;
  reads.length = 0;
  synced.length = 0;
}

test('the saved action is handed to the Inbox without a push', async () => {
  const action = { id: 'a1', org_id: 'org-1' };
  reset([action]);
  await raiseApprovalAttention('org-1', 'a1');
  assert.deepEqual(synced, [[action, { deliver: false }]]);
  assert.deepEqual([...reads[0]!.params].sort(), ['a1', 'org-1'], 'the read names both the action and the org');
});

test('no id, or no such action in this org, raises nothing', async () => {
  reset([{ id: 'a1' }]);
  await raiseApprovalAttention('org-1', undefined);
  await raiseApprovalAttention('org-1', null);
  assert.equal(reads.length, 0);
  reset([]);
  await raiseApprovalAttention('org-1', 'rolled-back');
  assert.equal(synced.length, 0);
});

test('a failure is logged without its content and never reaches the caller', async (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  for (const fail of ['read', 'sync'] as const) {
    reset([{ id: 'a1' }], fail);
    assert.equal(await raiseApprovalAttention('org-1', 'a1'), undefined, fail);
  }
  assert.equal(warn.mock.callCount(), 2);
  for (const call of warn.mock.calls) assert.doesNotMatch(String(call.arguments.join(' ')), /a1|org-1|away/);
});

test('every place that saves a pending approval raises it', () => {
  const places: Record<string, number> = {
    'lib/mcp-tools/writes.ts': 1,
    'lib/mcp-tools/wiki-create.ts': 1,
    'lib/mcp-tools/memory-update.ts': 1,
    'lib/mcp-tools/document-send.ts': 1,
    'lib/mcp-tools/workspace-plan-import.ts': 1,
    'lib/mcp-tools/cooperative.ts': 1,
    'routes/mcp-server.ts': 1,
    'lib/defty-capture.ts': 4,
    'lib/app-record-mirror-service.ts': 1,
    'routes/work-intents.ts': 1,
  };
  for (const [file, expected] of Object.entries(places)) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    assert.equal(source.match(/await raiseApprovalAttention\(/g)?.length ?? 0, expected, file);
  }
});
