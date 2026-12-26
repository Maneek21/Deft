/**
 * `/note` in a thread (CONN-A4), over HTTP: the web makes the document in the
 * poster's My drive (POST /api/drives/mine, POST /api/documents), then posts
 * its card as a reply in the thread (POST /api/messages/:spaceId with
 * `parent_id`, `document_ids`, the text "Started a document" and the notice
 * `note_card`, under the Idempotency-Key `note-card:<documentId>`).
 *
 * This pins what the API already does for that reply (F13, rule C4): the
 * reply keeps its card; it stores the document's id only, never its title; a
 * member who can open the document gets its card, and one who can't gets the
 * locked (null) card and never sees the title in any field of what they
 * read. A retry under the same key replays the reply rather than posting the
 * card twice.
 *
 * The card records what someone did; it asks no agent anything (CONN-A4 r1,
 * r2). A `note_card` post wakes no agent: not Defty in its DM, by mention or
 * in a thread it follows; not a BYOA employee in its DM or by mention (no
 * `chat_mention` row). The same post without the notice still wakes each of
 * them, as before. Nor is it observed (CONN-A final review M1): no chat
 * observation is queued for it, when posted or by the backfill, so the
 * passive classifier never reads it.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/note-thread-card-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';

const { closeDb } = await import('../src/lib/db.js');
const { ensureDeftyMembership } = await import('../src/lib/ensure-defty-membership.js');
const { setOrgAPIKey } = await import('../src/lib/org-ai-config.js');
const { documentRoutes } = await import('../src/routes/documents.js');
const { driveRoutes } = await import('../src/routes/drives.js');
const { messageRoutes } = await import('../src/routes/messages.js');
const { setupDrivesFixture } = await import('./fixtures/drives-fixture.js');
const { safeTestDatabaseUrl } = await import('./fixtures/safe-test-database.js');

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
/** The web's NOTE_CARD_TEXT and NOTE_CARD_NOTICE (apps/web/src/lib/quick-actions.ts). */
const NOTE_CARD_TEXT = 'Started a document';
const NOTE_CARD_NOTICE = 'note_card';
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
        await fx.client.query("DELETE FROM job_queue WHERE org_id = $1 OR data->>'orgId' = $1", [org]);
        await fx.client.query('DELETE FROM native_create_requests WHERE org_id = $1', [org]);
        // What the employee message worker writes for a woken BYOA employee (the mention tests run it).
        await fx.client.query('DELETE FROM agent_channel_events WHERE org_id = $1', [org]);
        await fx.client.query('DELETE FROM agent_actions WHERE org_id = $1', [org]);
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
  const body = { content: NOTE_CARD_TEXT, document_ids: [document], notice: NOTE_CARD_NOTICE, parent_id: parent.id };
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
  assert.deepEqual(reply.metadata, { documents: [{ id: document }], notice: NOTE_CARD_NOTICE });
  assert.doesNotMatch(JSON.stringify(reply), /A4-CANARY-TITLE/);
  // As stored.
  assert.deepEqual(await repliesTo(parent), [{ id: reply.id, metadata: { documents: [{ id: document }], notice: NOTE_CARD_NOTICE } }]);

  // A retry under the same key replays the reply: one document, one card.
  const retried = await call(member2, 'POST', `/api/messages/${fx.spaces.team}`, body, 201, key);
  assert.equal(retried.id, reply.id);
  assert.equal((await repliesTo(parent)).length, 1);

  // The thread keeps the card: the poster reads the reply with its document, and gets the card.
  const thread = await call(member2, 'GET', `/api/messages/${parent}/thread`, undefined, 200);
  const listed = thread.replies.find((row: any) => row.id === reply.id);
  assert.equal(listed.content, NOTE_CARD_TEXT);
  assert.deepEqual(listed.metadata, { documents: [{ id: document }], notice: NOTE_CARD_NOTICE });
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
  assert.deepEqual(forMember.replies.find((row: any) => row.id === reply.id).metadata, { documents: [{ id: document }], notice: NOTE_CARD_NOTICE });
  const memberCards = await call(member, 'POST', '/api/documents/cards', { ids: [document] }, 200);
  assert.equal(memberCards.cards[document]?.title, title);
  assert.equal(memberCards.cards[document]?.role, 'comment');

  // Each member who can't open it reads the same reply, with the id only, and gets the locked (null) card.
  for (const viewer of [author, guest]) {
    const thread = await call(viewer, 'GET', `/api/messages/${parent}/thread`, undefined, 200);
    const listed = thread.replies.find((row: any) => row.id === reply.id);
    assert.ok(listed, `${viewer} reads the reply`);
    assert.equal(listed.content, NOTE_CARD_TEXT);
    assert.deepEqual(listed.metadata, { documents: [{ id: document }], notice: NOTE_CARD_NOTICE });
    assert.doesNotMatch(JSON.stringify(thread), /A4-CANARY-LOCKED|Pricing review/, 'no field of the thread carries the title');
    const history = await call(viewer, 'GET', `/api/messages/${fx.spaces.team}`, undefined, 200);
    assert.doesNotMatch(JSON.stringify(history), /A4-CANARY-LOCKED|Pricing review/, 'nor the chat');
    const cards = await call(viewer, 'POST', '/api/documents/cards', { ids: [document] }, 200);
    assert.deepEqual(cards.cards, { [document]: null });
  }

  // The thread's author is told of the reply, and the notice carries no title either.
  await (await import('./fixtures/message-alerts.js')).settleMessageAlerts(fx.orgId);
  const { rows: notices } = await fx.client.query(`SELECT title, body, metadata FROM notifications
    WHERE org_id = $1 AND user_id = $2 AND metadata->>'message_id' = $3`, [fx.orgId, author, reply.id]);
  assert.equal(notices.length, 1, 'the author was notified of the reply');
  assert.equal(notices[0].body, NOTE_CARD_TEXT);
  assert.doesNotMatch(JSON.stringify(notices), /A4-CANARY-LOCKED|Pricing review/);
});

test('a note card names its document: the notice alone, or one the API does not know, is refused', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member2 } = fx.people;
  const team = fx.spaces.team;
  const postedBefore = (await fx.client.query('SELECT count(*)::int AS n FROM messages WHERE org_id = $1', [fx.orgId])).rows[0].n;
  const bare = await call(member2, 'POST', `/api/messages/${team}`, { content: NOTE_CARD_TEXT, notice: NOTE_CARD_NOTICE }, 400);
  assert.equal(bare.code, 'VALIDATION_ERROR');
  const unknown = await call(member2, 'POST', `/api/messages/${team}`, { content: 'Hello', notice: 'something_else' }, 400);
  assert.equal(unknown.code, 'VALIDATION_ERROR');
  const postedAfter = (await fx.client.query('SELECT count(*)::int AS n FROM messages WHERE org_id = $1', [fx.orgId])).rows[0].n;
  assert.equal(postedAfter, postedBefore, 'nothing was posted');
});

/** The jobs named `name` that the message `messageId` queued. */
async function jobsFor(name: string, messageId: string): Promise<Array<{ data: Record<string, unknown> }>> {
  const { rows } = await fx!.client.query("SELECT data FROM job_queue WHERE name = $1 AND data->>'messageId' = $2", [name, messageId]);
  return rows;
}

/** A chat of `type` in the workspace whose members are `memberIds`. */
async function chat(type: 'dm' | 'public', memberIds: string[]): Promise<string> {
  const id = randomUUID();
  await fx!.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)',
    [id, fx!.orgId, `${type}-${id.slice(0, 8)}`, type, memberIds[0]]);
  for (const userId of memberIds) {
    await fx!.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, userId]);
  }
  return id;
}

/**
 * `poster`'s `/note` card in `spaceId` (in the thread `parentId` when given),
 * as the web posts it, or (`withNotice: false`) the same post without the
 * notice. `content` replaces the card's fixed text (the mention tests). Each
 * call makes its own document. Returns the posted message's id.
 */
async function postCard(poster: string, spaceId: string,
  { parentId, withNotice, content = NOTE_CARD_TEXT }: { parentId?: string; withNotice: boolean; content?: string }): Promise<string> {
  const drive = (await call(poster, 'POST', '/api/drives/mine', undefined, 200)).drive.id as string;
  const document = (await call(poster, 'POST', '/api/documents', { drive_id: drive, title: `Wake check ${randomUUID()}` }, 201)).document.id as string;
  const body = {
    content, document_ids: [document],
    ...(withNotice ? { notice: NOTE_CARD_NOTICE } : {}), ...(parentId ? { parent_id: parentId } : {}),
  };
  const posted = await call(poster, 'POST', `/api/messages/${spaceId}`, body, 201, { 'Idempotency-Key': `note-card:${document}` });
  assert.deepEqual(posted.metadata, { documents: [{ id: document }], ...(withNotice ? { notice: NOTE_CARD_NOTICE } : {}) });
  return posted.id as string;
}

/** Defty in the workspace, with a (fake) Anthropic key, so a wake queues its reply. */
async function deftyReady(): Promise<string> {
  const deftyId = await ensureDeftyMembership(fx!.orgId);
  await setOrgAPIKey(fx!.orgId, 'anthropic', 'sk-ant-note-card-wake-not-real');
  return deftyId;
}

test("a note card in Defty's DM queues no reply from Defty; the same post without the notice does", async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member2 } = fx.people;
  const deftyId = await deftyReady();
  const dm = await chat('dm', [member2, deftyId]);

  const card = await postCard(member2, dm, { withNotice: true });
  assert.deepEqual(await jobsFor('agent-reply', card), [], 'the note card woke Defty');

  // Control: the same text and document, without the notice, wakes Defty as any post in its DM does.
  const plain = await postCard(member2, dm, { withNotice: false });
  assert.equal((await jobsFor('agent-reply', plain)).length, 1, 'a plain post in the DM wakes Defty');
});

test('a note card in a thread Defty follows queues no reply from Defty; the same post without the notice does', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member2 } = fx.people;
  const deftyId = await deftyReady();
  const author = await teamMember();
  const team = fx.spaces.team;
  /** A thread `author` started in the team chat that Defty answered a moment ago, so Defty follows its next reply. */
  const followedThread = async () => {
    const parent = randomUUID();
    const insert = `INSERT INTO messages (id, org_id, space_id, user_id, parent_id, content, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`;
    // UTC ISO strings, as the API writes these (timestamp without time zone) columns; a Date would be sent in local time.
    await fx!.client.query(insert, [parent, fx!.orgId, team, author, null, `Question ${parent}`, new Date(Date.now() - 60_000).toISOString()]);
    await fx!.client.query(insert, [randomUUID(), fx!.orgId, team, deftyId, parent, 'Here is the answer.', new Date(Date.now() - 5000).toISOString()]);
    return parent;
  };

  const card = await postCard(member2, team, { parentId: await followedThread(), withNotice: true });
  assert.deepEqual(await jobsFor('agent-reply', card), [], 'the note card woke Defty');

  // Control: in a fresh thread Defty just answered, the same reply without the notice is followed.
  const plain = await postCard(member2, team, { parentId: await followedThread(), withNotice: false });
  const jobs = await jobsFor('agent-reply', plain);
  assert.equal(jobs.length, 1, 'a plain reply in the followed thread wakes Defty');
  assert.equal(jobs[0]!.data.followed, true);
});

test("a note card in a BYOA employee's DM queues nothing for the employee; the same post without the notice does", async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member2, agentUser } = fx.people;
  const dm = await chat('dm', [member2, agentUser]);

  const card = await postCard(member2, dm, { withNotice: true });
  assert.deepEqual(await jobsFor('agent-employee-message', card), [], 'the note card woke the employee');

  // Control: a plain post in the DM wakes the employee, as before.
  const plain = await postCard(member2, dm, { withNotice: false });
  const jobs = await jobsFor('agent-employee-message', plain);
  assert.equal(jobs.length, 1, 'a plain post in the DM wakes the employee');
  assert.equal(jobs[0]!.data.isDM, true);
});

/** The chat observation rows (the passive classifier's queue entries) the message `messageId` has. */
async function observationsFor(messageId: string): Promise<number> {
  const { rows } = await fx!.client.query('SELECT count(*)::int AS n FROM message_observations WHERE org_id = $1 AND message_id = $2', [fx!.orgId, messageId]);
  return rows[0].n;
}

test('a note card is never queued for chat observation, when posted or by the backfill; a plain post still is', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member2 } = fx.people;
  const { enqueueMissingChatObservations } = await import('../src/lib/chat-observation.js');
  const team = fx.spaces.team;

  const card = await postCard(member2, team, { withNotice: true });
  assert.deepEqual(await jobsFor('observe-chat-message', card), [], 'the note card was queued for the classifier');
  assert.equal(await observationsFor(card), 0, 'the note card has no observation row');

  // Control: the same text and document, without the notice, is observed as any post is.
  const plain = await postCard(member2, team, { withNotice: false });
  assert.equal((await jobsFor('observe-chat-message', plain)).length, 1, 'a plain post is queued for observation');
  assert.equal(await observationsFor(plain), 1);

  // The backfill (the chat-observation-backfill cron) queues every message that has no observation.
  // It leaves the card out; a plain message that missed its observation is still caught up.
  const missed = randomUUID();
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [missed, fx.orgId, team, member2, `Missed while the worker was down ${missed}`]);
  await enqueueMissingChatObservations({ orgId: fx.orgId, limit: 2000 });
  assert.deepEqual(await jobsFor('observe-chat-message', card), [], 'the backfill queued the note card');
  assert.equal(await observationsFor(card), 0);
  assert.equal((await jobsFor('observe-chat-message', missed)).length, 1, 'the backfill still catches up a plain message');
});

/**
 * Runs the employee message worker on each `agent-employee-message` job the
 * message queued, as the worker would, and returns the `chat_mention` rows the
 * message now has.
 */
async function chatMentionsAfterDelivery(messageId: string): Promise<number> {
  const { handleAgentEmployeeMessage } = await import('../src/workers/handlers/agent-employee-message.js');
  for (const job of await jobsFor('agent-employee-message', messageId)) {
    await handleAgentEmployeeMessage({ id: randomUUID(), name: 'agent-employee-message', data: job.data, attempts: 1 });
  }
  const { rows } = await fx!.client.query("SELECT count(*)::int AS n FROM agent_actions WHERE org_id = $1 AND message_id = $2 AND action = 'chat_mention'",
    [fx!.orgId, messageId]);
  return rows[0].n;
}

// A real `/note` card never names anyone: its text is fixed. These send the
// notice on a post that @mentions an agent, to show the mention paths skip it too.

test('a note card that @mentions Defty queues no reply from Defty; the same post without the notice does', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member2 } = fx.people;
  const deftyId = await deftyReady();
  const content = `<@${deftyId}|Defty> ${NOTE_CARD_TEXT}`;

  const card = await postCard(member2, fx.spaces.team, { withNotice: true, content });
  assert.deepEqual(await jobsFor('agent-reply', card), [], 'the note card woke Defty');

  // Control: the same mention without the notice wakes Defty.
  const plain = await postCard(member2, fx.spaces.team, { withNotice: false, content });
  assert.equal((await jobsFor('agent-reply', plain)).length, 1, 'a plain post that mentions Defty wakes it');
});

test('a note card that @mentions a BYOA employee queues no chat_mention for it; the same post without the notice does', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member2, agentUser } = fx.people;
  const content = `<@${agentUser}|Agent> ${NOTE_CARD_TEXT}`;

  const card = await postCard(member2, fx.spaces.team, { withNotice: true, content });
  assert.deepEqual(await jobsFor('agent-employee-message', card), [], 'the note card woke the employee');
  assert.equal(await chatMentionsAfterDelivery(card), 0, 'no chat_mention for the note card');

  // Control: the same mention without the notice wakes the employee, and its worker queues the chat_mention.
  const plain = await postCard(member2, fx.spaces.team, { withNotice: false, content });
  const jobs = await jobsFor('agent-employee-message', plain);
  assert.equal(jobs.length, 1, 'a plain post that mentions the employee wakes it');
  assert.equal(jobs[0]!.data.isDM, false);
  assert.equal(await chatMentionsAfterDelivery(plain), 1, 'its chat_mention is queued');
});
