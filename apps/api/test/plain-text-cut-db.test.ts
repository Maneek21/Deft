// Text cut for a preview or a title is stored as JSON wherever it was cut.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { truncatePlainText } from '../src/lib/plain-text.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const c = new pg.Client({ connectionString: url ?? undefined });
after(async () => { if (!skip) await c.end(); });

test('a text cut at any length is stored as JSON', { skip }, async () => {
  await c.connect();
  const text = 'Done 🎉 see you 👍🏽 soon';
  for (let length = 4; length <= text.length; length += 1) {
    const cut = truncatePlainText(text, length);
    const { rows } = await c.query('SELECT $1::jsonb AS stored', [JSON.stringify({ cut })]);
    assert.equal(rows[0].stored.cut, cut);
    assert.ok(cut.length <= length);
  }
});
