import { handleDatabaseConnectionErrors, connectionFailure } from './database-connection-errors.js';
import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from '@deft/db/schema';
import { env } from './env.js';
import { closeAppAutomationScanDatabase } from './app-automation-scan-db.js';
import { closeExperienceExposureDatabase } from './app-experience-exposure-db.js';
import { closePrivateSearchDatabase } from './app-resource-private-search-db.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { APP_DATABASE_POOL_BUDGET, queueWakeListenerFits } from './app-database-pool-budget.js';
import { DATABASE_POOL_RECYCLING } from './database-pool-recycling.js';
import { QueueWakeUnavailableError, type QueueWakeListenClient, type QueueWakeSelfPing } from './queue-wake.js';

const { Pool } = pg;

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: APP_DATABASE_POOL_BUDGET.ordinary,
  ...DATABASE_POOL_RECYCLING,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 30_000,
  idle_in_transaction_session_timeout: 60_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

// No JIT: these are short OLTP statements. The review gate's estimated cost
// (subplans per row) passes jit_above_cost, and Postgres then spends seconds
// compiling a statement that runs in milliseconds (the Inbox approval count:
// 2-28 s with JIT, 5 ms without), up to statement_timeout. Set per
// connection, not as a startup `options`: that would replace PGOPTIONS, and a
// pooler may refuse a startup parameter it does not know. The client runs
// its queries in order, so this precedes the connection's first query.
pool.on('connect', (client) => {
  client.query('SET jit = off').catch(() => undefined);
});

// Session-scoped advisory locks must not consume the ordinary query pool;
// otherwise enough concurrent long-running workflows could hold every query
// connection while each waits for another query connection.
const advisoryPool = new Pool({
  connectionString: env.DATABASE_URL,
  application_name: 'deft-advisory',
  max: APP_DATABASE_POOL_BUDGET.advisory,
  // A lease keeps its connection checked out, so recycling never ends one while it holds a lock.
  ...DATABASE_POOL_RECYCLING,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

handleDatabaseConnectionErrors(pool);
handleDatabaseConnectionErrors(advisoryPool);

export const db = drizzle(pool, { schema });

/**
 * The listener's liveness check (queue-wake.ts): a NOTIFY on a channel only
 * this process LISTENs on, sent through the ordinary pool (one short
 * statement every 30 s), never through the listener itself.
 */
const queueWakeSelfPing: QueueWakeSelfPing = {
  channel: `deft_queue_wake_ping_${process.pid}_${randomBytes(6).toString('hex')}`,
  send: async (token) => {
    await pool.query('SELECT pg_notify($1, $2)', [queueWakeSelfPing.channel, token]);
  },
};

/**
 * The job queue's LISTEN connection: its own client, outside every pool
 * (QUEUE_WAKE_LISTENER_CONNECTIONS), so the four ordinary connections all
 * keep serving queries. max_connections is read once per process; below 21,
 * or unreadable, every call throws QueueWakeUnavailableError and the waker
 * keeps the old 1 s polling. Release always destroys the client.
 */
export function createQueueWakeListenerConnector(
  readMaxConnections: () => Promise<unknown>,
  connectionString: string = env.DATABASE_URL,
): () => Promise<QueueWakeListenClient> {
  let gate: Promise<boolean> | null = null;
  return async () => {
    gate ??= readMaxConnections().then(queueWakeListenerFits, () => false);
    if (!(await gate)) throw new QueueWakeUnavailableError();
    const client = new pg.Client({
      connectionString,
      application_name: 'deft-queue-wake',
      connectionTimeoutMillis: 5_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });
    // An error before the waker attaches its own handler must not crash the process.
    client.on('error', () => undefined);
    try {
      await client.connect();
    } catch (error) {
      client.end().catch(() => undefined);
      throw error;
    }
    return adaptQueueWakeListener(client);
  };
}

export const connectQueueWakeListener = createQueueWakeListenerConnector(
  async () => (await pool.query('SHOW max_connections')).rows[0]?.max_connections,
);

/** A client as the waker's connection: the dedicated listener client, or a
 * checked-out pooled client (tests). Its loss (server end, network) is
 * reported through onLost and the waker reconnects. */
export function adaptQueueWakeListener(
  client: pg.Client | pg.PoolClient,
  selfPing: QueueWakeSelfPing = queueWakeSelfPing,
): QueueWakeListenClient {
  let released = false;
  return {
    query: async (text, values) => ({ rows: (await client.query(text, values)).rows }),
    onNotification: (listener) => {
      client.on('notification', (message) => listener(message.payload, message.channel));
    },
    onLost: (listener) => {
      client.on('error', (error) => listener(error));
      client.on('end', () => listener());
    },
    release: (reason) => {
      if (released) return;
      released = true;
      if ('release' in client && typeof client.release === 'function') client.release(reason);
      else client.end().catch(() => undefined);
    },
    selfPing,
  };
}

/** The ordinary pool's size and use, for the queue wake budget test. */
export function ordinaryPoolUsage(): { max: number; total: number; idle: number; waiting: number } {
  const max = (pool as unknown as { options?: { max?: number } }).options?.max ?? APP_DATABASE_POOL_BUDGET.ordinary;
  return { max, total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
}

/** A checked-out advisory connection; `spoiled` when it must be discarded, not reused, once its last lock is let go. */
type AdvisorySession = { client: pg.PoolClient; spoiled?: Error };

/** An advisory lock that is held now, as the work running under it sees it. */
type HeldAdvisoryLock = {
  /** The locks this work stands under, its own and every one around it; `held` until that one is let go. */
  locks: Array<{ key: string; held: boolean }>;
  session: AdvisorySession;
  /** False once the lock is about to be let go: the connection is no longer this work's to use. */
  open: boolean;
  /** Settles when every lock taken directly inside this one so far was let go. */
  inner: Promise<void>;
};
const heldAdvisoryLock = new AsyncLocalStorage<HeldAdvisoryLock>();

/**
 * The connection for a new advisory lock. A lock taken inside another one
 * goes on the connection that already holds the outer one (a PostgreSQL
 * session holds any number of them): asking the small pool for a second
 * connection while keeping the first let two plans at once wait for each
 * other for ever. Locks taken side by side inside the same lock take turns,
 * since one session never keeps itself out and runs one statement at a time.
 * For the same reason a key the work already holds is refused: PostgreSQL
 * would grant it again at once, also to work running beside the holder.
 * `release` gives it back once; an error discards it instead of reusing it.
 */
async function advisorySession(key: string): Promise<{ session: AdvisorySession; release: (error?: Error) => void }> {
  const outer = heldAdvisoryLock.getStore();
  if (outer?.locks.some((lock) => lock.held && lock.key === key)) {
    throw new Error('This work asks for an advisory lock it already holds');
  }
  // Work left over from a lock already let go, or whose connection was lost, holds no connection: it asks the pool.
  if (!outer?.open || connectionFailure(outer.session.client)) {
    const session: AdvisorySession = { client: await advisoryPool.connect() };
    return { session, release: (error) => session.client.release(error ?? session.spoiled) };
  }
  const { session, inner: before } = outer;
  let done!: () => void;
  const letGo = new Promise<void>((resolve) => { done = resolve; });
  outer.inner = before.then(() => letGo);
  await before;
  return { session, release: (error) => { session.spoiled ??= error; done(); } };
}

/** Runs work under a lock just taken; returns once every lock taken inside it, waited for or not, was let go too. */
async function runHoldingAdvisoryLock<T>(key: string, session: AdvisorySession, run: () => Promise<T>): Promise<T> {
  const own = { key, held: true };
  const around = heldAdvisoryLock.getStore()?.locks.filter((lock) => lock.held) ?? [];
  const held: HeldAdvisoryLock = { locks: [own, ...around], session, open: true, inner: Promise.resolve() };
  try {
    return await heldAdvisoryLock.run(held, run);
  } finally {
    // Work not waited for may take one more lock while this waits for the last.
    for (let last; last !== held.inner;) {
      last = held.inner;
      await last;
    }
    held.open = false;
    own.held = false;
  }
}

/**
 * Serialize a crash-resumable workflow across processes while allowing the
 * workflow itself to use ordinary Drizzle transactions. PostgreSQL releases
 * the session lock automatically if the process/connection dies. Taken inside
 * another advisory lock, it shares that lock's connection (advisorySession);
 * asking for a key the work already holds throws, and nothing is run.
 */
export async function withDbAdvisoryLock<T>(
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const { session, release } = await advisorySession(key);
  const { client } = session;
  let acquired = false;
  let callbackFailed = false;
  let releaseError: Error | undefined;
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
    acquired = true;
    const result = await runHoldingAdvisoryLock(key, session, run);
    if (connectionFailure(client)) throw connectionFailure(client);
    return result;
  } catch (error) {
    // The callback uses the ordinary pool, independently of this lock client.
    if (acquired) callbackFailed = true;
    else releaseError = error instanceof Error ? error : new Error(String(error));
    throw error;
  } finally {
    try {
      if (acquired && !connectionFailure(client)) {
        const { rows } = await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
        if (rows[0]?.pg_advisory_unlock !== true) throw new Error('Advisory lock was not held');
      }
    } catch (error) {
      releaseError = error instanceof Error ? error : new Error(String(error));
      if (!callbackFailed) throw error;
    } finally {
      release(releaseError ?? connectionFailure(client));
    }
  }
}

export type DbAdvisoryLease = { readonly lost: boolean };

/** A transaction on `db` (or on a lease's own connection: the same type). */
export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Each live lease's own connection, the session holding its lock, while its run lasts. */
const leaseConnections = new WeakMap<DbAdvisoryLease, { client: pg.PoolClient; db?: NodePgDatabase<typeof schema> }>();

/**
 * How long a non-waiting lease may wait for an advisory-pool connection.
 * The pool is small (two connections) and plans hold one for a whole plan,
 * so a caller that only wants to *try* the lock answers "busy" after a short
 * wait instead of queueing behind long-running work. Three seconds covers
 * ordinary contention from other approvals (a few database round trips each)
 * while keeping an HTTP request well inside client timeouts.
 */
export const ADVISORY_LEASE_ACQUIRE_TIMEOUT_MS = 3_000;

export type DbAdvisoryLeaseResult<T> =
  | { acquired: true; value: T }
  /** `held`: another session holds the lock. `pool_busy`: no advisory
   *  connection became free in time. Nothing was run in either case. */
  | { acquired: false; reason: 'held' | 'pool_busy' };

async function connectAdvisoryWithin(timeoutMs: number): Promise<pg.PoolClient | null> {
  const pending = advisoryPool.connect();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  let winner: pg.PoolClient | null;
  try {
    winner = await Promise.race([pending, timedOut]);
  } finally {
    // Also when the connect itself rejects.
    clearTimeout(timer);
  }
  if (winner) return winner;
  // The queued connect may still be granted later: hand it straight back so
  // a timed-out caller never keeps a connection.
  pending.then((late) => late.release(), () => undefined);
  return null;
}

/**
 * Hold a session advisory lock on a dedicated advisory-pool connection for
 * the whole of `run`, so another process can tell with
 * `pg_try_advisory_lock` whether the holder is still alive. With
 * `wait: false` the call returns `{ acquired: false }` promptly when the
 * lock is held elsewhere or no advisory connection frees up within
 * `acquireTimeoutMs`. With `wait: true` and `waitTimeoutMs`, it waits in
 * the lock's queue as a plain wait does, but for both the connection and the
 * lock together at most that long, then returns `{ acquired: false }`
 * (`pool_busy` or `held`) having run nothing. If the holder connection
 * fails, `lease.lost` turns true and the broken connection is discarded
 * instead of reused.
 *
 * A lease always takes a connection of its own, also inside another lock:
 * whoever else asks for the key, even from inside the holder's work, must see
 * that it is held. So inside a lock take one only with a limit on the wait.
 * A withDbAdvisoryLock inside a lease shares the lease's connection.
 */
export async function withDbAdvisoryLease<T>(
  key: string,
  options: { wait: boolean; acquireTimeoutMs?: number; waitTimeoutMs?: number },
  run: (lease: DbAdvisoryLease) => Promise<T>,
): Promise<DbAdvisoryLeaseResult<T>> {
  const started = Date.now();
  const deadline = options.wait ? options.waitTimeoutMs : undefined;
  const client = options.wait && deadline === undefined
    ? await advisoryPool.connect()
    : await connectAdvisoryWithin(deadline ?? options.acquireTimeoutMs ?? ADVISORY_LEASE_ACQUIRE_TIMEOUT_MS);
  if (!client) return { acquired: false, reason: 'pool_busy' };
  const session: AdvisorySession = { client };
  let lostError: Error | null = null;
  const onError = (error: Error) => { lostError = error; };
  const onEnd = () => { lostError ??= new Error('advisory lease connection ended'); };
  client.on('error', onError);
  client.on('end', onEnd);
  const lease: DbAdvisoryLease = { get lost() { return lostError !== null; } };
  let acquired = false;
  try {
    if (options.wait && deadline !== undefined) {
      // lock_timeout ends the queued wait at the deadline; the connection's
      // own setting is put back before anything else runs on it.
      const left = Math.max(1, Math.round(deadline - (Date.now() - started)));
      const { rows: [setting] } = await client.query<{ previous: string }>(
        "SELECT current_setting('lock_timeout') AS previous, set_config('lock_timeout', $1, false)", [`${left}ms`]);
      try {
        await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
        acquired = true;
      } catch (error) {
        if ((error as { code?: unknown }).code !== '55P03') throw error;
      } finally {
        await client.query("SELECT set_config('lock_timeout', $1, false)", [setting?.previous ?? '0']);
      }
    } else if (options.wait) {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
      acquired = true;
    } else {
      const locked = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired',
        [key],
      );
      acquired = locked.rows[0]?.acquired === true;
    }
    if (!acquired) return { acquired: false, reason: 'held' };
    leaseConnections.set(lease, { client });
    const value = await runHoldingAdvisoryLock(key, session, async () => {
      // The lease writes until its own run ends, not while a lock left over inside it is waited for.
      try { return await run(lease); } finally { leaseConnections.delete(lease); }
    });
    return { acquired: true, value };
  } catch (error) {
    lostError = error instanceof Error ? error : new Error(String(error));
    throw error;
  } finally {
    let releaseError: Error | undefined = lostError ?? session.spoiled;
    if (acquired && !releaseError) {
      try {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
      } catch (error) {
        releaseError = error instanceof Error ? error : new Error(String(error));
      }
    }
    client.off('error', onError);
    client.off('end', onEnd);
    client.release(releaseError);
  }
}

/** A driver or server error saying the connection itself is gone, not that the statement failed. */
function connectionGone(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    const code = (error as Error & { code?: unknown }).code;
    if (typeof code === 'string' && /^(57P0[1-3]|08|ECONNRESET|EPIPE)/.test(code)) return true;
    if (/connection terminated|client (?:has encountered a connection error and is|was closed and is) not queryable/i.test(error.message)) return true;
    error = error.cause;
  }
  return false;
}

/**
 * Runs `write` in a transaction on the lease's own connection, the session
 * that holds the advisory lock. PostgreSQL keeps the lock exactly as long as
 * that session, so the write commits only while its writer really holds the
 * lease. A writer whose lease was lost, even one that hasn't noticed yet,
 * writes nothing: its statement fails on the dead session, and the answer is
 * `{ held: false }`. So is a lease not made by withDbAdvisoryLease (it has no
 * connection), or one whose run has ended. Statements keep the ordinary pool's
 * 30 s statement timeout. Any other failure is thrown.
 */
export async function writeUnderDbAdvisoryLease<T>(
  lease: DbAdvisoryLease,
  write: (tx: DbTransaction) => Promise<T>,
): Promise<{ held: true; value: T } | { held: false }> {
  const connection = leaseConnections.get(lease);
  if (!connection) return { held: false };
  connection.db ??= drizzle(connection.client, { schema });
  try {
    const value = await connection.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
      return write(tx);
    });
    return { held: true, value };
  } catch (error) {
    if (lease.lost || connectionGone(error)) return { held: false };
    throw error;
  }
}

/** Drain the shared PostgreSQL pool during process shutdown. */
export async function closeDb(): Promise<void> {
  await Promise.all([pool.end(), advisoryPool.end(), closeAppAutomationScanDatabase(), closeExperienceExposureDatabase(), closePrivateSearchDatabase()]);
}
