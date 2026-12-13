/**
 * Who a mention in a shared document comes from (169).
 *
 * Several people edit one document at once and its copy is stored for all of
 * them together. Each tag is announced in the name of the person who put it
 * in, not of whoever typed most; a tag whose author isn't known names nobody.
 * The edits here go through the live editing server, as the app's do.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-mention-authors-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ensureBlockIds, jsonToText, jsonToYDoc, yDocToJson } from '@deft/doc-schema';
import * as Y from 'yjs';
import { setCollabLimitsForTest } from '../src/collab/limits.js';
import { onDocumentStored, type DocumentStoredEvent } from '../src/collab/persistence.js';
import { collabTestSeams } from '../src/collab/server.js';
import { closeDb } from '../src/lib/db.js';
import { scanStoredDocumentMentions, startDocumentMentions } from '../src/lib/document-mentions.js';
import { writeDocument } from '../src/lib/document-writer.js';
import { deliverNativeMention, handleNativeMentionPublication } from '../src/lib/native-mentions.js';
import { connectCollab, pollUntil, startCollabTestServer, tokenFor, type CollabTestClient, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const flagBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
type JSONContent = Parameters<typeof jsonToText>[0];
let fx: DrivesFixture;
let srv: CollabTestServer;
let stopMentions: (() => void) | undefined;
let restoreLimits: (() => void) | undefined;
/** Alice and Bob edit; Cara is tagged. */
let alice = '', bob = '', cara = '';

before(async () => {
  if (skip) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  fx = await setupDrivesFixture('mention-authors');
  restoreLimits = setCollabLimitsForTest({ unloadAfterMs: 200 });
  srv = await startCollabTestServer(fx);
  stopMentions = startDocumentMentions();
  alice = fx.people.member;
  bob = fx.people.member2;
  cara = fx.people.admin;
  for (const [id, name] of [[alice, 'Alice Arden'], [bob, 'Bob Birch'], [cara, 'Cara Cole']]) {
    await fx.client.query('UPDATE users SET name = $1 WHERE id = $2', [name, id]);
  }
});

after(async () => {
  stopMentions?.();
  restoreLimits?.();
  collabTestSeams.derivedEveryMs = 60_000;
  if (flagBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flagBefore;
  if (skip) return;
  await srv?.close();
  if (fx) {
    await fx.client.query('DELETE FROM native_reference_states WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM job_queue WHERE org_id = $1', [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

/** `json` in canonical form with block ids, as a stored document holds it. */
function canonical(json: JSONContent): JSONContent {
  const d = jsonToYDoc(json);
  try { return ensureBlockIds(yDocToJson(d)); } finally { d.destroy(); }
}
const p = (id: string, text: string): JSONContent => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
const doc = (...content: JSONContent[]): JSONContent => canonical({ type: 'doc', content });

async function open(t: { after(fn: () => void): void }, documentId: string, userId: string): Promise<CollabTestClient> {
  const client = connectCollab({ url: srv.url, documentId, token: await tokenFor(userId, fx.orgId) });
  t.after(() => client.destroy());
  await client.waitSynced();
  return client;
}

function block(d: Y.Doc, id: string): Y.XmlElement {
  const found = d.getXmlFragment('default').toArray().find((node) => node instanceof Y.XmlElement && node.getAttribute('id') === id);
  if (!(found instanceof Y.XmlElement)) throw new Error('no such block');
  return found;
}

/** A person's tag, as the editor inserts it. */
function tagElement(personId: string): Y.XmlElement {
  const element = new Y.XmlElement('nativeMention');
  element.setAttribute('kind', 'person');
  element.setAttribute('id', personId);
  return element;
}
const addTag = (d: Y.Doc, blockId: string, personId: string) => d.transact(() => {
  const paragraph = block(d, blockId);
  paragraph.insert(paragraph.length, [tagElement(personId)]);
});
const type = (d: Y.Doc, blockId: string, text: string) => d.transact(() => {
  const run = block(d, blockId).get(0) as Y.XmlText;
  run.insert(run.length, text);
});

/** Stores that come as soon as the store debounce allows, and the document's stored events. */
function quickStores(t: { after(fn: () => void): void }, documentId: string): DocumentStoredEvent[] {
  collabTestSeams.derivedEveryMs = 300;
  t.after(() => { collabTestSeams.derivedEveryMs = 60_000; });
  const events: DocumentStoredEvent[] = [];
  t.after(onDocumentStored(async (e) => { if (e.documentId === documentId) events.push(e); }));
  return events;
}
const storedWith = (events: DocumentStoredEvent[], words: string[]) => pollUntil(
  () => events.some((e) => words.every((word) => jsonToText(e.json).includes(word))), `a store holds ${words.join(', ')}`, 10_000);

/** Runs the queued publications and deliveries, as the worker would. */
async function drain(): Promise<void> {
  for (let round = 0; round < 5; round++) {
    const { rows } = await fx.client.query(`SELECT id, name, data FROM job_queue WHERE org_id = $1 AND status = 'pending'
      AND name IN ('native-mention-publish', 'native-mention-deliver') ORDER BY created_at, id`, [fx.orgId]);
    if (rows.length === 0) return;
    for (const job of rows) {
      await fx.client.query(`UPDATE job_queue SET status = 'completed', completed_at = now() WHERE id = $1`, [job.id]);
      if (job.name === 'native-mention-publish') await handleNativeMentionPublication(job.data);
      else await deliverNativeMention(job.data.orgId, job.data.deliveryId);
    }
  }
}

async function titles(userId: string, documentId: string): Promise<string[]> {
  const { rows } = await fx.client.query(`SELECT title FROM notifications WHERE org_id = $1 AND user_id = $2
    AND type = 'document_mention' AND metadata->>'document_id' = $3 ORDER BY created_at`, [fx.orgId, userId, documentId]);
  return rows.map((row) => row.title);
}

const newDocument = (title: string) => fx.insertDocument({ driveId: fx.workspaceDriveId, title, json: doc(p('a', 'Alpha'), p('b', 'Bravo')) });

test('two people editing at once: each tag is announced by the person who put it in', { skip }, async (t) => {
  const documentId = await newDocument('Shared plan');
  const events = quickStores(t, documentId);
  const a = await open(t, documentId, alice);
  const b = await open(t, documentId, bob);
  // Alice tags Cara and Bob. Bob types much more in the same save window, so he has the most updates.
  addTag(a.ydoc, 'a', cara);
  addTag(a.ydoc, 'a', bob);
  for (const word of [' one', ' two', ' three', ' four', ' five']) type(b.ydoc, 'b', word);
  await storedWith(events, ['five', cara, bob]);
  assert.equal(events.find((e) => jsonToText(e.json).includes(cara))!.editorIds[0], bob, 'Bob typed most');
  await drain();
  assert.deepEqual(await titles(cara, documentId), ['Alice Arden mentioned you in Shared plan']);
  assert.deepEqual(await titles(bob, documentId), ['Alice Arden mentioned you in Shared plan'], 'the person who typed most is told of a tag of them');
});

test('a tag someone else moves to a new line is still its first author\'s', { skip }, async (t) => {
  const documentId = await newDocument('Moved line');
  const events = quickStores(t, documentId);
  const a = await open(t, documentId, alice);
  const b = await open(t, documentId, bob);
  addTag(a.ydoc, 'a', cara);
  await pollUntil(() => block(b.ydoc, 'a').length === 2, 'Bob sees the tag');
  // Bob presses Enter before the tag: the editor takes it out of the line and puts it in a new one, in one change.
  b.ydoc.transact(() => {
    block(b.ydoc, 'a').delete(1, 1);
    const line = new Y.XmlElement('paragraph');
    line.insert(0, [new Y.XmlText('Moved '), tagElement(cara)]);
    b.ydoc.getXmlFragment('default').push([line]);
  });
  await storedWith(events, ['Moved', cara]);
  await drain();
  assert.deepEqual(await titles(cara, documentId), ['Alice Arden mentioned you in Moved line']);
});

test('a tag one person takes out and another puts in is the second person\'s', { skip }, async (t) => {
  const documentId = await newDocument('Second thoughts');
  const events = quickStores(t, documentId);
  const a = await open(t, documentId, alice);
  const b = await open(t, documentId, bob);
  addTag(a.ydoc, 'a', cara);
  a.ydoc.transact(() => block(a.ydoc, 'a').delete(1, 1));
  await pollUntil(() => !a.provider.hasUnsyncedChanges, 'the server has both changes');
  addTag(b.ydoc, 'b', cara);
  type(b.ydoc, 'b', ' by Bob');
  await storedWith(events, ['by Bob', cara]);
  await drain();
  assert.deepEqual(await titles(cara, documentId), ['Bob Birch mentioned you in Second thoughts']);
});

test('a tag typed live just before another person\'s write stays its typist\'s', { skip }, async (t) => {
  const documentId = await newDocument('Write after typing');
  await open(t, documentId, alice);
  collabTestSeams.afterWriteFlush = ({ edit }) => {
    collabTestSeams.afterWriteFlush = null;
    edit(alice, (d) => { const line = block(d, 'a'); line.insert(line.length, [tagElement(cara)]); });
  };
  t.after(() => { collabTestSeams.afterWriteFlush = null; });
  await writeDocument({
    orgId: fx.orgId, documentId, actor: { kind: 'user', userId: bob }, reason: 'import',
    mutate: (d) => { const line = block(d, 'b'); line.insert(line.length, [tagElement(alice)]); },
  });
  await drain();
  assert.deepEqual(await titles(cara, documentId), ['Alice Arden mentioned you in Write after typing']);
  assert.deepEqual(await titles(alice, documentId), ['Bob Birch mentioned you in Write after typing']);
});

// ---------------------------------------------------------------------------
// Stored events made by hand

let revision = 1_000;
/** Writes `json` and runs the stored listener for it, as a store by `editorIds` does. */
async function store(documentId: string, json: JSONContent, editorIds: string[], previous?: JSONContent): Promise<void> {
  const { rows: [row] } = await fx.client.query('SELECT content_json FROM documents WHERE id = $1', [documentId]);
  revision += 1;
  await fx.client.query('UPDATE documents SET content_json = $2::jsonb, content_text = $3, revision = $4 WHERE id = $1',
    [documentId, JSON.stringify(json), jsonToText(json), revision]);
  await scanStoredDocumentMentions({ orgId: fx.orgId, documentId, editorIds, agentUserIds: [], actionIds: [], askerIds: [],
    previousJson: previous ?? row.content_json, json, sizeBytes: 0, at: new Date(), revision });
}
const tagged = (text: string, personId: string): JSONContent => ({ type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'a' },
  content: [{ type: 'text', text }, { type: 'nativeMention', attrs: { kind: 'person', id: personId } }] }] });

test('a tag that could be either editor\'s names neither', { skip }, async () => {
  const documentId = await newDocument('Either of us');
  await store(documentId, tagged('For ', cara), [bob, alice]);
  await drain();
  assert.deepEqual(await titles(cara, documentId), ['You were mentioned in Either of us']);
});

test('someone told only once they can open the document is told by the person who tagged them', { skip }, async () => {
  const drive = await fx.insertDrive({ kind: 'personal', ownerUserId: alice, name: 'Alice' });
  const documentId = await fx.insertDocument({ driveId: drive, title: 'Private draft' });
  await fx.share(documentId, { user: bob }, 'edit');
  await store(documentId, tagged('For ', cara), [alice]);
  await drain();
  assert.deepEqual(await titles(cara, documentId), []);
  await fx.share(documentId, { user: cara }, 'view');
  await store(documentId, tagged('For you, ', cara), [bob]);
  await drain();
  assert.deepEqual(await titles(cara, documentId), ['Alice Arden mentioned you in Private draft']);
});

test('someone who tags themselves is told nothing when the next person saves', { skip }, async () => {
  const documentId = await newDocument('My own tag');
  await store(documentId, tagged('Owner ', alice), [alice]);
  await drain();
  await store(documentId, tagged('Owner: ', alice), [bob]);
  await drain();
  assert.deepEqual(await titles(alice, documentId), []);
});

test('a document with more than 100 references still tells the person tagged in it', { skip }, async () => {
  const documentId = await newDocument('Long index');
  const json: JSONContent = { type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'a' }, content: [
    ...Array.from({ length: 101 }, (_, i) => ({ type: 'nativeMention', attrs: { kind: 'task', id: `task-${i}` } })),
    { type: 'nativeMention', attrs: { kind: 'person', id: cara } },
  ] }] };
  await store(documentId, json, [alice]);
  await drain();
  assert.deepEqual(await titles(cara, documentId), ['Alice Arden mentioned you in Long index']);
});
