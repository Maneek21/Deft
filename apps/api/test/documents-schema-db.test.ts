import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { getTableConfig } from 'drizzle-orm/pg-core';
import pg from 'pg';
import * as documentsSchema from '@deft/db/documents';
import { UPGRADE_NOTIFICATION_TYPES, asStoredNotificationType } from '../src/lib/notification-types.js';
import { buildChecks } from '../src/scripts/audit-mixed-org-rows.js';

// Drives and documents are created by upgrade 0.3.0-preview.155, and meeting
// notes links, each person's agent edit setting and agent edit suggestions
// by 0.3.0-preview.156, and comments, their replies and who wrote each block
// by 0.3.0-preview.157, and requests for access to a document by
// 0.3.0-preview.158 (db:push-full and db:upgrade both apply them), not by
// schema.ts.

const DRIVE_TABLES = [
  'doc_favorites',
  'doc_folders',
  'document_access_requests',
  'document_attachments',
  'document_block_authors',
  'document_comment_replies',
  'document_comments',
  'document_event_links',
  'document_shares',
  'document_spreadsheets',
  'document_suggestions',
  'document_user_settings',
  'document_versions',
  'documents',
  'drive_members',
  'drives',
  'drives_move_runs',
  'note_document_map',
];
const EMPTY_DOC = '{"type":"doc","content":[]}';

const newId = () => crypto.randomUUID();
const tag = newId().replace(/-/g, '').slice(0, 12);
const orgA = newId();
const orgB = newId();
const alice = newId();
const bob = newId();
const carol = newId();
const spaceA = newId();
const spaceB = newId();
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });

async function rejectsWith(code: string, text: string, values: unknown[] = []) {
  await assert.rejects(client.query(text, values), (error: Error & { code?: string }) => {
    assert.equal(error.code, code, error.message);
    return true;
  });
}

type DriveFields = { kind?: string; default_role?: string | null; owner_user_id?: string | null; system_key?: string | null };
const driveInsert = `INSERT INTO drives (id, org_id, name, kind, default_role, owner_user_id, system_key)
  VALUES ($1, $2, 'Drive', $3, $4, $5, $6)`;
const driveValues = (id: string, orgId: string, fields: DriveFields) => [id, orgId, fields.kind ?? 'open',
  fields.default_role === undefined ? 'edit' : fields.default_role, fields.owner_user_id ?? null, fields.system_key ?? null];

async function drive(orgId: string, fields: DriveFields = {}) {
  const id = newId();
  await client.query(driveInsert, driveValues(id, orgId, fields));
  return id;
}

async function folder(orgId: string, driveId: string) {
  const id = newId();
  await client.query('INSERT INTO doc_folders (id, org_id, drive_id, name) VALUES ($1, $2, $3, $4)', [id, orgId, driveId, 'Plans']);
  return id;
}

const documentInsert = `INSERT INTO documents (id, org_id, drive_id, folder_id, parent_document_id, title, content_text, content_json)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;

async function document(orgId: string, driveId: string, fields: { folder?: string; parent?: string; title?: string; text?: string } = {}) {
  const id = newId();
  await client.query(documentInsert, [id, orgId, driveId, fields.folder ?? null, fields.parent ?? null,
    fields.title ?? '', fields.text ?? '', EMPTY_DOC]);
  return id;
}

before(async () => {
  await client.connect();
  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Docs A', $2), ($3, 'Docs B', $4)`,
    [orgA, `docs-a-${tag}`, orgB, `docs-b-${tag}`]);
  await client.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'Alice'), ($3, $4, 'Bob'), ($5, $6, 'Carol')`,
    [alice, `docs-alice-${tag}@test.local`, bob, `docs-bob-${tag}@test.local`, carol, `docs-carol-${tag}@test.local`]);
  await client.query('INSERT INTO org_members (id, org_id, user_id) VALUES ($1, $2, $3), ($4, $5, $6), ($7, $8, $9)',
    [newId(), orgA, alice, newId(), orgB, bob, newId(), orgA, carol]);
  await client.query(`INSERT INTO spaces (id, org_id, name) VALUES ($1, $2, 'general'), ($3, $4, 'general')`,
    [spaceA, orgA, spaceB, orgB]);
});

after(async () => {
  const orgIds = [orgA, orgB];
  for (const table of ['document_access_requests', 'document_comment_replies', 'document_comments', 'document_block_authors', 'document_suggestions', 'agent_actions', 'document_user_settings', 'document_event_links', 'document_shares', 'drive_members',
    'document_versions', 'document_attachments', 'doc_favorites', 'note_document_map', 'document_spreadsheets', 'documents', 'doc_folders', 'drives', 'events', 'spaces', 'org_members']) {
    await client.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [orgIds]);
  }
  await client.query('DELETE FROM users WHERE id = ANY($1)', [[alice, bob, carol]]);
  await client.query('DELETE FROM orgs WHERE id = ANY($1)', [orgIds]);
  await client.end();
});

test('the upgrade creates every drives table', async () => {
  const { rows } = await client.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name = ANY($1) ORDER BY 1`, [DRIVE_TABLES]);
  assert.deepEqual(rows.map((row) => row.table_name), DRIVE_TABLES);
});

test('the Drizzle mirror matches every column the upgrade creates', async () => {
  const mirrors = [documentsSchema.drives, documentsSchema.driveMembers, documentsSchema.docFolders,
    documentsSchema.documents, documentsSchema.documentShares, documentsSchema.documentVersions,
    documentsSchema.documentAttachments, documentsSchema.docFavorites, documentsSchema.noteDocumentMap, documentsSchema.drivesMoveRuns,
    documentsSchema.documentEventLinks, documentsSchema.documentUserSettings, documentsSchema.documentSuggestions,
    documentsSchema.documentComments, documentsSchema.documentCommentReplies, documentsSchema.documentBlockAuthors,
    documentsSchema.documentAccessRequests, documentsSchema.documentSpreadsheets];
  const sqlType = (type: string) => (type === 'timestamp' ? 'timestamp without time zone' : type);
  const mirrored = mirrors.map(getTableConfig);
  assert.deepEqual(mirrored.map((table) => table.name).sort(), DRIVE_TABLES);
  for (const table of mirrored) {
    const { rows } = await client.query<{ column_name: string; type: string; is_nullable: string }>(`SELECT column_name,
        format_type(a.atttypid, a.atttypmod) AS type, c.is_nullable
      FROM information_schema.columns c
      JOIN pg_attribute a ON a.attrelid = ('public.' || c.table_name)::regclass AND a.attname = c.column_name
      WHERE c.table_schema = 'public' AND c.table_name = $1`, [table.name]);
    const live = rows.map((row) => `${row.column_name}:${row.type}:${row.is_nullable === 'NO' ? 'not null' : 'null'}`).sort();
    const mirror = table.columns.map((column) => `${column.name}:${sqlType(column.getSQLType())}:${column.notNull ? 'not null' : 'null'}`).sort();
    assert.deepEqual(mirror, live, table.name);
  }
  assert.deepEqual(documentsSchema.DOC_ROLES, ['full', 'edit', 'comment', 'view']);
  assert.deepEqual(documentsSchema.DOCUMENT_ACCESS_REQUEST_STATUSES, ['pending', 'granted', 'declined']);
  assert.deepEqual(documentsSchema.DOCUMENT_ACCESS_REQUEST_ROLES, ['view', 'edit']);
});

test("a document's folder must be in the document's drive", async () => {
  const one = await drive(orgA);
  const two = await drive(orgA);
  const plans = await folder(orgA, two);
  const parentInTwo = await document(orgA, two);
  await rejectsWith('23503', documentInsert, [newId(), orgA, one, plans, null, '', '', EMPTY_DOC]);
  await rejectsWith('23503', documentInsert, [newId(), orgA, one, null, parentInTwo, '', '', EMPTY_DOC]);
  await rejectsWith('23503', 'INSERT INTO doc_folders (id, org_id, drive_id, parent_folder_id, name) VALUES ($1, $2, $3, $4, $5)',
    [newId(), orgA, one, plans, 'Nested']);
  // The same folder and parent are accepted inside their own drive.
  await document(orgA, two, { folder: plans });
  await document(orgA, two, { parent: parentInTwo });
});

test("a document can't have both a folder and a parent document", async () => {
  const d = await drive(orgA);
  const plans = await folder(orgA, d);
  const parent = await document(orgA, d);
  await rejectsWith('23514', documentInsert, [newId(), orgA, d, plans, parent, '', '', EMPTY_DOC]);
});

test('the search trigger fills search_vector from title and text', async () => {
  const d = await drive(orgA);
  const doc = await document(orgA, d, { title: 'Quarterly budget', text: 'Hiring plan' });
  const read = async () => (await client.query<{ title: boolean; text: boolean; later: boolean; vector: string }>(`SELECT
      search_vector @@ to_tsquery('simple', 'budget') AS title,
      search_vector @@ to_tsquery('simple', 'hiring') AS text,
      search_vector @@ to_tsquery('simple', 'roadmap') AS later,
      search_vector::text AS vector
    FROM documents WHERE id = $1`, [doc])).rows[0]!;
  const first = await read();
  assert.equal(first.title, true);
  assert.equal(first.text, true);
  assert.equal(first.vector, "'budget':2A 'hiring':3B 'plan':4B 'quarterly':1A", 'title weighs A, text B');
  await client.query("UPDATE documents SET content_text = 'Roadmap' WHERE id = $1", [doc]);
  const second = await read();
  assert.equal(second.text, false, 'the old text is gone');
  assert.equal(second.later, true, 'the new text is searchable');
});

test('past Postgres\'s tsvector limit, the search trigger indexes the start of the text, and the row is still written', async () => {
  const d = await drive(orgA);
  // 150,000 different words: over 1 MB of lexemes.
  const text = Array.from({ length: 150_000 }, (_, k) => `u${k.toString(36).padStart(7, '0')}`).join(' ');
  const doc = await document(orgA, d, { title: 'Many words', text });
  const { rows: [row] } = await client.query<{ title: boolean; start: boolean; stored: number }>(`SELECT
      search_vector @@ to_tsquery('simple', 'many') AS title,
      search_vector @@ to_tsquery('simple', 'u0000001') AS start,
      length(content_text) AS stored
    FROM documents WHERE id = $1`, [doc]);
  assert.deepEqual(row, { title: true, start: true, stored: text.length });
});

test('one personal drive per person and one Workspace drive per org', async () => {
  const personal = { kind: 'personal', default_role: null, owner_user_id: alice };
  await drive(orgA, personal);
  await rejectsWith('23505', driveInsert, driveValues(newId(), orgA, personal));
  await drive(orgA, { system_key: 'workspace' });
  await rejectsWith('23505', driveInsert, driveValues(newId(), orgA, { system_key: 'workspace' }));
  // Another workspace has its own Workspace drive.
  await drive(orgB, { system_key: 'workspace' });
});

test('a frozen personal drive is not the live one: its owner can have a new personal drive beside it', async () => {
  const personal = { kind: 'personal', default_role: null, owner_user_id: bob };
  const first = await drive(orgB, personal);
  await rejectsWith('23505', driveInsert, driveValues(newId(), orgB, personal));
  await client.query('UPDATE drives SET frozen_at = now() WHERE id = $1', [first]);
  const second = await drive(orgB, personal);
  assert.notEqual(second, first);
  await rejectsWith('23505', driveInsert, driveValues(newId(), orgB, personal));
});

test('an open drive has a default role, and only a personal drive has an owner', async () => {
  await rejectsWith('23514', driveInsert, driveValues(newId(), orgA, { default_role: null }));
  await rejectsWith('23514', driveInsert, driveValues(newId(), orgA, { kind: 'private', default_role: 'view' }));
  await rejectsWith('23514', driveInsert, driveValues(newId(), orgA, { kind: 'private', default_role: null, owner_user_id: alice }));
  await rejectsWith('23514', driveInsert, driveValues(newId(), orgA, { kind: 'personal', default_role: null }));
});

test('notification_type has document_shared; entity_tag_type has document', async () => {
  const { rows } = await client.query<{ notification: boolean; tag: boolean }>(`SELECT
    'document_shared' = ANY (enum_range(NULL::notification_type)::text[]) AS notification,
    'document' = ANY (enum_range(NULL::entity_tag_type)::text[]) AS tag`);
  assert.deepEqual(rows[0], { notification: true, tag: true });
  // Every label the API widens its notification type with is a real label.
  const labels = (await client.query<{ label: string }>('SELECT unnest(enum_range(NULL::notification_type))::text AS label')).rows
    .map((row) => row.label);
  for (const type of UPGRADE_NOTIFICATION_TYPES) assert.ok(labels.includes(type), type);
  assert.equal(asStoredNotificationType('document_shared'), 'document_shared');
  assert.ok(labels.includes('document_comment') && labels.includes('document_mention'), 'the .157 labels');
});

test('team_resource_type has document', async () => {
  const { rows } = await client.query<{ present: boolean }>(
    `SELECT 'document' = ANY (enum_range(NULL::team_resource_type)::text[]) AS present`);
  assert.equal(rows[0]?.present, true);
});

test("a drive member naming another org's user is refused by the principal trigger", async () => {
  const d = await drive(orgA);
  const member = 'INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role) VALUES ($1, $2, $3, $4, $5, $6)';
  await rejectsWith('23503', member, [newId(), orgA, d, 'user', bob, 'edit']);
  await rejectsWith('23503', member, [newId(), orgA, d, 'space', spaceB, 'view']);
  await rejectsWith('23503', member, [newId(), orgA, d, 'user', newId(), 'view']);
  await client.query(member, [newId(), orgA, d, 'user', alice, 'full']);
  await client.query(member, [newId(), orgA, d, 'space', spaceA, 'view']);
  await rejectsWith('23503', 'UPDATE drive_members SET principal_id = $1 WHERE drive_id = $2 AND principal_id = $3', [bob, d, alice]);

  const doc = await document(orgA, d);
  const share = 'INSERT INTO document_shares (id, org_id, document_id, principal_type, principal_id, role) VALUES ($1, $2, $3, $4, $5, $6)';
  await rejectsWith('23503', share, [newId(), orgA, doc, 'user', bob, 'view']);
  await rejectsWith('23503', share, [newId(), orgA, doc, 'space', spaceB, 'view']);
  await client.query(share, [newId(), orgA, doc, 'user', alice, 'edit']);
  await client.query(share, [newId(), orgA, doc, 'space', spaceA, 'comment']);
});

test("a personal drive owned by another org's user is refused by the member trigger", async () => {
  const personal = (owner: string) => ({ kind: 'personal', default_role: null, owner_user_id: owner });
  await rejectsWith('23503', driveInsert, driveValues(newId(), orgA, personal(bob)));
  const carols = await drive(orgA, personal(carol));
  await rejectsWith('23503', 'UPDATE drives SET owner_user_id = $1 WHERE id = $2', [bob, carols]);
  await rejectsWith('23503', 'UPDATE drives SET org_id = $1 WHERE id = $2', [orgB, carols]);
  // Freezing a departed owner's drive doesn't depend on their membership row;
  // naming the owner again does.
  await client.query('BEGIN');
  try {
    await client.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [orgA, carol]);
    await client.query('UPDATE drives SET frozen_at = now(), name = $1 WHERE id = $2', ['Frozen', carols]);
    await rejectsWith('23503', 'UPDATE drives SET owner_user_id = owner_user_id WHERE id = $1', [carols]);
  } finally {
    await client.query('ROLLBACK');
  }
});

test("a favorite for another org's user is refused by the member trigger", async () => {
  const favorite = 'INSERT INTO doc_favorites (id, org_id, user_id, target_type, target_id) VALUES ($1, $2, $3, $4, $5)';
  const d = await drive(orgA);
  await rejectsWith('23503', favorite, [newId(), orgA, bob, 'drive', d]);
  const id = newId();
  await client.query(favorite, [id, orgA, alice, 'drive', d]);
  await rejectsWith('23503', 'UPDATE doc_favorites SET user_id = $1 WHERE id = $2', [bob, id]);
  await rejectsWith('23503', 'UPDATE doc_favorites SET org_id = $1 WHERE id = $2', [orgB, id]);
});

test("a document pointing at another org's drive is refused", async () => {
  const driveB = await drive(orgB);
  await rejectsWith('23503', documentInsert, [newId(), orgA, driveB, null, null, '', '', EMPTY_DOC]);
  await rejectsWith('23503', 'INSERT INTO doc_folders (id, org_id, drive_id, name) VALUES ($1, $2, $3, $4)', [newId(), orgA, driveB, 'X']);
  await rejectsWith('23503', 'INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role) VALUES ($1, $2, $3, $4, $5, $6)',
    [newId(), orgA, driveB, 'user', alice, 'view']);
  // A share, version or attachment row carries its document's org.
  const docA = await document(orgA, await drive(orgA));
  await rejectsWith('23503', 'INSERT INTO document_shares (id, org_id, document_id, principal_type, principal_id, role) VALUES ($1, $2, $3, $4, $5, $6)',
    [newId(), orgB, docA, 'user', bob, 'view']);
  await rejectsWith('23503', `INSERT INTO document_versions (id, org_id, document_id, kind, content_json, size_bytes) VALUES ($1, $2, $3, 'auto', $4, 0)`,
    [newId(), orgB, docA, EMPTY_DOC]);
});

test("a meeting-notes link to another org's event or document is refused", async () => {
  const event = async (orgId: string) => {
    const id = newId();
    await client.query(`INSERT INTO events (id, org_id, source, event_type, external_id, title, timestamp, metadata)
      VALUES ($1, $2, 'native', 'calendar_event', $1, 'Weekly sync', now(), '{}'::jsonb)`, [id, orgId]);
    return id;
  };
  const link = 'INSERT INTO document_event_links (id, org_id, document_id, event_id, created_by) VALUES ($1, $2, $3, $4, $5)';
  const docA = await document(orgA, await drive(orgA));
  const docB = await document(orgB, await drive(orgB));
  const eventA = await event(orgA);
  const eventB = await event(orgB);
  // An event of another workspace (the trigger) and a document of another workspace (the org-qualified key).
  await rejectsWith('23503', link, [newId(), orgA, docA, eventB, alice]);
  await rejectsWith('23503', link, [newId(), orgA, docB, eventA, alice]);
  await rejectsWith('23503', link, [newId(), orgA, docA, newId(), alice]);
  const id = newId();
  await client.query(link, [id, orgA, docA, eventA, alice]);
  await rejectsWith('23505', link, [newId(), orgA, docA, eventA, alice]);
  await rejectsWith('23503', 'UPDATE document_event_links SET event_id = $1 WHERE id = $2', [eventB, id]);
  // Deleting the event removes its link and keeps the document.
  await client.query('DELETE FROM events WHERE id = $1', [eventA]);
  assert.equal((await client.query('SELECT 1 FROM document_event_links WHERE id = $1', [id])).rowCount, 0);
  assert.equal((await client.query('SELECT 1 FROM documents WHERE id = $1', [docA])).rowCount, 1);
});

test("a person's agent edit setting must name a person of its own workspace, once, with a known mode", async () => {
  const setting = 'INSERT INTO document_user_settings (id, org_id, user_id, agent_edit_mode) VALUES ($1, $2, $3, $4)';
  // Bob is a person of the other workspace; a made-up id is nobody.
  await rejectsWith('23503', setting, [newId(), orgA, bob, 'direct']);
  await rejectsWith('23503', setting, [newId(), orgA, newId(), 'direct']);
  await rejectsWith('23514', setting, [newId(), orgA, alice, 'always']);
  const id = newId();
  await client.query('INSERT INTO document_user_settings (id, org_id, user_id) VALUES ($1, $2, $3)', [id, orgA, alice]);
  const stored = await client.query<{ agent_edit_mode: string }>('SELECT agent_edit_mode FROM document_user_settings WHERE id = $1', [id]);
  assert.equal(stored.rows[0]?.agent_edit_mode, 'suggest_when_open', 'the default');
  await rejectsWith('23505', setting, [newId(), orgA, alice, 'direct']);
  await rejectsWith('23503', 'UPDATE document_user_settings SET user_id = $1 WHERE id = $2', [bob, id]);
  await rejectsWith('23503', 'UPDATE document_user_settings SET org_id = $1 WHERE id = $2', [orgB, id]);
  await rejectsWith('23514', "UPDATE document_user_settings SET agent_edit_mode = 'DIRECT' WHERE id = $1", [id]);
  // The same person has a row of their own in another workspace they belong to.
  await client.query('INSERT INTO org_members (id, org_id, user_id) VALUES ($1, $2, $3)', [newId(), orgB, alice]);
  await client.query(setting, [newId(), orgB, alice, 'direct']);
  // Changing the mode doesn't depend on the membership row; naming the person again does.
  await client.query('BEGIN');
  try {
    await client.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [orgA, alice]);
    await client.query("UPDATE document_user_settings SET agent_edit_mode = 'suggest' WHERE id = $1", [id]);
    await rejectsWith('23503', 'UPDATE document_user_settings SET user_id = user_id WHERE id = $1', [id]);
  } finally {
    await client.query('ROLLBACK');
  }
});

test("a suggestion names its own workspace's action, asker and agent, once per action, with a known status", async () => {
  const doc = await document(orgA, await drive(orgA));
  const action = async (orgId: string, userId: string) => {
    const id = newId();
    await client.query(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier)
      VALUES ($1, $2, $3, 'edit_document', '{}', 'quick')`, [id, orgId, userId]);
    return id;
  };
  const actionA = await action(orgA, alice);
  const actionB = await action(orgB, bob);
  const suggestion = `INSERT INTO document_suggestions (id, org_id, document_id, action_id, asker_user_id, agent_user_id,
      base_json, base_revision, ops, proposed_json, changed_block_ids, status)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 0, '[]', $7, '{}', $8)`;
  // Another workspace's action, asker or agent, and a row of another workspace for this document.
  await rejectsWith('23503', suggestion, [newId(), orgA, doc, actionB, alice, carol, EMPTY_DOC, 'pending']);
  await rejectsWith('23503', suggestion, [newId(), orgA, doc, actionA, bob, carol, EMPTY_DOC, 'pending']);
  await rejectsWith('23503', suggestion, [newId(), orgA, doc, actionA, alice, bob, EMPTY_DOC, 'pending']);
  await rejectsWith('23503', suggestion, [newId(), orgA, doc, newId(), alice, carol, EMPTY_DOC, 'pending']);
  await rejectsWith('23503', suggestion, [newId(), orgB, doc, actionB, bob, bob, EMPTY_DOC, 'pending']);
  await rejectsWith('23514', suggestion, [newId(), orgA, doc, actionA, alice, carol, EMPTY_DOC, 'approved']);
  const id = newId();
  await client.query(suggestion, [id, orgA, doc, actionA, alice, carol, EMPTY_DOC, 'pending']);
  await rejectsWith('23505', suggestion, [newId(), orgA, doc, actionA, alice, carol, EMPTY_DOC, 'pending']);
  await rejectsWith('23503', 'UPDATE document_suggestions SET asker_user_id = $1 WHERE id = $2', [bob, id]);
  await rejectsWith('23503', 'UPDATE document_suggestions SET agent_user_id = $1 WHERE id = $2', [bob, id]);
  await rejectsWith('23503', 'UPDATE document_suggestions SET action_id = $1 WHERE id = $2', [actionB, id]);
  // A status change checks nothing again; deleting the action removes its suggestion.
  await client.query("UPDATE document_suggestions SET status = 'applying' WHERE id = $1", [id]);
  await client.query('DELETE FROM agent_actions WHERE id = $1', [actionA]);
  assert.equal((await client.query('SELECT 1 FROM document_suggestions WHERE id = $1', [id])).rowCount, 0);
});

test("a comment, reply or block author naming another workspace's person or action is refused by the member trigger", async () => {
  const doc = await document(orgA, await drive(orgA));
  const actionB = newId();
  await client.query(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier)
    VALUES ($1, $2, $3, 'comment_on_document', '{}', 'quick')`, [actionB, orgB, bob]);
  const body = '{"type":"doc","content":[]}';
  const comment = `INSERT INTO document_comments (id, org_id, document_id, block_id, body_json, body_text, author_user_id, agent_user_id, action_id)
    VALUES ($1, $2, $3, 'b1', $4, '', $5, $6, $7)`;
  await rejectsWith('23503', comment, [newId(), orgA, doc, body, bob, null, null]);
  await rejectsWith('23503', comment, [newId(), orgA, doc, body, alice, bob, null]);
  await rejectsWith('23503', comment, [newId(), orgA, doc, body, alice, null, actionB]);
  await rejectsWith('23503', comment, [newId(), orgB, doc, body, bob, null, null]);
  const id = newId();
  await client.query(comment, [id, orgA, doc, body, alice, carol, null]);
  await rejectsWith('23503', 'UPDATE document_comments SET resolved_by = $1, resolved_at = now() WHERE id = $2', [bob, id]);
  await client.query('UPDATE document_comments SET resolved_by = $1, resolved_at = now() WHERE id = $2', [carol, id]);
  const reply = `INSERT INTO document_comment_replies (id, org_id, comment_id, body_json, body_text, author_user_id, agent_user_id)
    VALUES ($1, $2, $3, $4, '', $5, $6)`;
  await rejectsWith('23503', reply, [newId(), orgA, id, body, bob, null]);
  await rejectsWith('23503', reply, [newId(), orgB, id, body, bob, null]);
  await client.query(reply, [newId(), orgA, id, body, carol, alice]);
  const author = `INSERT INTO document_block_authors (id, org_id, document_id, block_id, created_by_user_id, last_agent_id, last_written_at)
    VALUES ($1, $2, $3, $4, $5, $6, now())`;
  await rejectsWith('23503', author, [newId(), orgA, doc, 'b1', bob, null]);
  await rejectsWith('23503', author, [newId(), orgA, doc, 'b1', alice, bob]);
  await client.query(author, [newId(), orgA, doc, 'b1', alice, carol]);
  await rejectsWith('23505', author, [newId(), orgA, doc, 'b1', alice, null]);
});

test('a retried agent edit stores one version', async () => {
  const doc = await document(orgA, await drive(orgA));
  const version = `INSERT INTO document_versions (id, org_id, document_id, kind, action_id, content_json, size_bytes)
    VALUES ($1, $2, $3, $4, $5, $6, 0)`;
  const action = newId();
  await client.query(version, [newId(), orgA, doc, 'agent', action, EMPTY_DOC]);
  await rejectsWith('23505', version, [newId(), orgA, doc, 'agent', action, EMPTY_DOC]);
  await client.query(version, [newId(), orgA, doc, 'auto', action, EMPTY_DOC]);
});

// Same definitions as the Versioned Upgrade job checks after db:upgrade (ci.yml).
const constraintsSql = `SELECT string_agg(conname || ': ' || pg_get_constraintdef(oid), ' | ' ORDER BY conname) AS v
  FROM pg_constraint WHERE conrelid = $1::regclass AND contype IN ('c', 'f')`;
const indexesSql = `SELECT string_agg(pg_get_indexdef(i.indexrelid), ' | ' ORDER BY c.relname) AS v
  FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = $1::regclass AND NOT i.indisprimary`;

const DEFINITIONS: Record<string, { constraints: string; indexes: string }> = {
  documents: {
    constraints: [
      'documents_drive_fk: FOREIGN KEY (org_id, drive_id) REFERENCES drives(org_id, id)',
      'documents_folder_fk: FOREIGN KEY (org_id, drive_id, folder_id) REFERENCES doc_folders(org_id, drive_id, id) DEFERRABLE',
      'documents_folder_or_parent: CHECK ((NOT ((folder_id IS NOT NULL) AND (parent_document_id IS NOT NULL))))',
      'documents_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id)',
      'documents_parent_fk: FOREIGN KEY (org_id, drive_id, parent_document_id) REFERENCES documents(org_id, drive_id, id) DEFERRABLE',
    ].join(' | '),
    indexes: [
      'CREATE UNIQUE INDEX documents_org_drive_id_key ON public.documents USING btree (org_id, drive_id, id)',
      'CREATE INDEX documents_org_drive_live_idx ON public.documents USING btree (org_id, drive_id) WHERE (NOT is_deleted)',
      'CREATE UNIQUE INDEX documents_org_id_id_key ON public.documents USING btree (org_id, id)',
      'CREATE INDEX documents_org_kind_live_idx ON public.documents USING btree (org_id, kind) WHERE (is_deleted IS FALSE)',
      'CREATE INDEX documents_parent_idx ON public.documents USING btree (parent_document_id)',
      'CREATE INDEX documents_search_idx ON public.documents USING gin (search_vector)',
    ].join(' | '),
  },
  drive_members: {
    constraints: [
      'drive_members_drive_fk: FOREIGN KEY (org_id, drive_id) REFERENCES drives(org_id, id)',
      'drive_members_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id)',
      "drive_members_principal_type_check: CHECK ((principal_type = ANY (ARRAY['user'::text, 'space'::text])))",
      "drive_members_role_check: CHECK ((role = ANY (ARRAY['full'::text, 'edit'::text, 'comment'::text, 'view'::text])))",
    ].join(' | '),
    indexes: [
      'CREATE UNIQUE INDEX drive_members_drive_principal_key ON public.drive_members USING btree (drive_id, principal_type, principal_id)',
      'CREATE INDEX drive_members_principal_idx ON public.drive_members USING btree (principal_type, principal_id)',
      "CREATE UNIQUE INDEX drive_members_space_link_uidx ON public.drive_members USING btree (org_id, principal_id) WHERE ((principal_type = 'space'::text) AND is_link)",
    ].join(' | '),
  },
  document_event_links: {
    constraints: [
      'document_event_links_document_fk: FOREIGN KEY (org_id, document_id) REFERENCES documents(org_id, id)',
      'document_event_links_event_id_fkey: FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE',
      'document_event_links_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id)',
    ].join(' | '),
    indexes: [
      'CREATE INDEX document_event_links_document_idx ON public.document_event_links USING btree (org_id, document_id)',
      'CREATE UNIQUE INDEX document_event_links_event_document_key ON public.document_event_links USING btree (event_id, document_id)',
    ].join(' | '),
  },
  document_user_settings: {
    constraints: [
      "document_user_settings_agent_edit_mode_check: CHECK ((agent_edit_mode = ANY (ARRAY['direct'::text, 'suggest'::text, 'suggest_when_open'::text])))",
      'document_user_settings_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id)',
      'document_user_settings_user_id_fkey: FOREIGN KEY (user_id) REFERENCES users(id)',
    ].join(' | '),
    indexes: 'CREATE UNIQUE INDEX document_user_settings_org_user_key ON public.document_user_settings USING btree (org_id, user_id)',
  },
  document_suggestions: {
    constraints: [
      'document_suggestions_action_id_fkey: FOREIGN KEY (action_id) REFERENCES agent_actions(id) ON DELETE CASCADE',
      'document_suggestions_agent_user_id_fkey: FOREIGN KEY (agent_user_id) REFERENCES users(id)',
      'document_suggestions_asker_user_id_fkey: FOREIGN KEY (asker_user_id) REFERENCES users(id)',
      'document_suggestions_document_fk: FOREIGN KEY (org_id, document_id) REFERENCES documents(org_id, id)',
      'document_suggestions_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id)',
      "document_suggestions_status_check: CHECK ((status = ANY (ARRAY['pending'::text, 'applying'::text, 'accepted'::text, 'partially_accepted'::text, 'rejected'::text, 'expired'::text, 'cancelled'::text])))",
    ].join(' | '),
    indexes: [
      'CREATE UNIQUE INDEX document_suggestions_action_key ON public.document_suggestions USING btree (action_id)',
      'CREATE INDEX document_suggestions_asker_status_idx ON public.document_suggestions USING btree (org_id, asker_user_id, status)',
      'CREATE INDEX document_suggestions_document_status_idx ON public.document_suggestions USING btree (org_id, document_id, status)',
      "CREATE INDEX document_suggestions_open_created_idx ON public.document_suggestions USING btree (created_at) WHERE (status = ANY (ARRAY['pending'::text, 'applying'::text]))",
    ].join(' | '),
  },
  document_comments: {
    constraints: [
      'document_comments_agent_user_id_fkey: FOREIGN KEY (agent_user_id) REFERENCES users(id)',
      'document_comments_author_user_id_fkey: FOREIGN KEY (author_user_id) REFERENCES users(id)',
      'document_comments_document_fk: FOREIGN KEY (org_id, document_id) REFERENCES documents(org_id, id)',
      'document_comments_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id)',
    ].join(' | '),
    indexes: [
      'CREATE INDEX document_comments_document_resolved_idx ON public.document_comments USING btree (document_id, resolved_at)',
      'CREATE UNIQUE INDEX document_comments_org_id_id_key ON public.document_comments USING btree (org_id, id)',
      'CREATE UNIQUE INDEX document_comments_org_request_key ON public.document_comments USING btree (org_id, request_key)',
    ].join(' | '),
  },
  document_comment_replies: {
    constraints: [
      'document_comment_replies_agent_user_id_fkey: FOREIGN KEY (agent_user_id) REFERENCES users(id)',
      'document_comment_replies_author_user_id_fkey: FOREIGN KEY (author_user_id) REFERENCES users(id)',
      'document_comment_replies_comment_fk: FOREIGN KEY (org_id, comment_id) REFERENCES document_comments(org_id, id)',
      'document_comment_replies_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id)',
    ].join(' | '),
    indexes: 'CREATE INDEX document_comment_replies_comment_idx ON public.document_comment_replies USING btree (comment_id)',
  },
  document_block_authors: {
    constraints: [
      'document_block_authors_document_fk: FOREIGN KEY (org_id, document_id) REFERENCES documents(org_id, id)',
      'document_block_authors_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id)',
    ].join(' | '),
    indexes: 'CREATE UNIQUE INDEX document_block_authors_document_block_key ON public.document_block_authors USING btree (document_id, block_id)',
  },
  document_access_requests: {
    constraints: [
      'document_access_requests_decided_by_fkey: FOREIGN KEY (decided_by) REFERENCES users(id)',
      "document_access_requests_decision_check: CHECK (((status = 'pending'::text) = (decided_at IS NULL)))",
      'document_access_requests_document_fk: FOREIGN KEY (org_id, document_id) REFERENCES documents(org_id, id)',
      'document_access_requests_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id)',
      "document_access_requests_pending_decider_check: CHECK (((status <> 'pending'::text) OR (decided_by IS NULL)))",
      'document_access_requests_requester_user_id_fkey: FOREIGN KEY (requester_user_id) REFERENCES users(id)',
      "document_access_requests_role_requested_check: CHECK ((role_requested = ANY (ARRAY['view'::text, 'edit'::text])))",
      "document_access_requests_status_check: CHECK ((status = ANY (ARRAY['pending'::text, 'granted'::text, 'declined'::text])))",
    ].join(' | '),
    indexes: [
      "CREATE UNIQUE INDEX document_access_requests_pending_key ON public.document_access_requests USING btree (org_id, document_id, requester_user_id) WHERE (status = 'pending'::text)",
      'CREATE INDEX document_access_requests_requester_idx ON public.document_access_requests USING btree (org_id, requester_user_id, created_at)',
    ].join(' | '),
  },
  document_spreadsheets: {
    constraints: [
      'document_spreadsheets_col_count_check: CHECK ((col_count >= 0))',
      'document_spreadsheets_computed_revision_check: CHECK ((computed_revision >= 0))',
      'document_spreadsheets_document_fk: FOREIGN KEY (org_id, document_id) REFERENCES documents(org_id, id)',
      'document_spreadsheets_format_version_check: CHECK ((format_version >= 1))',
      'document_spreadsheets_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id)',
      'document_spreadsheets_populated_cell_count_check: CHECK ((populated_cell_count >= 0))',
      'document_spreadsheets_row_count_check: CHECK ((row_count >= 0))',
      'document_spreadsheets_size_bytes_check: CHECK ((size_bytes >= 0))',
    ].join(' | '),
    indexes: 'CREATE UNIQUE INDEX document_spreadsheets_org_doc_key ON public.document_spreadsheets USING btree (org_id, document_id)',
  },
  document_shares: {
    constraints: [
      'document_shares_document_fk: FOREIGN KEY (org_id, document_id) REFERENCES documents(org_id, id)',
      'document_shares_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id)',
      "document_shares_principal_type_check: CHECK ((principal_type = ANY (ARRAY['user'::text, 'space'::text])))",
      "document_shares_role_check: CHECK ((role = ANY (ARRAY['edit'::text, 'comment'::text, 'view'::text])))",
    ].join(' | '),
    indexes: [
      'CREATE UNIQUE INDEX document_shares_document_principal_key ON public.document_shares USING btree (document_id, principal_type, principal_id)',
      'CREATE INDEX document_shares_principal_idx ON public.document_shares USING btree (principal_type, principal_id)',
    ].join(' | '),
  },
};

test('documents, drive_members, document_shares, document_event_links, document_user_settings, document_suggestions, the comment tables and document_access_requests have the definitions the upgrade job checks', async () => {
  for (const [table, expected] of Object.entries(DEFINITIONS)) {
    const constraints = await client.query<{ v: string }>(constraintsSql, [`public.${table}`]);
    const indexes = await client.query<{ v: string }>(indexesSql, [`public.${table}`]);
    assert.equal(constraints.rows[0]?.v, expected.constraints, `${table} foreign keys and checks`);
    assert.equal(indexes.rows[0]?.v, expected.indexes, `${table} indexes`);
  }
});

// Requests for access to a document (B1, upgrade 0.3.0-preview.158).
const accessRequest = `INSERT INTO document_access_requests (id, org_id, document_id, requester_user_id, role_requested, status, decided_by, decided_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;
type AccessRequestFields = { role?: string; status?: string; decidedBy?: string | null; decided?: boolean };
const accessRequestValues = (id: string, orgId: string, doc: string, requester: string, fields: AccessRequestFields = {}) => {
  const status = fields.status ?? 'pending';
  const decided = fields.decided ?? status !== 'pending';
  return [id, orgId, doc, requester, fields.role ?? 'view', status, fields.decidedBy ?? null, decided ? new Date() : null];
};

test('the access requests upgrade adds its member trigger, with a fixed search_path, and the three notification labels', async () => {
  const trigger = await client.query<{ def: string; config: string[] | null }>(`SELECT pg_get_triggerdef(t.oid) AS def, p.proconfig AS config
    FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = 'public.document_access_requests'::regclass AND NOT t.tgisinternal`);
  assert.equal(trigger.rowCount, 1, 'one trigger on document_access_requests');
  assert.match(trigger.rows[0]!.def, /^CREATE TRIGGER document_access_requests_member_check BEFORE INSERT OR UPDATE OF org_id, requester_user_id, decided_by ON public\.document_access_requests FOR EACH ROW EXECUTE FUNCTION (public\.)?document_access_request_member_check\(\)$/);
  assert.deepEqual(trigger.rows[0]!.config, ['search_path=pg_catalog, public, pg_temp']);
  const columns = await client.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'document_access_requests' AND column_name = 'is_deleted'`);
  assert.equal(columns.rowCount, 0, 'a request is closed by its status, never deleted');
});

test('notification_type has document_suggestion, document_access_request and document_suggestion_expired; every upgrade label is in the enum', async () => {
  const labels = (await client.query<{ label: string }>('SELECT unnest(enum_range(NULL::notification_type))::text AS label')).rows
    .map((row) => row.label);
  const widened: readonly string[] = UPGRADE_NOTIFICATION_TYPES;
  for (const label of ['document_suggestion', 'document_access_request', 'document_suggestion_expired']) {
    assert.ok(labels.includes(label), `${label} is a notification_type label`);
    assert.ok(widened.includes(label), `${label} is in UPGRADE_NOTIFICATION_TYPES`);
  }
  for (const type of UPGRADE_NOTIFICATION_TYPES) assert.ok(labels.includes(type), type);
  assert.deepEqual(widened.slice(0, 3), ['document_shared', 'document_comment', 'document_mention'], "the new labels come after S1's");
});

test('one pending access request per person and document; once granted or declined, a new pending one is allowed', async () => {
  const doc = await document(orgA, await drive(orgA));
  const first = newId();
  await client.query(accessRequest, accessRequestValues(first, orgA, doc, carol));
  await rejectsWith('23505', accessRequest, accessRequestValues(newId(), orgA, doc, carol, { role: 'edit' }));
  // Another person, or the same person on another document, has a pending request of their own.
  await client.query(accessRequest, accessRequestValues(newId(), orgA, doc, alice));
  await client.query(accessRequest, accessRequestValues(newId(), orgA, await document(orgA, await drive(orgA)), carol));
  await client.query("UPDATE document_access_requests SET status = 'granted', decided_by = $1, decided_at = now() WHERE id = $2", [alice, first]);
  const second = newId();
  await client.query(accessRequest, accessRequestValues(second, orgA, doc, carol, { role: 'edit' }));
  await client.query("UPDATE document_access_requests SET status = 'declined', decided_by = $1, decided_at = now() WHERE id = $2", [alice, second]);
  await client.query(accessRequest, accessRequestValues(newId(), orgA, doc, carol));
  const stored = await client.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM document_access_requests
    WHERE document_id = $1 AND requester_user_id = $2 GROUP BY status ORDER BY status`, [doc, carol]);
  assert.deepEqual(stored.rows, [{ status: 'declined', n: 1 }, { status: 'granted', n: 1 }, { status: 'pending', n: 1 }]);
  // The defaults: a view request, pending.
  const id = newId();
  await client.query('INSERT INTO document_access_requests (id, org_id, document_id, requester_user_id) VALUES ($1, $2, $3, $4)',
    [id, orgA, await document(orgA, await drive(orgA)), carol]);
  const row = await client.query<{ role_requested: string; status: string }>('SELECT role_requested, status FROM document_access_requests WHERE id = $1', [id]);
  assert.deepEqual(row.rows[0], { role_requested: 'view', status: 'pending' });
});

test("an access request's role must be view or edit, and its status pending, granted or declined", async () => {
  const doc = await document(orgA, await drive(orgA));
  await rejectsWith('23514', accessRequest, accessRequestValues(newId(), orgA, doc, carol, { role: 'comment' }));
  await rejectsWith('23514', accessRequest, accessRequestValues(newId(), orgA, doc, carol, { role: 'full' }));
  await rejectsWith('23514', accessRequest, accessRequestValues(newId(), orgA, doc, carol, { status: 'expired', decidedBy: alice }));
  const id = newId();
  await client.query(accessRequest, accessRequestValues(id, orgA, doc, carol, { role: 'edit' }));
  await rejectsWith('23514', "UPDATE document_access_requests SET role_requested = 'comment' WHERE id = $1", [id]);
});

test('a pending access request has no decided_at, and a decided one has it', async () => {
  const doc = await document(orgA, await drive(orgA));
  await rejectsWith('23514', accessRequest, accessRequestValues(newId(), orgA, doc, carol, { status: 'pending', decided: true }));
  await rejectsWith('23514', accessRequest, accessRequestValues(newId(), orgA, doc, carol, { status: 'granted', decidedBy: alice, decided: false }));
  await rejectsWith('23514', accessRequest, accessRequestValues(newId(), orgA, doc, carol, { status: 'declined', decidedBy: alice, decided: false }));
  const id = newId();
  await client.query(accessRequest, accessRequestValues(id, orgA, doc, carol));
  await rejectsWith('23514', "UPDATE document_access_requests SET status = 'granted', decided_by = $1 WHERE id = $2", [alice, id]);
  // A decided request may name no decider (closed without one: a requester who has left).
  await client.query("UPDATE document_access_requests SET status = 'declined', decided_at = now() WHERE id = $1", [id]);
});

test('a pending access request names no decider; a decided one may name one or none', async () => {
  const doc = await document(orgA, await drive(orgA));
  // Alice is a member of the workspace, so only the CHECK refuses these.
  await rejectsWith('23514', accessRequest, accessRequestValues(newId(), orgA, doc, carol, { status: 'pending', decidedBy: alice, decided: false }));
  await rejectsWith('23514', `INSERT INTO document_access_requests (id, org_id, document_id, requester_user_id, decided_by)
    VALUES ($1, $2, $3, $4, $5)`, [newId(), orgA, doc, carol, alice]);
  const pending = newId();
  await client.query(accessRequest, accessRequestValues(pending, orgA, doc, carol));
  await rejectsWith('23514', 'UPDATE document_access_requests SET decided_by = $1 WHERE id = $2', [alice, pending]);
  // Granted with a decider, then reopened without clearing it, is refused too.
  await client.query("UPDATE document_access_requests SET status = 'granted', decided_by = $1, decided_at = now() WHERE id = $2", [alice, pending]);
  await rejectsWith('23514', "UPDATE document_access_requests SET status = 'pending', decided_at = NULL WHERE id = $1", [pending]);
  // Decided rows: declined with a decider, and granted or declined with none.
  await client.query(accessRequest, accessRequestValues(newId(), orgA, await document(orgA, await drive(orgA)), carol, { status: 'declined', decidedBy: alice }));
  await client.query(accessRequest, accessRequestValues(newId(), orgA, await document(orgA, await drive(orgA)), carol, { status: 'granted' }));
  await client.query(accessRequest, accessRequestValues(newId(), orgA, await document(orgA, await drive(orgA)), carol, { status: 'declined' }));
});

test("an access request naming a requester or decider outside its workspace, or another workspace's document, is refused", async () => {
  const docA = await document(orgA, await drive(orgA));
  const docB = await document(orgB, await drive(orgB));
  // Bob belongs to the other workspace; a made-up id is nobody.
  await rejectsWith('23503', accessRequest, accessRequestValues(newId(), orgA, docA, bob));
  await rejectsWith('23503', accessRequest, accessRequestValues(newId(), orgA, docA, newId()));
  await rejectsWith('23503', accessRequest, accessRequestValues(newId(), orgA, docA, carol, { status: 'granted', decidedBy: bob }));
  // A document of another workspace (the org-qualified key).
  await rejectsWith('23503', accessRequest, accessRequestValues(newId(), orgA, docB, carol));
  await rejectsWith('23503', accessRequest, accessRequestValues(newId(), orgB, docA, bob));
  const id = newId();
  await client.query(accessRequest, accessRequestValues(id, orgA, docA, carol));
  await rejectsWith('23503', 'UPDATE document_access_requests SET requester_user_id = $1 WHERE id = $2', [bob, id]);
  await rejectsWith('23503', "UPDATE document_access_requests SET status = 'granted', decided_by = $1, decided_at = now() WHERE id = $2", [bob, id]);
  // Closing a departed requester's request without naming anyone doesn't depend on their membership row; naming them again does.
  await client.query('BEGIN');
  try {
    await client.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [orgA, carol]);
    await client.query("UPDATE document_access_requests SET status = 'declined', decided_at = now() WHERE id = $1", [id]);
    await rejectsWith('23503', 'UPDATE document_access_requests SET requester_user_id = requester_user_id WHERE id = $1', [id]);
  } finally {
    await client.query('ROLLBACK');
  }
});

test("the mixed-org audit checks an access request's requester and decider", () => {
  const registered = new Set(buildChecks().filter((c) => c.orgB === null && c.severity === 'mismatch').map((c) => c.columns[0]));
  assert.ok(registered.has('document_access_requests.requester_user_id'), 'requester_user_id');
  assert.ok(registered.has('document_access_requests.decided_by'), 'decided_by');
});
