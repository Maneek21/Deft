import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { documentRoutes } from '../src/routes/documents.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

after(closeDb);

test('opening a page reads rich text only for a document that returns it', { skip: !safeTestDatabaseUrl() }, async (t) => {
  const fx = await setupDrivesFixture('page-read', { routes: [{ path: '/api/documents', app: documentRoutes }] });
  t.after(() => fx.teardown());
  const { member } = fx.people;
  const { DEFT_DOCUMENTS_LIVE, DEFT_SHEETS_ENABLED } = process.env;
  t.after(() => {
    if (DEFT_DOCUMENTS_LIVE === undefined) delete process.env.DEFT_DOCUMENTS_LIVE;
    else process.env.DEFT_DOCUMENTS_LIVE = DEFT_DOCUMENTS_LIVE;
    if (DEFT_SHEETS_ENABLED === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = DEFT_SHEETS_ENABLED;
  });
  process.env.DEFT_SHEETS_ENABLED = 'true';
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  const created = await fx.request(member, 'POST', '/api/documents', {
    drive_id: fx.workspaceDriveId, kind: 'spreadsheet', title: 'Budget',
  });
  assert.equal(created.status, 201);
  const sheet = (await created.json() as { document: { id: string } }).document.id;
  const query = t.mock.method(pg.Client.prototype, 'query');
  for (const id of [doc, sheet]) {
    for (const live of [true, false]) {
      process.env.DEFT_DOCUMENTS_LIVE = live ? 'on' : 'off';
      for (const suffix of ['', '?content=1']) {
        query.mock.resetCalls();
        const response = await fx.request(member, 'GET', '/api/documents/' + id + suffix);
        assert.equal(response.status, 200);
        const { document } = await response.json() as { document: Record<string, unknown> };
        const content = !live || !!suffix;
        assert.equal(document.live, live);
        assert.equal('content_json' in document, content && id === doc);
        assert.equal('sheet' in document, content && id === sheet);
        const statements = query.mock.calls.filter((call) => call.this !== fx.client).map((call) => {
          const sql = call.arguments[0] as string | { text: string };
          return typeof sql === 'string' ? sql : sql.text;
        }).filter((sql) => !sql.startsWith('SET jit'));
        const rich = statements.filter((sql) => sql.includes('"content_json"'));
        t.diagnostic([document.kind, live, suffix, 'statements', statements.length, 'rich projections', rich.length].join(' '));
        assert.equal(rich.length, content ? 1 : 0);
        if (content) {
          // A sheet uses the same SELECT, but its rich-text shell must stay in the database.
          assert.match(rich[0]!, /case when "documents"\."kind" = 'document' then "documents"\."content_json" end/i);
        }
      }
    }
  }
});
