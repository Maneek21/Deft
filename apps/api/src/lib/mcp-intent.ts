import { createHmac } from 'node:crypto';
import { DrizzleQueryError } from 'drizzle-orm';
import pg from 'pg';
import { z } from 'zod';
import type { DbTransaction } from './db.js';

export const receiptId = z.string().regex(/^[A-Za-z0-9._:-]{1,256}$/);
const identifier = receiptId;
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

const messages = {
  VALIDATION_ERROR: 'Check the request and retry key.',
  IDEMPOTENCY_CONFLICT: 'This key belongs to different input. Use a new key for a new request.',
  UNKNOWN_COMPLETION: 'Check the original receipt before trying again.',
  UNKEYED_COMPLETION_UNKNOWN: 'Verify the current state manually. Do not retry automatically.',
  INVALID_EFFECT_RESULT: 'The change could not be saved. No change was committed.',
  FORBIDDEN: 'This connection cannot perform the requested action.',
  INTENT_BUSY: 'Another request is in progress. Retry shortly with the same key and input.',
};

export class McpWriteError extends Error {
  constructor(public code: keyof typeof messages) {
    if (typeof code !== 'string' || !Object.hasOwn(messages, code)) code = 'UNKNOWN_COMPLETION';
    super(messages[code]);
    this.name = 'McpWriteError';
  }
}

// This is deliberately not a public McpWriteError code. Only the guest
// task_create witness query's catch may translate its driver failure.
class TaskCreateWitnessFailure extends Error {}
const witnessTransactions = new WeakMap<TaskCreateWitnessFailure, DbTransaction>();

export function throwTaskCreateWitnessFailure(tx: DbTransaction, error: unknown): never {
  if (!(error instanceof DrizzleQueryError && error.cause instanceof pg.DatabaseError
    && error.cause.code === '55P03')) throw error;
  const failure = new TaskCreateWitnessFailure();
  witnessTransactions.set(failure, tx);
  throw failure;
}

export function takeTaskCreateWitnessFailure(tx: DbTransaction, error: unknown): boolean {
  if (!(error instanceof TaskCreateWitnessFailure) || witnessTransactions.get(error) !== tx) return false;
  return witnessTransactions.delete(error);
}

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function invalid(): never {
  throw new McpWriteError('VALIDATION_ERROR');
}

// Sort by code unit, independent of host locale. The full signed tuple has
// a 1 MiB UTF-8 budget, at most 65,536 values and 64 levels of nesting.
function canonical(value: unknown): string {
  let bytes = 1024 * 1024;
  let remaining = 65_536;
  const path = new Set<object>();
  const parts: string[] = [];
  function emit(text: string) {
    bytes -= Buffer.byteLength(text);
    if (bytes < 0) invalid();
    parts.push(text);
  }
  function visit(item: unknown, depth: number) {
    if (--remaining < 0 || depth > 64) invalid();
    if (item === null || typeof item === 'string' || typeof item === 'boolean'
      || (typeof item === 'number' && Number.isFinite(item))) {
      if (typeof item === 'string' && item.length > bytes) invalid();
      emit(JSON.stringify(item));
      return;
    }
    if (!Array.isArray(item) && !plain(item)) invalid();
    if (path.has(item)) invalid();
    path.add(item);
    const array = Array.isArray(item);
    if (array && item.length > remaining) invalid();
    const keys = Object.keys(item);
    if (keys.length > remaining || (array && keys.length !== item.length)
      || Reflect.ownKeys(item).length !== keys.length + (array ? 1 : 0)) invalid();
    if (!array) keys.sort();
    emit(array ? '[' : '{');
    for (const [index, key] of keys.entries()) {
      if (index) emit(',');
      if (array) {
        if (key !== String(index)) invalid();
      } else {
        if (key.length > bytes) invalid();
        emit(JSON.stringify(key));
        emit(':');
      }
      const field = Object.getOwnPropertyDescriptor(item, key);
      if (!field || !('value' in field)) invalid();
      visit(field.value, depth + 1);
    }
    emit(array ? ']' : '}');
    path.delete(item);
  }
  visit(value, 0);
  return parts.join('');
}

/** Supply a stable deployment key independent of credential refresh. Pass
 * validated JSON including original targets, versions and all effect options.
 * Omit absent fields before calling. Explicit undefined is invalid at any
 * depth and null remains distinct from omission. Exclude transport metadata, the retry key and resolved mutable state. */
export function mcpIntent(secret: Uint8Array, scope: McpIntentScope, payload: Record<string, unknown>) {
  const parsed = scopeSchema.safeParse(scope);
  if (!parsed.success || !(secret instanceof Uint8Array) || secret.byteLength < 32 || !plain(payload)) invalid();
  const { orgId, userId, operation, credential, key } = parsed.data;
  const digest = (value: unknown) => createHmac('sha256', secret).update(canonical(value)).digest('hex');
  // Keep v1 stable even if the connection schema gains more fields later.
  const connectionIds = credential.family === 'oauth'
    ? { family: credential.family, clientId: credential.clientId, grantId: credential.grantId }
    : { family: credential.family, tokenId: credential.tokenId };
  const id = digest(['mcp-intent-v1', orgId, userId, connectionIds, operation, key]);
  return {
    id, org_id: orgId, user_id: userId, operation: 'mcp:' + operation,
    request_hash: digest(['mcp-request-v1', id, payload]),
  };
}

export type McpIntent = ReturnType<typeof mcpIntent>;
