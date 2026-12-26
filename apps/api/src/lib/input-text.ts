import { z } from 'zod';

// Database ids are text, including imported and seeded non-UUID ids.
// Match the identity control-character rule in app-action-operations.ts.
export const boundedTextIdSchema = z.string().min(1).max(200)
  .refine(value => !/[\u0000-\u001f\u007f]/u.test(value), 'Id must not contain control characters');

// PostgreSQL text cannot store NUL. Newlines and tabs remain valid content.
export const postgresTextSchema = z.string().refine(value => !value.includes('\u0000'), 'Text must not contain NUL');

/**
 * JSON text whose value PostgreSQL can store: NUL and half a character, which JSON can only name with an escape, become
 * the replacement sign. Every escape is read as one, so an escaped backslash before `u0000` stays what it is.
 */
export const storableJsonText = (json: string) =>
  json.replace(/\\(?:u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|(u0000|u[dD][89a-fA-F][0-9a-fA-F]{2})|.)/gs, (escape, unstorable) => unstorable ? '\\ufffd' : escape);

export const projectNameSchema = z.string().min(1);
