import { and, eq, sql } from 'drizzle-orm';
import { nativeCreateRequests } from '@deft/db/schema';
import { db, type DbTransaction } from './db.js';
import { mcpIntent, McpWriteError, type McpIntentScope } from './mcp-intent.js';
import { resolveMcpWrite, type McpReceipt } from './mcp-receipts-core.js';

type LegacyProof = (tx: DbTransaction) => Promise<McpReceipt | undefined>;

export type McpWrite<T> = {
  /** Check current credential, actor, organization, roles and scopes under
   * lock. Hold relevant rows or enforce equivalent guards in the mutation. */
  authorize(tx: DbTransaction): Promise<boolean>;
  /** Check target rights and versions, then mutate using only this transaction.
   * Return the durable resource ID. Throw on refusal. No external effects. */
  effect(tx: DbTransaction): Promise<string>;
  /** Read the current safe view under live target permissions. Return undefined
   * for a deleted or inaccessible target. Never return the stored ID alone
   * unless the caller may still see it. */
  project(tx: DbTransaction, id: string): Promise<T | undefined>;
} & ({
  scope: McpIntentScope;
  secret: Uint8Array;
  payload: Record<string, unknown>;
  /** Use 'new' only for an intent namespace with no pre-existing writes.
   * Otherwise do one indexed lookup by known reference and reconstruct
   * mcpIntent from independently proven original scope and request. Missing
   * evidence (including an old answer without input) means undefined. */
  compatibility: 'new' | LegacyProof;
} | {
  /** Explicit opt-in only for older tools that accept an omitted key. */
  unkeyed: true;
});

/** One call per write. Do not send a result until this promise resolves.
 * A lost reply can be recovered by resubmitting the identical keyed intent.
 * Keep the deployment key stable across restarts and credential rotations.
 * Dispatch or callbacks require a durable work item in this same transaction. */
export async function runMcpWrite<T>(options: McpWrite<T>) {
  if ('unkeyed' in options && (options.unkeyed !== true || 'scope' in options)) {
    throw new McpWriteError('VALIDATION_ERROR');
  }
  const intent = 'unkeyed' in options ? undefined : mcpIntent(options.secret, options.scope, options.payload);
  const compatibility = 'unkeyed' in options ? 'new' : options.compatibility;
  let awaitingCommit = false;
  try {
    return await db.transaction(async tx => {
      if (intent) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'native-create:' + intent.id}, 0))`);
      }
      const result = await resolveMcpWrite<T>(intent, compatibility === 'new' ? 'new' : () => compatibility(tx), {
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
    if (awaitingCommit) throw new McpWriteError('UNKNOWN_COMPLETION');
    throw error;
  }
}
