import { z } from 'zod';
import { McpWriteError, receiptId, type McpIntent } from './mcp-intent.js';

export type McpReceipt = McpIntent & { resource_id: string };
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const receipt = z.object({
  id: digest, org_id: receiptId, user_id: receiptId, operation: z.string(),
  request_hash: digest, resource_id: receiptId,
});
const legacyResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('found'), receipt: receipt.strict() }).strict(),
  z.object({ status: z.literal('absent'), serialized: z.literal(true) }).strict(),
  z.object({ status: z.literal('unknown') }).strict(),
]);
export type LegacyResult = z.infer<typeof legacyResult>;
type Compatibility = 'new' | (() => Promise<LegacyResult>);

type Adapter<T> = {
  tryLock(id: string): Promise<boolean>;
  authorize(): Promise<boolean>;
  lookup(): Promise<McpReceipt | undefined>;
  save(row: McpReceipt): Promise<void>;
  effect(): Promise<string>;
  project(id: string): Promise<T | undefined>;
};

/** Check the live caller after the lock attempt, even on contention.
 * Only authorized calls can learn whether another write is underway. */
export async function resolveMcpWrite<T>(
  intent: McpIntent | undefined, compatibility: Compatibility, adapter: Adapter<T>,
) {
  const acquired = !intent || await adapter.tryLock(intent.id);
  if (await adapter.authorize() !== true) throw new McpWriteError('FORBIDDEN');
  if (acquired !== true) throw new McpWriteError('INTENT_BUSY');
  const stored = intent && await adapter.lookup();
  let prior = stored;
  if (stored && !receipt.safeParse(stored).success) throw new McpWriteError('UNKNOWN_COMPLETION');
  if (intent && !stored && compatibility !== 'new') {
    const result = legacyResult.safeParse(await compatibility());
    if (!result.success || result.data.status === 'unknown') throw new McpWriteError('UNKNOWN_COMPLETION');
    if (result.data.status === 'found') prior = result.data.receipt;
  }
  if (intent && prior) {
    if (prior.id !== intent.id || prior.org_id !== intent.org_id || prior.user_id !== intent.user_id
      || prior.operation !== intent.operation) throw new McpWriteError('UNKNOWN_COMPLETION');
    if (prior.request_hash !== intent.request_hash) throw new McpWriteError('IDEMPOTENCY_CONFLICT');
    // Promote verified legacy proof once. Never copy the old response.
    if (!stored) await adapter.save({ ...intent, resource_id: prior.resource_id });
    return { replayed: true, value: await adapter.project(prior.resource_id) };
  }
  const id = await adapter.effect();
  if (!receiptId.safeParse(id).success) throw new McpWriteError('INVALID_EFFECT_RESULT');
  if (intent) await adapter.save({ ...intent, resource_id: id });
  return { replayed: false, value: await adapter.project(id) };
}
