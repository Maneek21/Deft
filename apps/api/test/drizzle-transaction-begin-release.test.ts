/**
 * A drizzle transaction on a pg pool must always give its connection back
 * (patches/drizzle-orm@0.45.4.patch). A failed BEGIN used to skip the
 * release, so every failure kept one connection out of the pool for good.
 * A client whose BEGIN or ROLLBACK failed is released with that error, so
 * the pool closes it instead of handing it out again; a healthy client is
 * still reused. No database is needed: the pool runs a stand-in client.
 * Each case runs against both builds the patch changes (ESM and CommonJS).
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { drizzle as drizzleEsm } from 'drizzle-orm/node-postgres';
import pg from 'pg';

const builds = [
  ['ESM', drizzleEsm],
  ['CommonJS', createRequire(import.meta.url)('drizzle-orm/node-postgres').drizzle as typeof drizzleEsm],
] as const;

type Failures = { begin?: Error; rollback?: Error };

/** The smallest client pg-pool accepts. It records every statement it is sent. */
function standIn(failures: Failures) {
  const created: StandInClient[] = [];
  const statements: string[] = [];
  class StandInClient extends EventEmitter {
    _queryable = true;
    _ending = false;
    ended = false;
    constructor() {
      super();
      created.push(this);
    }
    connect(callback: (error?: Error) => void) {
      setImmediate(() => callback());
    }
    async query(config: string | { text: string }) {
      const text = typeof config === 'string' ? config : config.text;
      statements.push(text);
      const word = text.trim().split(/\s+/)[0].toLowerCase();
      if (word === 'begin' && failures.begin) throw failures.begin;
      if (word === 'rollback' && failures.rollback) throw failures.rollback;
      return { command: word.toUpperCase(), rowCount: 0, rows: [], fields: [] };
    }
    end(callback?: () => void) {
      this.ended = true;
      this._ending = true;
      if (callback) setImmediate(callback);
      return Promise.resolve();
    }
  }
  const pool = new pg.Pool({ max: 1, connectionTimeoutMillis: 500, Client: StandInClient as unknown as typeof pg.Client });
  return { pool, created, statements };
}

/** pool.end() waits for every checked-out client; one kept by a leak would hang the file. */
async function endPool(pool: pg.Pool) {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([pool.end(), new Promise(resolve => { timer = setTimeout(resolve, 1_000); })]);
  clearTimeout(timer);
}

for (const [build, drizzle] of builds) {
  test(`${build}: a failed BEGIN gives the connection back, closed, without a ROLLBACK`, async () => {
    const beginError = new Error('begin refused');
    const { pool, created, statements } = standIn({ begin: beginError });
    try {
      await assert.rejects(drizzle(pool).transaction(async () => 'never runs'), (error: any) => error.cause === beginError);
      assert.deepEqual(statements, ['begin']);
      // max is 1: a connection kept by the failed transaction makes this time out.
      const next = await pool.connect();
      assert.equal(created.length, 2, 'the failed client was not handed out again');
      assert.equal(created[0].ended, true, 'the failed client was closed');
      next.release();
    } finally {
      await endPool(pool);
    }
  });

  test(`${build}: a failed ROLLBACK closes the client and keeps the error the caller sees today`, async () => {
    const rollbackError = new Error('rollback refused');
    const { pool, created, statements } = standIn({ rollback: rollbackError });
    try {
      await assert.rejects(drizzle(pool).transaction(async () => { throw new Error('work failed'); }),
        (error: any) => error.cause === rollbackError);
      assert.deepEqual(statements, ['begin', 'rollback']);
      assert.equal(pool.totalCount, 0, 'the broken client left the pool');
      assert.equal(created[0].ended, true);
      const next = await pool.connect();
      assert.equal(created.length, 2, 'the next checkout gets a fresh client');
      next.release();
    } finally {
      await endPool(pool);
    }
  });

  test(`${build}: a committed transaction returns its healthy client for reuse`, async () => {
    const { pool, created, statements } = standIn({});
    try {
      assert.equal(await drizzle(pool).transaction(async () => 'done'), 'done');
      assert.deepEqual(statements, ['begin', 'commit']);
      assert.equal(pool.totalCount, 1);
      assert.equal(pool.idleCount, 1);
      const next = await pool.connect();
      assert.equal(created.length, 1, 'the same client is reused');
      assert.equal(created[0].ended, false);
      next.release();
    } finally {
      await endPool(pool);
    }
  });

  test(`${build}: a successful ROLLBACK after failed work returns the client for reuse`, async () => {
    const workError = new Error('work failed');
    const { pool, created, statements } = standIn({});
    try {
      await assert.rejects(drizzle(pool).transaction(async () => { throw workError; }), (error: any) => error === workError);
      assert.deepEqual(statements, ['begin', 'rollback']);
      assert.equal(pool.totalCount, 1);
      const next = await pool.connect();
      assert.equal(created.length, 1);
      next.release();
    } finally {
      await endPool(pool);
    }
  });
}
