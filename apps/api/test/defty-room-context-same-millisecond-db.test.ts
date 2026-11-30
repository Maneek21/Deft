/**
 * Defty's room context holds the messages posted before the one that woke
 * it. PostgreSQL keeps message times to the microsecond, but a JavaScript
 * Date keeps milliseconds: a message posted earlier in the same millisecond
 * as the trigger must still count as before it. (Seen as the intermittent
 * failure of defty-shared-audience-db.test.ts: "the reply says the room
 * context left something out".)
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildRoomContextPackWithSources } from '../src/lib/defty-room-context.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Writes fixtures only to a disposable test database (fixtures/safe-test-database.ts).
const url = safeTestDatabaseUrl();
const c = new pg.Client({ connectionString: url });
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const owner = randomUUID();
const space = randomUUID();
const earlier = randomUUID();
const trigger = randomUUID();

before(async () => {
  if (!url) return;
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Same ms', $2)`, [org, `same-ms-${run}`]);
  await c.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'Owner')`, [owner, `${owner}@test.local`]);
  await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'owner', true)`, [org, owner]);
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`, [space, org, `room-${run}`, owner]);
  await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [space, owner]);
  // Both in the same millisecond, the earlier one 800 microseconds first.
  await c.query(`INSERT INTO messages (id, org_id, space_id, user_id, content, created_at) VALUES ($1, $2, $3, $4, $5, '2026-11-30 07:00:00.123100')`,
    [earlier, org, space, owner, `same-millisecond note ${run}`]);
  await c.query(`INSERT INTO messages (id, org_id, space_id, user_id, content, created_at) VALUES ($1, $2, $3, $4, '@Defty hello', '2026-11-30 07:00:00.123900')`,
    [trigger, org, space, owner]);
});

after(async () => {
  if (!url) return;
  await c.query(`DELETE FROM messages WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM space_members WHERE space_id = $1`, [space]);
  await c.query(`DELETE FROM spaces WHERE id = $1`, [space]);
  await c.query(`DELETE FROM org_members WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM users WHERE id = $1`, [owner]);
  await c.query(`DELETE FROM orgs WHERE id = $1`, [org]);
  await c.end();
});

test('a message posted earlier in the same millisecond as the trigger is in the room context', { skip: !url }, async () => {
  const pack = await buildRoomContextPackWithSources({ orgId: org, spaceId: space, threadParentId: null, triggerMessageId: trigger, requesterId: owner });
  assert.ok(pack, 'the room context is built');
  assert.match(pack.content, new RegExp(`same-millisecond note ${run}`));
  assert.doesNotMatch(pack.content, /@Defty hello/, 'the trigger itself is not part of the earlier messages');
});
