import { index, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** Schedules that start an agent (upgrade 0.3.0-preview.172.5). Created by
 * that upgrade on both fresh installs and upgrades, so the table is exported
 * as `@deft/db/agent-schedules` rather than from schema.ts. The upgrade also
 * holds what this mirror leaves out: the foreign keys, the CHECKs and the
 * workspace check on the agent, room, webhook and owner. See
 * apps/api/src/lib/agent-schedules.ts. */
export const agentSchedules = pgTable('agent_schedules', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  agent_employee_id: text('agent_employee_id').notNull(),
  /** The person the prompt is posted as. */
  owner_user_id: text('owner_user_id').notNull(),
  /** Who owned the agent when this was saved: another owner stops the schedule. */
  agent_owner_user_id: text('agent_owner_user_id').notNull(),
  /** Null once the room is deleted. */
  space_id: text('space_id'),
  prompt: text('prompt').notNull(),
  repeats: text('repeats').$type<'daily' | 'weekly' | 'monthly'>().notNull(),
  /** 0 (Sunday) to 6, for a weekly schedule. */
  weekdays: integer('weekdays').array(),
  /** 1 to 31, for a monthly schedule. A shorter month runs on its last day. */
  month_day: integer('month_day'),
  /** HH:MM in `timezone`. */
  time_of_day: text('time_of_day').notNull(),
  timezone: text('timezone').notNull(),
  /** The agent's webhook that also starts it. */
  webhook_id: text('webhook_id'),
  status: text('status').$type<'active' | 'paused' | 'stopped' | 'ended'>().default('active').notNull(),
  stop_reason: text('stop_reason'),
  /** Set only while active. */
  next_run_at: timestamp('next_run_at', { withTimezone: true }),
  last_run_at: timestamp('last_run_at', { withTimezone: true }),
  last_message_id: text('last_message_id'),
  /** The last start that was passed over because the run before it had no answer yet. */
  last_skipped_at: timestamp('last_skipped_at', { withTimezone: true }),
  ends_at: timestamp('ends_at', { withTimezone: true }).notNull(),
  end_notice_at: timestamp('end_notice_at', { withTimezone: true }),
  deleted_at: timestamp('deleted_at', { withTimezone: true }),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [
  index('agent_schedules_org_agent_idx').on(t.org_id, t.agent_employee_id),
]);

export type AgentScheduleRow = typeof agentSchedules.$inferSelect;
