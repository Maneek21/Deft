/**
 * Text typed into a block that somebody else replaces (collab/replaced-blocks.ts),
 * through the live editing server and real providers: with a page offline on
 * either side, after a restart, at the end of the document, with the credit for the text and for the
 * people tagged in it, near the size limit, when memory is short, and when moving the text fails.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/collab-replaced-blocks-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ensureBlockIds, jsonToText, jsonToYDoc, yDocToJson } from '@deft/doc-schema';
import * as Y from 'yjs';
import { COLLAB_LIMITS, setCollabLimitsForTest } from '../src/collab/limits.js';
import { onDocumentStored, type DocumentStoredEvent } from '../src/collab/persistence.js';
import { collabStateForTest, collabTestSeams } from '../src/collab/server.js';
import { closeDb } from '../src/lib/db.js';
import { connectCollab, pollUntil, startCollabTestServer, tokenFor, type CollabTestClient, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
type JSONContent = Parameters<typeof jsonToText>[0];
let fx: DrivesFixture;
let srv: CollabTestServer;
let ana = '', ben = '', cara = '';

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('replaced-blocks');
  srv = await startCollabTestServer(fx);
  ana = fx.people.member;
  ben = fx.people.member2;
  cara = fx.people.admin;
});

after(async () => {
  collabTestSeams.derivedEveryMs = 60_000;
  collabTestSeams.beforeKeepText = null;
  if (skip) return;
  await srv?.close();
  await fx?.teardown();
  await closeDb();
});

const p = (id: string, text: string): JSONContent => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
function canonical(...content: JSONContent[]): JSONContent {
  const d = jsonToYDoc({ type: 'doc', content });
  try { return ensureBlockIds(yDocToJson(d)); } finally { d.destroy(); }
}
const newDocument = (title: string, ...content: JSONContent[]) => fx.insertDocument({ driveId: fx.workspaceDriveId, title, json: canonical(...content) });

async function open(t: { after(fn: () => void): void }, documentId: string, userId: string): Promise<CollabTestClient> {
  const client = connectCollab({ url: srv.url, documentId, token: await tokenFor(userId, fx.orgId), asPage: true });
  t.after(() => client.destroy());
  await client.waitSynced();
  return client;
}

/** The blocks of a page's document: kind, id and text. */
const blocks = (client: { ydoc: Y.Doc }) => (yDocToJson(client.ydoc).content ?? []).map((one) => `${one.type}#${one.attrs?.id} ${jsonToText({ type: 'doc', content: [one] })}`);
const settled = (clients: CollabTestClient[], expected: string[]) => pollUntil(
  () => clients.every((client) => JSON.stringify(blocks(client)) === JSON.stringify(expected)), `everybody has ${expected.join(' | ')}`, 8_000)
  .catch((error: unknown) => { assert.deepEqual(clients.map(blocks), clients.map(() => expected)); throw error; });

const block = (d: Y.Doc, id: string) => d.getXmlFragment('default').toArray().find((one): one is Y.XmlElement => one instanceof Y.XmlElement && one.getAttribute('id') === id)!;
const type = (client: CollabTestClient, id: string, at: number, text: string) => { for (const [i, letter] of [...text].entries()) (block(client.ydoc, id).get(0) as Y.XmlText).insert(at + i, letter); };
/** Changes a block's kind as the editor does: a new element with the same id and content in its place. */
function changeKind(client: CollabTestClient, id: string, name: string): void {
  client.ydoc.transact(() => {
    const fragment = client.ydoc.getXmlFragment('default');
    const old = block(client.ydoc, id);
    const at = fragment.toArray().indexOf(old);
    const made = new Y.XmlElement(name);
    made.setAttribute('id', id);
    const content = old.toArray().map((child) => (child as Y.XmlText).clone());
    fragment.delete(at, 1);
    made.insert(0, content);
    fragment.insert(at, [made]);
  });
}

/** Offline until `back`. `lost`: what the page sent meanwhile went into a dead connection, so it has to be found by comparing. */
async function away(client: CollabTestClient): Promise<{ back(lost: boolean): Promise<void> }> {
  const opened = client.opens;
  client.offline();
  await pollUntil(() => !client.provider.isAuthenticated, 'offline');
  return {
    async back(lost) {
      if (lost) (client.socket as unknown as { messageQueue: unknown[] }).messageQueue = [];
      client.online();
      await pollUntil(() => client.opens > opened && client.provider.isSynced && !client.provider.hasUnsyncedChanges, 'back in sync', 8_000);
    },
  };
}

for (const lost of [false, true]) {
  const how = lost ? 'found by comparing' : 'sent from the queue';
  test(`a sentence typed offline in a block that became a heading is in the heading (${how})`, { skip }, async (t) => {
    const documentId = await newDocument('Offline typist', p('a', 'Alpha'), p('b', 'Bravo'));
    const [a, b] = [await open(t, documentId, ana), await open(t, documentId, ben)];
    const offline = await away(b);
    type(b, 'a', 5, ' typed offline');
    changeKind(a, 'a', 'heading');
    await pollUntil(() => collabStateForTest().encodedBytes(documentId) !== null && blocks(a)[0]!.startsWith('heading'), 'changed');
    await offline.back(lost);
    await settled([a, b], ['heading#a Alpha typed offline', 'paragraph#b Bravo']);
  });

  test(`a heading made offline has what others typed meanwhile (${how})`, { skip }, async (t) => {
    const documentId = await newDocument('Offline change', p('a', 'Alpha'), p('b', 'Bravo'));
    const [a, b] = [await open(t, documentId, ana), await open(t, documentId, ben)];
    const offline = await away(a);
    changeKind(a, 'a', 'heading');
    type(b, 'a', 5, ' typed online');
    await offline.back(lost);
    await settled([a, b], ['heading#a Alpha typed online', 'paragraph#b Bravo']);
  });

  test(`two people changing one block's kind leave both, and moved text once (${how})`, { skip }, async (t) => {
    const documentId = await newDocument('Both change', p('a', 'Alpha'), p('b', 'Bravo'));
    const [a, b] = [await open(t, documentId, ana), await open(t, documentId, ben)];
    const offline = await away(b);
    type(b, 'a', 0, 'Ben ');
    changeKind(b, 'a', 'codeBlock');
    type(a, 'a', 5, ' Ana');
    changeKind(a, 'a', 'heading');
    await pollUntil(() => !a.provider.hasUnsyncedChanges, 'sent');
    await offline.back(lost);
    // Which one comes first is up to their Yjs clients.
    await pollUntil(() => blocks(a).length === 3 && blocks(b).length === 3, 'both blocks');
    assert.deepEqual([...blocks(a)].sort(), ['codeBlock#a Ben Alpha', 'heading#a Alpha Ana', 'paragraph#b Bravo']);
    assert.deepEqual(blocks(b), blocks(a));
  });
}

test('text typed in the last block, whose element became the paragraph behind a heading, is there', { skip }, async (t) => {
  for (const when of ['before', 'after', 'offline']) {
    const documentId = await newDocument('Last block', p('a', 'Alpha'), p('b', 'test'));
    const [a, b] = [await open(t, documentId, ana), await open(t, documentId, ben)];
    const offline = when === 'before' ? await away(a) : await away(b);
    type(b, 'b', when === 'before' ? 0 : 4, 't');
    a.ydoc.transact(() => {
      const old = block(a.ydoc, 'b');
      const made = new Y.XmlElement('heading');
      made.setAttribute('id', 'b');
      made.insert(0, [new Y.XmlText('test')]);
      old.setAttribute('id', 'c');
      (old.get(0) as Y.XmlText).delete(0, 4);
      a.ydoc.getXmlFragment('default').insert(1, [made]);
    });
    await pollUntil(() => when === 'before' || !a.provider.hasUnsyncedChanges, 'sent');
    await offline.back(when === 'offline');
    await settled([a, b], ['paragraph#a Alpha', 'heading#b test', 'paragraph#c t']);
  }
});

test('after a restart the server moves nothing that was replaced before, and everybody has the same', { skip }, async (t) => {
  const documentId = await newDocument('Restart', p('a', 'Alpha one'), p('b', 'Bravo'));
  const [a, b] = [await open(t, documentId, ana), await open(t, documentId, ben)];
  const offline = await away(b);
  type(b, 'a', 5, ' typed offline');
  type(b, 'b', 5, '!');
  changeKind(a, 'a', 'heading');
  await pollUntil(() => !a.provider.hasUnsyncedChanges, 'sent');
  a.destroy();
  await srv.collab.destroy();
  srv.renew();
  await offline.back(true);
  const again = await open(t, documentId, ana);
  await settled([again, b], ['heading#a Alpha one', 'paragraph#b Bravo!']);
  // What is replaced from then on keeps its text.
  type(b, 'a', 0, 'The ');
  changeKind(again, 'a', 'paragraph');
  await settled([again, b], ['paragraph#a The Alpha one', 'paragraph#b Bravo!']);
});

test('words sent under the Yjs client id of somebody else are credited to who sent them', { skip }, async (t) => {
  const documentId = await newDocument('Client ids', p('a', 'Alpha'), p('b', 'Bravo'));
  collabTestSeams.derivedEveryMs = 300;
  t.after(() => { collabTestSeams.derivedEveryMs = 60_000; });
  const events: DocumentStoredEvent[] = [];
  t.after(onDocumentStored(async (e) => { if (e.documentId === documentId) events.push(e); }));
  const [a, b, c] = [await open(t, documentId, ana), await open(t, documentId, ben), await open(t, documentId, cara)];
  const offline = await away(a);
  changeKind(a, 'a', 'heading');
  type(b, 'b', 5, '!');
  await settled([b, c], ['paragraph#a Alpha', 'paragraph#b Bravo!']);
  c.ydoc.clientID = b.ydoc.clientID;
  type(c, 'a', 5, ' cara');
  await pollUntil(() => !c.provider.hasUnsyncedChanges, 'sent');
  await offline.back(true);
  await settled([a, b], ['heading#a Alpha cara', 'paragraph#b Bravo!']);
  await pollUntil(() => events.some((e) => e.json.content?.[0]?.type === 'heading'), 'stored', 10_000);
  assert.equal(events.find((e) => e.json.content?.[0]?.type === 'heading')!.blockCredits?.a?.last.userId, cara);
});

test('the text and the people tagged in it stay credited to whoever typed them', { skip }, async (t) => {
  const documentId = await newDocument('Credits', p('a', 'Alpha'), p('b', 'Bravo'), p('c', 'Charlie'));
  collabTestSeams.derivedEveryMs = 300;
  t.after(() => { collabTestSeams.derivedEveryMs = 60_000; });
  const events: DocumentStoredEvent[] = [];
  t.after(onDocumentStored(async (e) => { if (e.documentId === documentId) events.push(e); }));
  const [a, b] = [await open(t, documentId, ana), await open(t, documentId, ben)];
  const offline = await away(a);
  changeKind(a, 'a', 'heading');
  changeKind(a, 'b', 'heading');
  b.ydoc.transact(() => {
    const tag = new Y.XmlElement('nativeMention');
    tag.setAttribute('kind', 'person');
    tag.setAttribute('id', cara);
    block(b.ydoc, 'a').insert(1, [tag, new Y.XmlText(' please')]);
  });
  await pollUntil(() => !b.provider.hasUnsyncedChanges, 'sent');
  await offline.back(true);
  await pollUntil(() => blocks(a)[0] === `heading#a Alpha[[deft:person:${cara}]] please` && blocks(b)[0] === blocks(a)[0], 'the tag moved along');
  await pollUntil(() => events.some((e) => e.json.content?.[0]?.type === 'heading'), 'stored', 10_000);
  const event = events.find((e) => e.json.content?.[0]?.type === 'heading')!;
  assert.equal(event.mentionCredits?.[cara]?.userId, ben);
  assert.equal(event.blockCredits?.a?.last.userId, ben);
  assert.equal(event.blockCredits?.b?.last.userId, ana);
  assert.equal(event.blockCredits?.c, undefined);
});

test('when moving the text fails, the change itself is applied and the connection stays', { skip }, async (t) => {
  const documentId = await newDocument('Failure', p('a', 'Alpha'), p('b', 'Bravo'));
  const [a, b] = [await open(t, documentId, ana), await open(t, documentId, ben)];
  const logged = t.mock.method(console, 'error', () => {});
  collabTestSeams.beforeKeepText = () => { throw new Error('broken'); };
  t.after(() => { collabTestSeams.beforeKeepText = null; });
  changeKind(a, 'a', 'heading');
  type(b, 'b', 5, '!');
  await settled([a, b], ['heading#a Alpha', 'paragraph#b Bravo!']);
  assert.deepEqual([a.closes, b.closes], [[], []]);
  assert.ok(logged.mock.calls.every((call) => !JSON.stringify(call.arguments).includes('Alpha')), 'no text in the log');
});

test('with DEFT_KEEP_REPLACED_TEXT=false a document changes as it did before', { skip }, async (t) => {
  process.env.DEFT_KEEP_REPLACED_TEXT = 'false';
  t.after(() => { delete process.env.DEFT_KEEP_REPLACED_TEXT; });
  const documentId = await newDocument('Turned off', p('a', 'Alpha'), p('b', 'Bravo'));
  const [a, b] = [await open(t, documentId, ana), await open(t, documentId, ben)];
  const offline = await away(b);
  type(b, 'a', 5, ' typed offline');
  changeKind(a, 'a', 'heading');
  await pollUntil(() => !a.provider.hasUnsyncedChanges, 'sent');
  await offline.back(true);
  await settled([a, b], ['heading#a Alpha', 'paragraph#b Bravo']);
});

test('moved text counts in the size, and stays out when the document has no room for it', { skip }, async (t) => {
  const documentId = await newDocument('Limits', p('a', 'Alpha'), p('b', 'Bravo '.repeat(400)));
  const [a, b] = [await open(t, documentId, ana), await open(t, documentId, ben)];
  const size = () => collabStateForTest().encodedBytes(documentId)!;
  const bounded = () => assert.ok(collabStateForTest().approxBytes(documentId)! >= size(), 'the estimate covers the document');
  let offline = await away(b);
  type(b, 'a', 5, ` ${'x'.repeat(200)}`);
  changeKind(a, 'a', 'heading');
  await pollUntil(() => !a.provider.hasUnsyncedChanges, 'sent');
  await offline.back(true);
  await pollUntil(() => blocks(a)[0]!.endsWith('x'.repeat(200)), 'moved');
  bounded();
  // Now with room for the change, but not for its text a second time.
  offline = await away(b);
  (block(b.ydoc, 'a').get(0) as Y.XmlText).insert(0, 'y'.repeat(600));
  changeKind(a, 'a', 'paragraph');
  await pollUntil(() => !a.provider.hasUnsyncedChanges, 'sent');
  t.after(setCollabLimitsForTest({ docMaxBytes: size() + 400 }));
  await offline.back(true);
  assert.ok(size() <= COLLAB_LIMITS.docMaxBytes);
  assert.deepEqual([a.closes, b.closes.filter((one) => one.code === 4413)], [[], []]);
  assert.equal(blocks(a)[0], `paragraph#a Alpha ${'x'.repeat(200)}`);
  bounded();
});

test('when memory is short, what is kept of replaced blocks goes first and nobody is refused', { skip }, async (t) => {
  const long = 'Alpha '.repeat(20_000).trim();
  const documentId = await newDocument('Memory', p('a', long), p('b', 'Bravo'), p('c', 'Charlie'));
  const [a, b] = [await open(t, documentId, ana), await open(t, documentId, ben)];
  const held = () => collabStateForTest().reservedBytes;
  const offline = await away(b);
  type(b, 'c', 7, '!');
  changeKind(a, 'a', 'heading');
  await pollUntil(() => !a.provider.hasUnsyncedChanges, 'sent');
  await offline.back(true);
  // Going offline is a close too, of b's own making; from here on a close is the server's refusal.
  const own = b.closes.length;
  // The first change has the document measured, which gives back what the frames before it were charged too much.
  const restore = setCollabLimitsForTest({ memoryBudgetBytes: held() });
  t.after(restore);
  type(b, 'b', 5, '!');
  await settled([a, b], [`heading#a ${long}`, 'paragraph#b Bravo!', 'paragraph#c Charlie!']);
  // The next one needs more than that gives, and less than the copy of the long block takes.
  const before = held();
  setCollabLimitsForTest({ memoryBudgetBytes: before + 1_000 });
  const more = 'x'.repeat(2_000);
  (block(b.ydoc, 'b').get(0) as Y.XmlText).insert(6, more);
  await settled([a, b], [`heading#a ${long}`, `paragraph#b Bravo!${more}`, 'paragraph#c Charlie!']);
  assert.ok(held() < before - long.length, `${before} before, ${held()} after`);
  assert.deepEqual([a.closes, b.closes.slice(own)], [[], []]);
  // What is replaced from then on keeps its text again.
  restore();
  const again = await away(b);
  type(b, 'c', 8, ' typed offline');
  changeKind(a, 'c', 'heading');
  await pollUntil(() => !a.provider.hasUnsyncedChanges, 'sent');
  await again.back(true);
  await settled([a, b], [`heading#a ${long}`, `paragraph#b Bravo!${more}`, 'heading#c Charlie! typed offline']);
});

test('somebody who can only read changes nothing by replacing a block', { skip }, async (t) => {
  const viewer = fx.people.guest;
  const documentId = await newDocument('Reader', p('a', 'Alpha'), p('b', 'Bravo'));
  await fx.share(documentId, { user: viewer }, 'view');
  const [a, v] = [await open(t, documentId, ana), await open(t, documentId, viewer)];
  assert.equal(v.readOnly, true);
  changeKind(v, 'a', 'heading');
  type(a, 'a', 5, '!');
  await settled([a], ['paragraph#a Alpha!', 'paragraph#b Bravo']);
  await new Promise((resolve) => { setTimeout(resolve, 200); });
  assert.deepEqual(blocks(a), ['paragraph#a Alpha!', 'paragraph#b Bravo']);
});
