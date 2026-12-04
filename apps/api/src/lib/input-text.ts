import { z } from 'zod';

// Database ids are text, including imported and seeded non-UUID ids.
// Match the identity control-character rule in app-action-operations.ts.
export const boundedTextIdSchema = z.string().min(1).max(200)
  .refine(value => !/[\u0000-\u001f\u007f]/u.test(value), 'Id must not contain control characters');

// PostgreSQL text cannot store NUL. Newlines and tabs remain valid content.
export const postgresTextSchema = z.string().refine(value => !value.includes('\u0000'), 'Text must not contain NUL');
export const projectNameSchema = z.string().min(1);
