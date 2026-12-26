import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { mock } from 'node:test';
import { connectionGone, isDatabaseFailure } from '../src/lib/database-connection-errors.js';

let advisory: FakePool;
class FakePool extends EventEmitter {
  client = new EventEmitter();
  constructor(options: { application_name?: string }) {
    super();
    if (options.application_name === 'deft-advisory') advisory = this;
  }
  async connect() {
    assert.equal(this, advisory);
    this.emit('connect', this.client);
    this.emit('acquire', this.client);
    return this.client;
  }
}
mock.module('pg', { defaultExport: { Pool: FakePool } });
mock.module('drizzle-orm/node-postgres', { namedExports: { drizzle: () => ({}) } });
mock.module('@deft/db/schema', { namedExports: {} });
mock.module('../src/lib/env.ts', { namedExports: { env: {} } });
mock.module('../src/lib/app-automation-scan-db.ts', { namedExports: { closeAppAutomationScanDatabase() {} } });
mock.module('../src/lib/app-experience-exposure-db.ts', { namedExports: { closeExperienceExposureDatabase() {} } });
mock.module('../src/lib/app-resource-private-search-db.ts', { namedExports: { closePrivateSearchDatabase() {} } });
const { withDbAdvisoryLock } = await import('../src/lib/db.js');

const failure = (code: string) => Object.assign(new Error('synthetic failure'), { code });

test('application codes and constraint errors are not database outages', () => {
  for (const code of ['STALE', '23505']) assert.equal(isDatabaseFailure(failure(code)), false, code);
});

test('storage outages are recognized through wrapped causes', () => {
  for (const cause of [failure('08006'), failure('57P01'), failure('53300'), failure('ECONNRESET'),
    new Error('Connection terminated unexpectedly')]) {
    assert.equal(isDatabaseFailure(new Error('query failed', { cause })), true);
  }
});

test('a lost connection leaves open what became of a statement; one that never opened, or a refused statement, does not', () => {
  const wrapped = (cause: Error) => new Error('query failed', { cause });
  for (const cause of [...['08006', '57P01', 'ECONNRESET', 'ECONNABORTED', 'ENETRESET', 'EPIPE', 'ETIMEDOUT'].map(failure),
    new Error('Connection terminated unexpectedly'), new Error('Query read timeout')]) {
    assert.equal(connectionGone(wrapped(cause)), true, `${(cause as { code?: string }).code ?? cause.message}`);
  }
  for (const code of ['ECONNREFUSED', '57014', '23505', '53300']) assert.equal(connectionGone(wrapped(failure(code))), false, code);
});

function lockClient(unlockError?: Error | false) {
  const releases: Array<Error | undefined> = [];
  const queries: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(statement: string) {
      queries.push(statement);
      if (unlockError && statement.includes('pg_advisory_unlock')) throw unlockError;
      return { rows: [{ pg_advisory_unlock: unlockError !== false }] };
    },
    release(error?: Error) {
      releases.push(error);
      advisory.emit('release', error, client);
    },
  });
  advisory.client = client;
  return { client, queries, releases };
}

test('a rejected callback unlocks and returns a healthy advisory client', async () => {
  const { queries, releases } = lockClient();
  const error = failure('STALE');
  await assert.rejects(withDbAdvisoryLock('test', async () => { throw error; }), e => e === error);
  assert.match(queries[1] ?? '', /pg_advisory_unlock/);
  assert.deepEqual(releases, [undefined]);
});

test('a lost advisory client is discarded once and cannot report success', async t => {
  t.mock.method(console, 'warn', () => {});
  const { client, queries, releases } = lockClient();
  const error = failure('ECONNRESET');
  await assert.rejects(withDbAdvisoryLock('test', async () => client.emit('error', error)), e => e === error);
  assert.equal(queries.length, 1);
  assert.deepEqual(releases, [error]);
});

test('unlock failure discards the advisory client', async () => {
  const error = failure('08006');
  const { releases } = lockClient(error);
  await assert.rejects(withDbAdvisoryLock('test', async () => 42), e => e === error);
  assert.deepEqual(releases, [error]);
});

test('a refused unlock discards the client without masking a callback failure', async () => {
  const { releases } = lockClient(false);
  const error = failure('23505');
  await assert.rejects(withDbAdvisoryLock('test', async () => { throw error; }), e => e === error);
  assert.equal(releases.length, 1);
  assert.ok(releases[0] instanceof Error && releases[0] !== error);
});

test('an idle error is reported only as an idle connection loss', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const { client } = lockClient();
  await withDbAdvisoryLock('test', async () => {});
  const error = failure('ECONNRESET');
  client.emit('error', error);
  advisory.emit('error', error, client);
  assert.equal(warnings.mock.callCount(), 1);
  assert.match(String(warnings.mock.calls[0].arguments[0]), /Idle connection lost/);
});
