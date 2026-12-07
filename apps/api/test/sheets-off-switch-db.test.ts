/**
 * `DEFT_SHEETS_ENABLED=false` is off everywhere: a spreadsheet made while the switch was on is absent from
 * every place that lists or reads documents for a person or an agent, and present there with the switch on.
 * A document of kind `document` with the same words stays listed in both states.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheets-off-switch-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { retrieveContext } from '../src/lib/retrieve-context.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveRoutes } from '../src/routes/drives.js';
import { searchRoutes } from '../src/routes/search.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

let fx: DrivesFixture | undefined;
let sheetId = '';
let documentId = '';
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
  fx = await setupDrivesFixture('sheets-off', {
    routes: [
      { path: '/api/drives', app: driveRoutes },
      { path: '/api/documents', app: documentRoutes },
      { path: '/api/search', app: searchRoutes },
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
});

after(async () => {
  if (fx) await fx.teardown();
  await closeDb();
});

/** The ids each place answers for the made-up word, as the member who made both. */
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
