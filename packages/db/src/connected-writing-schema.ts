import { boolean, index, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** Whether a connected app may ask Defty to write from a text it sends along,
 * one row per workspace; no row means off. Both tables are created by upgrade
 * 0.3.0-preview.174.1 on fresh installs and upgrades, so they are exported as
 * `@deft/db/connected-writing` rather than from schema.ts. The upgrade also
 * holds the foreign keys and CHECKs. See apps/api/src/lib/connected-writing.ts. */
export const workspaceConnectedWriting = pgTable('workspace_connected_writing', {
  org_id: text('org_id').primaryKey(),
  enabled: boolean('enabled').default(false).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull().$onUpdate(() => new Date()),
});

/** One row for each question, without any of its words. */
export const connectedWritingQuestions = pgTable('connected_writing_questions', {
  org_id: text('org_id').notNull(),
  /** Given by the app, so the same question is never asked twice. */
  id: uuid('id').notNull(),
  user_id: text('user_id').notNull(),
  client_id: text('client_id').notNull(),
  asked_at: timestamp('asked_at', { withTimezone: true }).notNull(),
  /** Ends a question whose server stopped before it could. */
  run_until: timestamp('run_until', { withTimezone: true }).notNull(),
  /** Null while it runs. */
  ended_at: timestamp('ended_at', { withTimezone: true }),
  /** `written`, or the name of the refusal. */
  outcome: text('outcome'),
  /** Null when the provider did not say. */
  tokens_in: integer('tokens_in'),
  tokens_out: integer('tokens_out'),
}, (t) => [
  primaryKey({ columns: [t.org_id, t.id] }),
  index('connected_writing_questions_org_asked_idx').on(t.org_id, t.asked_at),
]);
