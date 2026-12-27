/**
 * GET /api/bookmarks lists the files of a saved message (name, type and size), and only for a message the caller can
 * read now: not one from another workspace, not a deleted one, not one in a private space the caller has left.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/bookmark-files-db.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
const stamp = Date.now();
const p = (name: string) => `bmf-${name}-${stamp}`;

const ORG_A = p('org-a');
const ORG_B = p('org-b');
const MEMBER = p('member'); // org A and org B
const AUTHOR = p('author');
const OPEN_SPACE = p('space-open'); // MEMBER is in it
const LEFT_SPACE = p('space-left'); // MEMBER was in it and has left
const SPACE_B = p('space-b'); // org B
const READABLE = p('message-readable');
const DELETED = p('message-deleted');
const LEFT = p('message-left');
const OTHER_ORG = p('message-other-org');
const PLAIN = p('message-plain');

const FILES: Array<[string, string, string, string, number]> = [
  // [file id, message id, org, name, size]
  [p('file-readable'), READABLE, ORG_A, 'plan.pdf', 2048],
  [p('file-deleted'), DELETED, ORG_A, 'deleted.txt', 11],
  [p('file-left'), LEFT, ORG_A, 'left-space.txt', 22],
  [p('file-other-org'), OTHER_ORG, ORG_B, 'other-org.txt', 33],
];

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

before(async () => {
  await withClient(async (c) => {
    for (const org of [ORG_A, ORG_B]) await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)`, [org]);
    for (const user of [MEMBER, AUTHOR]) {
      await c.query(`INSERT INTO users (id, email, name, is_agent) VALUES ($1, $2, $1, false)`, [user, `${user}@test.local`]);
    }
    for (const [org, user] of [[ORG_A, MEMBER], [ORG_A, AUTHOR], [ORG_B, MEMBER], [ORG_B, AUTHOR]] as const) {
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [org, user]);
    }
    for (const [space, org, members] of [[OPEN_SPACE, ORG_A, [MEMBER, AUTHOR]], [LEFT_SPACE, ORG_A, [AUTHOR]], [SPACE_B, ORG_B, [MEMBER, AUTHOR]]] as const) {
      await c.query(
        `INSERT INTO spaces (id, org_id, name, type, is_default, is_archived, agent_enabled, created_by, created_at, updated_at)
         VALUES ($1, $2, $1, 'private', false, false, true, $3, NOW(), NOW())`,
        [space, org, AUTHOR],
      );
      for (const member of members) {
        await c.query(
          `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
           VALUES (gen_random_uuid()::text, $1, $2, false, 'all', NOW())`,
          [space, member],
        );
      }
    }
    for (const [id, org, space, deleted] of [
      [READABLE, ORG_A, OPEN_SPACE, false], [DELETED, ORG_A, OPEN_SPACE, true], [LEFT, ORG_A, LEFT_SPACE, false],
      [OTHER_ORG, ORG_B, SPACE_B, false], [PLAIN, ORG_A, OPEN_SPACE, false],
    ] as const) {
      await c.query(
        `INSERT INTO messages (id, org_id, space_id, user_id, content, is_pinned, is_deleted, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $1, false, $5, NOW(), NOW())`,
        [id, org, space, AUTHOR, deleted],
      );
    }
    for (const [file, message, org, name, size] of FILES) {
      await c.query(
        `INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'text/plain', $5, $6, NOW(), NOW())`,
        [file, org, AUTHOR, name, size, `bmf/${file}`],
      );
      await c.query(`INSERT INTO message_attachments (org_id, message_id, file_id, position) VALUES ($1, $2, $3, 0)`, [org, message, file]);
    }
    // MEMBER saved all of them, each under the workspace it was saved in; the one from org B is wrongly filed under org A.
    for (const [message, org, space] of [
      [READABLE, ORG_A, OPEN_SPACE], [DELETED, ORG_A, OPEN_SPACE], [LEFT, ORG_A, LEFT_SPACE], [OTHER_ORG, ORG_A, SPACE_B], [PLAIN, ORG_A, OPEN_SPACE],
    ] as const) {
      await c.query(`INSERT INTO message_bookmarks (id, org_id, user_id, message_id, space_id) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`, [org, MEMBER, message, space]);
    }
  });
});

after(async () => {
  await withClient(async (c) => {
    const orgs = [ORG_A, ORG_B];
    const users = [MEMBER, AUTHOR];
    await c.query(`DELETE FROM message_bookmarks WHERE org_id = ANY($1) OR user_id = ANY($2)`, [orgs, users]);
    await c.query(`DELETE FROM message_attachments WHERE org_id = ANY($1)`, [orgs]);
    await c.query(`DELETE FROM files WHERE org_id = ANY($1)`, [orgs]);
    await c.query(`DELETE FROM messages WHERE org_id = ANY($1)`, [orgs]);
    await c.query(`DELETE FROM space_members WHERE space_id = ANY($1)`, [[OPEN_SPACE, LEFT_SPACE, SPACE_B]]);
    await c.query(`DELETE FROM spaces WHERE org_id = ANY($1)`, [orgs]);
    await c.query(`DELETE FROM org_members WHERE org_id = ANY($1)`, [orgs]);
    await c.query(`DELETE FROM users WHERE id = ANY($1)`, [users]).catch(() => undefined);
    await c.query(`DELETE FROM orgs WHERE id = ANY($1)`, [orgs]).catch(() => undefined);
  });
});

async function ask(orgId: string, path = '') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: MEMBER, org_id: orgId, email: `${MEMBER}@test.local`, role: 'member', sid: `bmf-sid-${stamp}` });
    await next();
  });
  app.route('/api/bookmarks', (await import('../src/routes/bookmarks.js')).bookmarkRoutes);
  const res = await app.request(`/api/bookmarks${path}`);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return text;
}
async function list(orgId: string) {
  const text = await ask(orgId);
  return { rows: JSON.parse(text) as Array<{ message_id: string; files: Array<Record<string, unknown>> }>, text };
}

test('a saved message lists its files by name, type and size and nothing else', async () => {
  const { rows } = await list(ORG_A);
  const readable = rows.find((row) => row.message_id === READABLE);
  assert.ok(readable, 'the readable message is listed');
  assert.deepEqual(readable.files, [{ id: p('file-readable'), name: 'plan.pdf', type: 'text/plain', size: 2048 }]);
  assert.deepEqual(rows.find((row) => row.message_id === PLAIN)?.files, [], 'a message without a file has an empty list');
});

test('no file of a message that is deleted, in a private space the caller has left, or in another workspace is listed', async () => {
  const { rows, text } = await list(ORG_A);
  assert.deepEqual(rows.map((row) => row.message_id).sort(), [PLAIN, READABLE].sort(), 'only the readable messages are listed');
  for (const hidden of ['deleted.txt', 'left-space.txt', 'other-org.txt', p('file-deleted'), p('file-left'), p('file-other-org')]) {
    assert.ok(!text.includes(hidden), `${hidden} is not in the answer`);
  }
  // Seen from the other workspace the caller has nothing saved there that is readable.
  assert.deepEqual((await list(ORG_B)).rows, []);
});

test('whether a message is saved is said of the messages in the list, and of no other', async () => {
  const saved = async (message: string) => JSON.parse(await ask(ORG_A, `/check/${message}`)).bookmarked;
  assert.deepEqual([await saved(READABLE), await saved(PLAIN)], [true, true]);
  for (const message of [DELETED, LEFT, OTHER_ORG, p('message-unknown')]) assert.equal(await saved(message), false, message);
});
