import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { projects } from '@deft/db/schema';
import type { db } from './db.js';

/** A guest makes no project: they see only the ones connected to what they can see (lib/project-visibility.ts). */
export const GUEST_PROJECT_CREATE_REFUSAL = { error: "Guests can't create projects; ask a member", code: 'FORBIDDEN' } as const;
export const PROJECT_PREFIX_TAKEN = { error: 'Prefix already in use', code: 'PREFIX_EXISTS' } as const;

export const projectNamingSchema = z.object({
  name: z.string().trim().min(1).max(120),
  prefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2,6}$/),
});

/** Adds a project for a caller who may make one. Null when the workspace already uses its prefix. */
export async function insertProject(
  executor: Pick<typeof db, 'select' | 'insert'>,
  values: Pick<typeof projects.$inferInsert, 'org_id' | 'name' | 'prefix' | 'description' | 'icon' | 'color' | 'lead_id'>,
): Promise<typeof projects.$inferSelect | null> {
  const prefix = values.prefix.toUpperCase();
  const existing = await executor.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.org_id, values.org_id), eq(projects.prefix, prefix))).limit(1);
  if (existing.length > 0) return null;
  const [project] = await executor.insert(projects).values({ ...values, prefix }).returning();
  return project!;
}
