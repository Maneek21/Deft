import { index, integer, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';

/** What a task rule has beside its workflow_rules row (upgrade
 * 0.3.0-preview.172.20): its project (null: all), who saved it last, and the
 * web address it sends to. A rule from before has no row. Created by that
 * upgrade on both fresh installs and upgrades, so the tables are exported as
 * `@deft/db/task-rules` rather than from schema.ts. The upgrade also holds
 * what this mirror leaves out: the foreign keys, the CHECKs, and the triggers
 * that keep what a row names in its workspace. */
export const workflowRuleSettings = pgTable('workflow_rule_settings', {
  rule_id: text('rule_id').primaryKey(),
  org_id: text('org_id').notNull(),
  project_id: text('project_id'),
  saved_by: text('saved_by').notNull(),
  web_url: text('web_url'),
  web_secret_encrypted: text('web_secret_encrypted'),
  /** Sends that failed since the last one that arrived. */
  web_failures: integer('web_failures').default(0).notNull(),
  web_paused_at: timestamp('web_paused_at'),
  /** `failures`: too many in a row; `saver`: who saved it is no longer an owner or admin. */
  web_pause_reason: text('web_pause_reason').$type<'failures' | 'saver'>(),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [index('workflow_rule_settings_org_idx').on(t.org_id)]);

/** One message to a rule's web address, with how it went. */
export const workflowWebSends = pgTable('workflow_web_sends', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  rule_id: text('rule_id').notNull(),
  /** Null for a test. */
  task_id: text('task_id'),
  event_id: text('event_id').notNull(),
  kind: text('kind').$type<'task.status_changed' | 'task.created' | 'task.assigned' | 'test'>().notNull(),
  event_at: timestamp('event_at').notNull(),
  /** The task's status when the rule started. */
  task_status: text('task_status'),
  status: text('status').$type<'waiting' | 'sent' | 'failed' | 'stopped'>().default('waiting').notNull(),
  attempts: integer('attempts').default(0).notNull(),
  response_status: integer('response_status'),
  reason: text('reason'),
  finished_at: timestamp('finished_at'),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [
  unique('workflow_web_sends_event_key').on(t.rule_id, t.event_id),
  index('workflow_web_sends_rule_idx').on(t.rule_id, t.created_at.desc(), t.id.desc()),
  index('workflow_web_sends_task_idx').on(t.task_id),
]);
