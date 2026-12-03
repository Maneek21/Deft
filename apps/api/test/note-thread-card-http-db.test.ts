/**
 * `/note` in a thread (CONN-A4), over HTTP: the web makes the document in the
 * poster's My drive (POST /api/drives/mine, POST /api/documents), then posts
 * its card as a reply in the thread (POST /api/messages/:spaceId with
 * `parent_id`, `document_ids` and the text "Started a document", under the
 * Idempotency-Key `note-card:<documentId>`).
 *
 * This pins what the API already does for that reply (F13, rule C4): the
 * reply keeps its card; it stores the document's id only, never its title; a
 * member who can open the document gets its card, and one who can't gets the
 * locked (null) card and never sees the title in any field of what they
 * read. A retry under the same key replays the reply rather than posting the
 * card twice.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/note-thread-card-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';

const { closeDb } = await import('../src/lib/db.js');
const { documentRoutes } = await import('../src/routes/documents.js');
const { driveRoutes } = await import('../src/routes/drives.js');
const { messageRoutes } = await import('../src/routes/messages.js');
const { setupDrivesFixture } = await import('./fixtures/drives-fixture.js');
const { safeTestDatabaseUrl } = await import('./fixtures/safe-test-database.js');

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
/** The web's NOTE_CARD_TEXT (apps/web/src/lib/quick-actions.ts). */
const NOTE_CARD_TEXT = 'Started a document';
let fx: Awaited<ReturnType<typeof setupDrivesFixture>> | undefined;

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('note-thread-card-http', {
    routes: [
      { path: '/api/drives', app: driveRoutes },
      { path: '/api/documents', app: documentRoutes },
      { path: '/api/messages', app: messageRoutes },
    ],
  });
});

after(async () => {
  try {
    if (fx) {
      // Posting writes messages, their jobs and their idempotency records, which the fixture doesn't know about.
      for (const org of [fx.orgId, fx.otherOrgId]) {
        await fx.client.query('DELETE FROM job_queue WHERE org_id = $1', [org]);
        await fx.client.query('DELETE FROM native_create_requests WHERE org_id = $1', [org]);
        await fx.client.query('DELETE FROM messages WHERE org_id = $1', [org]);
      }
    }
    await fx?.teardown();
  } finally {
    await closeDb();
  }
});

async function json(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** `request` that asserts the status and returns the parsed body. */
async function call(userId: string, method: string, path: string, body: unknown, status: number, headers?: Record<string, string>): Promise<any> {
  const res = await fx!.request(userId, method, path, body, headers);
  const parsed = await json(res);
  assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(parsed)}`);
  return parsed;
}

/** A person of the workspace who is also in the team chat. */
async function teamMember(): Promise<string> {
  const id = await fx!.addPerson();
  await fx!.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx!.spaces.team, id]);
  return id;
}

/**
 * `/note <title>` typed in a thread of the team chat by `poster`, as the web
 * runs it. `author` starts the thread. Returns the thread, the document and the reply.
 */
async function noteInThread(poster: string, author: string, title: string) {
  const team = fx!.spaces.team;
  const parent = await call(author, 'POST', `/api/messages/${team}`, { content: `Retro thread ${randomUUID()}` }, 201);
  const drive = (await call(poster, 'POST', '/api/drives/mine', undefined, 200)).drive.id as string;
  const document = (await call(poster, 'POST', '/api/documents', { drive_id: drive, title }, 201)).document.id as string;
  const body = { content: NOTE_CARD_TEXT, document_ids: [document], parent_id: parent.id };
  const key = { 'Idempotency-Key': `note-card:${document}` };
  const reply = await call(poster, 'POST', `/api/messages/${team}`, body, 201, key);
  return { parent: parent.id as string, document, reply, body, key };
}

async function repliesTo(parentId: string): Promise<Array<{ id: string; metadata: unknown }>> {
  const { rows } = await fx!.client.query('SELECT id, metadata FROM messages WHERE org_id = $1 AND parent_id = $2', [fx!.orgId, parentId]);
  return rows;
}

test('a thread reply that /note posts keeps its card, and its metadata holds the document id only', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member2 } = fx.people;
  const author = await teamMember();
  const title = 'Retro notes A4-CANARY-TITLE';
  const { parent, document, reply, body, key } = await noteInThread(member2, author, title);

  // The answer: a reply in the thread, the card text, the document's id and nothing of its title.
  assert.equal(reply.parent_id, parent);
  assert.equal(reply.space_id, fx.spaces.team);
  assert.equal(reply.content, NOTE_CARD_TEXT);
  assert.deepEqual(reply.metadata, { documents: [{ id: document }] });
  assert.doesNotMatch(JSON.stringify(reply), /A4-CANARY-TITLE/);
  // As stored.
  assert.deepEqual(await repliesTo(parent), [{ id: reply.id, metadata: { documents: [{ id: document }] } }]);

  // A retry under the same key replays the reply: one document, one card.
  const retried = await call(member2, 'POST', `/api/messages/${fx.spaces.team}`, body, 201, key);
  assert.equal(retried.id, reply.id);
  assert.equal((await repliesTo(parent)).length, 1);

  // The thread keeps the card: the poster reads the reply with its document, and gets the card.
  const thread = await call(member2, 'GET', `/api/messages/${parent}/thread`, undefined, 200);
  const listed = thread.replies.find((row: any) => row.id === reply.id);
  assert.equal(listed.content, NOTE_CARD_TEXT);
  assert.deepEqual(listed.metadata, { documents: [{ id: document }] });
  const cards = await call(member2, 'POST', '/api/documents/cards', { ids: [document] }, 200);
  assert.equal(cards.cards[document]?.id, document);
  assert.equal(cards.cards[document]?.title, title);
  assert.equal(cards.cards[document]?.role, 'full');
});

test('a member who can open the document gets its card; a member who can\'t gets the locked card and never sees its title', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2, guest } = fx.people;
  // The thread's author can't open the poster's My drive document: they are notified of the reply too.
  const author = await teamMember();
  const title = 'Pricing review A4-CANARY-LOCKED';
  const { parent, document, reply } = await noteInThread(member2, author, title);
  // One member was given the document; the author and the guest weren't.
  await fx.share(document, { user: member }, 'comment');

  // The member who can open it reads the reply with its document id, and gets its card.
  const forMember = await call(member, 'GET', `/api/messages/${parent}/thread`, undefined, 200);
  assert.deepEqual(forMember.replies.find((row: any) => row.id === reply.id).metadata, { documents: [{ id: document }] });
  const memberCards = await call(member, 'POST', '/api/documents/cards', { ids: [document] }, 200);
  assert.equal(memberCards.cards[document]?.title, title);
  assert.equal(memberCards.cards[document]?.role, 'comment');

  // Each member who can't open it reads the same reply, with the id only, and gets the locked (null) card.
  for (const viewer of [author, guest]) {
    const thread = await call(viewer, 'GET', `/api/messages/${parent}/thread`, undefined, 200);
    const listed = thread.replies.find((row: any) => row.id === reply.id);
    assert.ok(listed, `${viewer} reads the reply`);
    assert.equal(listed.content, NOTE_CARD_TEXT);
    assert.deepEqual(listed.metadata, { documents: [{ id: document }] });
    assert.doesNotMatch(JSON.stringify(thread), /A4-CANARY-LOCKED|Pricing review/, 'no field of the thread carries the title');
    const history = await call(viewer, 'GET', `/api/messages/${fx.spaces.team}`, undefined, 200);
    assert.doesNotMatch(JSON.stringify(history), /A4-CANARY-LOCKED|Pricing review/, 'nor the chat');
    const cards = await call(viewer, 'POST', '/api/documents/cards', { ids: [document] }, 200);
    assert.deepEqual(cards.cards, { [document]: null });
  }

  // The thread's author is told of the reply, and the notice carries no title either.
  const { rows: notices } = await fx.client.query(`SELECT title, body, metadata FROM notifications
    WHERE org_id = $1 AND user_id = $2 AND metadata->>'message_id' = $3`, [fx.orgId, author, reply.id]);
  assert.equal(notices.length, 1, 'the author was notified of the reply');
  assert.equal(notices[0].body, NOTE_CARD_TEXT);
  assert.doesNotMatch(JSON.stringify(notices), /A4-CANARY-LOCKED|Pricing review/);
});
