/**
 * Planning the document and drive access checks costs a database backend a
 * few MB, in every form the surfaces use them (spec 5.2; consult S-F4).
 *
 * Why: PostgreSQL plans every branch of a condition whatever the row, and the
 * backend keeps the memory it grew to until its connection closes. An
 * oversized condition ran a 512 MB database machine out of memory in
 * releases 145 to 149 (attention-visibility-narrowing-db.test.ts).
 *
 * Each form is planned by a fresh backend (planningGrowth, JIT off as the
 * API's connections run) in workspaces of 10, 50 and 200 documents
 * (setupDrivesFixture's `documents`), after ANALYZE. Budget for each: under
 * 24 MB of private memory and under 48 MB of peak resident size. The measured
 * values are printed as diagnostics. Skipped where the test database does not
 * let a session read /proc/self/status (CI's does, and fails instead).
 */
import assert from 'node:assert/strict';
import test, { after, before, type TestContext } from 'node:test';
import { and, desc, eq, ilike, or, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { documents, drives } from '@deft/db/documents';
import { attentionItems, meetingBriefs, notifications } from '@deft/db/schema';
import { visibleAttentionCondition } from '../src/lib/attention.js';
import { nativeNotificationAccessSql } from '../src/lib/native-mention-visibility.js';
import { closeDb, db } from '../src/lib/db.js';
import { countDocumentLinkOpenQuery, documentLinkImageQuery, findDocumentLinkQuery, workspaceDocumentLinksQuery } from '../src/lib/document-outside-links.js';
import { countFileLinkDownloadQuery, openFileLinkQuery, workspaceFileLinksQuery } from '../src/lib/drive-file-links.js';
import {
  documentRoleQuery,
  documentViewersQuery,
  driveFileRoleQuery,
  driveRoleQuery,
  folderLinkRoleQuery,
  spaceMembersWhoCannotOpenQuery,
  visibleDocumentCondition,
  visibleDocumentIdSql,
  visibleDriveCondition,
} from '../src/lib/document-access.js';
import { breadcrumbChainQuery, driveTreeDocumentsQuery, favoriteDocumentsQuery, recentDocumentsQuery, sharedDocumentsQuery, templateDocumentsQuery } from '../src/lib/documents.js';
import { driveFilesWhereQuery, favoriteDriveFilesQuery, recentDriveFilesQuery } from '../src/lib/drive-files.js';
import { documentCardsQuery, fullDriveQuery, postableDocumentsQuery, spaceSharedDocumentsQuery } from '../src/lib/chat-documents.js';
import { chatFolderTreeQueries, linkedFolderQuery } from '../src/lib/chat-folder-links.js';
import { guestCanOpenDocumentQuery } from '../src/lib/document-edit-landing.js';
import { documentAccessFolderLinksQuery, newlyReachedQuery } from '../src/lib/document-shares.js';
import { accessRequestReviewersQuery } from '../src/lib/document-access-requests.js';
import { projectLinkedDrivesQuery, targetLinkedDocumentsQuery } from '../src/lib/linked-documents.js';
import { visibleDriveFileVersionsSql, visibleFilesSql } from '../src/lib/workspace-export/attachments.js';
import { DRIVE_FILES } from '../src/lib/workspace-export/datasets-drive-files.js';
import { DRIVES_DOCUMENTS, documentMarkdownQuery } from '../src/lib/workspace-export/datasets-documents.js';
import type { ExportContext } from '../src/lib/workspace-export/scope.js';
import { driveListQuery, drivesWithoutManagerQuery } from '../src/lib/drives.js';
import { briefCitationsVisibleSql, linkedDocumentsQuery, previousMeetingNotesQuery } from '../src/lib/meeting-notes.js';
import { driveFolderDocumentsQuery, searchDocumentsQuery } from '../src/lib/agent-document-tools.js';
import { documentAudienceQuery, documentsOpenableByAllQuery, drivesVisibleToAllQuery } from '../src/lib/document-audience.js';
import { openableDocumentTitlesQuery } from '../src/lib/agent-message-run-details.js';
import { namedDriveFilesQuery, searchDriveFilesQuery } from '../src/lib/drive-files.js';
import { searchRouteDocumentsQuery } from '../src/routes/search.js';
import { documentMentionSearchQuery, mentionedInQuery } from '../src/lib/native-mentions.js';
import { nativeSourceAccessSql } from '../src/lib/native-mention-visibility.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { planningGrowth, type Growth } from './fixtures/planning-growth.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SIZES = [10, 50, 200] as const;
const ANON_MB = 24;
const PEAK_MB = 48;
type Statement = { sql: string; params: unknown[] };
const query = (statement: SQL): Statement => new PgDialect().sqlToQuery(statement);
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

before(async () => {
  if (unavailable) return;
  if (await planningGrowth({ sql: 'SELECT 1', params: [] }) === null) {
    unavailable = 'this test database does not let a session read /proc/self/status';
  }
});

after(async () => {
  await closeDb();
});

const mb = (kb: number) => Math.round(kb / 1024);

/**
 * Plans each form at each workspace size and asserts the budget. The forms
 * are built against a fresh fixture of that size, ANALYZEd so the planner
 * sees its rows, then torn down.
 */
async function withinBudget(t: TestContext, forms: (fx: DrivesFixture) => Promise<Array<[string, Statement]>>): Promise<void> {
  const measured: Array<[string, number, Growth]> = [];
  for (const size of SIZES) {
    const fx = await setupDrivesFixture(`planning-${size}`, { documents: size });
    try {
      // An Inbox item for each document, as F9's document_shared items are.
      await fx.client.query(`INSERT INTO attention_items (id, org_id, user_id, kind, lane, dedupe_key, source_type, source_id, title)
        SELECT gen_random_uuid()::text, org_id, $2, 'document_shared', 'updates', 'document_shared:' || id || ':' || $2, 'document', id, title
        FROM documents WHERE org_id = $1`, [fx.orgId, fx.people.member]);
      await fx.client.query(`ANALYZE drives, drive_members, doc_folders, doc_folder_links, documents, document_shares, doc_favorites, spaces, space_members,
        org_members, users, agent_employees, attention_items, notifications`);
      for (const [name, statement] of await forms(fx)) {
        const growth = await planningGrowth(statement);
        assert.ok(growth, `${name}: measured`);
        measured.push([name, size, growth]);
      }
    } finally {
      await fx.teardown();
    }
  }
  t.diagnostic(`backend growth planning (private / peak MB): ${measured
    .map(([name, size, growth]) => `${name} at ${size} documents ${mb(growth.anon)} / ${mb(growth.peak)}`).join('; ')}`);
  for (const [name, size, growth] of measured) {
    assert.ok(growth.anon < ANON_MB * 1024, `${name} at ${size} documents, private memory: ${growth.anon} kB`);
    assert.ok(growth.peak < PEAK_MB * 1024, `${name} at ${size} documents, peak: ${growth.peak} kB`);
  }
}

test('the document access check plans within budget', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const { member } = fx.people;
    const [document] = await db.select({ id: documents.id }).from(documents).where(eq(documents.org_id, fx.orgId)).limit(1);
    const [inLinkedFolder] = await db.select({ id: documents.id, folder_id: documents.folder_id }).from(documents)
      .where(and(eq(documents.org_id, fx.orgId), eq(documents.drive_id, fx.workspaceDriveId), sql`${documents.folder_id} IS NOT NULL`)).limit(1);
    return [
      // A list of documents (a drive's tree, recent documents).
      ['document list', db.select({ id: documents.id, title: documents.title }).from(documents)
        .where(and(eq(documents.drive_id, fx.workspaceDriveId), visibleDocumentCondition(member, fx.orgId)))
        .orderBy(desc(documents.updated_at)).limit(200).toSQL()],
      ['document list, at least edit', db.select({ id: documents.id }).from(documents)
        .where(visibleDocumentCondition(member, fx.orgId, 'edit')).limit(200).toSQL()],
      // The role of one document, on every request and live-editing connection: the point lookup, which
      // plans the condition once for each role.
      ['documentRoleFor (point lookup)', query(documentRoleQuery(member, fx.orgId, document!.id))],
      // Who in a chat can't open a document (the posting prompt).
      ['spaceMembersWhoCannotOpen', query(spaceMembersWhoCannotOpenQuery(fx.orgId, fx.spaces.team, document!.id))],
      // Whether a guest can open a document, before Defty edits it and again inside the write.
      ['guestCanOpenDocument', guestCanOpenDocumentQuery(fx.orgId, document!.id).toSQL()],
      // Whom a share newly reaches on each page it writes, before it is written (F9; consult S-F3): a chat's
      // members over a tree of 50 pages, and a person.
      ['newly reached by a chat share, per page', query(newlyReachedQuery(fx.orgId, fx.people.owner, 'space', fx.spaces.team,
        (await db.select({ id: documents.id }).from(documents).where(eq(documents.org_id, fx.orgId)).limit(50)).map((row) => row.id), 'edit'))],
      ['newly reached by a person share, per page', query(newlyReachedQuery(fx.orgId, fx.people.owner, 'user', member, [document!.id], 'edit'))],
      // Who is sent document:updated for a drive's documents (rule C4): one statement for all of them.
      ['documentViewers (events)', query(documentViewersQuery(fx.orgId,
        (await db.select({ id: documents.id }).from(documents).where(eq(documents.org_id, fx.orgId)).limit(50)).map((row) => row.id)))],
      // A chat's folder (the seed links the Workspace drive's folder to the team chat): the role of a document
      // in it, the role on the folder itself (making a document there), and the chat's folder tree.
      ['documentRoleFor, a document in a chat folder', query(documentRoleQuery(member, fx.orgId, inLinkedFolder!.id))],
      ['folderLinkRoleFor (folder point lookup)', query(folderLinkRoleQuery(member, fx.orgId, inLinkedFolder!.folder_id!))],
    ];
  });
});

test('the drive list plans within budget', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const { admin, member } = fx.people;
    return [
      // GET /api/drives, as the route runs it: each drive's role, plus the private drives an owner or admin sees listed.
      ['drive list', query(driveListQuery(admin, fx.orgId))],
      ['drive list (a member)', query(driveListQuery(member, fx.orgId))],
      ['drive list, at least edit', db.select({ id: drives.id }).from(drives).where(visibleDriveCondition(member, fx.orgId, 'edit')).toSQL()],
      // The role on one drive: the point lookup, the drive condition once for each role.
      ['driveRoleFor (point lookup)', query(driveRoleQuery(member, fx.orgId, fx.workspaceDriveId))],
      // GET /api/drives/without-manager: the private drives nobody active holds full on (F6).
      ['drives without a manager', query(drivesWithoutManagerQuery(fx.orgId))],
    ];
  });
});

test('the drive tree, the recent list and Drive Home plan within budget', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const { member } = fx.people;
    // A sub-page where the workspace has one (the deepest breadcrumb), else any document.
    const [document] = await db.select({ id: documents.id }).from(documents).where(eq(documents.org_id, fx.orgId))
      .orderBy(sql`${documents.parent_document_id} IS NULL`, documents.id).limit(1);
    return [
      // GET /api/drives/:id/tree: the drive's documents the caller can see.
      ['drive tree', driveTreeDocumentsQuery(member, fx.orgId, fx.workspaceDriveId).toSQL()],
      // GET /api/documents/recent and /favorites.
      ['recent documents', recentDocumentsQuery(member, fx.orgId).toSQL()],
      ['favourite documents', favoriteDocumentsQuery(member, fx.orgId).toSQL()],
      // Drive Home: GET /api/documents/shared, and /api/drive-files/recent and /favorites.
      ['shared documents', sharedDocumentsQuery(member, fx.orgId).toSQL()],
      ['recent drive files', recentDriveFilesQuery({ id: member, org_id: fx.orgId }).toSQL()],
      ['favourite drive files', favoriteDriveFilesQuery({ id: member, org_id: fx.orgId }).toSQL()],
      // GET /api/document-templates: template documents in open drives and My drive (M1).
      ['template documents', templateDocumentsQuery(member, fx.orgId).toSQL()],
      // The breadcrumb's page chain, each page held to the access check (GET /api/documents/:id).
      ['breadcrumb page chain', query(breadcrumbChainQuery(member, fx.orgId, document!.id))],
    ];
  });
});

test('the meeting notes forms plan within budget (M2)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const { member } = fx.people;
    const eventIds = Array.from({ length: 200 }, (_, at) => `event-${at}`);
    const meeting = { id: 'event-0', org_id: fx.orgId, title: 'Weekly sync', timestamp: new Date() };
    return [
      // GET /api/calendar: the linked documents of a range's events the viewer can open, in one IN (...) query.
      ['calendar linked documents', linkedDocumentsQuery(member, fx.orgId, eventIds).toSQL()],
      // The meeting-prep briefing's last notes, held to the recipient's access.
      ['meeting-prep last notes', previousMeetingNotesQuery(meeting, 'Weekly sync', member).toSQL()],
      // GET /api/calendar/briefs: each brief held to the notes it cites (fix round 1).
      ['meeting briefs, held to their cited notes', db.select({ id: meetingBriefs.id }).from(meetingBriefs)
        .where(and(eq(meetingBriefs.org_id, fx.orgId), briefCitationsVisibleSql(member, fx.orgId))).limit(50).toSQL()],
    ];
  });
});

test('Defty\'s document tools and the shared-chat rule plan within budget (M3)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const { member, member2, guest, agentUser } = fx.people;
    const ids = (await db.select({ id: documents.id }).from(documents).where(eq(documents.org_id, fx.orgId)).limit(50)).map((row) => row.id);
    const driveIds = (await db.select({ id: drives.id }).from(drives).where(eq(drives.org_id, fx.orgId))).map((row) => row.id);
    // The `team` chat's audience: its members who can hold access.
    const audience = [member, member2, guest, agentUser];
    return [
      // search_documents: the asker's documents matching the words, best 20, each held to the drive check for its name.
      ['search_documents', query(searchDocumentsQuery({ orgId: fx.orgId, askerId: member, query: 'seed document', limit: 20 }))],
      ['search_documents in one drive', query(searchDocumentsQuery({
        orgId: fx.orgId, askerId: member, query: 'seed document', driveId: fx.workspaceDriveId, limit: 20 }))],
      // M8 fix round 2 (I4 b): the same helper's internal no-query mode, the recent documents the asker can open (note_list).
      ['recent documents (note_list, no query)', query(searchDocumentsQuery({ orgId: fx.orgId, askerId: member, query: '', limit: 50, recent: true }))],
      // list_drive in a drive: the documents of its top level the asker can open.
      ['list_drive documents', driveFolderDocumentsQuery(member, fx.orgId, fx.workspaceDriveId, null).toSQL()],
      // A shared conversation: who is in it, then which results every one of them can open or see.
      ['conversation audience', query(documentAudienceQuery(fx.orgId, fx.spaces.team))],
      ['documents openable by a chat (50 ids, 4 members)', query(documentsOpenableByAllQuery(fx.orgId, ids, audience))],
      ['drives visible to a chat (4 members)', query(drivesVisibleToAllQuery(fx.orgId, driveIds, audience))],
      // Run details: the cited documents a viewer can open now, with their titles.
      ['run details, cited documents (50 ids)', openableDocumentTitlesQuery(member, fx.orgId, ids).toSQL()],
    ];
  });
});

test('a chat folder\'s home and tree plan within budget, over a large subtree', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const { member } = fx.people;
    const { rows: [link] } = await fx.client.query('SELECT folder_id, drive_id FROM doc_folder_links WHERE org_id = $1 AND principal_id = $2',
      [fx.orgId, fx.spaces.team]);
    // A large subtree under the linked folder: 12 folders, each with 10 more, and the drive's documents spread over them.
    const below: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const child = await fx.insertFolder({ driveId: link.drive_id, parentFolderId: link.folder_id });
      below.push(child);
      for (let j = 0; j < 10; j += 1) below.push(await fx.insertFolder({ driveId: link.drive_id, parentFolderId: child }));
    }
    await fx.client.query(`UPDATE documents SET folder_id = ($3::text[])[1 + abs(hashtext(id)) % array_length($3::text[], 1)]
      WHERE org_id = $1 AND drive_id = $2 AND parent_document_id IS NULL`, [fx.orgId, link.drive_id, below]);
    await fx.client.query('ANALYZE doc_folders, documents');
    const tree = chatFolderTreeQueries(member, fx.orgId, { id: link.folder_id, drive_id: link.drive_id });
    const { rows: [inFolder] } = await fx.client.query('SELECT id FROM documents WHERE org_id = $1 AND folder_id = $2 LIMIT 1',
      [fx.orgId, below[below.length - 1]]);
    return [
      // GET /api/spaces/:id/documents and the tree: the chat's folder as the viewer holds it.
      ['the chat\'s folder (linkedFolderFor)', linkedFolderQuery(db, member, fx.orgId, fx.spaces.team).toSQL()],
      // GET /api/spaces/:id/folder-link/tree: its folders, its documents, its drive files.
      ['folder tree: folders', query(tree.folders)],
      ['folder tree: documents', query(tree.documents)],
      ['folder tree: drive files', driveFilesWhereQuery(db, fx.orgId, link.drive_id, tree.files).toSQL()],
      // A drive file's role, a point lookup (the file page and the attachment check), through the chat folder too.
      ['drive file role (point lookup)', query(driveFileRoleQuery(member, fx.orgId, 'planning-drive-file'))],
      // GET /api/documents/:id/shares: the chats whose folder the document sits under, deep in the subtree.
      ['who has access: the chat folders', query(documentAccessFolderLinksQuery(fx.orgId, member, inFolder?.id ?? 'planning-document'))],
    ];
  });
});

test('the chat document forms plan within budget (F13)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const { member, member2 } = fx.people;
    const ids = (await db.select({ id: documents.id }).from(documents).where(eq(documents.org_id, fx.orgId)).limit(50)).map((row) => row.id);
    return [
      // POST /api/documents/cards: up to 50 cards, each with the viewer's role and the drive's name where they can see it.
      ['document cards (50 ids)', query(documentCardsQuery(member, fx.orgId, ids))],
      // GET /api/spaces/:id/documents: a page of the documents shared into a chat (the seed shares one in four with
      // `other`), the first and a later one, and whether the viewer holds full on some drive (`can_link`).
      ['documents shared into a chat, first page', query(spaceSharedDocumentsQuery(member2, fx.orgId, fx.spaces.other))],
      ['documents shared into a chat, later page', query(spaceSharedDocumentsQuery(member2, fx.orgId, fx.spaces.other,
        { at: '2026-11-26T10:00:00.000000', id: 'share-cursor' }))],
      ['can_link: full on some drive', fullDriveQuery(member, fx.orgId).toSQL()],
      ['can_link: edit on some drive (a chat folder)', fullDriveQuery(member, fx.orgId, db, 'edit').toSQL()],
      // Posting a message with documents: the poster can open each one (at most five).
      ['posting check (5 ids)', postableDocumentsQuery(member, fx.orgId, ids.slice(0, 5)).toSQL()],
    ];
  });
});

test('the document mention forms plan within budget (S3)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const { member } = fx.people;
    const [document] = await db.select({ id: documents.id }).from(documents).where(eq(documents.org_id, fx.orgId)).limit(1);
    return [
      // GET /api/documents/:id/mentioned-in: the sources naming the document, each held to the viewer's access to it
      // (every source kind's rule, the document one included).
      ['mentioned in', query(mentionedInQuery(member, fx.orgId, document!.id))],
      // The @ menu's documents: the ones the viewer can open whose title matches.
      ['mention search, documents', documentMentionSearchQuery(member, fx.orgId, '%seed%').toSQL()],
      // A document source read as a person (publication, delivery, the chip): the source rule's document branch.
      ['native source access, a document', query(sql`SELECT ${nativeSourceAccessSql(member, sql`'document'`, sql`${document!.id}`, sql`${fx.orgId}`)} AS visible`)],
    ];
  });
});

test('the composed Inbox rule for document items plans within budget (F9)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const { member } = fx.people;
    const mine = and(eq(attentionItems.org_id, fx.orgId), eq(attentionItems.user_id, member));
    // The production predicate (lib/attention.ts visibleAttentionCondition) as routes/attention.ts runs it on the
    // source types it read: the legacy-notification check (nativeNotificationAccessSql, with its drive and document
    // branches) and the source dispatch with the document rule. The whole rule, every type at once, carries the
    // review gate and has its own budget (attention-visibility-narrowing-db.test.ts).
    return [
      ['Inbox rule, document items', db.select({ id: attentionItems.id }).from(attentionItems)
        .where(and(mine, visibleAttentionCondition(member, ['document'])))
        .orderBy(desc(attentionItems.last_event_at), desc(attentionItems.id)).limit(51).toSQL()],
      ['Inbox rule, document and notification items', db.select({ id: attentionItems.id }).from(attentionItems)
        .where(and(mine, visibleAttentionCondition(member, ['document', 'notification'])))
        .orderBy(desc(attentionItems.last_event_at), desc(attentionItems.id)).limit(51).toSQL()],
      ['Inbox counts, document items', db.select({ lane: attentionItems.lane, count: sql<number>`count(*)::int` }).from(attentionItems)
        .where(and(mine, visibleAttentionCondition(member, ['document']))).groupBy(attentionItems.lane).toSQL()],
    ];
  });
});

test('the attention, export and retrieval forms plan within budget', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const { member } = fx.people;
    const words = 'seed document';
    const memberExport: ExportContext = { orgId: fx.orgId, scope: { kind: 'member', user_id: member, role: 'member' } };
    const guestExport: ExportContext = { orgId: fx.orgId, scope: { kind: 'member', user_id: fx.people.guest, role: 'guest' } };
    return [
      // GET /api/notifications: the notification rule, with its drive (F4) and document (F9) branches, on every list and count.
      ['notifications list (drive and document branches)', db.select({ id: notifications.id }).from(notifications).where(and(
        eq(notifications.user_id, member), eq(notifications.org_id, fx.orgId),
        nativeNotificationAccessSql(member, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
      )).orderBy(desc(notifications.created_at)).limit(50).toSQL()],
      // GET /api/dashboard's unread count: the same rule, as a count.
      ['dashboard unread count', db.select({ count: sql<number>`count(*)::int` }).from(notifications).where(and(
        eq(notifications.org_id, fx.orgId), eq(notifications.user_id, member), eq(notifications.is_read, false),
        nativeNotificationAccessSql(member, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
      )).toSQL()],
      // The Inbox rule for document items (F9): the item's workspace and document are columns of the statement.
      ['attention items', db.select({ id: attentionItems.id }).from(attentionItems).where(and(
        eq(attentionItems.org_id, fx.orgId), eq(attentionItems.user_id, member), eq(attentionItems.source_type, 'document'),
        visibleDocumentIdSql(member, sql`${attentionItems.org_id}`, sql`${attentionItems.source_id}`),
      )).orderBy(desc(attentionItems.last_event_at)).limit(50).toSQL()],
      // A member's export of attachments (F10): a file documents link is decided by them, at view or at edit.
      ['export files (document images)', query(visibleFilesSql(memberExport))],
      // A guest's (F17): only while the file is in a document they can open.
      ['export files (a guest)', query(visibleFilesSql(guestExport))],
      // The versions of files in drives (upgrade 160), in a statement of their own, and the two datasets naming them.
      ['export files (drive versions)', query(visibleDriveFileVersionsSql(memberExport))],
      ['export files (drive versions, a guest)', query(visibleDriveFileVersionsSql(guestExport))],
      ...DRIVE_FILES.map((dataset): [string, Statement] => [`export ${dataset.path}`, query(dataset.query(memberExport))]),
      // A member's workspace export of drives and documents (F17), each dataset as the export runs it, and the
      // two a guest's export runs differently: no history, and only the files in the document.
      ...DRIVES_DOCUMENTS.map((dataset): [string, Statement] => [`export ${dataset.path}`, query(dataset.query(memberExport))]),
      ...DRIVES_DOCUMENTS.filter((dataset) => ['data/document_versions.jsonl', 'data/document_attachments.jsonl'].includes(dataset.path))
        .map((dataset): [string, Statement] => [`export ${dataset.path} (a guest)`, query(dataset.query(guestExport))]),
      ['export documents/<id>.md', query(documentMarkdownQuery(memberExport))],
      // Defty's retrieval (retrieveContext's documents until H2).
      ['retrieval', db.select({ id: documents.id, title: documents.title, text: documents.content_text }).from(documents).where(and(
        eq(documents.org_id, fx.orgId), eq(documents.is_deleted, false), visibleDocumentCondition(member, fx.orgId),
        or(ilike(documents.title, `%${words}%`), ilike(documents.content_text, `%${words}%`)),
      )).limit(10).toSQL()],
      // GET /api/search's documents group, the route's own query (A2): full text or a title substring.
      ['search', searchRouteDocumentsQuery({ orgId: fx.orgId, userId: member, q: words }).toSQL()],
      // GET /api/search's files group: the file rule asked once for each drive and folder.
      ['search files', searchDriveFilesQuery({ id: member, org_id: fx.orgId }, words)!.toSQL()],
      ['search files (names)', namedDriveFilesQuery({ id: member, org_id: fx.orgId }, ['a', 'b', 'c', 'd', 'e']).toSQL()],
    ];
  });
});

test('the access request forms plan within budget (B3)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const { member, guest } = fx.people;
    // A pending request by the guest for every document, and the member's Inbox item for each, as a reviewer's.
    await fx.client.query(`INSERT INTO document_access_requests (id, org_id, document_id, requester_user_id)
      SELECT gen_random_uuid()::text, org_id, id, $2 FROM documents WHERE org_id = $1`, [fx.orgId, guest]);
    await fx.client.query(`INSERT INTO attention_items (id, org_id, user_id, kind, lane, dedupe_key, source_type, source_id, title)
      SELECT gen_random_uuid()::text, org_id, $2, 'document_access_request', 'needs_you', 'document_access_request:' || id || ':' || $2,
        'document_access_request', id, 'guest asked to open a document'
      FROM document_access_requests WHERE org_id = $1`, [fx.orgId, member]);
    await fx.client.query('ANALYZE document_access_requests, attention_items');
    const [document] = await db.select({ id: documents.id }).from(documents).where(eq(documents.org_id, fx.orgId)).limit(1);
    const mine = and(eq(attentionItems.org_id, fx.orgId), eq(attentionItems.user_id, member));
    return [
      // Who is asked (lib/document-access-requests.ts): the people named on the document, then anyone a grant
      // gives edit (chats linked to the drive included), then the owners and admins; each held to the edit check.
      ['access request reviewers, named', query(accessRequestReviewersQuery(fx.orgId, document!.id, guest, 'named'))],
      ['access request reviewers, through any grant', query(accessRequestReviewersQuery(fx.orgId, document!.id, guest, 'grants'))],
      ['access request reviewers, owners and admins', query(accessRequestReviewersQuery(fx.orgId, document!.id, guest, 'admins'))],
      // The Inbox rule for access request items (lib/attention.ts): pending, and the reader can edit the document.
      ['Inbox rule, access request items', db.select({ id: attentionItems.id }).from(attentionItems)
        .where(and(mine, visibleAttentionCondition(member, ['document_access_request'])))
        .orderBy(desc(attentionItems.last_event_at), desc(attentionItems.id)).limit(51).toSQL()],
      ['Inbox rule, access request and document items', db.select({ id: attentionItems.id }).from(attentionItems)
        .where(and(mine, visibleAttentionCondition(member, ['document_access_request', 'document'])))
        .orderBy(desc(attentionItems.last_event_at), desc(attentionItems.id)).limit(51).toSQL()],
    ];
  });
});

test("a project's and a task's linked documents plan within budget (project docs)", async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const { member2, owner } = fx.people;
    // A project and a task with every document of the workspace linked, and the Workspace drive linked to the
    // project. The link tables are analyzed with those rows; the project and the task are then removed (their
    // links go with them), because the fixture's teardown doesn't know them. The statements plan on those statistics.
    const projectId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    await fx.client.query("INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, 'Planning', $3)", [projectId, fx.orgId, `PL${projectId.slice(0, 6)}`]);
    await fx.client.query("INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1, $2, $3, 1, 'Planning', $4)",
      [taskId, fx.orgId, projectId, owner]);
    await fx.client.query(`INSERT INTO project_document_links (id, org_id, project_id, document_id, linked_by)
      SELECT gen_random_uuid()::text, org_id, $2, id, $3 FROM documents WHERE org_id = $1`, [fx.orgId, projectId, owner]);
    await fx.client.query(`INSERT INTO task_document_links (id, org_id, task_id, document_id, linked_by)
      SELECT gen_random_uuid()::text, org_id, $2, id, $3 FROM documents WHERE org_id = $1`, [fx.orgId, taskId, owner]);
    await fx.client.query('INSERT INTO project_drive_links (id, org_id, project_id, drive_id, linked_by) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)',
      [fx.orgId, projectId, fx.workspaceDriveId, owner]);
    await fx.client.query('ANALYZE project_document_links, task_document_links, project_drive_links');
    await fx.client.query('DELETE FROM tasks WHERE id = $1', [taskId]);
    await fx.client.query('DELETE FROM projects WHERE id = $1', [projectId]);
    return [
      // GET /api/projects/:id/documents: the linked drives the viewer holds a role on, and a page of its linked documents.
      ["a project's linked drives", query(projectLinkedDrivesQuery(member2, fx.orgId, projectId))],
      ["a project's linked documents, first page", query(targetLinkedDocumentsQuery(member2, fx.orgId, { kind: 'project', id: projectId }))],
      // GET /api/tasks/:id/documents: the first page and a later one.
      ["a task's linked documents, first page", query(targetLinkedDocumentsQuery(member2, fx.orgId, { kind: 'task', id: taskId }))],
      ["a task's linked documents, later page", query(targetLinkedDocumentsQuery(member2, fx.orgId, { kind: 'task', id: taskId },
        { at: '2026-12-07T10:00:00.000000', id: 'link-cursor' }))],
    ];
  });
});

test('the forms of links to files outside the workspace plan within budget', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const admin = { id: fx.people.admin, org_id: fx.orgId };
    return [
      // GET /api/file-links: the first page and a later one.
      ['workspace links, first page', workspaceFileLinksQuery(admin, null).toSQL()],
      ['workspace links, later page', workspaceFileLinksQuery(admin, { micros: 1_766_000_000_000_000, id: 'link-cursor' }).toSQL()],
      // POST /api/file-links/open, and the statement that starts a download.
      ['opening a link', openFileLinkQuery('planning-token').toSQL()],
      ['starting a download', countFileLinkDownloadQuery(db, { id: 'planning-link', org_id: fx.orgId }).toSQL()],
    ];
  });
});

test('the forms of links to copies of documents plan within budget', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await withinBudget(t, async (fx) => {
    const admin = { id: fx.people.admin, org_id: fx.orgId };
    return [
      // GET /api/file-links: the first page and a later one.
      ['workspace document links, first page', workspaceDocumentLinksQuery(admin, null).toSQL()],
      ['workspace document links, later page', workspaceDocumentLinksQuery(admin, { micros: 1_766_000_000_000_000, id: 'link-cursor' }).toSQL()],
      // POST /api/file-links/document, the statement that opens it, and /document-image.
      ['finding a document link', findDocumentLinkQuery('planning-token').toSQL()],
      ['opening a document link', countDocumentLinkOpenQuery(db, { id: 'planning-link', org_id: fx.orgId }).toSQL()],
      ['an image of a document link', documentLinkImageQuery('planning-token', 0).toSQL()],
    ];
  });
});
