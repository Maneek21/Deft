import { and, eq, sql } from 'drizzle-orm';
import { nativeCreateRequests } from '@deft/db/schema';
import { db, type DbTransaction } from './db.js';
import { mcpIntent, McpWriteError, type McpIntentScope } from './mcp-intent.js';
import { resolveMcpWrite, type LegacyResult } from './mcp-receipts-core.js';

type LegacyProof = (tx: DbTransaction) => Promise<LegacyResult>;

export type McpWrite<T> = {
  /** Check current credential, actor, organization, roles and scopes after
   * the lock attempt, including busy calls. Return false for forbidden, throw the transport's typed authentication
   * or scope error for a specific challenge. Hold relevant rows or enforce equivalent guards in the mutation. */
  authorize(tx: DbTransaction): Promise<boolean>;
  /** Check target rights and versions, then mutate using only this transaction.
   * Return the durable resource ID. Throw on refusal. No external effects. */
  effect(tx: DbTransaction): Promise<string>;
  /** Read the current safe view under live target permissions. Return undefined
   * for a deleted or inaccessible target. Never return the stored ID alone
   * unless the caller may still see it. Map undefined to the web route's hidden
   * response (normally NOT_FOUND), without adding any ID at registration. */
  project(tx: DbTransaction, id: string): Promise<T | undefined>;
} & ({
  scope: McpIntentScope;
  secret: Uint8Array;
  payload: Record<string, unknown>;
  /** Use 'new' only for an intent namespace with no pre-existing writes.
   * Otherwise do one indexed lookup by known reference and reconstruct
   * mcpIntent from independently proven original scope and request. Missing
   * evidence means unknown. Report absent with serialized:true only when
   * every overlapping writer participates in equivalent serialization and
   * an authoritative index proves absence. Otherwise keep the path disabled. */
  compatibility: 'new' | LegacyProof;
} | {
  /** Explicit opt-in only for older tools that accept an omitted key. */
  unkeyed: true;
  /** Unkeyed delivery has no scope from which to infer the operation. */
  chatOperation?: 'message_post' | 'send_message';
});

/** One call per write. Do not send a result until this promise resolves.
 * Pass only a top-level database transaction host. An existing transaction
 * would release a savepoint here and leave the actual commit undecided.
 * A lost reply can be recovered by resubmitting the identical keyed intent.
 * Keep the deployment key stable across restarts and credential rotations.
 * Dispatch or callbacks require a durable work item in this same transaction. */
export async function runMcpWrite<T>(options: McpWrite<T>, database: Pick<typeof db, 'transaction'> = db) {
  if ('unkeyed' in options && (options.unkeyed !== true || 'scope' in options || 'secret' in options
    || 'payload' in options || 'compatibility' in options)) {
    throw new McpWriteError('VALIDATION_ERROR');
  }
  const intent = 'unkeyed' in options ? undefined : mcpIntent(options.secret, options.scope, options.payload);
  const operation = 'unkeyed' in options ? options.chatOperation : options.scope.operation;
  const compatibility = 'unkeyed' in options ? 'new' : options.compatibility;
  if (compatibility !== 'new' && typeof compatibility !== 'function') throw new McpWriteError('VALIDATION_ERROR');
  let awaitingCommit = false;
  try {
    return await database.transaction(async tx => {
      // Bound the first lock and credential reads as well as delivery. Both
      // pg_settings values are milliseconds, with zero meaning unlimited.
      if (operation === 'message_post' || operation === 'send_message') {
        await tx.execute(sql`SELECT
          set_config('lock_timeout',least(1500,nullif(l.setting::integer,0))::text || 'ms',true),
          set_config('statement_timeout',least(10000,nullif(s.setting::integer,0))::text || 'ms',true)
          FROM pg_settings l CROSS JOIN pg_settings s
          WHERE l.name='lock_timeout' AND s.name='statement_timeout'`);
      }
      const result = await resolveMcpWrite<T>(intent, compatibility === 'new' ? 'new' : () => compatibility(tx), {
        tryLock: async id => {
          const lock = await tx.execute<{ acquired: boolean }>(sql`
            SELECT pg_try_advisory_xact_lock(hashtextextended(${'native-create:' + id}, 0)) AS acquired
          `);
          return lock.rows[0]?.acquired === true;
        },
        authorize: () => options.authorize(tx),
        effect: () => options.effect(tx),
        project: id => options.project(tx, id),
        lookup: async () => {
          if (!intent) return undefined;
          const [row] = await tx.select().from(nativeCreateRequests).where(and(
            eq(nativeCreateRequests.id, intent.id),
            eq(nativeCreateRequests.org_id, intent.org_id),
            eq(nativeCreateRequests.user_id, intent.user_id),
            eq(nativeCreateRequests.operation, intent.operation),
          )).limit(1);
          return row;
        },
        save: async row => { await tx.insert(nativeCreateRequests).values(row); },
      });
      awaitingCommit = true;
      return result;
    });
  } catch (error) {
    if (awaitingCommit) throw new McpWriteError(intent ? 'UNKNOWN_COMPLETION' : 'UNKEYED_COMPLETION_UNKNOWN');
    throw error;
  }
}
