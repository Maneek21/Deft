import { mock } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQLWrapper } from 'drizzle-orm';
import type { db } from '../../src/lib/db.js';

/**
 * Runs `before` right before an agent's message is inserted, in the transaction that holds its room
 * (lib/mcp-tools/writes.ts); an error of it is the insert's. Restore the returned mock.
 */
export function beforeMessageInsert(database: typeof db, before: () => void | Promise<void>) {
  const transaction = database.transaction.bind(database);
  return mock.method(database, 'transaction', ((run, config) => transaction((tx) => {
    const execute = tx.execute.bind(tx);
    tx.execute = (async (query: SQLWrapper | string) => {
      const statement = typeof query === 'string' ? query : new PgDialect().sqlToQuery(query.getSQL()).sql;
      if (/^insert into messages/i.test(statement)) await before();
      return execute(query);
    }) as typeof tx.execute;
    return run(tx);
  }, config)) as typeof database.transaction);
}
