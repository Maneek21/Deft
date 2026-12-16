import { McpWriteError, type McpIntent } from './mcp-intent.js';

export type McpReceipt = McpIntent & { resource_id: string };
type Compatibility = 'new' | (() => Promise<McpReceipt | undefined>);

type Adapter<T> = {
  authorize(): Promise<boolean>;
  lookup(): Promise<McpReceipt | undefined>;
  save(row: McpReceipt): Promise<void>;
  effect(): Promise<string>;
  project(id: string): Promise<T | undefined>;
};

function checkId(id: string) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(id)) {
    throw new McpWriteError('UNKNOWN_COMPLETION');
  }
}

/** Called under the intent lock. authorize checks the live caller independently
 * of target resolution. The effect and projection enforce target access. */
export async function resolveMcpWrite<T>(
  intent: McpIntent | undefined, compatibility: Compatibility, adapter: Adapter<T>,
) {
  if (await adapter.authorize() !== true) throw new McpWriteError('NOT_FOUND');
  const stored = intent && await adapter.lookup();
  let prior = stored;
  if (intent && !stored && compatibility !== 'new') {
    prior = await compatibility();
    if (!prior) throw new McpWriteError('UNKNOWN_COMPLETION');
  }
  if (intent && prior) {
    if (prior.id !== intent.id || prior.org_id !== intent.org_id || prior.user_id !== intent.user_id
      || prior.operation !== intent.operation || !prior.request_hash) throw new McpWriteError('UNKNOWN_COMPLETION');
    if (prior.request_hash !== intent.request_hash) throw new McpWriteError('IDEMPOTENCY_CONFLICT');
    checkId(prior.resource_id);
    // Promote verified legacy proof once. Never copy the old response.
    if (!stored) await adapter.save({ ...intent, resource_id: prior.resource_id });
    return { replayed: true, value: await adapter.project(prior.resource_id) };
  }
  const id = await adapter.effect();
  checkId(id);
  if (intent) await adapter.save({ ...intent, resource_id: id });
  return { replayed: false, value: await adapter.project(id) };
}
