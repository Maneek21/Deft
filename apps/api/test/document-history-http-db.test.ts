/**
 * The changes view, who wrote what and history retention (plan Task S5):
 * GET /:id/compare (each change credited to the version that made it, an
 * agents-only filter), GET /:id/authors (recorded per block from each live
 * transaction, or from a write's actor), POST /:id/versions/:vid/remove-content
 * (full access, audited), the history list's size-limit flag, and the daily
 * retention pass (thinHistory). Version rows for compare and retention are
 * written straight into the table, so setup doesn't depend on the code under
 * test; retention runs are scoped to this fixture's workspace.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-history-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import * as Y from 'yjs';
import { EMPTY_DOCUMENT, ensureBlockIds, jsonToText, jsonToYDoc, yDocToJson } from '@deft/doc-schema';
import { setCollabLimitsForTest } from '../src/collab/limits.js';
import { liveBlockCredits, type TrackedBlockCredits } from '../src/collab/block-credits.js';
import { onDocumentStored, type DocumentStoredEvent } from '../src/collab/persistence.js';
import { collabTestSeams } from '../src/collab/server.js';
import { closeDb } from '../src/lib/db.js';
import { startDocumentAuthorship, withLiveCredits } from '../src/lib/document-authors.js';
import { diffJson, setComparePageHookForTest } from '../src/lib/document-diff.js';
import { writeDocument } from '../src/lib/document-writer.js';
import { documentRoutes } from '../src/routes/documents.js';
import { HISTORY_MAX_BYTES, thinHistory } from '../src/workers/handlers/document-history-retention.js';
import { connectCollab, pollUntil, startCollabTestServer, tokenFor, type CollabTestClient, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

type JSONContent = Parameters<typeof jsonToText>[0];

let fx: DrivesFixture | undefined;
let srv: CollabTestServer | undefined;
let stopAuthorship: (() => void) | undefined;
let restoreLimits: (() => void) | undefined;

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('history', { routes: [{ path: '/api/documents', app: documentRoutes }] });
  restoreLimits = setCollabLimitsForTest({ unloadAfterMs: 200 });
  srv = await startCollabTestServer(fx);
  stopAuthorship = startDocumentAuthorship();
});

after(async () => {
  stopAuthorship?.();
  restoreLimits?.();
  await srv?.close();
  if (fx) {
    await fx.client.query('DELETE FROM job_queue WHERE org_id = $1', [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

const MB = 1024 * 1024;

/** `json` in canonical form with block ids, as a stored document or version holds it. */
function canonical(json: JSONContent): JSONContent {
  const d = jsonToYDoc(json);
  try {
    return ensureBlockIds(yDocToJson(d));
  } finally {
    d.destroy();
  }
}

const p = (id: string, text: string): JSONContent => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
/** A document of `content`, canonical (the ids given are kept). */
const doc = (...content: JSONContent[]): JSONContent => canonical({ type: 'doc', content });

/** The top-level block ids of `json`, in order. */
const blockIds = (json: JSONContent): string[] => (json.content ?? []).map((block) => block.attrs?.id as string);

type Kind = 'auto' | 'named' | 'agent' | 'restore' | 'import' | 'moved';

/** A version row written straight into the table. `sizeBytes` defaults to the JSON's size. */
async function insertVersion(documentId: string, v: {
  kind: Kind; at: string; json?: JSONContent; createdBy?: string | null; agentUserId?: string | null; sizeBytes?: number; editDetails?: unknown; name?: string;
}): Promise<string> {
  const id = randomUUID();
  const text = JSON.stringify(v.json ?? doc(p('x', v.at)));
  const result = await fx!.client.query(`INSERT INTO document_versions
      (id, org_id, document_id, kind, name, title, content_json, size_bytes, created_by, agent_user_id, edit_details, created_at)
    SELECT $1, org_id, id, $3, $4, title, $5::jsonb, $6::int, $7, $8, $9::jsonb, $10::timestamp FROM documents WHERE id = $2`,
  [id, documentId, v.kind, v.name ?? null, text, v.sizeBytes ?? Buffer.byteLength(text), v.createdBy ?? null, v.agentUserId ?? null,
    v.editDetails === undefined ? null : JSON.stringify(v.editDetails), v.at]);
  if (result.rowCount !== 1) throw new Error('no document');
  return id;
}

type VersionRow = { id: string; kind: Kind; at: string };

async function versionRows(documentId: string): Promise<VersionRow[]> {
  const { rows } = await fx!.client.query(`SELECT id, kind, to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
    FROM document_versions WHERE document_id = $1 ORDER BY created_at, id`, [documentId]);
  return rows as VersionRow[];
}

async function call(userId: string, method: string, path: string, body?: unknown) {
  const res = await fx!.request(userId, method, path, body);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

const comparePath = (documentId: string, from: string, to: string, agentsOnly = false) =>
  `/api/documents/${documentId}/compare?from=${from}&to=${to}${agentsOnly ? '&agents_only=1' : ''}`;

type Change = { block_id: string; change: string; before_text?: string; after_text?: string; credited: Array<Record<string, unknown>> };
const byBlock = (changes: Change[]) => new Map(changes.map((c) => [c.block_id, c]));

/** Records the document's stored events; registered after the authorship listener, so an event here has been through it. */
function storedEvents(t: { after(fn: () => void): void }, documentId: string): DocumentStoredEvent[] {
  const events: DocumentStoredEvent[] = [];
  t.after(onDocumentStored(async (e) => { if (e.documentId === documentId) events.push(e); }));
  return events;
}

/** Connects, tracked for cleanup, and waits until synced. */
async function open(t: { after(fn: () => void): void }, documentId: string, userId: string): Promise<CollabTestClient> {
  const client = connectCollab({ url: srv!.url, documentId, token: await tokenFor(userId, fx!.orgId) });
  t.after(() => client.destroy());
  await client.waitSynced();
  return client;
}

/** The top-level element with block id `id` in `d`. */
function blockElement(d: Y.Doc, id: string): Y.XmlElement {
  const found = d.getXmlFragment('default').toArray().find((node) => node instanceof Y.XmlElement && node.getAttribute('id') === id);
  if (!(found instanceof Y.XmlElement)) throw new Error('no such block');
  return found;
}

/** Appends `text` to the first text run of block `id`. */
function appendToBlock(d: Y.Doc, id: string, text: string): void {
  const run = blockElement(d, id).get(0) as Y.XmlText;
  run.insert(run.length, text);
}

function appendParagraph(d: Y.Doc, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  d.getXmlFragment('default').push([paragraph]);
}

type AuthorEntry = { created_by: { user_id: string | null; agent_user_id: string | null } | null; last_by: { user_id: string | null; agent_user_id: string | null }; last_at: string };

async function authors(documentId: string, userId = fx!.people.member): Promise<Record<string, AuthorEntry>> {
  const res = await call(userId, 'GET', `/api/documents/${documentId}/authors`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.authors as Record<string, AuthorEntry>;
}

async function currentJson(documentId: string): Promise<JSONContent> {
  const { rows: [row] } = await fx!.client.query('SELECT content_json FROM documents WHERE id = $1', [documentId]);
  return (row as { content_json: JSONContent }).content_json;
}

// ---------------------------------------------------------------------------
// The changes view

/** A document whose history has a person's change, an agent's addition and another person's removal. */
async function historyFixture(title: string) {
  const { people } = fx!;
  const v0 = doc(p('a', 'Alpha'), p('b', 'Bravo'));
  const v1 = doc(p('a', 'Alpha one'), p('b', 'Bravo'));
  const v2 = doc(p('a', 'Alpha one'), p('b', 'Bravo'), p('c', 'Charlie'));
  const v3 = doc(p('a', 'Alpha one'), p('c', 'Charlie'));
  const v4 = doc(p('a', 'Alpha one'), p('c', 'Charlie edited'));
  const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title, json: v4 });
  const ids = {
    monday: await insertVersion(documentId, { kind: 'named', name: 'Monday', at: '2026-11-23T09:00:00', json: v0, createdBy: people.member }),
    personChange: await insertVersion(documentId, { kind: 'auto', at: '2026-11-24T09:00:00', json: v1, createdBy: people.member }),
    agentAdd: await insertVersion(documentId, {
      kind: 'agent', at: '2026-11-25T09:00:00', json: v2, createdBy: people.member2, agentUserId: people.agentUser,
      editDetails: { agent_user_id: people.agentUser, asker_user_id: people.member2, summary: 'Add Charlie' },
    }),
    removal: await insertVersion(documentId, { kind: 'auto', at: '2026-11-26T09:00:00', json: v3, createdBy: people.member2 }),
    personEdit: await insertVersion(documentId, { kind: 'auto', at: '2026-11-27T09:00:00', json: v4, createdBy: people.member }),
  };
  return { documentId, ids };
}

test('compare credits each change to the person or agent whose version made it', { skip: !url && SKIP }, async () => {
  const { people } = fx!;
  const { documentId, ids } = await historyFixture('Compare');

  const res = await call(people.member, 'GET', comparePath(documentId, ids.monday, ids.removal));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const changes = byBlock(res.body.changes);
  assert.deepEqual([...changes.keys()].sort(), ['a', 'b', 'c']);
  assert.equal(changes.get('a')!.change, 'changed');
  assert.equal(changes.get('a')!.before_text, 'Alpha');
  assert.equal(changes.get('a')!.after_text, 'Alpha one');
  assert.deepEqual(changes.get('a')!.credited, [{ user_id: people.member, agent_user_id: null, version_id: ids.personChange, kind: 'auto' }]);
  assert.equal(changes.get('c')!.change, 'added');
  assert.deepEqual(changes.get('c')!.credited, [{ user_id: people.member2, agent_user_id: people.agentUser, version_id: ids.agentAdd, kind: 'agent' }],
    'an agent change is credited to the agent and the person who asked');
  assert.equal(changes.get('b')!.change, 'removed');
  assert.equal(changes.get('b')!.before_text, 'Bravo');
  assert.deepEqual(changes.get('b')!.credited, [{ user_id: people.member2, agent_user_id: null, version_id: ids.removal, kind: 'auto' }]);

  // Two versions given newest first compare the same way.
  const reversed = await call(people.member, 'GET', comparePath(documentId, ids.removal, ids.monday));
  assert.equal(reversed.status, 200);
  assert.deepEqual(reversed.body.changes, res.body.changes);

  // Up to the current content: the later edit to c is credited too, in order.
  const current = await call(people.member, 'GET', comparePath(documentId, ids.monday, 'current'));
  assert.equal(current.status, 200, JSON.stringify(current.body));
  const c = byBlock(current.body.changes).get('c')!;
  assert.equal(c.after_text, 'Charlie edited');
  assert.deepEqual(c.credited.map((credit) => credit.version_id), [ids.agentAdd, ids.personEdit]);

  // Input is checked; a version of another document is not found.
  for (const query of ['', `?from=${ids.monday}`, `?from=${ids.monday}&to=${ids.removal}&agents_only=yes`]) {
    const refused = await call(people.member, 'GET', `/api/documents/${documentId}/compare${query}`);
    assert.equal(refused.status, 400, query);
    assert.equal(refused.body.code, 'VALIDATION_ERROR');
  }
  const other = await historyFixture('Other');
  const foreign = await call(people.member, 'GET', comparePath(documentId, other.ids.monday, ids.removal));
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.code, 'VERSION_NOT_FOUND');
});

test('over several pages of versions, each change is credited as comparing every version with the one before it says', { skip: !url && SKIP }, async () => {
  const { member } = fx!.people;
  const say = (n: number, text: string) => p(`b${n}`, text);
  // Blocks that stay, one that changes back and forth, one that moves, one removed and put back, and two written alike.
  const versions = Array.from({ length: 24 }, (_, v) => {
    const blocks = [say(1, 'Stays'), say(2, v % 3 === 1 ? 'There' : 'Back'), say(3, `Edited ${Math.floor(v / 5)}`), say(4, 'Alike'), say(5, 'Alike')];
    if (v % 4 !== 2) blocks.push(say(6, 'Comes and goes'));
    if (v % 7 === 3) blocks.reverse();
    return doc(...blocks);
  });
  const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Many versions', json: versions.at(-1)! });
  const ids: string[] = [];
  for (const [v, json] of versions.entries()) {
    ids.push(await insertVersion(documentId, { kind: 'auto', at: `2026-11-${String(v + 1).padStart(2, '0')}T09:00:00`, json, createdBy: member }));
  }
  const expected = (from: number, to: number) => diffJson(versions[from]!, versions[to]!).map((change) => ({
    ...change,
    credited: ids.slice(from + 1, to + 1).filter((_, i) => diffJson(versions[from + i]!, versions[from + i + 1]!).some((step) => step.block_id === change.block_id))
      .map((version_id) => ({ user_id: member, agent_user_id: null, version_id, kind: 'auto' })),
  }));
  for (const [from, to] of [[0, 23], [2, 3], [5, 17], [0, 22]] as const) {
    const res = await call(member, 'GET', comparePath(documentId, ids[from]!, ids[to]!));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.changes, expected(from, to), `${from} to ${to}`);
  }
  const current = await call(member, 'GET', comparePath(documentId, ids[2]!, 'current'));
  assert.deepEqual(current.body.changes, expected(2, 23));
});

test('agents_only keeps only changes from agent versions ("what did agents change since Monday?")', { skip: !url && SKIP }, async () => {
  const { people } = fx!;
  const { documentId, ids } = await historyFixture('Agents only');

  const res = await call(people.member, 'GET', comparePath(documentId, ids.monday, 'current', true));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.changes.map((c: Change) => [c.block_id, c.change]), [['c', 'added']],
    'only the block an agent version changed; the people-only changes to a and b are left out');
  assert.deepEqual(res.body.changes[0].credited, [{ user_id: people.member2, agent_user_id: people.agentUser, version_id: ids.agentAdd, kind: 'agent' }],
    'credited to the agent version alone, though a person edited the block later');

  // A range with no agent version has nothing to show.
  const none = await call(people.member, 'GET', comparePath(documentId, ids.agentAdd, 'current', true));
  assert.equal(none.status, 200);
  assert.deepEqual(none.body.changes, []);
});

test('a comparison reads one snapshot: a version thinned between its pages leaves the comparison whole', { skip: !url && SKIP }, async (t) => {
  const { people } = fx!;
  // 25 versions, each adding one block: the comparison reads them 10 at a time.
  const blocks: JSONContent[] = [p('b0', 'Version 0')];
  for (let k = 1; k < 25; k += 1) blocks.push(p(`b${k}`, `Version ${k}`));
  const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Paged compare', json: doc(...blocks) });
  const ids: string[] = [];
  for (let k = 0; k < 25; k += 1) {
    ids.push(await insertVersion(documentId, {
      kind: 'auto', at: `2026-10-01T09:${String(k).padStart(2, '0')}:00`, json: doc(...blocks.slice(0, k + 1)), createdBy: people.member,
    }));
  }
  // The first page is ids[1..10], so ids[10] is the cursor for the next: thinning deletes it between the pages.
  let deleted = false;
  setComparePageHookForTest(async (page) => {
    if (page !== 0) return;
    await fx!.client.query('DELETE FROM document_versions WHERE id = $1', [ids[10]]);
    deleted = true;
  });
  t.after(() => setComparePageHookForTest(null));

  const res = await call(people.member, 'GET', comparePath(documentId, ids[0]!, ids[24]!));
  assert.ok(deleted, 'the cursor version was deleted mid-comparison');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const changes = byBlock(res.body.changes);
  assert.equal(changes.size, 24);
  for (let k = 1; k < 25; k += 1) {
    const change = changes.get(`b${k}`)!;
    assert.equal(change.change, 'added', `b${k}`);
    assert.deepEqual(change.credited.map((c) => c.version_id), [ids[k]], `b${k} is credited to its version, past the deleted cursor too`);
  }
  const { rows } = await fx!.client.query('SELECT 1 FROM document_versions WHERE id = $1', [ids[10]]);
  assert.equal(rows.length, 0, 'the deleted version is gone for later reads');
});

test('history, compare and authors need can edit; a guest gets 403', { skip: !url && SKIP }, async () => {
  const { people } = fx!;
  const drive = await fx!.insertDrive({ kind: 'private', name: 'Client work' });
  await fx!.addDriveMember(drive, { user: people.member }, 'edit');
  const documentId = await fx!.insertDocument({ driveId: drive, title: 'Client brief', json: doc(p('a', 'Current')) });
  const v1 = await insertVersion(documentId, { kind: 'named', at: '2026-11-20T09:00:00', json: doc(p('a', 'Earlier')), createdBy: people.member });
  const v2 = await insertVersion(documentId, { kind: 'auto', at: '2026-11-21T09:00:00', json: doc(p('a', 'Later')), createdBy: people.member });
  const commenter = people.member2;
  await fx!.share(documentId, { user: commenter }, 'comment');
  const viewer = await fx!.addPerson({ role: 'member' });
  await fx!.share(documentId, { user: viewer }, 'view');
  // A guest who can edit, and a guest with full access through the drive: history views are closed to guests whatever their role.
  await fx!.share(documentId, { user: people.guest }, 'edit');
  const fullGuest = await fx!.addPerson({ role: 'guest' });
  await fx!.addDriveMember(drive, { user: fullGuest }, 'full');

  const compare = comparePath(documentId, v1, v2);
  const authorsPath = `/api/documents/${documentId}/authors`;
  for (const userId of [commenter, viewer]) {
    for (const path of [`/api/documents/${documentId}/versions`, compare, authorsPath]) {
      const res = await call(userId, 'GET', path);
      assert.equal(res.status, 403, `${path.replace(documentId, ':id')} as a ${userId === viewer ? 'viewer' : 'commenter'}`);
      assert.equal(res.body.code, 'FORBIDDEN_ROLE');
    }
  }
  for (const userId of [people.guest, fullGuest]) {
    for (const path of [compare, authorsPath]) {
      const res = await call(userId, 'GET', path);
      assert.equal(res.status, 403, `${path.replace(documentId, ':id')} as a guest`);
      assert.equal(res.body.code, 'FORBIDDEN_ROLE');
      assert.equal(JSON.stringify(res.body).includes('Earlier'), false, 'no version text');
    }
  }

  // Can edit sees both.
  const shown = await call(people.member, 'GET', compare);
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  assert.equal(shown.body.changes[0].before_text, 'Earlier');
  assert.equal((await call(people.member, 'GET', authorsPath)).status, 200);

  // Someone who can't open the document can't tell it exists.
  for (const path of [compare, authorsPath]) {
    const res = await call(people.outsider, 'GET', path);
    assert.equal(res.status, 404);
    assert.equal(res.body.code, 'NOT_FOUND');
  }
});

test('the history list flags a document over its size limit to full access only', { skip: !url && SKIP }, async () => {
  const { people } = fx!;
  const over = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Heavy', json: doc(p('a', 'Heavy')) });
  await insertVersion(over, { kind: 'named', at: '2026-11-20T09:00:00', sizeBytes: 11 * MB, createdBy: people.member });
  await insertVersion(over, { kind: 'named', at: '2026-11-21T09:00:00', sizeBytes: 10 * MB, createdBy: people.member });
  const under = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Light', json: doc(p('a', 'Light')) });
  await insertVersion(under, { kind: 'named', at: '2026-11-20T09:00:00', sizeBytes: HISTORY_MAX_BYTES, createdBy: people.member });

  const full = await call(people.admin, 'GET', `/api/documents/${over}/versions`);
  assert.equal(full.status, 200, JSON.stringify(full.body));
  assert.equal(full.body.history_over_limit, true, 'a full-access member sees that history is over its size limit');
  const fullUnder = await call(people.admin, 'GET', `/api/documents/${under}/versions`);
  assert.equal(fullUnder.body.history_over_limit, false, 'exactly at the limit is not over it');

  const edit = await call(people.member, 'GET', `/api/documents/${over}/versions`);
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.equal('history_over_limit' in edit.body, false, 'an edit-role member gets no flag');
  assert.equal(edit.body.versions.length, 2);
});

// ---------------------------------------------------------------------------
// Who wrote what

test('authors records who created and last changed each block, crediting "asker via agent" for agent edits', { skip: !url && SKIP }, async () => {
  const { people } = fx!;
  const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Authors', json: doc(p('a', 'Alpha')) });
  // The agent employee edits only what it was given edit on (the writer checks it as well as the asker).
  await fx!.share(documentId, { user: people.agentUser }, 'edit');

  // A person adds a block through the one writer.
  await writeDocument({
    orgId: fx!.orgId, documentId, actor: { kind: 'user', userId: people.member }, reason: 'import', mutate: (d) => appendParagraph(d, 'Bravo'),
  });
  const [, bravo] = blockIds(await currentJson(documentId));
  assert.ok(bravo);
  let written = await authors(documentId);
  assert.deepEqual(Object.keys(written), [bravo], 'a block nobody has changed since S5 has no record yet');
  assert.deepEqual(written[bravo]!.created_by, { user_id: people.member, agent_user_id: null });
  assert.deepEqual(written[bravo]!.last_by, { user_id: people.member, agent_user_id: null });
  assert.ok(!Number.isNaN(Date.parse(written[bravo]!.last_at)));

  // An agent edits a block for the person who asked.
  await writeDocument({
    orgId: fx!.orgId, documentId, actor: { kind: 'agent', userId: people.agentUser, askerId: people.member2 }, reason: 'agent_edit',
    mutate: (d) => appendToBlock(d, 'a', ' (tidied)'),
  });
  written = await authors(documentId);
  assert.equal(written.a!.created_by, null, 'who created a block from before is not known');
  assert.deepEqual(written.a!.last_by, { user_id: people.member2, agent_user_id: people.agentUser }, 'the asker, via the agent');

  // Another person changes the first person's block: the creator stays.
  await writeDocument({
    orgId: fx!.orgId, documentId, actor: { kind: 'user', userId: people.member2 }, reason: 'import', mutate: (d) => appendToBlock(d, bravo, ' two'),
  });
  written = await authors(documentId);
  assert.deepEqual(written[bravo]!.created_by, { user_id: people.member, agent_user_id: null });
  assert.deepEqual(written[bravo]!.last_by, { user_id: people.member2, agent_user_id: null });

  // A removed block drops out of the list; ids only, never names or text.
  await writeDocument({
    orgId: fx!.orgId, documentId, actor: { kind: 'user', userId: people.member }, reason: 'import',
    mutate: (d) => { const fragment = d.getXmlFragment('default'); fragment.delete(fragment.toArray().indexOf(blockElement(d, bravo)), 1); },
  });
  written = await authors(documentId);
  assert.deepEqual(Object.keys(written), ['a']);
  const raw = JSON.stringify(written);
  assert.equal(raw.includes('Alpha') || raw.includes('member2-'), false, 'ids only');

  // Its record is kept (nothing is hard deleted), so when the block comes back (an undo, a restore) it keeps its creator.
  const { rows: kept } = await fx!.client.query(
    'SELECT created_by_user_id, last_user_id FROM document_block_authors WHERE document_id = $1 AND block_id = $2', [documentId, bravo]);
  assert.deepEqual(kept, [{ created_by_user_id: people.member, last_user_id: people.member2 }], 'the removed block keeps its row');
  await writeDocument({
    orgId: fx!.orgId, documentId, actor: { kind: 'user', userId: people.member2 }, reason: 'import',
    mutate: (d) => {
      const back = new Y.XmlElement('paragraph');
      back.setAttribute('id', bravo);
      back.insert(0, [new Y.XmlText('Bravo again')]);
      d.getXmlFragment('default').push([back]);
    },
  });
  written = await authors(documentId);
  assert.deepEqual(Object.keys(written).sort(), ['a', bravo].sort());
  assert.deepEqual(written[bravo]!.created_by, { user_id: people.member, agent_user_id: null }, 'the block that came back keeps who created it');
  assert.deepEqual(written[bravo]!.last_by, { user_id: people.member2, agent_user_id: null }, 'and is last written by whoever brought it back');
});

test('two people typing in different blocks in the same save window are each credited for their own block', { skip: !url && SKIP }, async (t) => {
  const { people } = fx!;
  const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Typing', json: doc(p('a', 'Alpha'), p('b', 'Bravo')) });
  // Derived stores as soon as the store debounce allows, so the second edit below is stored within the test's wait.
  collabTestSeams.derivedEveryMs = 300;
  t.after(() => { collabTestSeams.derivedEveryMs = 60_000; });
  const events = storedEvents(t, documentId);
  const alice = await open(t, documentId, people.member);
  const bob = await open(t, documentId, people.member2);

  // Alice makes one change to a; Bob makes three to b, so he has the most updates in the store.
  alice.ydoc.transact(() => appendToBlock(alice.ydoc, 'a', ' from Alice'));
  for (const word of [' from', ' Bob', '!']) bob.ydoc.transact(() => appendToBlock(bob.ydoc, 'b', word));
  await pollUntil(() => !alice.provider.hasUnsyncedChanges && !bob.provider.hasUnsyncedChanges, 'the server accepted both');
  await pollUntil(() => events.some((e) => jsonToText(e.json).includes('from Alice') && jsonToText(e.json).includes('from Bob!')),
    'both edits are derived in one store', 10_000);
  const both = events.find((e) => jsonToText(e.json).includes('from Alice') && jsonToText(e.json).includes('from Bob!'))!;
  assert.ok(!jsonToText(both.previousJson).includes('from Alice') && !jsonToText(both.previousJson).includes('from Bob'), 'one save window holds both edits');
  assert.equal(both.editorIds[0], people.member2, 'Bob is first by update count, so crediting the first editor would credit Alice’s block to him');

  const written = await authors(documentId);
  assert.deepEqual(written.a!.last_by, { user_id: people.member, agent_user_id: null }, 'Alice’s block is Alice’s');
  assert.deepEqual(written.b!.last_by, { user_id: people.member2, agent_user_id: null }, 'Bob’s block is Bob’s');

  // A block typed live is created by its typist.
  bob.typeText('Bob’s new line');
  await pollUntil(() => events.some((e) => jsonToText(e.json).includes('Bob’s new line')), 'the new block is stored', 10_000);
  const newBlock = blockIds(await currentJson(documentId)).find((id) => id !== 'a' && id !== 'b')!;
  const after = await authors(documentId);
  assert.deepEqual(after[newBlock]!.created_by, { user_id: people.member2, agent_user_id: null });
});

test('VID-Q2: live credits lay over the recorded authors; the live one always wins; ids only', () => {
  const at = (iso: string) => Date.parse(iso);
  const stored = {
    a: { created_by: { user_id: 'u1', agent_user_id: null }, last_by: { user_id: 'u1', agent_user_id: null }, last_at: '2026-12-06T10:00:00.000Z' },
    b: { created_by: null, last_by: { user_id: 'u2', agent_user_id: 'agent' }, last_at: '2026-12-06T12:00:00.000Z' },
  };
  assert.equal(withLiveCredits(stored, null), stored, 'a document not loaded here: the record as it is');
  const out = withLiveCredits(stored, {
    a: { last: 'u2', at: at('2026-12-06T11:00:00.000Z') },
    b: { last: 'u3', at: at('2026-12-06T11:00:00.000Z') },
    c: { last: 'u3', at: at('2026-12-06T11:30:00.000Z') },
  });
  assert.deepEqual(out.a, { created_by: { user_id: 'u1', agent_user_id: null }, last_by: { user_id: 'u2', agent_user_id: null }, last_at: '2026-12-06T11:00:00.000Z' },
    'the live writer is the last writer; the creator stays');
  assert.deepEqual(out.b, { created_by: null, last_by: { user_id: 'u3', agent_user_id: null }, last_at: '2026-12-06T11:00:00.000Z' },
    'a live credit is newer than the record even when the record says a later time (the time a store finished, after an edit made while it ran)');
  assert.deepEqual(out.c, { created_by: null, last_by: { user_id: 'u3', agent_user_id: null }, last_at: '2026-12-06T11:30:00.000Z' },
    'a block with no record yet: who created it is not known until it is stored');
  const odd = withLiveCredits({}, JSON.parse('{"__proto__":{"last":"u4","at":0}}') as Record<string, { last: string; at: number }>);
  assert.ok(Object.hasOwn(odd, '__proto__'), 'a block id such as __proto__ is an ordinary key');
  assert.equal(JSON.parse(JSON.stringify(odd)).__proto__.last_by.user_id, 'u4');
});

test('VID-Q2: credits a store has taken stay readable until recorded; the newest layer wins; a removed block drops out', () => {
  const d = new Y.Doc();
  const fragment = d.getXmlFragment('default');
  const block = (id: string) => {
    const element = new Y.XmlElement('paragraph');
    element.setAttribute('id', id);
    return element;
  };
  const [a, b, c] = [block('a'), block('b'), block('c')];
  fragment.push([a, b, c]);
  const inFlight: TrackedBlockCredits = new Map([[a, { first: 'alice', last: 'alice', at: 1 }], [b, { first: 'alice', last: 'alice', at: 1 }]]);
  const since: TrackedBlockCredits = new Map([[b, { first: 'bob', last: 'bob', at: 2 }], [c, { first: 'bob', last: 'bob', at: 2 }]]);
  // A store took Alice's credits and hasn't recorded them; Bob edited b and c while it ran.
  assert.deepEqual(liveBlockCredits([inFlight, since], fragment), {
    a: { last: 'alice', at: 1 }, b: { last: 'bob', at: 2 }, c: { last: 'bob', at: 2 },
  });
  // Recorded (released): only what came since.
  assert.deepEqual(liveBlockCredits([since], fragment), { b: { last: 'bob', at: 2 }, c: { last: 'bob', at: 2 } });
  fragment.delete(2, 1);
  assert.deepEqual(Object.keys(liveBlockCredits([inFlight, since], fragment)).sort(), ['a', 'b'], 'a block deleted since is left out');
  d.destroy();
});

test('VID-Q2: a collaborator\'s live edit is credited to them right away, before a derived store records it', { skip: !url && SKIP }, async (t) => {
  const { people } = fx!;
  const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Live credit', json: doc(p('a', 'Alpha'), p('b', 'Bravo')) });
  const bob = await open(t, documentId, people.member2);
  // A write while the document is loaded is a derived store, so the next one is a minute away: Bob's edit below is
  // stored as live state only and is not recorded in document_block_authors yet.
  await writeDocument({
    orgId: fx!.orgId, documentId, actor: { kind: 'user', userId: people.member }, reason: 'import', mutate: (d) => appendToBlock(d, 'b', ' one'),
  });
  const recorded = (await authors(documentId)).b!;
  assert.deepEqual(recorded.last_by, { user_id: people.member, agent_user_id: null });

  const before = Date.now();
  bob.ydoc.transact(() => appendToBlock(bob.ydoc, 'b', ' from Bob'));
  bob.ydoc.transact(() => appendToBlock(bob.ydoc, 'a', ' from Bob'));
  await pollUntil(() => !bob.provider.hasUnsyncedChanges, 'the server accepted Bob\'s edits');

  const written = await authors(documentId);
  assert.deepEqual(written.b!.last_by, { user_id: people.member2, agent_user_id: null }, 'Bob, right away');
  assert.deepEqual(written.b!.created_by, recorded.created_by, 'who created it stays as recorded (unknown here: b is from before S5)');
  assert.ok(Date.parse(written.b!.last_at) >= before - 1000, 'when Bob changed it');
  assert.deepEqual(written.a!.last_by, { user_id: people.member2, agent_user_id: null }, 'a block with no record yet is credited too');
  assert.equal(written.a!.created_by, null);
  const { rows: [row] } = await fx!.client.query(
    'SELECT last_user_id FROM document_block_authors WHERE document_id = $1 AND block_id = $2', [documentId, 'b']);
  assert.equal(row.last_user_id, people.member, 'the record is still the writer: the credit came from the live server');

  // A guest still gets nothing (S5).
  await fx!.share(documentId, { user: people.guest }, 'edit');
  assert.equal((await call(people.guest, 'GET', `/api/documents/${documentId}/authors`)).status, 403);
});

test('a write after live edits it stores is the last writer of the blocks it changed itself', { skip: !url && SKIP }, async (t) => {
  const { people } = fx!;
  const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Live then agent', json: doc(p('a', 'Alpha'), p('b', 'Bravo')) });
  await fx!.share(documentId, { user: people.agentUser }, 'edit');
  const events = storedEvents(t, documentId);
  await open(t, documentId, people.member); // the document is live, so the write goes through the live path
  // Between the write's flush and its copy of the live state, member2 changes a and b live: the writer lock keeps
  // sockets out of that gap, so the seam makes the edit.
  collabTestSeams.afterWriteFlush = ({ edit }) => {
    collabTestSeams.afterWriteFlush = null;
    edit(people.member2, (d) => { appendToBlock(d, 'a', ' live'); appendToBlock(d, 'b', ' live'); });
  };
  t.after(() => { collabTestSeams.afterWriteFlush = null; });

  // Then an agent, for member, changes a.
  await writeDocument({
    orgId: fx!.orgId, documentId, actor: { kind: 'agent', userId: people.agentUser, askerId: people.member }, reason: 'agent_edit',
    mutate: (d) => appendToBlock(d, 'a', ' (tidied)'),
  });
  const stored = events.find((e) => jsonToText(e.json).includes('(tidied)'));
  assert.ok(stored, 'the write was stored');
  assert.ok(jsonToText(stored.json).includes('Bravo live') && !jsonToText(stored.previousJson).includes('live'), 'the write\'s store holds the live edits too');
  assert.deepEqual(stored.writeBlockIds, ['a'], 'the write names the block it changed itself');

  const written = await authors(documentId);
  assert.deepEqual(written.a!.last_by, { user_id: people.member, agent_user_id: people.agentUser }, 'the agent\'s edit came after the live one');
  assert.deepEqual(written.b!.last_by, { user_id: people.member2, agent_user_id: null }, 'the block only the live edit changed is its typist\'s');
});

test('a live edit made while a write runs is credited by the next store, not taken by the write', { skip: !url && SKIP }, async (t) => {
  const { people } = fx!;
  const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Typed meanwhile', json: doc(p('a', 'Alpha'), p('b', 'Bravo')) });
  collabTestSeams.derivedEveryMs = 300;
  t.after(() => { collabTestSeams.derivedEveryMs = 60_000; });
  const events = storedEvents(t, documentId);
  await open(t, documentId, people.member);
  let liveEdit: ((userId: string, change: (d: Y.Doc) => void) => void) | null = null;
  collabTestSeams.afterWriteFlush = ({ edit }) => {
    collabTestSeams.afterWriteFlush = null;
    liveEdit = edit;
  };
  t.after(() => { collabTestSeams.afterWriteFlush = null; });

  await writeDocument({
    orgId: fx!.orgId, documentId, actor: { kind: 'user', userId: people.member }, reason: 'import',
    mutate: (d) => appendToBlock(d, 'a', ' by the write'),
    // The write's transaction is open and its copy of the live state taken: member2 types in b now.
    inTransaction: async () => { liveEdit!(people.member2, (d) => appendToBlock(d, 'b', ' typed meanwhile')); },
  });
  const writeStore = events.find((e) => jsonToText(e.json).includes('by the write'));
  assert.ok(writeStore, 'the write was stored');
  assert.ok(!jsonToText(writeStore.json).includes('typed meanwhile'), 'the write\'s store doesn\'t hold the later edit');
  assert.equal(Object.hasOwn(writeStore.blockCredits ?? {}, 'b'), false, 'nor its credit');

  await pollUntil(() => events.some((e) => jsonToText(e.json).includes('typed meanwhile')), 'the later edit is stored', 10_000);
  const written = await authors(documentId);
  assert.deepEqual(written.a!.last_by, { user_id: people.member, agent_user_id: null });
  assert.deepEqual(written.b!.last_by, { user_id: people.member2, agent_user_id: null }, 'the next store credits the later edit to its typist');
});

// ---------------------------------------------------------------------------
// Removing a version's content

test('removing a version\'s content is full-access only and is audited', { skip: !url && SKIP }, async () => {
  const { people } = fx!;
  const drive = await fx!.insertDrive({ kind: 'private', name: 'Secrets' });
  await fx!.addDriveMember(drive, { user: people.member }, 'edit');
  await fx!.addDriveMember(drive, { user: people.admin }, 'full');
  const fullGuest = await fx!.addPerson({ role: 'guest' });
  await fx!.addDriveMember(drive, { user: fullGuest }, 'full');
  const documentId = await fx!.insertDocument({ driveId: drive, title: 'Keys', json: doc(p('a', 'Rotated')) });
  const leaked = await insertVersion(documentId, {
    kind: 'agent', at: '2026-11-20T09:00:00', json: doc(p('a', 'sk-live-SECRET')), createdBy: people.member, agentUserId: people.agentUser,
    editDetails: { agent_user_id: people.agentUser, asker_user_id: people.member, summary: 'Paste key', before: { a: 'sk-live-SECRET' } },
  });
  const later = await insertVersion(documentId, { kind: 'auto', at: '2026-11-21T09:00:00', json: doc(p('a', 'Rotated')), createdBy: people.member });
  const path = `/api/documents/${documentId}/versions/${leaked}/remove-content`;

  for (const userId of [people.member, fullGuest]) {
    const refused = await call(userId, 'POST', path);
    assert.equal(refused.status, 403, userId === fullGuest ? 'a guest, even with full access' : 'can edit is not enough');
    assert.equal(refused.body.code, 'FORBIDDEN_ROLE');
  }
  assert.equal((await fx!.requestRaw(people.admin, 'POST', path, '{oops')).status, 400, 'a body other than JSON is refused');

  const removed = await call(people.admin, 'POST', path);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  const { rows: [row] } = await fx!.client.query(`SELECT content_json, ydoc_state, edit_details, size_bytes, content_removed_by,
      content_removed_at IS NOT NULL AS removed FROM document_versions WHERE id = $1`, [leaked]);
  assert.deepEqual(row.content_json, EMPTY_DOCUMENT);
  assert.equal(row.ydoc_state, null);
  assert.equal(row.edit_details, null, 'the agent edit details held the text too');
  assert.equal(row.size_bytes, Buffer.byteLength(JSON.stringify(EMPTY_DOCUMENT)));
  assert.equal(row.content_removed_by, people.admin);
  assert.equal(row.removed, true);

  const { rows: audits } = await fx!.client.query(`SELECT actor_id, entity_type, entity_id, metadata, before_state, after_state FROM audit_log
    WHERE org_id = $1 AND action = 'document_version_content_removed'`, [fx!.orgId]);
  assert.equal(audits.length, 1, 'the removal is audited once');
  assert.equal(audits[0].actor_id, people.admin);
  assert.equal(audits[0].entity_type, 'document_version');
  assert.equal(audits[0].entity_id, leaked);
  assert.equal(JSON.stringify(audits[0]).includes('SECRET'), false, 'the audit holds no text');
  assert.equal(audits[0].metadata.document_id, documentId);

  // Once removed: again is 409, comparing from it is 409, and a comparison across it skips it.
  const again = await call(people.admin, 'POST', path);
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'VERSION_CONTENT_REMOVED');
  const fromRemoved = await call(people.member, 'GET', comparePath(documentId, leaked, later));
  assert.equal(fromRemoved.status, 409);
  assert.equal(fromRemoved.body.code, 'VERSION_CONTENT_REMOVED');
  const first = await insertVersion(documentId, { kind: 'named', at: '2026-11-19T09:00:00', json: doc(p('a', 'Start')), createdBy: people.member });
  const across = await call(people.member, 'GET', comparePath(documentId, first, later));
  assert.equal(across.status, 200, JSON.stringify(across.body));
  assert.deepEqual(across.body.changes.map((c: Change) => [c.block_id, c.before_text, c.after_text]), [['a', 'Start', 'Rotated']]);
  assert.deepEqual(across.body.changes[0].credited.map((c: { version_id: string }) => c.version_id), [later]);
  assert.equal(JSON.stringify(across.body).includes('SECRET'), false);

  const missing = await call(people.admin, 'POST', `/api/documents/${documentId}/versions/${randomUUID()}/remove-content`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'VERSION_NOT_FOUND');
});

// ---------------------------------------------------------------------------
// Retention (thinHistory, scoped to this workspace)

/** 1 Jul 2025, noon UTC: versions before 2 Apr 2025, noon, are older than 90 days. */
const NOW = new Date('2025-07-01T12:00:00.000Z');

test('thinning keeps one auto version per day after 90 days and every named, agent and restore version', { skip: !url && SKIP }, async () => {
  const { people } = fx!;
  const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Old', json: doc(p('a', 'Old')) });
  const v = (kind: Kind, at: string) => insertVersion(documentId, { kind, at, createdBy: people.member, agentUserId: kind === 'agent' ? people.agentUser : null });
  const ids = {
    auto0900: await v('auto', '2025-03-01T09:00:00'),
    auto1300: await v('auto', '2025-03-01T13:00:00'),
    auto1800: await v('auto', '2025-03-01T18:00:00'),
    named: await v('named', '2025-03-01T11:00:00'),
    agent: await v('agent', '2025-03-01T12:00:00'),
    restore: await v('restore', '2025-03-01T14:00:00'),
    moved: await v('moved', '2025-03-01T08:00:00'),
    moved2: await v('moved', '2025-03-01T09:30:00'),
    imported: await v('import', '2025-03-01T10:00:00'),
    lateNight: await v('auto', '2025-03-03T23:59:59'),
    nextDay: await v('auto', '2025-03-04T00:00:00'),
    recent1: await v('auto', '2025-04-03T08:00:00'),
    recent2: await v('auto', '2025-04-03T09:00:00'),
  };

  const first = await thinHistory(NOW, { orgId: fx!.orgId, batchSize: 1 });
  assert.equal(first.removedVersions, 2, 'two of the three automatic versions of 1 March, in batches of one');
  const kept = new Set((await versionRows(documentId)).map((r) => r.id));
  assert.equal(kept.has(ids.auto0900) || kept.has(ids.auto1300), false);
  for (const [name, id] of Object.entries(ids)) {
    if (name === 'auto0900' || name === 'auto1300') continue;
    assert.ok(kept.has(id), `${name} is kept`);
  }
  assert.equal((await thinHistory(NOW, { orgId: fx!.orgId })).removedVersions, 0, 'a second run removes nothing');
});

test('a document over 20 MB of history drops its oldest auto versions first', { skip: !url && SKIP }, async () => {
  const { people } = fx!;
  const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Big', json: doc(p('a', 'Big')) });
  const auto = (day: string) => insertVersion(documentId, { kind: 'auto', at: `2025-06-${day}T09:00:00`, sizeBytes: 6 * MB, createdBy: people.member });
  const autos = [await auto('01'), await auto('02'), await auto('03'), await auto('04'), await auto('05')];
  const named = await insertVersion(documentId, { kind: 'named', at: '2025-05-01T09:00:00', sizeBytes: 3 * MB, createdBy: people.member });
  const small = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Small', json: doc(p('a', 'Small')) });
  const smallAuto = await insertVersion(small, { kind: 'auto', at: '2025-06-01T09:00:00', sizeBytes: 1 * MB, createdBy: people.member });

  const result = await thinHistory(NOW, { orgId: fx!.orgId });
  assert.equal(result.removedVersions, 3, '33 MB: the three oldest automatic versions go, leaving 15 MB');
  assert.deepEqual((await versionRows(documentId)).map((r) => r.id), [named, autos[3], autos[4]], 'the oldest automatic versions went; the named one stayed');
  assert.deepEqual((await versionRows(small)).map((r) => r.id), [smallAuto], 'a document under the cap is untouched');
});

test('a document whose kept versions exceed 20 MB thins moved versions and keeps named ones', { skip: !url && SKIP }, async () => {
  const { people } = fx!;
  const documentId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Moved', json: doc(p('a', 'Moved')) });
  const v = (kind: Kind, at: string, mb: number) => insertVersion(documentId, {
    kind, at, sizeBytes: mb * MB, createdBy: people.member, agentUserId: kind === 'agent' ? people.agentUser : null,
  });
  const ids = {
    named: await v('named', '2025-01-05T09:00:00', 13),
    agent: await v('agent', '2025-01-06T09:00:00', 5),
    restore: await v('restore', '2025-01-07T09:00:00', 1),
    moved0800: await v('moved', '2025-01-10T08:00:00', 1),
    moved0900: await v('moved', '2025-01-10T09:00:00', 1),
    imported1100: await v('import', '2025-01-10T11:00:00', 1),
    movedNextDay: await v('moved', '2025-01-11T08:00:00', 1),
    recentMoved: await v('moved', '2025-06-20T08:00:00', 1),
    recentMoved2: await v('moved', '2025-06-20T09:00:00', 1),
    auto: await v('auto', '2025-06-30T09:00:00', 1),
  };

  const result = await thinHistory(NOW, { orgId: fx!.orgId });
  assert.equal(result.removedVersions, 3, 'the automatic version, then the two older moved versions of 10 January');
  const kept = new Set((await versionRows(documentId)).map((r) => r.id));
  for (const gone of ['auto', 'moved0800', 'moved0900'] as const) assert.equal(kept.has(ids[gone]), false, `${gone} is dropped`);
  for (const stays of ['named', 'agent', 'restore', 'imported1100', 'movedNextDay', 'recentMoved', 'recentMoved2'] as const) {
    assert.ok(kept.has(ids[stays]), `${stays} is kept`);
  }

  // Still over the cap: a full-access member is told.
  const listed = await call(people.admin, 'GET', `/api/documents/${documentId}/versions`);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.history_over_limit, true);
});
