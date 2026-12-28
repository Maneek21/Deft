/**
 * Planning-memory measurement for database tests: how much a fresh backend
 * grows planning one statement. Moved from
 * attention-visibility-narrowing-db.test.ts, unchanged except that the
 * statement is now always given.
 *
 * Why it matters: PostgreSQL plans every branch of a condition whatever the
 * row, and a backend keeps the memory planning took until its connection
 * closes. One oversized condition, planned by four pooled connections at
 * once, ran a 512 MB database machine out of memory (releases 145 to 149).
 * Every list query built on an access check gets a test with this.
 */
import pg from 'pg';
import { safeTestDatabaseUrl } from './safe-test-database.js';

const url = safeTestDatabaseUrl();
/** In CI the database is there: a failure to read /proc on its Linux image fails instead of skipping. */
const inCi = process.env.CI === 'true';

export type Growth = { anon: number; peak: number };
/** A backend's memory now (kB): private, shared, and the most of both together so far. */
type Memory = { anon: number; shared: number; highest: number };

/**
 * How much a fresh backend grows (kB) planning `statement`: the private
 * memory it keeps after the statement (`anon`, from `RssAnon`) and the most
 * private memory it had while planning (`peak`). Null when the session cannot
 * read /proc.
 *
 * Linux keeps no peak of private memory alone, only `VmHWM`, the peak of
 * private and shared pages together (`RssShmem`, the shared catalog pages the
 * backend read, and `RssFile`, the program's own). So the statement is planned
 * twice on the same connection. The first time maps the shared pages it reads;
 * the second time finds them there, does the planning again, and reaches a
 * peak whose shared part is known: what was mapped before it began. The peak
 * is `VmHWM` after the second time, less that shared part, less the private
 * memory the backend had before the first.
 *
 * It does not depend on what the server did before: that changes how many
 * shared pages get mapped, by several MB for the same statement, and those are
 * taken off.
 *
 * It is never too low, so a limit on it holds: only pages mapped before the
 * second planning began are taken off, never pages first read after the peak,
 * and the second planning needs all the first did, on top of the catalog
 * entries the first one left. It can be too high, by up to about 3 MB: for
 * those entries, and for the rare shared page first mapped the second time.
 * The kernel counts pages in batches, which can move it by some 0.2 MB either
 * way; it is never given as less than the memory kept.
 *
 * With JIT off, as the API's connections run (lib/db.ts): on a database with
 * rows and statistics the estimated cost of these statements passes
 * jit_above_cost, and even a plain EXPLAIN then sets up JIT compilation,
 * which adds ~50 MB that has nothing to do with planning.
 */
export async function planningGrowth(statement: { sql: string; params: unknown[] }): Promise<Growth | null> {
  if (!url) throw new Error('planningGrowth needs DEFT_TEST_DATABASE_URL set to a disposable test database');
  const backend = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await backend.connect();
  try {
    await backend.query('SET jit = off');
    const read = async (): Promise<Memory | null> => {
      const { rows } = await backend.query(`SELECT substring(s from 'RssAnon:\\s*([0-9]+)')::int AS anon,
        substring(s from 'RssShmem:\\s*([0-9]+)')::int + substring(s from 'RssFile:\\s*([0-9]+)')::int AS shared,
        substring(s from 'VmHWM:\\s*([0-9]+)')::int AS highest FROM pg_read_file('/proc/self/status') s`);
      const [row] = rows;
      return row?.anon == null || row.shared == null || row.highest == null ? null : row;
    };
    const plan = () => backend.query(`EXPLAIN ${statement.sql}`, statement.params);
    let before: Memory | null;
    try { before = await read(); } catch (error) { if (inCi) throw error; return null; }
    if (before == null) { if (inCi) throw new Error('/proc/self/status gave no RssAnon, VmHWM, RssShmem or RssFile'); return null; }
    await plan();
    const once = (await read())!;
    await plan();
    const twice = (await read())!;
    const anon = once.anon - before.anon;
    return { anon, peak: Math.max(anon, twice.highest - once.shared - before.anon) };
  } finally {
    await backend.end();
  }
}
