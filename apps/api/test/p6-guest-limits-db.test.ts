/**
 * Release 164, Package P6 (010, 019): guest write limits & emoji moderation.
 *
 * - 010 Rooms: guests cannot create public rooms (explicit, missing, or unknown
 *   type fallback), while private rooms, DMs, and group DMs keep working.
 * - 010 Notes: guests cannot make a workspace-wide note via REST, human MCP
 *   note_create/note_update, or Defty create_note (proposal + execution).
 *   Private and member-space notes keep working; non-guests keep org notes.
 *   Since the Docs stack (165) a note is a document: every REST note write
 *   answers 410 NOTES_MOVED for everyone, MCP note_update refuses any change
 *   of visibility (a document is shared, not re-scoped), and a workspace-wide
 *   note is a document in the Shared notes drive. 164's guest check still
 *   guards the two places that can make one: MCP note_create and Defty's
 *   create_note. The checks below count documents as well as notes rows.
 * - 019 Emoji: POST from a guest returns 403; DELETE is allowed for the
 *   creator, an owner, or an admin (using live DB role, never JWT claim).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { dailyNoteRoutes } from '../src/routes/daily-notes.js';
import { emojiRoutes } from '../src/routes/emoji.js';
import { humanNoteCreate, humanNoteUpdate, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { authorizeNativeActionTarget } from '../src/lib/agent-action-visibility.js';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { resolvePendingActionTargets } from '../src/workers/handlers/agent-reply.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const DATABASE_URL = safeTestDatabaseUrl();
if (!DATABASE_URL) {
  throw new Error('P6 guest limits DB test requires a disposable DEFT_TEST_DATABASE_URL');
}

const EMOJI_DIR = join(process.cwd(), 'uploads', 'emoji');
const VALID_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const ORG_ID = randomUUID();
const OWNER_ID = randomUUID();
const ADMIN_ID = randomUUID();
const MEMBER_ID = randomUUID();
const OTHER_MEMBER_ID = randomUUID();
const GUEST_ID = randomUUID();
const OTHER_GUEST_ID = randomUUID();
const DEMOTED_GUEST_ID = randomUUID();
const INACTIVE_MEMBER_ID = randomUUID();
const NON_MEMBER_ID = randomUUID();

const SHARED_SPACE_ID = randomUUID();
const PRIVATE_ONLY_SPACE_ID = randomUUID();

const ROLES: Record<string, 'owner' | 'admin' | 'member' | 'guest'> = {
  [OWNER_ID]: 'owner',
  [ADMIN_ID]: 'admin',
  [MEMBER_ID]: 'member',
  [OTHER_MEMBER_ID]: 'member',
  [GUEST_ID]: 'guest',
  [OTHER_GUEST_ID]: 'guest',
  [DEMOTED_GUEST_ID]: 'guest',
};

const tag = ORG_ID.slice(0, 8);
const uploadedEmojiFiles = new Set<string>();
let client: pg.Client;

function makeApp(userId: string, claimedRole?: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', {
      id: userId,
      org_id: ORG_ID,
      email: `${userId}@test.local`,
      sid: `p6-${userId}`,
      role: claimedRole ?? ROLES[userId],
    } as any);
    await next();
  });
  app.route('/api/spaces', spaceRoutes);
  app.route('/api/daily-notes', dailyNoteRoutes);
  app.route('/api/emoji', emojiRoutes);
  return app;
}

/**
 * Documents these people made that sit outside their own My drive. On the Docs stack a workspace-wide note is a
 * document in the Shared notes drive, so this is the count that a guest's org note would raise.
 */
async function countSharedDocumentsBy(userIds: string[]): Promise<number> {
  const result = await client.query(
    `SELECT count(*) FROM documents d JOIN drives dr ON dr.org_id = d.org_id AND dr.id = d.drive_id
      WHERE d.org_id = $1 AND d.created_by = ANY($2::text[]) AND dr.kind <> 'personal'`,
    [ORG_ID, userIds],
  );
  return Number(result.rows[0].count);
}

function mcpCtx(userId: string, claimedRole?: 'owner' | 'admin' | 'member' | 'guest'): HumanToolContext {
  return {
    org_id: ORG_ID,
    user_id: userId,
    role: claimedRole ?? ROLES[userId]!,
    scopes: ['read:workspace', 'write:workspace'],
    token_id: `p6-tok-${userId}`,
  };
}

async function uploadEmoji(userId: string, name: string, claimedRole?: string) {
  const form = new FormData();
  form.set('name', name);
  form.set('file', new Blob([new Uint8Array(VALID_PNG)], { type: 'image/png' }), `${name}.png`);
  const res = await makeApp(userId, claimedRole).request('/api/emoji', {
    method: 'POST',
    body: form,
  });
  if (res.status === 201) {
    const cloned = (await res.clone().json()) as { image_url?: string };
    const filename = cloned.image_url?.split('/').at(-1);
    if (filename) uploadedEmojiFiles.add(filename);
  }
  return res;
}

before(async () => {
  client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();

  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)`, [
    ORG_ID,
    'P6 Guest Limits Org',
    `p6-guest-${tag}`,
  ]);

  for (const [id, role] of Object.entries(ROLES)) {
    await client.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [
      id,
      `p6-${id}@test.local`,
      `P6 ${role} ${id.slice(0, 6)}`,
    ]);
    await client.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)`,
      [randomUUID(), ORG_ID, id, role],
    );
  }
  await client.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [
    INACTIVE_MEMBER_ID,
    `p6-${INACTIVE_MEMBER_ID}@test.local`,
    'P6 inactive member',
  ]);
  await client.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', false)`,
    [randomUUID(), ORG_ID, INACTIVE_MEMBER_ID],
  );
  await client.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [
    NON_MEMBER_ID,
    `p6-${NON_MEMBER_ID}@test.local`,
    'P6 non member',
  ]);

  await client.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`,
    [SHARED_SPACE_ID, ORG_ID, `p6-shared-${tag}`, MEMBER_ID],
  );
  for (const uid of [MEMBER_ID, OTHER_MEMBER_ID, GUEST_ID, DEMOTED_GUEST_ID]) {
    await client.query(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [
      randomUUID(),
      SHARED_SPACE_ID,
      uid,
    ]);
  }

  await client.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`,
    [PRIVATE_ONLY_SPACE_ID, ORG_ID, `p6-member-only-${tag}`, MEMBER_ID],
  );
  await client.query(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [
    randomUUID(),
    PRIVATE_ONLY_SPACE_ID,
    MEMBER_ID,
  ]);
});

after(async () => {
  try {
    for (const filename of uploadedEmojiFiles) {
      await rm(join(EMOJI_DIR, filename), { force: true }).catch(() => undefined);
    }
    await client.query(`DELETE FROM custom_emoji WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM action_receipts WHERE action_id IN (SELECT id FROM agent_actions WHERE org_id = $1)`, [ORG_ID]);
    await client.query(`DELETE FROM agent_actions WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM audit_log WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM notes WHERE org_id = $1`, [ORG_ID]);
    // Docs stack: a note made through MCP or Defty is a document in a drive. These go before the people who own
    // the drives, in the order of test/fixtures/drives-fixture.ts.
    for (const table of ['job_queue', 'attention_events', 'attention_items', 'notifications', 'doc_favorites', 'note_document_map',
      'document_attachments', 'document_comment_replies', 'document_comments', 'document_block_authors', 'document_versions',
      'document_shares', 'document_access_requests', 'documents', 'doc_folders', 'drive_members', 'drives']) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [ORG_ID]);
    }
    await client.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)`, [ORG_ID]);
    await client.query(`DELETE FROM spaces WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM org_members WHERE org_id = $1`, [ORG_ID]);
    await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [
      [...Object.keys(ROLES), INACTIVE_MEMBER_ID, NON_MEMBER_ID],
    ]);
    await client.query(`DELETE FROM orgs WHERE id = $1`, [ORG_ID]);
  } finally {
    await client.end();
    await closeDb();
  }
});

test('010 Rooms: guest cannot create public room (explicit, omitted, or unknown type); private/DM/group_dm keep working; non-guests keep public', async () => {
  const countPublicSpaces = async () =>
    Number((await client.query(`SELECT count(*) FROM spaces WHERE org_id = $1 AND type = 'public'`, [ORG_ID])).rows[0].count);

  const beforePublic = await countPublicSpaces();

  // Guest explicitly requesting public room -> 403
  for (const payload of [
    { name: `guest-pub-explicit-${tag}`, type: 'public' },
    { name: `guest-pub-missing-${tag}` },
    { name: `guest-pub-unknown-${tag}`, type: 'bogus_type' },
  ]) {
    const res = await makeApp(GUEST_ID).request('/api/spaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 403, `expected 403 for guest payload ${JSON.stringify(payload)}, got ${res.status}`);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, 'FORBIDDEN');
  }

  // Stale JWT claiming member when live DB role is guest -> still 403
  const staleRes = await makeApp(DEMOTED_GUEST_ID, 'member').request('/api/spaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: `demoted-pub-${tag}` }),
  });
  assert.equal(staleRes.status, 403, 'live DB guest role must block public room creation even with stale member claim');

  assert.equal(await countPublicSpaces(), beforePublic, 'no public space should be inserted for rejected guests');

  // Guest private room keeps working
  const privRes = await makeApp(GUEST_ID).request('/api/spaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: `guest-private-${tag}`, type: 'private' }),
  });
  assert.equal(privRes.status, 201);
  assert.equal(((await privRes.json()) as { type: string }).type, 'private');

  // Guest 1:1 DM with visible person keeps working
  const dmRes = await makeApp(GUEST_ID).request('/api/spaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: `guest-dm-${tag}`, type: 'dm', user_ids: [MEMBER_ID] }),
  });
  assert.equal(dmRes.status, 201);
  assert.equal(((await dmRes.json()) as { type: string }).type, 'dm');

  // Guest group_dm with visible people keeps working
  const gdmRes = await makeApp(GUEST_ID).request('/api/spaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: `guest-gdm-${tag}`, type: 'group_dm', user_ids: [MEMBER_ID, OTHER_MEMBER_ID] }),
  });
  assert.equal(gdmRes.status, 201);
  assert.equal(((await gdmRes.json()) as { type: string }).type, 'group_dm');

  // Non-guests (member, admin, owner) can still create public rooms (both omitted and explicit)
  for (const [uid, payload] of [
    [MEMBER_ID, { name: `member-pub-default-${tag}` }],
    [ADMIN_ID, { name: `admin-pub-explicit-${tag}`, type: 'public' }],
    [OWNER_ID, { name: `owner-pub-explicit-${tag}`, type: 'public' }],
  ] as const) {
    const res = await makeApp(uid).request('/api/spaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201, `non-guest ${uid} should still create public space`);
    assert.equal(((await res.json()) as { type: string }).type, 'public');
  }
});

test('010 Notes REST: every note write answers 410 NOTES_MOVED, for a guest and a member alike, so no REST path makes an org-wide note', async () => {
  const countNotes = async () =>
    Number((await client.query(`SELECT count(*) FROM notes WHERE org_id = $1`, [ORG_ID])).rows[0].count);
  const before = { notes: await countNotes(), shared: await countSharedDocumentsBy([GUEST_ID, DEMOTED_GUEST_ID]) };
  const moved = async (res: Response, what: string) => {
    assert.equal(res.status, 410, what);
    assert.equal(((await res.json()) as { code?: string }).code, 'NOTES_MOVED', what);
  };
  const post = (userId: string, body: Record<string, unknown>, claimedRole?: string) =>
    makeApp(userId, claimedRole).request('/api/daily-notes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const patch = (userId: string, noteId: string, body: Record<string, unknown>) =>
    makeApp(userId).request(`/api/daily-notes/${noteId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  // 164 answered a guest's visibility: 'org' with 403. On the Docs stack the write path is closed for everyone.
  await moved(await post(GUEST_ID, { title: 'Guest org note', content: 'nope', visibility: 'org' }), 'guest POST org');
  await moved(await post(DEMOTED_GUEST_ID, { title: 'Stale org note', content: 'nope', visibility: 'org' }, 'member'), 'stale member claim, live guest role, POST org');
  await moved(await post(GUEST_ID, { title: 'Guest private note', content: 'ok', visibility: 'private' }), 'guest POST private');
  await moved(await post(GUEST_ID, { title: 'Guest space note', content: 'ok', visibility: 'space', visibility_space_id: SHARED_SPACE_ID }), 'guest POST space');
  await moved(await post(MEMBER_ID, { title: 'Member org note', content: 'team', visibility: 'org' }), 'member POST org');

  // PATCH: a note written before the move (straight into the table, as none can be made over REST now).
  const oldNoteId = randomUUID();
  await client.query(
    `INSERT INTO notes (id, org_id, user_id, title, content, visibility) VALUES ($1, $2, $3, 'Guest old note', 'old', 'private')`,
    [oldNoteId, ORG_ID, GUEST_ID],
  );
  await moved(await patch(GUEST_ID, oldNoteId, { visibility: 'org' }), 'guest PATCH to org');
  await moved(await patch(GUEST_ID, oldNoteId, { title: 'Guest private updated', visibility: 'space', visibility_space_id: SHARED_SPACE_ID }), 'guest PATCH to space');
  await moved(await patch(MEMBER_ID, randomUUID(), { visibility: 'org' }), 'member PATCH of an unknown note');
  assert.equal((await client.query(`SELECT visibility FROM notes WHERE id = $1`, [oldNoteId])).rows[0]?.visibility, 'private', 'the old note stayed private');

  // Nothing was written: one notes row (the one inserted above), and no shared document by a guest.
  assert.equal(await countNotes(), before.notes + 1);
  assert.equal(await countSharedDocumentsBy([GUEST_ID, DEMOTED_GUEST_ID]), before.shared);
});


test('010 Notes MCP: guest cannot make an org note via note_create, and note_update changes no note\'s visibility; private/space and member org creates keep working', async () => {
  const guests = [GUEST_ID, DEMOTED_GUEST_ID];
  const sharedBefore = await countSharedDocumentsBy(guests);

  // Guest MCP note_create with visibility: 'org' -> error
  const guestCreateOrg = await humanNoteCreate(
    { title: 'MCP guest org', content: 'blocked', visibility: 'org' },
    mcpCtx(GUEST_ID),
  );
  assert.equal(guestCreateOrg.isError, true, 'MCP note_create must reject visibility:org for guests');
  assert.match(guestCreateOrg.content[0]!.text, /Guests cannot set note visibility to org/);

  // Stale role claim in ctx -> still rejected via live DB check
  const staleCreateOrg = await humanNoteCreate(
    { title: 'MCP stale guest org', content: 'blocked', visibility: 'org' },
    mcpCtx(DEMOTED_GUEST_ID, 'member'),
  );
  assert.equal(staleCreateOrg.isError, true, 'MCP note_create must check live DB role');
  assert.equal(await countSharedDocumentsBy(guests), sharedBefore, 'no workspace-wide document was made for a guest');

  // Guest MCP note_create private -> ok (a document in the guest's own My drive)
  const guestCreatePriv = await humanNoteCreate(
    { title: 'MCP guest private', content: 'allowed', visibility: 'private' },
    mcpCtx(GUEST_ID),
  );
  assert.notEqual(guestCreatePriv.isError, true);
  const createdPayload = JSON.parse(guestCreatePriv.content[0]!.text) as { note: { id: string } };
  const guestNoteId = createdPayload.note.id;
  assert.equal(await countSharedDocumentsBy(guests), sharedBefore, 'a private note is not a shared document');

  // Guest MCP note_create for a room the guest is in -> ok
  const guestCreateSpace = await humanNoteCreate(
    { title: 'MCP guest space', content: 'allowed', visibility: 'space', visibility_space_id: SHARED_SPACE_ID },
    mcpCtx(GUEST_ID),
  );
  assert.notEqual(guestCreateSpace.isError, true);

  // Guest MCP note_update setting visibility: 'org' -> error
  const guestUpdateOrg = await humanNoteUpdate(
    { note_id: guestNoteId, visibility: 'org' },
    mcpCtx(GUEST_ID),
  );
  assert.equal(guestUpdateOrg.isError, true, 'MCP note_update must reject visibility:org for guests');
  assert.equal(await countSharedDocumentsBy(guests), sharedBefore, 'the guest note did not move to a shared drive');

  // 164 let note_update move a note to a room. On the Docs stack note_update changes no visibility, for anyone:
  // who can open a document is changed by sharing it.
  const guestUpdateSpace = await humanNoteUpdate(
    { note_id: guestNoteId, visibility: 'space', visibility_space_id: SHARED_SPACE_ID },
    mcpCtx(GUEST_ID),
  );
  assert.equal(guestUpdateSpace.isError, true);
  assert.match(guestUpdateSpace.content[0]!.text, /by sharing it, not with visibility/);

  // The guest can still change the note itself.
  const guestRename = await humanNoteUpdate({ note_id: guestNoteId, title: 'MCP guest private renamed' }, mcpCtx(GUEST_ID));
  assert.notEqual(guestRename.isError, true);

  // Member MCP note_create visibility: 'org' -> ok, a document in the Shared notes drive
  const memberSharedBefore = await countSharedDocumentsBy([MEMBER_ID]);
  const memberCreateOrg = await humanNoteCreate(
    { title: 'MCP member org', content: 'ok', visibility: 'org' },
    mcpCtx(MEMBER_ID),
  );
  assert.notEqual(memberCreateOrg.isError, true);
  assert.equal(await countSharedDocumentsBy([MEMBER_ID]), memberSharedBefore + 1, 'the member org note is a shared document');

  const memberCreatePriv = await humanNoteCreate(
    { title: 'MCP member priv', content: 'ok', visibility: 'private' },
    mcpCtx(MEMBER_ID),
  );
  assert.notEqual(memberCreatePriv.isError, true);
  const memberNoteId = (JSON.parse(memberCreatePriv.content[0]!.text) as { note: { id: string } }).note.id;

  // The same rule for a member: note_update changes no visibility.
  const memberUpdateOrg = await humanNoteUpdate(
    { note_id: memberNoteId, visibility: 'org' },
    mcpCtx(MEMBER_ID),
  );
  assert.equal(memberUpdateOrg.isError, true);
  assert.match(memberUpdateOrg.content[0]!.text, /by sharing it, not with visibility/);
});


test('010 Notes Defty: guest, inactive member, and non-member cannot create_note with visibility:org at proposal or execution; private and member org keep working', async () => {
  for (const [label, uid] of [
    ['guest', GUEST_ID],
    ['inactive member', INACTIVE_MEMBER_ID],
    ['non-member', NON_MEMBER_ID],
  ] as const) {
    // Production chat proposal path (resolvePendingActionTargets) blocks org-note approval card
    const proposal = await resolvePendingActionTargets(ORG_ID, uid, SHARED_SPACE_ID, [
      { action: 'create_note', params: { title: `Defty ${label} org`, content: 'nope', visibility: 'org' } },
    ]);
    assert.equal(proposal.actions.length, 0, `resolvePendingActionTargets must drop org create_note for ${label}`);
    assert.ok(proposal.warnings.length > 0, `resolvePendingActionTargets must emit a warning for ${label}`);

    // Target authorization guard (action, params, orgId, userId) refuses visibility: 'org'
    const targetAuth = await authorizeNativeActionTarget(
      'create_note',
      { title: `Defty ${label} org`, content: 'nope', visibility: 'org' },
      ORG_ID,
      uid,
    );
    assert.ok('error' in targetAuth, `authorizeNativeActionTarget must refuse create_note visibility:org for ${label}`);

    // Execution-time guard also refuses visibility: 'org' (even if queued before role change / deactivation)
    const execOrg = await executeActionDirect(
      'create_note',
      { title: `Defty ${label} org exec`, content: 'nope', visibility: 'org' },
      ORG_ID,
      uid,
      null,
      'quick',
    );
    assert.equal(execOrg.success, false, `executeActionDirect create_note must reject visibility:org for ${label}`);
  }

  const count = Number(
    (
      await client.query(
        `SELECT count(*) FROM notes WHERE org_id = $1 AND user_id = ANY($2::text[]) AND visibility = 'org'`,
        [ORG_ID, [GUEST_ID, INACTIVE_MEMBER_ID, NON_MEMBER_ID]],
      )
    ).rows[0].count,
  );
  assert.equal(count, 0, 'no org note row may be created for a guest, inactive member, or non-member via Defty');
  assert.equal(await countSharedDocumentsBy([GUEST_ID, INACTIVE_MEMBER_ID, NON_MEMBER_ID]), 0,
    'and no workspace-wide document either (a note is a document on the Docs stack)');

  // Guest Defty create_note private -> succeeds at proposal and execution
  const guestPrivProposal = await resolvePendingActionTargets(ORG_ID, GUEST_ID, SHARED_SPACE_ID, [
    { action: 'create_note', params: { title: 'Defty guest private', content: 'ok', visibility: 'private' } },
  ]);
  assert.equal(guestPrivProposal.actions.length, 1);

  const execGuestPriv = await executeActionDirect(
    'create_note',
    { title: 'Defty guest private', content: 'ok', visibility: 'private' },
    ORG_ID,
    GUEST_ID,
    null,
    'quick',
  );
  assert.equal(execGuestPriv.success, true);

  // Active member Defty create_note visibility: 'org' -> succeeds at proposal, target auth, and execution
  const memberProposal = await resolvePendingActionTargets(ORG_ID, MEMBER_ID, SHARED_SPACE_ID, [
    { action: 'create_note', params: { title: 'Defty member org', content: 'ok', visibility: 'org' } },
  ]);
  assert.equal(memberProposal.actions.length, 1);

  const memberAuth = await authorizeNativeActionTarget(
    'create_note',
    { title: 'Defty member org', content: 'ok', visibility: 'org' },
    ORG_ID,
    MEMBER_ID,
  );
  assert.ok(!('error' in memberAuth));

  const execMemberOrg = await executeActionDirect(
    'create_note',
    { title: 'Defty member org', content: 'ok', visibility: 'org' },
    ORG_ID,
    MEMBER_ID,
    null,
    'quick',
  );
  assert.equal(execMemberOrg.success, true);
});

test('019 Emoji: guest POST gets 403; DELETE allowed for creator, owner, or admin (live DB role)', async () => {
  const filesBefore = await readdir(EMOJI_DIR).catch(() => [] as string[]);

  // Guest POST -> 403, no row, no disk file
  const guestPost = await uploadEmoji(GUEST_ID, `p6_guest_${tag}`);
  assert.equal(guestPost.status, 403);
  assert.equal(((await guestPost.json()) as { code?: string }).code, 'FORBIDDEN');

  // Stale JWT member claim with live DB guest role -> still 403
  const stalePost = await uploadEmoji(DEMOTED_GUEST_ID, `p6_demoted_${tag}`, 'member');
  assert.equal(stalePost.status, 403);

  const filesAfter = await readdir(EMOJI_DIR).catch(() => [] as string[]);
  assert.deepEqual(filesAfter, filesBefore, 'rejected guest emoji upload must not write files to disk');

  // Member uploads 3 emoji to test creator, admin, and owner deletion
  const upload1 = await uploadEmoji(MEMBER_ID, `p6_m1_${tag}`);
  assert.equal(upload1.status, 201);
  const emoji1 = (await upload1.json()) as { id: string };

  const upload2 = await uploadEmoji(MEMBER_ID, `p6_m2_${tag}`);
  assert.equal(upload2.status, 201);
  const emoji2 = (await upload2.json()) as { id: string };

  const upload3 = await uploadEmoji(MEMBER_ID, `p6_m3_${tag}`);
  assert.equal(upload3.status, 201);
  const emoji3 = (await upload3.json()) as { id: string };

  // Non-creator member -> 403 (even with a forged/stale admin JWT claim!)
  const otherMemberDel = await makeApp(OTHER_MEMBER_ID, 'admin').request(`/api/emoji/${emoji1.id}`, {
    method: 'DELETE',
  });
  assert.equal(otherMemberDel.status, 403);

  // Non-creator guest -> what an unknown id answers: guests are not told of the workspace's emoji
  const guestDel = await makeApp(OTHER_GUEST_ID).request(`/api/emoji/${emoji1.id}`, {
    method: 'DELETE',
  });
  assert.equal(guestDel.status, 404);

  // Creator deletes own emoji -> 200
  const creatorDel = await makeApp(MEMBER_ID).request(`/api/emoji/${emoji1.id}`, {
    method: 'DELETE',
  });
  assert.equal(creatorDel.status, 200);

  // Admin (non-creator) deletes member's emoji -> 200
  const adminDel = await makeApp(ADMIN_ID).request(`/api/emoji/${emoji2.id}`, {
    method: 'DELETE',
  });
  assert.equal(adminDel.status, 200);

  // Owner (non-creator) deletes member's emoji -> 200
  const ownerDel = await makeApp(OWNER_ID).request(`/api/emoji/${emoji3.id}`, {
    method: 'DELETE',
  });
  assert.equal(ownerDel.status, 200);

  // Previously-created emoji owned by someone who is now a guest: creator can still delete their own emoji
  const legacyId = randomUUID();
  await client.query(
    `INSERT INTO custom_emoji (id, org_id, name, image_url, uploaded_by) VALUES ($1, $2, $3, $4, $5)`,
    [legacyId, ORG_ID, `p6_legacy_${tag}`, `/api/files/emoji/${legacyId}.png`, DEMOTED_GUEST_ID],
  );
  const demotedCreatorDel = await makeApp(DEMOTED_GUEST_ID).request(`/api/emoji/${legacyId}`, {
    method: 'DELETE',
  });
  assert.equal(demotedCreatorDel.status, 200);
});
