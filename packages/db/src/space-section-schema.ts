import { boolean, index, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

/** A person's own sections for the channels in their side menu (upgrade
 * 0.3.0-preview.172.10). Created by that upgrade on both fresh installs and
 * upgrades, so the tables are exported as `@deft/db/space-sections` rather
 * than from schema.ts. The upgrade also holds what this mirror leaves out: the
 * foreign keys, the CHECK, the unique name (without regard to case) and the
 * workspace check on the person. See apps/api/src/lib/space-sections.ts. */
export const spaceSections = pgTable('space_sections', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  user_id: text('user_id').notNull(),
  name: text('name').notNull(),
  position: integer('position').notNull(),
  is_open: boolean('is_open').default(true).notNull(),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
});

/** The channels in a section. A row goes when the person leaves the channel. */
export const spaceSectionChannels = pgTable('space_section_channels', {
  org_id: text('org_id').notNull(),
  user_id: text('user_id').notNull(),
  space_id: text('space_id').notNull(),
  section_id: text('section_id').notNull(),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [
  primaryKey({ name: 'space_section_channels_pkey', columns: [t.space_id, t.user_id] }),
  index('space_section_channels_section_idx').on(t.org_id, t.user_id, t.section_id),
]);
