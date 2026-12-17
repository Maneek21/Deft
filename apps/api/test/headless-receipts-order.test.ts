import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { db, DbTransaction } from '../src/lib/db.js';
import { mcpIntent } from '../src/lib/mcp-intent.js';
import { runMcpWrite } from '../src/lib/mcp-receipts.js';

const dialect = new PgDialect();
const secret = randomBytes(32);
const payload = { target: 'room' };

function fixture(operation: string, failSetup = false) {
  const scope = { orgId: 'org', userId: 'actor', operation, key: 'retry',
    credential: { family: 'oauth' as const, grantId: 'grant', clientId: 'client' } };
  const prior = { ...mcpIntent(secret, scope, payload), resource_id: 'resource' };
  const trace: string[] = [];
  const tx = {
    async execute(query: SQL) {
      const text = dialect.sqlToQuery(query).sql.replace(/\s+/g, ' ');
      if (text.includes('pg_try_advisory_xact_lock')) {
        trace.push('lock');
        return { rows: [{ acquired: true }] };
      }
      assert.match(text, /set_config\('lock_timeout',least\(1500,nullif\(l.setting::integer,0\)\)::text \|\| 'ms',true\)/);
      assert.match(text, /set_config\('statement_timeout',least\(10000,nullif\(s.setting::integer,0\)\)::text \|\| 'ms',true\)/);
      assert.match(text, /FROM pg_settings l CROSS JOIN pg_settings s WHERE l.name='lock_timeout' AND s.name='statement_timeout'/);
      assert.doesNotMatch(text, /clock_timestamp|oauth|;|\breset\b/i);
      trace.push('limits');
      if (failSetup) throw new Error('setup failed');
      return { rows: [] };
    },
    select: () => ({ from: () => ({ where: () => ({ limit: async () => {
      trace.push('receipt');
      return [prior];
    } }) }) }),
  };
  const host = {
    async transaction<T>(work: (connection: DbTransaction) => Promise<T>) {
      trace.push('begin');
      try {
        const result = await work(tx as unknown as DbTransaction);
        trace.push('commit');
        return result;
      } catch (error) {
        trace.push('rollback');
        throw error;
      }
    },
  } as Pick<typeof db, 'transaction'>;
  const actions = {
    authorize: async () => { trace.push('authorize'); return true; },
    effect: async () => { trace.push('effect'); return 'resource'; },
    project: async () => { trace.push('project'); return 'current'; },
  };
  return {
    trace,
    keyed: () => runMcpWrite({ ...actions, scope, secret, payload, compatibility: 'new' }, host),
    fresh: (chatOperation?: 'message_post' | 'send_message') =>
      runMcpWrite({ ...actions, unkeyed: true, chatOperation }, host),
  };
}

for (const operation of ['message_post', 'send_message'] as const) {
  test(operation + ' sets local limits once before the lock and caller checks', async () => {
    const replay = fixture(operation);
    assert.equal((await replay.keyed()).replayed, true);
    assert.deepEqual(replay.trace, ['begin', 'limits', 'lock', 'authorize', 'receipt', 'project', 'commit']);
    const fresh = fixture(operation);
    assert.equal((await fresh.fresh(operation)).replayed, false);
    assert.deepEqual(fresh.trace, ['begin', 'limits', 'authorize', 'effect', 'project', 'commit']);
  });
}

test('setup failure rolls back before any lock, authorization or effect', async () => {
  const call = fixture('send_message', true);
  await assert.rejects(call.keyed(), /setup failed/);
  assert.deepEqual(call.trace, ['begin', 'limits', 'rollback']);
});

test('other receipt transactions retain their statement order and count', async () => {
  const replay = fixture('document_create');
  await replay.keyed();
  assert.deepEqual(replay.trace, ['begin', 'lock', 'authorize', 'receipt', 'project', 'commit']);
  const fresh = fixture('document_create');
  await fresh.fresh();
  assert.deepEqual(fresh.trace, ['begin', 'authorize', 'effect', 'project', 'commit']);
});
