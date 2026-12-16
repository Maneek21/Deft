import { createHmac } from 'node:crypto';
import { z } from 'zod';

const identifier = z.string().min(1).refine(value => value === value.trim());
const scopeSchema = z.object({
  orgId: identifier,
  userId: identifier,
  operation: z.string().regex(/^[a-z][a-z0-9_.:-]{0,127}$/),
  key: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/),
  credential: z.discriminatedUnion('family', [
    z.object({ family: z.literal('oauth'), clientId: identifier, grantId: identifier }),
    z.object({ family: z.literal('personal'), tokenId: identifier }),
    z.object({ family: z.literal('employee'), tokenId: identifier }),
  ]),
});

export type McpIntentScope = z.input<typeof scopeSchema>;

export class McpWriteError extends Error {
  constructor(public code: 'VALIDATION_ERROR' | 'IDEMPOTENCY_CONFLICT' | 'UNKNOWN_COMPLETION' | 'NOT_FOUND') {
    super({
      VALIDATION_ERROR: 'Check the request and retry key.',
      IDEMPOTENCY_CONFLICT: 'This key belongs to different input. Use a new key for a new request.',
      UNKNOWN_COMPLETION: 'Check the original receipt before trying again.',
      NOT_FOUND: 'The requested item is unavailable.',
    }[code]);
  }
}

// Sort by code unit, independent of host locale. Never collapse a missing
// field, a sparse list or a non-JSON value into an explicit null.
function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + Array.from(value, canonical).join(',') + ']';
  if (typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).sort().map(k => JSON.stringify(k) + ':' + canonical(record[k])).join(',') + '}';
  }
  throw new McpWriteError('VALIDATION_ERROR');
}

/** Supply a stable deployment key independent of credential refresh. Pass
 * validated JSON including original targets, versions and all effect options.
 * Exclude transport metadata, the retry key and resolved mutable state. */
export function mcpIntent(secret: Uint8Array, scope: McpIntentScope, payload: Record<string, unknown>) {
  const parsed = scopeSchema.safeParse(scope);
  if (!parsed.success || secret.byteLength < 32) throw new McpWriteError('VALIDATION_ERROR');
  const { orgId, userId, operation, credential, key } = parsed.data;
  const digest = (value: unknown) => createHmac('sha256', secret).update(canonical(value)).digest('hex');
  const id = digest(['mcp-intent-v1', orgId, userId, credential, operation, key]);
  return {
    id, org_id: orgId, user_id: userId, operation: 'mcp:' + operation,
    request_hash: digest(['mcp-request-v1', id, payload]),
  };
}

export type McpIntent = ReturnType<typeof mcpIntent>;
