/**
 * An advisory lock taken inside another one shares the outer lock's connection
 * (lib/db.ts, advisorySession). These tests hold what that must not change:
 * who is kept out, when each lock is let go, and how a lost connection shows.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/advisory-lock-inside-lock-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, test as nodeTest } from 'node:test';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { APP_DATABASE_POOL_BUDGET } from '../src/lib/app-database-pool-budget.js';
import { closeDb, withDbAdvisoryLease, withDbAdvisoryLock, writeUnderDbAdvisoryLease, type DbAdvisoryLease } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const databaseUrl = safeTestDatabaseUrl();
const test = (name: string, run: () => Promise<void>) => nodeTest(name, { skip: !databaseUrl, timeout: 20_000 }, run);
/** A session of another process. */
let other: pg.Client;

before(async () => {
  if (!databaseUrl) return;
  other = new pg.Client({ connectionString: databaseUrl });
  await other.connect();
});
after(async () => {
  // A test that failed half way may still hold a lock: closeDb would wait for it for ever.
  await other?.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = current_database() AND application_name = 'deft-advisory'`);
  await other?.end();
  await closeDb();
});

const key = (name: string) => `inside-${name}-${randomUUID()}`;
const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** A gate nobody opens fails whoever waits for it, so a failure ends the test instead of hanging it. */
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve, reject) => {
    const limit = setTimeout(() => reject(new Error('the gate was not opened within 10 seconds')), 10_000);
    open = () => { clearTimeout(limit); resolve(); };
  });
  opened.catch(() => undefined);
  return { open, opened };
};
/** The database sessions that hold (or, with granted false, wait for) the lock. */
const sessions = async (lock: string, granted = true): Promise<number[]> => (await other.query(
  `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted = $2
     AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
     AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`, [lock, granted])).rows.map((row) => row.pid);
/** Whether another session gets the lock now (it gives it straight back). */
async function free(lock: string): Promise<boolean> {
  const { rows } = await other.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS got', [lock]);
  if (rows[0].got) await other.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lock]);
  return rows[0].got;
}
/** Asking for the lock fails at once, and its work never runs. */
const refused = (lock: string) => assert.rejects(
  withDbAdvisoryLock(lock, async () => { assert.fail('must not run'); }), /asks for an advisory lock it already holds/);
const endSession = (pid: number) => other.query('SELECT pg_terminate_backend($1)', [pid]);

/** Nothing is left behind: no lock held by the pool's sessions, and every connection of the pool can be had at once. */
afterEach(async () => {
  if (!databaseUrl) return;
  const held = await other.query(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid)
    WHERE l.locktype = 'advisory' AND a.datname = current_database() AND a.application_name = 'deft-advisory'`);
  assert.equal(held.rows[0].n, 0, 'no advisory lock is left');
  const all = gate();
  let inside = 0;
  const holders = await Promise.all(Array.from({ length: APP_DATABASE_POOL_BUDGET.advisory }, () => (
    withDbAdvisoryLease(key('all'), { wait: false }, async () => {
      inside += 1;
      if (inside === APP_DATABASE_POOL_BUDGET.advisory) all.open();
      await all.opened;
    }))));
  assert.ok(holders.every((holder) => holder.acquired), 'every connection of the pool is free');
});

test('a lock inside a lock is on the same session, keeps another session out, and each is let go with its own work', async () => {
  const outer = key('outer'), inner = key('inner'), innermost = key('innermost');
  await withDbAdvisoryLock(outer, async () => {
    const [pid] = await sessions(outer);
    await withDbAdvisoryLock(inner, () => withDbAdvisoryLock(innermost, async () => {
      assert.deepEqual([await sessions(inner), await sessions(innermost)], [[pid], [pid]]);
      assert.deepEqual([await free(outer), await free(inner), await free(innermost)], [false, false, false]);
    }));
    assert.deepEqual([await free(outer), await free(inner), await free(innermost)], [false, true, true]);
  });
  assert.equal(await free(outer), true);
});

test('an inner lock waits for another session that holds its key', async () => {
  const outer = key('outer'), inner = key('inner');
  await other.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [inner]);
  let ran = false;
  const work = withDbAdvisoryLock(outer, () => withDbAdvisoryLock(inner, async () => { ran = true; }));
  while ((await sessions(inner, false)).length === 0) await pause(10);
  assert.equal(ran, false);
  await other.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [inner]);
  await work;
  assert.equal(ran, true);
});

test('a key the work already holds is refused, and the outer work goes on and gives everything back', async () => {
  const outer = key('outer'), inner = key('inner'), leased = key('lease');
  const letGo = gate();
  let leftover!: Promise<string>;
  await withDbAdvisoryLock(outer, async () => {
    await refused(outer);
    await withDbAdvisoryLock(inner, async () => {
      await refused(inner);
      await refused(outer);
    });
    assert.deepEqual([await free(outer), await free(inner)], [false, true]);
    leftover = letGo.opened.then(() => withDbAdvisoryLock(outer, async () => 'ran'));
  });
  assert.equal(await free(outer), true);
  letGo.open();
  assert.equal(await leftover, 'ran', 'the key is no longer held, so work left over may ask for it');

  const lease = await withDbAdvisoryLease(leased, { wait: false }, async () => {
    await refused(leased);
    await withDbAdvisoryLock(inner, () => refused(leased));
    assert.deepEqual([await free(leased), await free(inner)], [false, true]);
    return 'went on';
  });
  assert.deepEqual(lease, { acquired: true, value: 'went on' });
  assert.equal(await free(leased), true);
});

test('inner work that fails gives back its own lock only, and the outer work goes on', async () => {
  const outer = key('outer'), inner = key('inner'), next = key('next');
  const failure = new Error('inner work failed');
  await withDbAdvisoryLock(outer, async () => {
    const [pid] = await sessions(outer);
    await assert.rejects(withDbAdvisoryLock(inner, async () => { throw failure; }), (error) => error === failure);
    assert.deepEqual([await free(outer), await free(inner)], [false, true]);
    await withDbAdvisoryLock(next, async () => assert.deepEqual(await sessions(next), [pid]));
  });
  await assert.rejects(withDbAdvisoryLock(outer, () => withDbAdvisoryLock(inner, async () => { throw failure; })), (error) => error === failure);
  assert.deepEqual([await free(outer), await free(inner)], [true, true]);
});

test('locks side by side inside one lock still keep each other out', async () => {
  const outer = key('outer'), same = key('same');
  let inside = 0, most = 0, done = 0;
  await withDbAdvisoryLock(outer, () => Promise.all(Array.from({ length: 4 }, (_, i) => withDbAdvisoryLock(same, async () => {
    most = Math.max(most, inside += 1);
    await pause(20);
    inside -= 1;
    done += 1;
    if (i === 1) throw new Error('one of them fails');
  }).catch(() => undefined))));
  assert.deepEqual([most, done], [1, 4]);
});

test('the outer lock is kept until an inner one nobody waits for is let go', async () => {
  for (const fails of [false, true]) {
    const outer = key('outer'), inner = key('inner'), last = key('last');
    const started = gate(), finish = gate();
    let leftover!: Promise<unknown>;
    let outerDone = false;
    const work = withDbAdvisoryLock(outer, async () => {
      leftover = withDbAdvisoryLock(inner, async () => {
        started.open();
        await finish.opened;
        // A lock inside the leftover work is still on the one connection.
        await withDbAdvisoryLock(last, async () => assert.deepEqual(await sessions(last), await sessions(outer)));
      });
      await started.opened;
      if (fails) throw new Error('outer work failed');
    }).then(() => 'finished', () => 'failed').finally(() => { outerDone = true; });
    await started.opened;
    await pause(100);
    assert.equal(outerDone, false);
    assert.deepEqual([await free(outer), await free(inner)], [false, false]);
    finish.open();
    await leftover;
    assert.equal(await work, fails ? 'failed' : 'finished');
    assert.deepEqual([await free(outer), await free(inner)], [true, true]);
  }
});

test('once the outer work is over, a lock queued before still gets its turn on the session, and late work takes a connection of its own', async () => {
  const outer = key('outer'), inner = key('inner'), next = key('next'), late = key('late');
  const started = gate(), over = gate(), finish = gate();
  let pid: number | undefined;
  let running!: Promise<void>, queued!: Promise<number[]>, leftover!: Promise<number[]>;
  const work = withDbAdvisoryLock(outer, async () => {
    [pid] = await sessions(outer);
    running = withDbAdvisoryLock(inner, async () => {
      started.open();
      await finish.opened;
      await refused(outer);
    });
    queued = withDbAdvisoryLock(next, () => sessions(next));
    leftover = over.opened.then(() => withDbAdvisoryLock(late, () => sessions(late)));
    await started.opened;
  });
  await started.opened;
  await pause(100);
  over.open();
  // Late work that waited for the outer lock would wait here until the gate's limit.
  const latePids = await leftover;
  assert.equal(latePids.length, 1);
  assert.notEqual(latePids[0], pid);
  assert.deepEqual([await free(outer), await free(late)], [false, true]);
  finish.open();
  await running;
  assert.deepEqual(await queued, [pid]);
  await work;
  assert.deepEqual([await free(outer), await free(inner), await free(next)], [true, true, true]);
});

test('work left over from a lock already let go takes a connection of its own', async () => {
  const outer = key('outer'), late = key('late'), next = key('next');
  const letGo = gate();
  let leftover!: Promise<number[]>;
  await withDbAdvisoryLock(outer, async () => {
    leftover = letGo.opened.then(() => withDbAdvisoryLock(late, () => sessions(late)));
  });
  await withDbAdvisoryLock(next, async () => {
    const [nextPid] = await sessions(next);
    letGo.open();
    const latePids = await leftover;
    assert.equal(latePids.length, 1);
    assert.notEqual(latePids[0], nextPid, 'never the connection that was given back and now serves other work');
  });
});

test('a connection lost under an inner lock fails the inner and the outer work', async () => {
  const outer = key('outer'), inner = key('inner');
  let innerFailed = false;
  await assert.rejects(withDbAdvisoryLock(outer, async () => {
    await withDbAdvisoryLock(inner, async () => {
      await endSession((await sessions(outer))[0]!);
      await pause(100);
    }).catch(() => { innerFailed = true; });
  }));
  assert.equal(innerFailed, true);
  assert.deepEqual([await free(outer), await free(inner)], [true, true]);
});

test('after the outer connection is lost, a new inner lock is a real one and the outer work still fails', async () => {
  const outer = key('outer'), inner = key('inner');
  let kept: boolean | undefined;
  await assert.rejects(withDbAdvisoryLock(outer, async () => {
    await endSession((await sessions(outer))[0]!);
    await pause(100);
    await withDbAdvisoryLock(inner, async () => { kept = !await free(inner); });
  }));
  assert.equal(kept, true);
});

test('a lock inside a lease is on the lease\'s session, and the lease writes only while its run lasts', async () => {
  const leased = key('lease'), inner = key('inner');
  let lease!: DbAdvisoryLease;
  const writerPid = () => writeUnderDbAdvisoryLease(lease, async (tx) => (
    (await tx.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid as number));
  const started = gate(), finish = gate();
  let leftover!: Promise<void>;
  const work = withDbAdvisoryLease(leased, { wait: false }, async (own) => {
    lease = own;
    const [pid] = await sessions(leased);
    await withDbAdvisoryLock(inner, async () => {
      assert.deepEqual(await sessions(inner), [pid]);
      assert.deepEqual(await writerPid(), { held: true, value: pid });
    });
    assert.deepEqual([await free(leased), await free(inner)], [false, true]);
    assert.deepEqual(await writerPid(), { held: true, value: pid });
    leftover = withDbAdvisoryLock(inner, async () => { started.open(); await finish.opened; });
  });
  await Promise.race([started.opened, work]);
  // The run is over: the lease keeps others out while the leftover lock is held, but writes no more.
  assert.deepEqual(await writerPid(), { held: false });
  assert.equal(await free(leased), false);
  finish.open();
  await leftover;
  assert.equal((await work).acquired, true);
});

test('a lease whose connection is lost under an inner lock writes nothing', async () => {
  const leased = key('lease'), inner = key('inner');
  await withDbAdvisoryLease(leased, { wait: true }, async (lease) => {
    await assert.rejects(withDbAdvisoryLock(inner, async () => {
      await endSession((await sessions(leased))[0]!);
      assert.deepEqual(await writeUnderDbAdvisoryLease(lease, async () => 'written'), { held: false });
    }));
    assert.equal(lease.lost, true);
  });
});

test('a lease is held for everybody else, also for who asks from inside the holder\'s work', async () => {
  const leased = key('lease');
  const never = async () => { assert.fail('must not run'); };
  let later!: Promise<unknown>;
  let holding = true;
  await withDbAdvisoryLease(leased, { wait: true }, async () => {
    assert.deepEqual(await withDbAdvisoryLease(leased, { wait: false }, never), { acquired: false, reason: 'held' });
    assert.deepEqual(await withDbAdvisoryLease(leased, { wait: true, waitTimeoutMs: 100 }, never), { acquired: false, reason: 'held' });
    later = withDbAdvisoryLease(leased, { wait: true }, async () => holding);
    while ((await sessions(leased, false)).length === 0) await pause(10);
    holding = false;
  });
  assert.deepEqual(await later, { acquired: true, value: false });
});
