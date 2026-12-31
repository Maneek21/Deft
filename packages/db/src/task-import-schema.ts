import { index, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** One task an import made: its labels and the people added beside its
 * assignee as the import wrote them. */
export type ImportedTask = { id: string; label_ids: string[]; assignee_ids: string[]; kept?: boolean };

/** Imports of tasks from a file (upgrade 0.3.0-preview.172.6). Created by that
 * upgrade on both fresh installs and upgrades, so the table is exported as
 * `@deft/db/task-imports` rather than from schema.ts. The upgrade also holds
 * what this mirror leaves out: the foreign keys, the CHECKs, and the trigger
 * that keeps the project and the people in the import's workspace. */
export const taskImports = pgTable('task_imports', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  project_id: text('project_id').notNull(),
  created_by: text('created_by').notNull(),
  file_name: text('file_name').notNull(),
  task_count: integer('task_count').notNull(),
  made: jsonb('made').$type<ImportedTask[]>().notNull(),
  /** Also the `updated_at` every task of the import was written with. */
  imported_at: timestamp('imported_at').notNull(),
  undone_at: timestamp('undone_at'),
  undone_by: text('undone_by'),
  /** What the undo deleted, and what it left because somebody had changed it. */
  removed_count: integer('removed_count'),
  kept_count: integer('kept_count'),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [index('task_imports_org_imported_idx').on(t.org_id, t.imported_at.desc())]);

export type TaskImportRow = typeof taskImports.$inferSelect;
