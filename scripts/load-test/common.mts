import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export type Row = Record<string, unknown>;
export type DatabaseClient = {
  connect(): Promise<unknown>;
  query(text: string, values?: unknown[]): Promise<{ rows: Row[] }>;
  end(): Promise<void>;
};
/** The packages Deft already has, resolved from the workspace package that has them. */
export function packageOf<T>(workspace: string, name: string): T {
  return createRequire(path.join(ROOT, workspace, 'package.json'))(name) as T;
}
export async function connectDatabase(url: string): Promise<DatabaseClient> {
  const { Client } = packageOf<{ Client: new (config: { connectionString: string }) => DatabaseClient }>('packages/db', 'pg');
  const client = new Client({ connectionString: testDatabaseUrl(url) });
  await client.connect();
  return client;
}

/** For a run that outlives a restart of the database: connects again by itself, and gives up on a query after a while. */
export function reconnectingDatabase(url: string): Pick<DatabaseClient, 'query' | 'end'> {
  type Pool = DatabaseClient & { on(event: 'error', listener: () => void): void };
  const { Pool } = packageOf<{ Pool: new (config: Row) => Pool }>('packages/db', 'pg');
  const pool = new Pool({ connectionString: testDatabaseUrl(url), max: 1, connectionTimeoutMillis: 5_000, query_timeout: 5_000 });
  // The next query reports a lost connection.
  pool.on('error', () => undefined);
  return pool;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The origin of an address on this machine; every other address is refused. */
export function loopbackUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:') throw new Error('The address must start with http://');
  if (!LOOPBACK.has(url.hostname)) throw new Error('The load test only runs against this machine (localhost)');
  return url.origin;
}

/** A database on this machine whose name ends in _test. Parameters are refused: they can name another host. */
export function testDatabaseUrl(value: string): string {
  const url = new URL(value);
  if (!/^postgres(ql)?:$/.test(url.protocol) || !LOOPBACK.has(url.hostname) || url.search) {
    throw new Error('The database must be on this machine (localhost), without parameters');
  }
  if (!url.pathname.endsWith('_test')) throw new Error('The database name must end in _test');
  return value;
}

/** mulberry32: a small generator whose numbers depend on the seed only. */
export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `--name value` and `--name=value`; anything else is positional. */
export function parseArguments(argv: readonly string[]): { options: Map<string, string>; rest: string[] } {
  const options = new Map<string, string>();
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!argument.startsWith('--')) { rest.push(argument); continue; }
    const equals = argument.indexOf('=');
    if (equals > 0) options.set(argument.slice(2, equals), argument.slice(equals + 1));
    else {
      const value = argv[index += 1];
      if (value === undefined) throw new Error(`${argument} needs a value`);
      options.set(argument.slice(2), value);
    }
  }
  return { options, rest };
}

export const DEFAULT_DATABASE = 'postgres://postgres:postgres@127.0.0.1:55432/deft_load_test';
export const PASSWORD = 'load-test-only-password';
export const personEmail = (index: number) => `person${String(index + 1).padStart(2, '0')}@load-test.invalid`;
/** The room everybody is in, where the busy chat happens. */
export const LARGE_ROOM = 'everyone';
