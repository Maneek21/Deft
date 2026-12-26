import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique } from 'drizzle-orm/pg-core';

/** Links to a copy of a document for people without an account (upgrade
 * 0.3.0-preview.172.14). Created by that upgrade on both fresh installs and
 * upgrades, so they are exported as `@deft/db/document-outside-links` rather
 * than from schema.ts. The upgrade also holds what this mirror leaves out: the
 * org-qualified document, link and file keys (a link goes with its document),
 * the CHECKs, and the trigger that keeps the maker in the workspace. The
 * workspace's switch is drive_file_link_settings, shared with links to files.
 * See apps/api/src/lib/document-outside-links.ts. */
export const documentOutsideLinks = pgTable('document_outside_links', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  document_id: text('document_id').notNull(),
  token_hash: text('token_hash').notNull(),
  token_encrypted: text('token_encrypted').notNull(),
  /** The copy: the document's title and content as people outside see them (lib/document-outside-copy.ts). */
  title: text('title').notNull(),
  content: jsonb('content').notNull(),
  copy_bytes: integer('copy_bytes').notNull(),
  copied_at: timestamp('copied_at').defaultNow().notNull(),
  created_by: text('created_by').notNull(),
  expires_at: timestamp('expires_at').notNull(),
  open_count: integer('open_count').default(0).notNull(),
  last_opened_at: timestamp('last_opened_at'),
  /** Set when its maker left: the drive the document was in then. Null while the link hangs on its maker. */
  kept_in_drive_id: text('kept_in_drive_id'),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [
  unique('document_outside_links_org_id_id_key').on(t.org_id, t.id),
  unique('document_outside_links_token_hash_key').on(t.token_hash),
  index('document_outside_links_document_idx').on(t.org_id, t.document_id),
  index('document_outside_links_org_created_idx').on(t.org_id, t.created_at.desc(), t.id.desc()),
  index('document_outside_links_expires_idx').on(t.expires_at),
]);

/** The images of a link's copy, by their number in it. */
export const documentOutsideLinkImages = pgTable('document_outside_link_images', {
  org_id: text('org_id').notNull(),
  link_id: text('link_id').notNull(),
  position: integer('position').notNull(),
  file_id: text('file_id').notNull(),
  mime_type: text('mime_type').notNull(),
  content_sha256: text('content_sha256').notNull(),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [
  primaryKey({ name: 'document_outside_link_images_pkey', columns: [t.link_id, t.position] }),
  index('document_outside_link_images_file_idx').on(t.org_id, t.file_id),
]);
