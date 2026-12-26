import type pg from 'pg';

const failures = new WeakMap<pg.PoolClient, Error>();
export function connectionFailure(client: pg.PoolClient): Error | undefined { return failures.get(client); }

/** Pool events cover idle sockets; connect listeners also cover checked-out clients. */
export function handleDatabaseConnectionErrors(pool: pg.Pool): void {
  const checkedOut = new WeakSet<pg.PoolClient>();
  pool.on('acquire', client => checkedOut.add(client));
  pool.on('release', (_error, client) => checkedOut.delete(client));
  pool.on('error', () => console.warn('[database] Idle connection lost; reconnecting on next checkout'));
  pool.on('connect', client => {
    client.on('error', error => {
      failures.set(client, error);
      // Drizzle can fail BEGIN before entering its release finally. Destroy a
      // failed checkout here, and let later owner cleanup remain idempotent.
      if (checkedOut.has(client)) {
        const release = client.release;
        client.release = () => {};
        release.call(client, error);
        console.warn('[database] Checked-out connection lost');
      }
    });
  });
}

/** Drizzle wraps driver failures in cause. Never confuse unavailable storage with invalid credentials. */
export function isDatabaseFailure(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    const code = (error as Error & { code?: string }).code;
    // Connection, server configuration, resource, shutdown, system and internal
    // failures. A constraint violation or a five-letter application code is not an outage.
    if (code && (/^(?:(?:08|28|53|57|58|XX)[0-9A-Z]{3}|3D000)$/.test(code) || /^(ECONN|ENET|EHOST|EPIPE|ETIMEDOUT|EAI_|ENOTFOUND)/.test(code))) return true;
    if (/connection terminated|connection timeout|timeout exceeded when trying to connect|query read timeout|client (?:has encountered a connection error and is|was closed and is) not queryable/i.test(error.message)) return true;
    error = error.cause;
  }
  return false;
}

/** The connection is gone, or the driver stopped waiting for its answer: what became of the statement is not known. A connection that never opened (ECONNREFUSED) is not one. */
export function connectionGone(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    const code = (error as Error & { code?: unknown }).code;
    if (typeof code === 'string' && /^(57P0[1-3]|08|ECONNRESET|ECONNABORTED|ENETRESET|EPIPE|ETIMEDOUT)/.test(code)) return true;
    if (/connection terminated|query read timeout|client (?:has encountered a connection error and is|was closed and is) not queryable/i.test(error.message)) return true;
    error = error.cause;
  }
  return false;
}
