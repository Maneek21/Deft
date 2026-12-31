/**
 * Thread voice clip posting contract (DB-backed):
 * - Posting a thread clip creates one clip row and one thread reply linked to
 *   the thread root in the same space, with server clip marker + consistent metadata.
 * - Posting with a nested reply as parent_id still links the reply to the thread root.
 * - Denies wrong room, archived room, deleted parent, and revoked seat with zero rows written.
 *
 * Run: pnpm --filter @deft/api test test/thread-clip-post-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { clipRoutes } from '../src/routes/clips.js';
import { closeDb, db } from '../src/lib/db.js';
import { clipFiles } from '../src/lib/uploaded-media.js';

const orgId = randomUUID();
const people = {
  member: randomUUID(),
  revoked: randomUUID(),
  guest: randomUUID(),
  inRoomGuest: randomUUID(),
};
const roles: Record<string, 'member' | 'guest'> = {
  [people.member]: 'member',
  [people.revoked]: 'member',
  [people.guest]: 'guest',
  [people.inRoomGuest]: 'guest',
};
const spaces = {
  primary: randomUUID(),
  other: randomUUID(),
  archived: randomUUID(),
};
const messageIds = {
  root: randomUUID(),
  existingReply: randomUUID(),
  deletedReply: randomUUID(),
  deletedRoot: randomUUID(),
  archivedRoot: randomUUID(),
};
const fileKeys = new Set<string>();

async function postClip(
  actor: string,
  fields: { spaceId: string; contextType: string; contextId: string; parentId?: string; duration?: string },
) {
  const form = new FormData();
  form.append('file', new File([Buffer.from('fake-webm-audio-bytes')], 'clip.webm', { type: 'audio/webm' }));
  form.append('space_id', fields.spaceId);
  form.append('context_type', fields.contextType);
  form.append('context_id', fields.contextId);
  if (fields.parentId !== undefined) form.append('parent_id', fields.parentId);
  form.append('duration', fields.duration ?? '7');

  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: orgId, email: `${actor}@example.test`, role: roles[actor], sid: `thread-clip-${actor}` } as never);
    await next();
  });
  app.route('/api/clips', clipRoutes);

  const response = await app.request('/api/clips', { method: 'POST', body: form });
  const text = Buffer.from(await response.arrayBuffer()).toString('utf8');
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, text, json };
}

const counts = async () => {
  const [clipsRow] = (await db.execute(sql`SELECT count(*)::int AS n FROM clips WHERE org_id = ${orgId}`)).rows as Array<{ n: number }>;
  const [msgsRow] = (await db.execute(sql`SELECT count(*)::int AS n FROM messages WHERE org_id = ${orgId}`)).rows as Array<{ n: number }>;
  return { clips: Number(clipsRow!.n), messages: Number(msgsRow!.n) };
};

before(async () => {
  await db.execute(sql`INSERT INTO orgs(id, name, slug) VALUES(${orgId}, 'Thread clip test', ${`thread-clip-${orgId}`})`);
  for (const [name, id] of Object.entries(people)) {
    await db.execute(sql`INSERT INTO users(id, email, name, kind, is_agent) VALUES(${id}, ${`${id}@example.test`}, ${name}, 'human', false)`);
    await db.execute(sql`INSERT INTO org_members(id, org_id, user_id, role) VALUES(${randomUUID()}, ${orgId}, ${id}, ${roles[id]})`);
  }

  await db.execute(sql`INSERT INTO spaces(id, org_id, name, type, created_by, is_archived)
    VALUES(${spaces.primary}, ${orgId}, 'launch', 'private', ${people.member}, false),
          (${spaces.other}, ${orgId}, 'other', 'private', ${people.member}, false),
          (${spaces.archived}, ${orgId}, 'archived-room', 'private', ${people.member}, true)`);

  // member is in all three spaces (including archived); revoked starts in primary and will lose their seat in its test.
  // inRoomGuest is a guest seated in primary; guest is only seated in other.
  for (const [spaceId, userId] of [
    [spaces.primary, people.member],
    [spaces.other, people.member],
    [spaces.archived, people.member],
    [spaces.primary, people.revoked],
    [spaces.primary, people.inRoomGuest],
    [spaces.other, people.guest],
  ] as const) {
    await db.execute(sql`INSERT INTO space_members(id, space_id, user_id) VALUES(${randomUUID()}, ${spaceId}, ${userId})`);
  }

  await db.execute(sql`INSERT INTO messages(id, org_id, space_id, user_id, content, parent_id, is_deleted)
    VALUES(${messageIds.root}, ${orgId}, ${spaces.primary}, ${people.member}, 'Thread root message', NULL, false),
          (${messageIds.existingReply}, ${orgId}, ${spaces.primary}, ${people.member}, 'Existing reply', ${messageIds.root}, false),
          (${messageIds.deletedReply}, ${orgId}, ${spaces.primary}, ${people.member}, 'Deleted reply', ${messageIds.root}, true),
          (${messageIds.deletedRoot}, ${orgId}, ${spaces.primary}, ${people.member}, 'Deleted root', NULL, true),
          (${messageIds.archivedRoot}, ${orgId}, ${spaces.archived}, ${people.member}, 'Archived root', NULL, false)`);
});

after(async () => {
  const userIds = Object.values(people);
  const bestEffort = async (fn: () => Promise<unknown>) => {
    try { await fn(); } catch { /* continue cleaning remaining rows and files */ }
  };
  try {
    await bestEffort(async () => {
      for (const row of (await db.execute(sql`SELECT file_key FROM clips WHERE org_id = ${orgId}`)).rows as Array<{ file_key: string }>) {
        fileKeys.add(row.file_key);
      }
    });
    await bestEffort(() => db.execute(sql`DELETE FROM job_queue WHERE org_id = ${orgId}`));
    await bestEffort(() => db.execute(sql`DELETE FROM clips WHERE org_id = ${orgId}`));
    await bestEffort(() => db.execute(sql`DELETE FROM messages WHERE org_id = ${orgId}`));
    await bestEffort(() => db.execute(sql`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ${orgId})`));
    await bestEffort(() => db.execute(sql`DELETE FROM spaces WHERE org_id = ${orgId}`));
    await bestEffort(() => db.execute(sql`DELETE FROM org_members WHERE org_id = ${orgId}`));
    await bestEffort(() => db.execute(sql`DELETE FROM orgs WHERE id = ${orgId}`));
    await bestEffort(() => db.execute(sql`DELETE FROM users WHERE id IN (${sql.join(userIds.map((id) => sql`${id}`), sql`, `)})`));
    for (const key of fileKeys) await bestEffort(() => clipFiles.delete(key));
  } finally {
    await closeDb();
  }
});

test('POST /api/clips posts one thread clip linked to the thread root in the same space', async () => {
  const beforeCounts = await counts();
  const res = await postClip(people.member, {
    spaceId: spaces.primary,
    contextType: 'thread',
    contextId: messageIds.root,
    parentId: messageIds.root,
    duration: '18',
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.status, 'transcribing');
  assert.ok(typeof res.json.id === 'string' && res.json.id.length > 0);
  assert.ok(typeof res.json.message_id === 'string' && res.json.message_id.length > 0);

  const afterCounts = await counts();
  assert.equal(afterCounts.clips, beforeCounts.clips + 1);
  assert.equal(afterCounts.messages, beforeCounts.messages + 1);

  const [clipRow] = (await db.execute(sql`
    SELECT id, org_id, space_id, message_id, context_type, context_id, created_by, duration_s, file_key, is_deleted
    FROM clips WHERE id = ${res.json.id}
  `)).rows as Array<Record<string, unknown>>;
  assert.ok(clipRow);
  fileKeys.add(String(clipRow.file_key));
  assert.equal(clipRow.org_id, orgId);
  assert.equal(clipRow.space_id, spaces.primary);
  assert.equal(clipRow.message_id, res.json.message_id);
  assert.equal(clipRow.context_type, 'thread');
  assert.equal(clipRow.context_id, messageIds.root);
  assert.equal(clipRow.created_by, people.member);
  assert.equal(Number(clipRow.duration_s), 18);
  assert.equal(clipRow.is_deleted, false);

  const [msgRow] = (await db.execute(sql`
    SELECT id, org_id, space_id, parent_id, user_id, content, metadata, is_deleted
    FROM messages WHERE id = ${res.json.message_id}
  `)).rows as Array<Record<string, unknown>>;
  assert.ok(msgRow);
  assert.equal(msgRow.org_id, orgId);
  assert.equal(msgRow.space_id, spaces.primary);
  assert.equal(msgRow.parent_id, messageIds.root);
  assert.equal(msgRow.user_id, people.member);
  assert.equal(msgRow.content, `[[clip:${res.json.id}:uploading]]`);
  assert.deepEqual(msgRow.metadata, { clip_id: res.json.id, clip_status: 'processing' });
  assert.equal(msgRow.is_deleted, false);
});

test('POST /api/clips normalizes a reply parent_id to the thread root in the same space', async () => {
  const res = await postClip(people.member, {
    spaceId: spaces.primary,
    contextType: 'thread',
    contextId: messageIds.root,
    parentId: messageIds.existingReply,
    duration: '5',
  });
  assert.equal(res.status, 201, res.text);
  const [clipRow] = (await db.execute(sql`SELECT file_key FROM clips WHERE id = ${res.json.id}`)).rows as Array<{ file_key: string }>;
  fileKeys.add(clipRow!.file_key);
  const [msgRow] = (await db.execute(sql`SELECT space_id, parent_id FROM messages WHERE id = ${res.json.message_id}`)).rows as Array<{ space_id: string; parent_id: string }>;
  assert.equal(msgRow!.space_id, spaces.primary);
  assert.equal(msgRow!.parent_id, messageIds.root);
});

test('POST /api/clips denies thread clip posted against the wrong room', async () => {
  const beforeCounts = await counts();
  const wrongThreadSpace = await postClip(people.member, {
    spaceId: spaces.other,
    contextType: 'thread',
    contextId: messageIds.root,
    parentId: messageIds.root,
  });
  assert.equal(wrongThreadSpace.status, 400, wrongThreadSpace.text);
  assert.equal(wrongThreadSpace.json?.code, 'VALIDATION_ERROR');

  const wrongParentSpace = await postClip(people.member, {
    spaceId: spaces.other,
    contextType: 'space',
    contextId: spaces.other,
    parentId: messageIds.root,
  });
  assert.equal(wrongParentSpace.status, 400, wrongParentSpace.text);
  assert.equal(wrongParentSpace.json?.code, 'VALIDATION_ERROR');

  assert.deepEqual(await counts(), beforeCounts);
});

test('POST /api/clips denies thread clip in an archived space', async () => {
  const beforeCounts = await counts();
  const res = await postClip(people.member, {
    spaceId: spaces.archived,
    contextType: 'thread',
    contextId: messageIds.archivedRoot,
    parentId: messageIds.archivedRoot,
  });
  assert.equal(res.status, 409, res.text);
  assert.equal(res.json?.code, 'SPACE_ARCHIVED');
  assert.deepEqual(await counts(), beforeCounts);
});

test('POST /api/clips denies thread clip when the parent message is deleted (root or reply under live root)', async () => {
  const beforeCounts = await counts();
  const deletedRootRes = await postClip(people.member, {
    spaceId: spaces.primary,
    contextType: 'thread',
    contextId: messageIds.deletedRoot,
    parentId: messageIds.deletedRoot,
  });
  assert.equal(deletedRootRes.status, 404, deletedRootRes.text);
  assert.equal(deletedRootRes.json?.code, 'NOT_FOUND');

  const deletedReplyRes = await postClip(people.member, {
    spaceId: spaces.primary,
    contextType: 'thread',
    contextId: messageIds.root,
    parentId: messageIds.deletedReply,
  });
  assert.equal(deletedReplyRes.status, 404, deletedReplyRes.text);
  assert.equal(deletedReplyRes.json?.code, 'NOT_FOUND');
  assert.equal(deletedReplyRes.json?.error, 'Parent message not found');

  assert.deepEqual(await counts(), beforeCounts);
});

test('POST /api/clips allows an in-room guest to post a thread clip in their seated space', async () => {
  const beforeCounts = await counts();
  const res = await postClip(people.inRoomGuest, {
    spaceId: spaces.primary,
    contextType: 'thread',
    contextId: messageIds.root,
    parentId: messageIds.root,
    duration: '6',
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.status, 'transcribing');

  const afterCounts = await counts();
  assert.equal(afterCounts.clips, beforeCounts.clips + 1);
  assert.equal(afterCounts.messages, beforeCounts.messages + 1);

  const [clipRow] = (await db.execute(sql`
    SELECT space_id, context_type, context_id, created_by, file_key
    FROM clips WHERE id = ${res.json.id}
  `)).rows as Array<Record<string, unknown>>;
  assert.ok(clipRow);
  fileKeys.add(String(clipRow.file_key));
  assert.equal(clipRow.space_id, spaces.primary);
  assert.equal(clipRow.context_type, 'thread');
  assert.equal(clipRow.context_id, messageIds.root);
  assert.equal(clipRow.created_by, people.inRoomGuest);

  const [msgRow] = (await db.execute(sql`
    SELECT space_id, parent_id, user_id, content, metadata
    FROM messages WHERE id = ${res.json.message_id}
  `)).rows as Array<Record<string, unknown>>;
  assert.ok(msgRow);
  assert.equal(msgRow.space_id, spaces.primary);
  assert.equal(msgRow.parent_id, messageIds.root);
  assert.equal(msgRow.user_id, people.inRoomGuest);
  assert.equal(msgRow.content, `[[clip:${res.json.id}:uploading]]`);
  assert.deepEqual(msgRow.metadata, { clip_id: res.json.id, clip_status: 'processing' });
});

test('POST /api/clips denies thread clip once the caller seat is revoked (and for guests outside the room)', async () => {
  await db.execute(sql`DELETE FROM space_members WHERE space_id = ${spaces.primary} AND user_id = ${people.revoked}`);
  const beforeCounts = await counts();

  const revokedRes = await postClip(people.revoked, {
    spaceId: spaces.primary,
    contextType: 'thread',
    contextId: messageIds.root,
    parentId: messageIds.root,
  });
  assert.equal(revokedRes.status, 403, revokedRes.text);
  assert.equal(revokedRes.json?.code, 'FORBIDDEN');

  const guestRes = await postClip(people.guest, {
    spaceId: spaces.primary,
    contextType: 'thread',
    contextId: messageIds.root,
    parentId: messageIds.root,
  });
  assert.equal(guestRes.status, 403, guestRes.text);
  assert.equal(guestRes.json?.code, 'FORBIDDEN');

  assert.deepEqual(await counts(), beforeCounts);
});
