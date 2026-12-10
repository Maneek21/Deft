/**
 * `DEFT_SHEETS_ENABLED=false` is off everywhere: a spreadsheet made while the switch was on is absent from
 * every place that lists or reads documents for a person or an agent, and present there with the switch on.
 * A document of kind `document` with the same words stays listed in both states.
 *
 * The switch is held in the access rule (lib/document-access-sql.ts): with it off nobody can open a
 * spreadsheet, so the places below agree whether or not they carry a condition of their own. Nothing stored
 * is touched: turning the switch on again shows everything as it was (the last test).
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheets-off-switch-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { sql } from 'drizzle-orm';
import { documents } from '@deft/db/documents';
import { closeDb, db } from '../src/lib/db.js';
import { documentRoleFor, documentViewers, visibleDocumentCondition, visibleDocumentIdSql } from '../src/lib/document-access.js';
import { requestDocumentAccess } from '../src/lib/document-access-requests.js';
import { promotableNoteDocument, readNoteDocument, searchNoteDocuments } from '../src/lib/legacy-notes.js';
import { documentMentionSearchQuery } from '../src/lib/native-mentions.js';
import { retrieveContext } from '../src/lib/retrieve-context.js';
import { exportWorkspace, type ExportOptions } from '../src/lib/workspace-export/export.js';
import { documentAccessRequestRoutes } from '../src/routes/document-access-requests.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveRoutes } from '../src/routes/drives.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { searchRoutes } from '../src/routes/search.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

let fx: DrivesFixture | undefined;
let scratch = '';
let sheetId = '';
let documentId = '';
/** The member's notices that name the spreadsheet and the document. */
const notice = { sheet: randomUUID(), document: randomUUID() };
/** A made-up word that only these two titles hold. */
const WORD = 'Zephyrquill';

async function withSheetsFlag<T>(value: 'true' | 'false', fn: () => Promise<T>): Promise<T> {
  const prev = process.env.DEFT_SHEETS_ENABLED;
  process.env.DEFT_SHEETS_ENABLED = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = prev;
  }
}

before(async () => {
  if (!url) return;
  scratch = await mkdtemp(join(tmpdir(), 'sheets-off-'));
  await mkdir(join(scratch, 'uploads'));
  fx = await setupDrivesFixture('sheets-off', {
    routes: [
      { path: '/api/drives', app: driveRoutes },
      { path: '/api/documents/:id/access-requests', app: documentAccessRequestRoutes },
      { path: '/api/documents', app: documentRoutes },
      { path: '/api/search', app: searchRoutes },
      { path: '/api/inbox', app: inboxRoutes },
    ],
  });
  await withSheetsFlag('true', async () => {
    const made = async (kind: 'spreadsheet' | 'document', title: string) => {
      const res = await fx!.request(fx!.people.member, 'POST', '/api/documents', { drive_id: fx!.workspaceDriveId, kind, title });
      assert.equal(res.status, 201);
      return ((await res.json()) as { document: { id: string } }).document.id;
    };
    sheetId = await made('spreadsheet', `${WORD} ledger`);
    documentId = await made('document', `${WORD} notes`);
  });
  // A notice that names each one, as a mention in it would leave in the member's Inbox.
  for (const [id, target] of [[notice.sheet, sheetId], [notice.document, documentId]]) {
    await fx.client.query(`INSERT INTO notifications (id, org_id, user_id, type, title, body, link, metadata)
      VALUES ($1, $2, $3, 'document_mention', $4, 'made-up notice', $5, $6::jsonb)`,
    [id, fx.orgId, fx.people.member, `${WORD} mention`, `/d/${target}`, JSON.stringify({ document_id: target })]);
  }
});

after(async () => {
  if (fx) {
    await fx.client.query('DELETE FROM notifications WHERE id = ANY($1::text[])', [[notice.sheet, notice.document]]).catch(() => undefined);
    await fx.client.query('DELETE FROM document_access_requests WHERE org_id = $1', [fx.orgId]).catch(() => undefined);
    await fx.teardown();
  }
  if (scratch) await rm(scratch, { recursive: true, force: true });
  await closeDb();
});

const both = () => [sheetId, documentId];
const idRows = (result: { rows: unknown[] }) => (result.rows as Array<{ id: string }>).map((row) => row.id);

/** The ids each place answers for the two, as the member who made both. */
const places: Array<{ name: string; ids: () => Promise<string[]> }> = [
  {
    name: 'GET /api/search, the documents group',
    ids: async () => {
      const res = await fx!.request(fx!.people.member, 'GET', `/api/search?q=${WORD}`);
      assert.equal(res.status, 200);
      return ((await res.json()) as { documents: Array<{ id: string }> }).documents.map((row) => row.id);
    },
  },
  {
    name: 'GET /api/search, the Knowledge notes group (privateNotes)',
    ids: async () => {
      const res = await fx!.request(fx!.people.member, 'GET', `/api/search?q=${WORD}`);
      assert.equal(res.status, 200);
      return ((await res.json()) as { privateNotes: Array<{ id: string }> }).privateNotes.map((row) => row.id);
    },
  },
  {
    name: 'retrieveContext, the notes branch (agent context)',
    ids: async () => {
      const results = await retrieveContext({ query: WORD, org_id: fx!.orgId, user_id: fx!.people.member, types: ['notes'], limit: 10, hybrid: false });
      return results.filter((row) => row.source_type === 'document').map((row) => row.source_id);
    },
  },
  {
    name: 'the access rule: documentRoleFor (every read of one document by id)',
    ids: async () => {
      const held: string[] = [];
      for (const id of both()) if (await documentRoleFor(fx!.people.member, fx!.orgId, id)) held.push(id);
      return held;
    },
  },
  {
    name: 'the access rule: visibleDocumentCondition (a query over documents)',
    ids: async () => idRows(await db.execute(sql`SELECT ${documents.id} AS id FROM ${documents}
      WHERE ${documents.id} = ANY(${sql.param(both())}::text[]) AND ${visibleDocumentCondition(fx!.people.member, fx!.orgId)}`)),
  },
  {
    name: 'the access rule: visibleDocumentIdSql, with documents read under another alias',
    ids: async () => idRows(await db.execute(sql`SELECT listed.id FROM documents listed
      WHERE listed.id = ANY(${sql.param(both())}::text[])
        AND ${visibleDocumentIdSql(fx!.people.member, sql`listed.org_id`, sql`listed.id`)}`)),
  },
  {
    name: 'the access rule: documentViewers (who is sent a live event)',
    ids: async () => (await documentViewers(fx!.orgId, both())).filter((row) => row.userIds.includes(fx!.people.member)).map((row) => row.documentId),
  },
  {
    name: 'Defty search_notes (searchNoteDocuments)',
    ids: async () => (await searchNoteDocuments({ orgId: fx!.orgId, userId: fx!.people.member, query: WORD, limit: 10 })).map((row) => row.id),
  },
  {
    name: 'Defty read_note and MCP note_get (readNoteDocument)',
    ids: async () => {
      const read: string[] = [];
      for (const id of both()) if (await readNoteDocument(fx!.orgId, fx!.people.member, id)) read.push(id);
      return read;
    },
  },
  {
    name: 'note_to_wiki (promotableNoteDocument)',
    ids: async () => {
      const read: string[] = [];
      for (const id of both()) if (await promotableNoteDocument(fx!.orgId, fx!.people.member, id)) read.push(id);
      return read;
    },
  },
  {
    name: 'the @ and [[ pickers (documentMentionSearchQuery)',
    ids: async () => (await documentMentionSearchQuery(fx!.people.member, fx!.orgId, `%${WORD}%`)).map((row) => row.id),
  },
  {
    name: 'GET /api/inbox, a notice that names it',
    ids: async () => {
      const res = await fx!.request(fx!.people.member, 'GET', '/api/inbox?kind=mention');
      assert.equal(res.status, 200);
      const listed = ((await res.json()) as { items: Array<{ id: string }> }).items.map((item) => item.id);
      return [[notice.sheet, sheetId], [notice.document, documentId]].filter(([id]) => listed.includes(`notif:${id}`)).map(([, target]) => target!);
    },
  },
];

for (const place of places) {
  test(`Sheets off: a spreadsheet is absent from ${place.name}, and present with Sheets on`, async (t) => {
    if (!fx) return t.skip(SKIP);
    const on = await withSheetsFlag('true', place.ids);
    assert.ok(on.includes(sheetId), 'with Sheets on, the spreadsheet is listed');
    assert.ok(on.includes(documentId), 'with Sheets on, the document is listed');
    const off = await withSheetsFlag('false', place.ids);
    assert.equal(off.includes(sheetId), false, 'with Sheets off, the spreadsheet is not listed');
    assert.ok(off.includes(documentId), 'with Sheets off, the document is still listed');
  });
}

/** What an access request for the spreadsheet left behind. */
async function accessRequestTraces(): Promise<{ requests: number; jobs: number; notices: number }> {
  const count = async (text: string, values: unknown[]) => Number((await fx!.client.query<{ n: string }>(text, values)).rows[0]!.n);
  return {
    requests: await count('SELECT count(*) AS n FROM document_access_requests WHERE org_id = $1 AND document_id = $2', [fx!.orgId, sheetId]),
    jobs: await count(`SELECT count(*) AS n FROM job_queue WHERE org_id = $1 AND data->>'documentId' = $2 AND data->>'kind' = 'access_request'`, [fx!.orgId, sheetId]),
    notices: await count(`SELECT count(*) AS n FROM notifications WHERE org_id = $1 AND metadata->>'document_id' = $2 AND id <> $3`, [fx!.orgId, sheetId, notice.sheet]),
  };
}

test('Sheets off: asking for access to a spreadsheet answers 404 and stores no request, no job and no notice', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2, guest } = fx.people;
  const before = await accessRequestTraces();
  await withSheetsFlag('false', async () => {
    // The person who made it sees the no-access page while the switch is off; so does everyone else.
    for (const person of [member, member2, guest]) {
      for (const role of ['view', 'edit']) {
        const res = await fx!.request(person, 'POST', `/api/documents/${sheetId}/access-requests`, { role });
        assert.equal(res.status, 404, `POST access-requests as ${person === member ? 'its maker' : 'another person'} (${role})`);
        assert.equal(((await res.json()) as { code: string }).code, 'NOT_FOUND');
      }
      const list = await fx!.request(person, 'GET', `/api/documents/${sheetId}/access-requests`);
      assert.equal(list.status, 404);
    }
    // A caller that doesn't come through the route (no middleware) stores nothing either.
    for (const person of [member, member2]) {
      assert.deepEqual(await requestDocumentAccess({ orgId: fx!.orgId, userId: person, documentId: sheetId, role: 'view' }), { status: 'requested' });
    }
  });
  assert.deepEqual(await accessRequestTraces(), before, 'nothing was stored for the spreadsheet');
});

test('Sheets off: the workspace export keeps spreadsheets (a backup stays complete); a member export leaves them out', async (t) => {
  if (!fx) return t.skip(SKIP);
  const slug = (await fx.client.query<{ slug: string }>('SELECT slug FROM orgs WHERE id = $1', [fx.orgId])).rows[0]!.slug;
  let run = 0;
  const exported = async (scope: ExportOptions['scope']) => {
    const outDir = join(scratch, `export-${++run}`);
    const result = await exportWorkspace({
      databaseUrl: url!, workspace: slug, outDir, uploadsDir: join(scratch, 'uploads'), singleWorkspaceDatabase: true, scope,
      hooks: { sharedDatabase: () => false },
    });
    const ids = async (path: string, key: string) => (await readFile(join(result.root, path), 'utf8').catch(() => ''))
      .split('\n').filter(Boolean).map((line) => (JSON.parse(line) as Record<string, string>)[key]!);
    return { documents: await ids('data/documents.jsonl', 'id'), sheets: await ids('data/document_spreadsheets.jsonl', 'document_id') };
  };
  const memberScope = { kind: 'member' as const, member: fx.people.member };
  const on = await withSheetsFlag('true', () => exported(memberScope));
  assert.ok(on.documents.includes(sheetId) && on.sheets.includes(sheetId), 'Sheets on: the member export holds the spreadsheet');
  assert.ok(on.documents.includes(documentId));
  const off = await withSheetsFlag('false', () => exported(memberScope));
  assert.equal(off.documents.includes(sheetId) || off.sheets.includes(sheetId), false, 'Sheets off: the member export leaves the spreadsheet out');
  assert.ok(off.documents.includes(documentId), 'Sheets off: the member export still holds the document');
  const whole = await withSheetsFlag('false', () => exported({ kind: 'workspace' }));
  assert.ok(whole.documents.includes(sheetId) && whole.sheets.includes(sheetId), 'Sheets off: the workspace export still holds the spreadsheet and its cells');
  assert.ok(whole.documents.includes(documentId));
});

test('Sheets off, then on again: the spreadsheet, its rows and its notice are as they were', async (t) => {
  if (!fx) return t.skip(SKIP);
  const stored = async () => (await fx!.client.query(
    `SELECT d.kind, d.is_deleted, d.title, d.updated_at, s.updated_at AS sheet_updated_at,
       (SELECT count(*) FROM notifications n WHERE n.id = $2) AS notices
     FROM documents d LEFT JOIN document_spreadsheets s ON s.document_id = d.id WHERE d.id = $1`, [sheetId, notice.sheet])).rows[0];
  const before = await stored();
  await withSheetsFlag('false', async () => {
    for (const place of places) await place.ids();
    assert.equal((await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}`)).status, 404);
  });
  assert.deepEqual(await stored(), before, 'no stored row changed while the switch was off');
  await withSheetsFlag('true', async () => {
    assert.equal((await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}`)).status, 200);
    assert.equal(await documentRoleFor(fx!.people.member, fx!.orgId, sheetId) !== null, true);
  });
});
