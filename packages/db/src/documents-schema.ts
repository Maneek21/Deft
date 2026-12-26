import { bigint, boolean, customType, doublePrecision, index, integer, jsonb, pgEnum, pgTable, text, timestamp, unique, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/** Drives, folders, documents and what hangs off them. Created by upgrade
 * 0.3.0-preview.155 on both fresh installs and upgrades, so they are exported
 * as `@deft/db/documents` rather than from schema.ts. The upgrade file also
 * holds what this mirror leaves out: the org-qualified foreign keys, the
 * CHECKs, the principal check trigger (a member or share principal must
 * belong to the row's workspace when it is written: on insert, or an update
 * of the org or the principal, never a role-only change), the member check trigger (a personal
 * drive's owner and a favorite's user need an `org_members` row in the row's
 * workspace) and the trigger that fills `documents.search_vector`. */

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });

export const DOCUMENT_KINDS = ['document', 'spreadsheet'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];
export const documentKindEnum = pgEnum('document_kind', DOCUMENT_KINDS);

export const DOC_ROLES = ['full', 'edit', 'comment', 'view'] as const;
export type DocRole = (typeof DOC_ROLES)[number];
/** A drive's default role and a direct share never grant `full`. */
export type DocShareRole = Exclude<DocRole, 'full'>;
export type DriveKind = 'open' | 'private' | 'personal';
export type DriveSystemKey = 'workspace' | 'shared_notes';
export type DocPrincipalType = 'user' | 'space';
export type DocumentVersionKind = 'auto' | 'named' | 'agent' | 'restore' | 'import' | 'moved';
export type DocFavoriteTargetType = 'document' | 'drive';
export type NoteMoveSourceType = 'note' | 'note_folder' | 'canvas';
export type NoteMoveTargetType = 'document' | 'doc_folder';
export type NoteMoveOutcome = 'ok' | 'unsafe_content_dropped' | 'missing_images' | 'unsafe_and_missing';

const id = () => text('id').primaryKey().$defaultFn(() => crypto.randomUUID());
const createdAt = () => timestamp('created_at').defaultNow().notNull();
const updatedAt = () => timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date());

/** An open drive gives every member `default_role`; a private drive only its
 * members; a personal drive is one person's My drive (`owner_user_id`).
 * `system_key` marks the drives a workspace creates for itself. Setting
 * `org_id` or `owner_user_id` to an owner with no `org_members` row in that
 * workspace is refused by a trigger (`doc_member_user_check`); other updates,
 * such as freezing, don't re-check. */
export const drives = pgTable('drives', {
  id: id(),
  org_id: text('org_id').notNull(),
  name: text('name').notNull(),
  icon: text('icon'),
  kind: text('kind').$type<DriveKind>().notNull(),
  system_key: text('system_key').$type<DriveSystemKey>(),
  owner_user_id: text('owner_user_id'),
  default_role: text('default_role').$type<DocShareRole>(),
  agent_suggest_only: boolean('agent_suggest_only').default(false).notNull(),
  knowledge_default: boolean('knowledge_default').default(true).notNull(),
  frozen_at: timestamp('frozen_at'),
  created_by: text('created_by'),
  is_deleted: boolean('is_deleted').default(false).notNull(),
  deleted_at: timestamp('deleted_at'),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  unique('drives_org_id_id_key').on(t.org_id, t.id),
  uniqueIndex('drives_personal_owner_uidx').on(t.org_id, t.owner_user_id).where(sql`kind = 'personal' AND NOT is_deleted AND frozen_at IS NULL`),
  uniqueIndex('drives_system_key_uidx').on(t.org_id, t.system_key).where(sql`system_key IS NOT NULL AND NOT is_deleted`),
]);

/** A person or a chat (space) with a role on a drive. `is_link` marks a
 * chat's own drive; a chat has at most one. */
export const driveMembers = pgTable('drive_members', {
  id: id(),
  org_id: text('org_id').notNull(),
  drive_id: text('drive_id').notNull(),
  principal_type: text('principal_type').$type<DocPrincipalType>().notNull(),
  principal_id: text('principal_id').notNull(),
  role: text('role').$type<DocRole>().notNull(),
  is_link: boolean('is_link').default(false).notNull(),
  added_by: text('added_by'),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  unique('drive_members_drive_principal_key').on(t.drive_id, t.principal_type, t.principal_id),
  index('drive_members_principal_idx').on(t.principal_type, t.principal_id),
  uniqueIndex('drive_members_space_link_uidx').on(t.org_id, t.principal_id).where(sql`principal_type = 'space' AND is_link`),
]);

/** Folders nest inside one drive; the parent folder is in the same drive. */
export const docFolders = pgTable('doc_folders', {
  id: id(),
  org_id: text('org_id').notNull(),
  drive_id: text('drive_id').notNull(),
  parent_folder_id: text('parent_folder_id'),
  name: text('name').notNull(),
  position: doublePrecision('position').default(0).notNull(),
  created_by: text('created_by'),
  is_deleted: boolean('is_deleted').default(false).notNull(),
  deleted_at: timestamp('deleted_at'),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  unique('doc_folders_org_drive_id_key').on(t.org_id, t.drive_id, t.id),
]);

/** A chat's folder (upgrade 0.3.0-preview.170.1): the chat's members hold
 * `role` on the folder and everything under it, never on the rest of its
 * drive and never `full` (the access check, apps/api/src/lib/document-access-sql.ts).
 * One per chat. The upgrade holds what this mirror leaves out: the
 * org-qualified drive and folder keys (removed with them), the CHECKs and the
 * principal check trigger (the chat is one of the row's workspace's spaces
 * when it is written). Unlinking deletes the row. */
export const docFolderLinks = pgTable('doc_folder_links', {
  id: id(),
  org_id: text('org_id').notNull(),
  drive_id: text('drive_id').notNull(),
  folder_id: text('folder_id').notNull(),
  principal_type: text('principal_type').$type<'space'>().notNull(),
  principal_id: text('principal_id').notNull(),
  role: text('role').$type<DocShareRole>().notNull(),
  linked_by: text('linked_by'),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  uniqueIndex('doc_folder_links_space_uidx').on(t.org_id, t.principal_id),
  index('doc_folder_links_drive_folder_idx').on(t.drive_id, t.folder_id),
]);

/** A document is in a folder or under a parent document, never both, and in
 * the same drive as either. `ydoc_state` is the live-editing state and
 * `content_json` / `content_text` its stored copies. `revision` counts content
 * writes and `knowledge_generation` knowledge withdrawals. `search_vector` is
 * filled by a trigger; never write it. */
export const documents = pgTable('documents', {
  id: id(),
  org_id: text('org_id').notNull(),
  drive_id: text('drive_id').notNull(),
  folder_id: text('folder_id'),
  parent_document_id: text('parent_document_id'),
  kind: documentKindEnum('kind').default('document').notNull(),
  title: text('title').default('').notNull(),
  icon: text('icon'),
  position: doublePrecision('position').default(0).notNull(),
  ydoc_state: bytea('ydoc_state'),
  content_json: jsonb('content_json').notNull(),
  content_text: text('content_text').default('').notNull(),
  search_vector: tsvector('search_vector'),
  use_in_knowledge: boolean('use_in_knowledge'),
  size_bytes: integer('size_bytes').default(0).notNull(),
  is_template: boolean('is_template').default(false).notNull(),
  revision: bigint('revision', { mode: 'number' }).default(0).notNull(),
  knowledge_generation: integer('knowledge_generation').default(0).notNull(),
  created_by: text('created_by'),
  last_edited_by: text('last_edited_by'),
  last_edited_at: timestamp('last_edited_at'),
  is_deleted: boolean('is_deleted').default(false).notNull(),
  deleted_at: timestamp('deleted_at'),
  deleted_by: text('deleted_by'),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  unique('documents_org_id_id_key').on(t.org_id, t.id),
  unique('documents_org_drive_id_key').on(t.org_id, t.drive_id, t.id),
  index('documents_org_drive_live_idx').on(t.org_id, t.drive_id).where(sql`NOT is_deleted`),
  index('documents_parent_idx').on(t.parent_document_id),
  index('documents_org_kind_live_idx').on(t.org_id, t.kind).where(sql`is_deleted IS FALSE`),
  index('documents_search_idx').using('gin', t.search_vector),
]);

/** One-to-one payload table for spreadsheets (upgrade 0.3.0-preview.159).
 * The upgrade file also holds the org-qualified FK to documents and the
 * `document_spreadsheets_kind_check` trigger refusing non-spreadsheet rows. */
export const documentSpreadsheets = pgTable('document_spreadsheets', {
  document_id: text('document_id').primaryKey(),
  org_id: text('org_id').notNull(),
  format_version: integer('format_version').default(1).notNull(),
  ydoc_state: bytea('ydoc_state'),
  snapshot_json: jsonb('snapshot_json').notNull(),
  computed_json: jsonb('computed_json').notNull(),
  row_count: integer('row_count').default(0).notNull(),
  col_count: integer('col_count').default(0).notNull(),
  populated_cell_count: integer('populated_cell_count').default(0).notNull(),
  size_bytes: integer('size_bytes').default(0).notNull(),
  computed_revision: bigint('computed_revision', { mode: 'number' }).default(0).notNull(),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  unique('document_spreadsheets_org_doc_key').on(t.org_id, t.document_id),
]);

/** A document shared directly with a person or a chat. */
export const documentShares = pgTable('document_shares', {
  id: id(),
  org_id: text('org_id').notNull(),
  document_id: text('document_id').notNull(),
  principal_type: text('principal_type').$type<DocPrincipalType>().notNull(),
  principal_id: text('principal_id').notNull(),
  role: text('role').$type<DocShareRole>().notNull(),
  shared_by: text('shared_by'),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  unique('document_shares_document_principal_key').on(t.document_id, t.principal_type, t.principal_id),
  index('document_shares_principal_idx').on(t.principal_type, t.principal_id),
]);

/** Saved versions. An agent edit stores at most one version per `action_id`,
 * so a retried edit is idempotent. Rows are never updated except to record
 * that their content was removed (`content_removed_*`). */
export const documentVersions = pgTable('document_versions', {
  id: id(),
  org_id: text('org_id').notNull(),
  document_id: text('document_id').notNull(),
  kind: text('kind').$type<DocumentVersionKind>().notNull(),
  name: text('name'),
  title: text('title'),
  ydoc_state: bytea('ydoc_state'),
  content_json: jsonb('content_json').notNull(),
  size_bytes: integer('size_bytes').notNull(),
  created_by: text('created_by'),
  agent_user_id: text('agent_user_id'),
  action_id: text('action_id'),
  edit_details: jsonb('edit_details'),
  content_removed_at: timestamp('content_removed_at'),
  content_removed_by: text('content_removed_by'),
  created_at: createdAt(),
}, (t) => [
  index('document_versions_document_created_idx').on(t.document_id, t.created_at.desc()),
  uniqueIndex('document_versions_agent_action_uidx').on(t.document_id, t.action_id).where(sql`kind = 'agent'`),
]);

/** Files a document uses. `in_current` turns false once the file is no longer
 * in the current content; the row stays for older versions. */
export const documentAttachments = pgTable('document_attachments', {
  id: id(),
  org_id: text('org_id').notNull(),
  document_id: text('document_id').notNull(),
  file_id: text('file_id').notNull(),
  in_current: boolean('in_current').default(true).notNull(),
  added_by: text('added_by'),
  created_at: createdAt(),
}, (t) => [
  unique('document_attachments_document_file_key').on(t.document_id, t.file_id),
  index('document_attachments_file_idx').on(t.file_id),
]);

/** A person's starred documents and drives. `user_id` must have an
 * `org_members` row in the row's workspace (trigger `doc_member_user_check`). */
export const docFavorites = pgTable('doc_favorites', {
  id: id(),
  org_id: text('org_id').notNull(),
  user_id: text('user_id').notNull(),
  target_type: text('target_type').$type<DocFavoriteTargetType>().notNull(),
  target_id: text('target_id').notNull(),
  created_at: createdAt(),
}, (t) => [
  unique('doc_favorites_user_target_key').on(t.user_id, t.target_type, t.target_id),
]);

/** Where each note, note folder and chat canvas went in the notes move, and
 * what the move had to leave out. One row per source. */
export const noteDocumentMap = pgTable('note_document_map', {
  id: id(),
  org_id: text('org_id').notNull(),
  source_type: text('source_type').$type<NoteMoveSourceType>().notNull(),
  source_id: text('source_id').notNull(),
  target_type: text('target_type').$type<NoteMoveTargetType>().notNull(),
  target_id: text('target_id').notNull(),
  outcome: text('outcome').$type<NoteMoveOutcome>().default('ok').notNull(),
  details: jsonb('details'),
  moved_at: timestamp('moved_at').defaultNow().notNull(),
}, (t) => [
  unique('note_document_map_source_key').on(t.source_type, t.source_id),
]);

/** The notes move's record per workspace and move release: finished
 * (`completed_at`) and checked (`check_ok`), with the last report. The API
 * listens only when every workspace has an ok row (F14). */
export const drivesMoveRuns = pgTable('drives_move_runs', {
  id: id(),
  org_id: text('org_id').notNull(),
  release_version: text('release_version').notNull(),
  completed_at: timestamp('completed_at'),
  check_ok: boolean('check_ok').default(false).notNull(),
  report: jsonb('report'),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  unique('drives_move_runs_org_release_key').on(t.org_id, t.release_version),
]);

/** Meeting notes: a document linked to a calendar event. Created by upgrade
 * 0.3.0-preview.156. The upgrade file also holds the org-qualified document
 * key, the event key (deleting an event removes its links) and the trigger
 * `document_event_link_check`, which refuses an event from another workspace. */
export const documentEventLinks = pgTable('document_event_links', {
  id: id(),
  org_id: text('org_id').notNull(),
  document_id: text('document_id').notNull(),
  event_id: text('event_id').notNull(),
  /** The date the notes are for (YYYY-MM-DD), when the event repeats (upgrade 0.3.0-preview.172.15). */
  event_date: text('event_date'),
  created_by: text('created_by'),
  created_at: createdAt(),
}, (t) => [
  unique('document_event_links_event_document_key').on(t.event_id, t.document_id),
  index('document_event_links_document_idx').on(t.org_id, t.document_id),
]);

/** Where an agent's edit to a document lands, as a person sets it (M5). */
export const AGENT_EDIT_MODES = ['direct', 'suggest', 'suggest_when_open'] as const;
export type AgentEditMode = (typeof AGENT_EDIT_MODES)[number];

/** Each person's agent edit setting, one row per person and workspace; no
 * row means `suggest_when_open`. Created by upgrade 0.3.0-preview.156, which
 * also holds the CHECK on agent_edit_mode and the trigger
 * `document_user_settings_member_check`: the person needs an `org_members`
 * row in the row's workspace, checked when the org or the person is set. */
export const documentUserSettings = pgTable('document_user_settings', {
  id: id(),
  org_id: text('org_id').notNull(),
  user_id: text('user_id').notNull(),
  agent_edit_mode: text('agent_edit_mode').$type<AgentEditMode>().default('suggest_when_open').notNull(),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  unique('document_user_settings_org_user_key').on(t.org_id, t.user_id),
]);

/** Where an agent's suggested edit stands (M6): open while 'pending' or
 * 'applying' (claimed with the blocks chosen), then one of the outcomes. */
export const DOCUMENT_SUGGESTION_STATUSES = ['pending', 'applying', 'accepted', 'partially_accepted', 'rejected', 'expired', 'cancelled'] as const;
export type DocumentSuggestionStatus = (typeof DOCUMENT_SUGGESTION_STATUSES)[number];

/** An agent's edit to a document waiting as a suggestion, one per agent
 * action (M6). `base_json` (at `base_revision`) is the content it was
 * proposed on and `proposed_json` the content its `ops` give; both hold
 * document text, so only the asker reads them (lib/document-suggestions.ts).
 * Created by upgrade 0.3.0-preview.156, which also holds the org-qualified
 * document key, the action key (deleting the action removes the row), the
 * CHECK on `status`, and the trigger `document_suggestion_check`: the action
 * is the row's workspace's, and the asker and the agent have an
 * `org_members` row in it. */
export const documentSuggestions = pgTable('document_suggestions', {
  id: id(),
  org_id: text('org_id').notNull(),
  document_id: text('document_id').notNull(),
  action_id: text('action_id').notNull(),
  asker_user_id: text('asker_user_id').notNull(),
  agent_user_id: text('agent_user_id').notNull(),
  base_json: jsonb('base_json').notNull(),
  base_revision: bigint('base_revision', { mode: 'number' }).notNull(),
  ops: jsonb('ops').notNull(),
  proposed_json: jsonb('proposed_json').notNull(),
  changed_block_ids: text('changed_block_ids').array().notNull(),
  selected_block_ids: text('selected_block_ids').array(),
  reviewed_revision: bigint('reviewed_revision', { mode: 'number' }),
  /** The claiming request's token while 'applying'; null otherwise. */
  claim_token: text('claim_token'),
  status: text('status').$type<DocumentSuggestionStatus>().default('pending').notNull(),
  applied_block_ids: text('applied_block_ids').array(),
  resolved_at: timestamp('resolved_at'),
  resolved_by: text('resolved_by'),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  unique('document_suggestions_action_key').on(t.action_id),
  index('document_suggestions_document_status_idx').on(t.org_id, t.document_id, t.status),
  index('document_suggestions_asker_status_idx').on(t.org_id, t.asker_user_id, t.status),
  index('document_suggestions_open_created_idx').on(t.created_at).where(sql`status IN ('pending', 'applying')`),
]);

/** Where a request for access to a document stands (B1): open while
 * 'pending', then granted or declined. A request is never deleted. */
export const DOCUMENT_ACCESS_REQUEST_STATUSES = ['pending', 'granted', 'declined'] as const;
export type DocumentAccessRequestStatus = (typeof DOCUMENT_ACCESS_REQUEST_STATUSES)[number];

/** The access a person asks for on a document (B1). */
export const DOCUMENT_ACCESS_REQUEST_ROLES = ['view', 'edit'] as const;
export type DocumentAccessRequestRole = (typeof DOCUMENT_ACCESS_REQUEST_ROLES)[number];

/** A person's request for access to a document (B1; upgrade
 * 0.3.0-preview.158). One pending request per person and document; once it
 * is granted or declined, `decided_at` is set, and `decided_by` names who
 * decided; it stays null when the request was closed without a decider (a
 * requester who has left). The upgrade holds what this mirror leaves out:
 * the org-qualified document key, the CHECKs on `role_requested`, `status`
 * and the decision, and the trigger `document_access_request_member_check`:
 * the requester and the decider need an `org_members` row in the row's
 * workspace. No `is_deleted`: a request is closed by its status. */
export const documentAccessRequests = pgTable('document_access_requests', {
  id: id(),
  org_id: text('org_id').notNull(),
  document_id: text('document_id').notNull(),
  requester_user_id: text('requester_user_id').notNull(),
  role_requested: text('role_requested').$type<DocumentAccessRequestRole>().default('view').notNull(),
  status: text('status').$type<DocumentAccessRequestStatus>().default('pending').notNull(),
  decided_by: text('decided_by'),
  decided_at: timestamp('decided_at'),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  uniqueIndex('document_access_requests_pending_key').on(t.org_id, t.document_id, t.requester_user_id).where(sql`status = 'pending'`),
  index('document_access_requests_requester_idx').on(t.org_id, t.requester_user_id, t.created_at),
]);

/** Where a comment thread sits in a rich-text block, or on a spreadsheet cell/range. */
export type DocumentTextCommentAnchor = { from?: string; to?: string; quote?: string };
export type SheetCommentAnchor = {
  kind: 'sheet_range';
  startRowId: string;
  endRowId: string;
  startColId: string;
  endColId: string;
  rowIds?: string[];
  colIds: string[];
  label: string;
};
export type DocumentCommentAnchor = DocumentTextCommentAnchor | SheetCommentAnchor;

/** A comment thread on a document (S1; upgrade 0.3.0-preview.157). The
 * upgrade holds what this mirror leaves out: the org-qualified document key
 * and the trigger (`document_comment_member_check`) refusing a person or an
 * action of another workspace. `author_user_id` is who it is from (for
 * Defty, the person who asked); `agent_user_id` the agent that wrote it and
 * `action_id` its agent action. An agent's comment waiting for approval is
 * stored deleted until its action runs (lib/document-comments.ts). */
export const documentComments = pgTable('document_comments', {
  id: id(),
  org_id: text('org_id').notNull(),
  document_id: text('document_id').notNull(),
  block_id: text('block_id'),
  anchor: jsonb('anchor').$type<DocumentCommentAnchor>(),
  body_json: jsonb('body_json').notNull(),
  body_text: text('body_text').notNull(),
  author_user_id: text('author_user_id').notNull(),
  agent_user_id: text('agent_user_id'),
  action_id: text('action_id'),
  /** The MCP request that made it (S1 fix round 1): one thread per request. */
  request_key: text('request_key'),
  resolved_at: timestamp('resolved_at'),
  resolved_by: text('resolved_by'),
  is_deleted: boolean('is_deleted').default(false).notNull(),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  unique('document_comments_org_id_id_key').on(t.org_id, t.id),
  unique('document_comments_org_request_key').on(t.org_id, t.request_key),
  index('document_comments_document_resolved_idx').on(t.document_id, t.resolved_at),
]);

/** A reply in a comment thread; the thread key is org-qualified in the upgrade. */
export const documentCommentReplies = pgTable('document_comment_replies', {
  id: id(),
  org_id: text('org_id').notNull(),
  comment_id: text('comment_id').notNull(),
  body_json: jsonb('body_json').notNull(),
  body_text: text('body_text').notNull(),
  author_user_id: text('author_user_id').notNull(),
  agent_user_id: text('agent_user_id'),
  is_deleted: boolean('is_deleted').default(false).notNull(),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  index('document_comment_replies_comment_idx').on(t.comment_id),
]);

/** Who wrote each block of a document (S5 writes it): who created it and who
 * wrote it last, a person or an agent (by its user). One row per block. */
export const documentBlockAuthors = pgTable('document_block_authors', {
  id: id(),
  org_id: text('org_id').notNull(),
  document_id: text('document_id').notNull(),
  block_id: text('block_id').notNull(),
  created_by_user_id: text('created_by_user_id'),
  created_by_agent_id: text('created_by_agent_id'),
  last_user_id: text('last_user_id'),
  last_agent_id: text('last_agent_id'),
  last_written_at: timestamp('last_written_at').notNull(),
  created_at: createdAt(),
  updated_at: updatedAt(),
}, (t) => [
  unique('document_block_authors_document_block_key').on(t.document_id, t.block_id),
]);

export type DriveRow = typeof drives.$inferSelect;
export type DriveMemberRow = typeof driveMembers.$inferSelect;
export type DocFolderRow = typeof docFolders.$inferSelect;
export type DocFolderLinkRow = typeof docFolderLinks.$inferSelect;
export type DocumentRow = typeof documents.$inferSelect;
export type DocumentSpreadsheetRow = typeof documentSpreadsheets.$inferSelect;
export type DocumentShareRow = typeof documentShares.$inferSelect;
export type DocumentVersionRow = typeof documentVersions.$inferSelect;
export type DocumentAttachmentRow = typeof documentAttachments.$inferSelect;
export type DocFavoriteRow = typeof docFavorites.$inferSelect;
export type NoteDocumentMapRow = typeof noteDocumentMap.$inferSelect;
export type DocumentEventLinkRow = typeof documentEventLinks.$inferSelect;
export type DocumentUserSettingsRow = typeof documentUserSettings.$inferSelect;
export type DocumentSuggestionRow = typeof documentSuggestions.$inferSelect;
export type DocumentAccessRequestRow = typeof documentAccessRequests.$inferSelect;
export type DocumentCommentRow = typeof documentComments.$inferSelect;
export type DocumentCommentReplyRow = typeof documentCommentReplies.$inferSelect;
export type DocumentBlockAuthorRow = typeof documentBlockAuthors.$inferSelect;

/** A drive linked to a project (upgrade 0.3.0-preview.162): any number per
 * project, each once. A link is a pointer and grants nobody a role on the
 * drive; each viewer is shown only the linked drives they can already open
 * (apps/api/src/lib/linked-documents.ts). The upgrade holds what this mirror
 * leaves out: the org-qualified drive key, the project key, the triggers
 * `project_link_org_check` (the project is in the row's workspace) and
 * `document_link_member_check` (`linked_by` has an `org_members` row there),
 * and removal with the project or the drive. */
export const projectDriveLinks = pgTable('project_drive_links', {
  id: id(),
  org_id: text('org_id').notNull(),
  project_id: text('project_id').notNull(),
  drive_id: text('drive_id').notNull(),
  linked_by: text('linked_by'),
  created_at: createdAt(),
}, (t) => [
  unique('project_drive_links_project_drive_key').on(t.project_id, t.drive_id),
  index('project_drive_links_drive_idx').on(t.org_id, t.drive_id),
]);

/** A document linked to a project (upgrade 0.3.0-preview.162), each once. A
 * pointer, as `projectDriveLinks`: it grants no access, and is listed only
 * to someone who can open the document. Removed with the project or the
 * document. */
export const projectDocumentLinks = pgTable('project_document_links', {
  id: id(),
  org_id: text('org_id').notNull(),
  project_id: text('project_id').notNull(),
  document_id: text('document_id').notNull(),
  linked_by: text('linked_by'),
  created_at: createdAt(),
}, (t) => [
  unique('project_document_links_project_document_key').on(t.project_id, t.document_id),
  index('project_document_links_document_idx').on(t.org_id, t.document_id),
]);

/** A document linked to a task (upgrade 0.3.0-preview.162), each once. A
 * pointer, as `projectDriveLinks`. Both keys are org-qualified in the
 * upgrade. Removed with the task or the document. */
export const taskDocumentLinks = pgTable('task_document_links', {
  id: id(),
  org_id: text('org_id').notNull(),
  task_id: text('task_id').notNull(),
  document_id: text('document_id').notNull(),
  linked_by: text('linked_by'),
  created_at: createdAt(),
}, (t) => [
  unique('task_document_links_task_document_key').on(t.task_id, t.document_id),
  index('task_document_links_document_idx').on(t.org_id, t.document_id),
]);

export type ProjectDriveLinkRow = typeof projectDriveLinks.$inferSelect;
export type ProjectDocumentLinkRow = typeof projectDocumentLinks.$inferSelect;
export type TaskDocumentLinkRow = typeof taskDocumentLinks.$inferSelect;
