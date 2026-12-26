import { pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';

/** The apps at their own address that a workspace added, one row for each app.
 * Created by upgrade 0.3.0-preview.174 on both fresh installs and upgrades, so
 * it is exported as `@deft/db/address-apps` rather than from schema.ts. The
 * upgrade also holds the foreign keys. See apps/api/src/routes/address-apps.ts. */
export const addressApps = pgTable('address_apps', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  /** An id out of ADDRESS_APPS (@deft/shared/address-apps). */
  app: text('app').notNull(),
  origin: text('origin').notNull(),
  /** Null once that person is deleted. */
  created_by: text('created_by'),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [unique('address_apps_org_app_key').on(t.org_id, t.app)]);
