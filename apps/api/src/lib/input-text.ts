import { z } from 'zod';

// Database ids are text, including imported and seeded non-UUID ids.
// Match the identity control-character rule in app-action-operations.ts.
export const boundedTextIdSchema = z.string().min(1).max(200)
  .refine(value => !/[\u0000-\u001f\u007f]/u.test(value), 'Id must not contain control characters');

// PostgreSQL text cannot store NUL. Newlines and tabs remain valid content.
export const postgresTextSchema = z.string().refine(value => !value.includes('\u0000'), 'Text must not contain NUL');

/** A parsed JSON value as PostgreSQL can store it: without NUL, and with the replacement sign for half a character. */
export function storableJson(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll('\u0000', '').replace(/\p{Surrogate}/gu, '\ufffd');
  if (Array.isArray(value)) return value.map(storableJson);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, held]) => [storableJson(key), storableJson(held)]));
}

export const projectNameSchema = z.string().min(1);
