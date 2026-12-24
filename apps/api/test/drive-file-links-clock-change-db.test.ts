/**
 * A link's end date in a database session whose time zone changes its clock:
 * a link of 90 days can be made on every day of the year.
 *
 * The session's zone (PGOPTIONS, read when the pool connects) moves its clock
 * forward one hour, half an hour before the moment 90 days from now, so the
 * local time the link ends at is one that zone's clock skips.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/drive-file-links-clock-change-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';

const DAY = 86_400_000;

/** A POSIX zone at UTC whose clock skips the hour around `at` and goes back 60 days later. */
function zoneSkipping(at: Date): string {
  const jump = new Date(at.getTime() - 30 * 60_000);
  // J1 to J365: 29 February is never counted.
  const day = (d: Date) => `J${Math.round((Date.UTC(2001, d.getUTCMonth(), Math.min(d.getUTCDate(), d.getUTCMonth() === 1 ? 28 : 31)) - Date.UTC(2001, 0, 1)) / DAY) + 1}`;
  const time = `${jump.getUTCHours()}:${String(jump.getUTCMinutes()).padStart(2, '0')}:00`;
  return `STD0DST-1,${day(jump)}/${time},${day(new Date(jump.getTime() + 60 * DAY))}/${time}`;
}

const zone = zoneSkipping(new Date(Date.now() + 90 * DAY));
process.env.PGOPTIONS = `-c TimeZone=${zone}`;
const { closeDb, db } = await import('../src/lib/db.js');
const { createFileLink } = await import('../src/lib/drive-file-links.js');
const { setupDrivesFixture } = await import('./fixtures/drives-fixture.js');
const { safeTestDatabaseUrl } = await import('./fixtures/safe-test-database.js');
const { sql } = await import('drizzle-orm');

const url = safeTestDatabaseUrl();
after(async () => { await closeDb(); });

test('a link of 90 days is made when its end falls in the hour the clock skips', { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' }, async () => {
  const { rows: [session] } = await db.execute(sql`SELECT current_setting('TimeZone') AS zone,
    (now() + interval '90 days')::timestamp - (now()::timestamp + interval '90 days') = interval '1 hour' AS skipped`);
  assert.deepEqual(session, { zone, skipped: true }, 'the zone skips the hour the link ends in');
  const fx = await setupDrivesFixture('link-clock');
  try {
    const fileId = randomUUID();
    const bytesId = randomUUID();
    const { member } = fx.people;
    await fx.client.query(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key) VALUES ($1, $2, $3, 'a.txt', 'text/plain', 1, $1)`, [bytesId, fx.orgId, member]);
    await fx.client.query('BEGIN');
    await fx.client.query(`INSERT INTO drive_files (id, org_id, drive_id, name, current_file_id, version_count, created_by, updated_by) VALUES ($1, $2, $3, 'a.txt', $4, 1, $5, $5)`,
      [fileId, fx.orgId, fx.workspaceDriveId, bytesId, member]);
    await fx.client.query('INSERT INTO drive_file_versions (id, org_id, drive_file_id, file_id, version_number, created_by) VALUES ($1, $2, $3, $4, 1, $5)',
      [randomUUID(), fx.orgId, fileId, bytesId, member]);
    await fx.client.query('COMMIT');
    for (const days of [1, 7, 30, 90] as const) await createFileLink({ id: member, org_id: fx.orgId }, fileId, { days, version: 1 });
    const { rows } = await fx.client.query(`SELECT extract(epoch FROM expires_at - created_at)::int / 86400 AS days FROM drive_file_links WHERE org_id = $1 ORDER BY 1`, [fx.orgId]);
    assert.deepEqual(rows.map((row) => row.days), [1, 7, 30, 90]);
  } finally {
    for (const table of ['drive_file_links', 'drive_file_versions', 'drive_files', 'files']) await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    await fx.teardown();
  }
});
