/**
 * CONN-B2: Can comment in Share (Connected Documents plan, Phase B).
 *
 * The role has existed since F12; with S1's comment routes in place, this
 * proves it does what its name says. Someone shared at Can comment:
 * - opens the document with role `comment`, and their chat card says so;
 * - starts and replies to comment threads, where a viewer gets 403;
 * - can't rename the document, list or change its shares, or share it, and
 *   the posting prompt's audience reports can_share false;
 * - is read-only to the live-editing server's auth hook.
 * Lowering an editor to Can comment refuses their very next write. Someone
 * with no access gets the locked card, and never the title (rule C4).
 *
 * The live proof, over real /collab connections, is in
 * collab-server-http-db.test.ts ("CONN-B2: …"): a commenter's update is never
 * stored, and an editor lowered to Can comment through the share route has
 * their open connection closed and its next update dropped.
 *
 * Run against a disposable test database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-comment-role-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { authenticateCollab } from '../src/collab/auth.js';
import { closeDb } from '../src/lib/db.js';
import { documentCommentRoutes } from '../src/routes/document-comments.js';
import { documentRoutes } from '../src/routes/documents.js';
import { tokenFor } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().replace(/-/g, '').slice(0, 10);
let fx: DrivesFixture;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('b2', {
    routes: [
      { path: '/api/documents/:id/comments', app: documentCommentRoutes },
      { path: '/api/documents', app: documentRoutes },
    ],
  });
});

after(async () => {
  if (skip) return;
  if (fx) {
    for (const table of ['document_comment_replies', 'document_comments']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[fx.orgId, fx.otherOrgId]]).catch(() => undefined);
    }
    await fx.teardown();
  }
  await closeDb();
});

const token = (label: string) => `b2${label}${run}`;
const commentBody = (body: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: body }] }] });
const commentsPath = (documentId: string, rest = '') => `/api/documents/${documentId}/comments${rest}`;

async function json(response: Response): Promise<any> {
  const body = await response.text();
  try { return JSON.parse(body); } catch { return body; }
}

/** A document of one paragraph, `blockId`, in a private drive the member has full access on; not shared with anyone. */
async function privateDocument(label: string, title: string): Promise<{ id: string; blockId: string }> {
  const drive = await fx.insertDrive({ kind: 'private', name: `B2: ${label}` });
  await fx.addDriveMember(drive, { user: fx.people.member }, 'full');
  const blockId = `${token(label)}-a`;
  const id = await fx.insertDocument({
    driveId: drive, title,
    json: { type: 'doc', content: [{ type: 'paragraph', attrs: { id: blockId }, content: [{ type: 'text', text: 'Alpha intro' }] }] },
  });
  return { id, blockId };
}

/** The id of the share `principalId` holds on `documentId`, read as the member (full access). */
async function shareIdOf(documentId: string, principalId: string): Promise<string> {
  const response = await fx.request(fx.people.member, 'GET', `/api/documents/${documentId}/shares`);
  assert.equal(response.status, 200, await response.clone().text());
  const share = (await response.json()).shares.find((s: any) => s.principal_id === principalId);
  assert.ok(share, `a share for ${principalId}`);
  return share.id;
}

async function currentTitle(documentId: string): Promise<string> {
  const { rows: [row] } = await fx.client.query('SELECT title FROM documents WHERE id = $1', [documentId]);
  return row.title;
}

test('someone shared at Can comment opens the document with role \'comment\', and their chat card reads "Can comment"', { skip }, async () => {
  const { member2 } = fx.people;
  const doc = await privateDocument('open', 'Commented plan');
  await fx.share(doc.id, { user: member2 }, 'comment');

  const opened = await fx.request(member2, 'GET', `/api/documents/${doc.id}`);
  assert.equal(opened.status, 200, await opened.clone().text());
  const { document } = await opened.json();
  assert.equal(document.role, 'comment');
  assert.equal(document.title, 'Commented plan');

  // The chat card (POST /api/documents/cards) carries the role the card names with ROLE_LABEL: "Can comment".
  const cards = await fx.request(member2, 'POST', '/api/documents/cards', { ids: [doc.id] });
  assert.equal(cards.status, 200, await cards.clone().text());
  assert.deepEqual((await cards.json()).cards[doc.id], { id: doc.id, kind: 'document', title: 'Commented plan', icon: null, drive_name: null, role: 'comment' });
});

test('they start a comment thread and reply through S1\'s routes; someone at Can view gets 403', { skip }, async () => {
  const { member, member2, guest } = fx.people;
  const doc = await privateDocument('thread', 'Thread plan');
  await fx.share(doc.id, { user: member2 }, 'comment');
  await fx.share(doc.id, { user: guest }, 'view');

  const question = token('question');
  const started = await fx.request(member2, 'POST', commentsPath(doc.id), { block_id: doc.blockId, body_json: commentBody(`Why ${question}?`) });
  assert.equal(started.status, 201, await started.clone().text());
  const threadId = (await started.json()).id;
  const answer = await fx.request(member, 'POST', commentsPath(doc.id, `/${threadId}/replies`), { body_json: commentBody('Because.') });
  assert.equal(answer.status, 201, await answer.clone().text());
  const reply = await fx.request(member2, 'POST', commentsPath(doc.id, `/${threadId}/replies`), { body_json: commentBody('Thanks.') });
  assert.equal(reply.status, 201, await reply.clone().text());

  const listed = await fx.request(member2, 'GET', commentsPath(doc.id));
  assert.equal(listed.status, 200);
  const [thread, ...more] = await listed.json();
  assert.equal(more.length, 0);
  assert.equal(thread.id, threadId);
  assert.ok(JSON.stringify(thread.body_json).includes(question));
  assert.equal(thread.replies.length, 2);

  // Can view reads, but can't write a thread or a reply.
  assert.equal((await fx.request(guest, 'GET', commentsPath(doc.id))).status, 200);
  for (const [path, body] of [
    [commentsPath(doc.id), { block_id: doc.blockId, body_json: commentBody('Nope') }],
    [commentsPath(doc.id, `/${threadId}/replies`), { body_json: commentBody('Nope') }],
  ] as const) {
    const refused = await fx.request(guest, 'POST', path, body);
    assert.equal(refused.status, 403, path);
    assert.equal((await json(refused)).code, 'FORBIDDEN_ROLE');
  }
  const { rows: [{ count }] } = await fx.client.query(`SELECT
      (SELECT count(*) FROM document_comments WHERE document_id = $1) + (SELECT count(*) FROM document_comment_replies r
        JOIN document_comments c ON c.id = r.comment_id WHERE c.document_id = $1) AS count`, [doc.id]);
  assert.equal(Number(count), 3, 'one thread and two replies, nothing from the viewer');
});

test('they can\'t rename the document, list or change its shares, or share it; the posting audience reports can_share false', { skip }, async () => {
  const { member2, guest, agentUser } = fx.people;
  const doc = await privateDocument('limits', 'Locked title');
  await fx.share(doc.id, { user: member2 }, 'comment');
  await fx.share(doc.id, { user: guest }, 'view');
  const guestShare = await shareIdOf(doc.id, guest);
  const newcomer = await fx.addPerson();

  const refusals: Array<[string, string, unknown]> = [
    ['PATCH', `/api/documents/${doc.id}`, { title: 'Renamed by a commenter' }],
    ['GET', `/api/documents/${doc.id}/shares`, undefined],
    ['PATCH', `/api/documents/${doc.id}/shares/${guestShare}`, { role: 'comment' }],
    ['DELETE', `/api/documents/${doc.id}/shares/${guestShare}`, undefined],
    ['POST', `/api/documents/${doc.id}/shares`, { principal_type: 'user', principal_id: newcomer, role: 'view' }],
    ['POST', `/api/documents/${doc.id}/shares`, { principal_type: 'user', principal_id: agentUser, role: 'comment' }],
  ];
  for (const [method, path, body] of refusals) {
    const refused = await fx.request(member2, method, path, body);
    assert.equal(refused.status, 403, `${method} ${path}: ${await refused.clone().text()}`);
    assert.equal((await json(refused)).code, 'FORBIDDEN_ROLE', `${method} ${path}`);
  }
  assert.equal(await currentTitle(doc.id), 'Locked title');
  const { rows } = await fx.client.query('SELECT principal_id, role FROM document_shares WHERE document_id = $1 ORDER BY principal_id', [doc.id]);
  assert.deepEqual(rows.map((r) => [r.principal_id, r.role]).sort(), [[guest, 'view'], [member2, 'comment']].sort());

  // The posting prompt's audience for the team chat: they may not share.
  const audience = await fx.request(member2, 'GET', `/api/documents/${doc.id}/audience?space_id=${fx.spaces.team}`);
  assert.equal(audience.status, 200, await audience.clone().text());
  assert.equal((await audience.json()).can_share, false);
});

test('the collab server’s auth hook gives them a read-only connection (live proof: collab-server-http-db.test.ts)', { skip }, async () => {
  const { member, member2 } = fx.people;
  const doc = await privateDocument('collab', 'Live plan');
  await fx.share(doc.id, { user: member2 }, 'comment');

  const commenter = await authenticateCollab({ token: await tokenFor(member2, fx.orgId), documentName: `doc:${doc.id}` });
  assert.equal(commenter.role, 'comment');
  assert.equal(commenter.readOnly, true);
  const owner = await authenticateCollab({ token: await tokenFor(member, fx.orgId), documentName: `doc:${doc.id}` });
  assert.equal(owner.readOnly, false);
});

test('lowering an editor to Can comment refuses their next write at once', { skip }, async () => {
  const { member, member2 } = fx.people;
  const doc = await privateDocument('lower', 'Before');
  await fx.share(doc.id, { user: member2 }, 'edit');

  const renamed = await fx.request(member2, 'PATCH', `/api/documents/${doc.id}`, { title: 'While an editor' });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  assert.equal((await authenticateCollab({ token: await tokenFor(member2, fx.orgId), documentName: `doc:${doc.id}` })).readOnly, false);

  const lowered = await fx.request(member, 'PATCH', `/api/documents/${doc.id}/shares/${await shareIdOf(doc.id, member2)}`, { role: 'comment' });
  assert.equal(lowered.status, 200, await lowered.clone().text());

  const refused = await fx.request(member2, 'PATCH', `/api/documents/${doc.id}`, { title: 'After lowering' });
  assert.equal(refused.status, 403, await refused.clone().text());
  assert.equal((await json(refused)).code, 'FORBIDDEN_ROLE');
  assert.equal(await currentTitle(doc.id), 'While an editor');
  assert.equal((await authenticateCollab({ token: await tokenFor(member2, fx.orgId), documentName: `doc:${doc.id}` })).readOnly, true);
  // Commenting still works.
  const comment = await fx.request(member2, 'POST', commentsPath(doc.id), { block_id: doc.blockId, body_json: commentBody('Still here') });
  assert.equal(comment.status, 201, await comment.clone().text());
});

test('someone with no access sees the locked card, and never the title', { skip }, async () => {
  const stranger = await fx.addPerson();
  const title = `Hidden ${token('canary')}`;
  const doc = await privateDocument('locked', title);
  await fx.share(doc.id, { user: fx.people.member2 }, 'comment');

  const cards = await fx.request(stranger, 'POST', '/api/documents/cards', { ids: [doc.id] });
  assert.equal(cards.status, 200);
  const cardsBody = await cards.text();
  assert.deepEqual(JSON.parse(cardsBody).cards, { [doc.id]: null }, 'a null card is the locked card');
  assert.ok(!cardsBody.includes(title));

  for (const [method, path, body] of [
    ['GET', `/api/documents/${doc.id}`, undefined],
    ['GET', commentsPath(doc.id), undefined],
    ['POST', commentsPath(doc.id), { block_id: doc.blockId, body_json: commentBody('Let me in') }],
  ] as const) {
    const refused = await fx.request(stranger, method, path, body);
    assert.equal(refused.status, 404, `${method} ${path}`);
    assert.ok(!(await refused.text()).includes(title), `${method} ${path} never names the document`);
  }
});
