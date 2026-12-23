/**
 * Embeds through the API and live editing: only a well-formed reference is
 * stored, whoever sends it; only someone who may edit can add one; readers,
 * copies, versions and exports get it as the document's access allows.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import * as Y from 'yjs';
import { closeDb, db } from '../src/lib/db.js';
import { randomUUID } from 'node:crypto';
import { readDocumentForAgent } from '../src/lib/agent-document-tools.js';
import { createDocumentFromParams } from '../src/lib/agent-document-write-tools.js';
import { applyDocumentEditDirect } from '../src/lib/document-edit.js';
import { proposeDocumentEdit } from '../src/lib/document-suggestions.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { documentRoutes } from '../src/routes/documents.js';
import { connectCollab, pollUntil, startCollabTestServer, tokenFor, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const enabled = safeTestDatabaseUrl();
const opts = { skip: !enabled && 'Requires disposable DEFT_TEST_DATABASE_URL' };
let fx: DrivesFixture;
let server: CollabTestServer;

const VIDEO = 'dQw4w9WgXcQ';
const GOOD = `deft-embed:youtube/${VIDEO}/90`;
const LINK = `https://www.youtube.com/watch?v=${VIDEO}&t=90s`;
const BAD = 'deft-embed:youtube/https://invented-host.example.test/x';
const image = (src: string, alt: string) => ({ type: 'image', attrs: { src, alt, title: 'https://invented-host.example.test/pasted' } });
const content = () => ({ type: 'doc', content: [image(GOOD, 'Demo'), image(BAD, 'Bad')] });

before(async () => {
  if (!enabled) return;
  fx = await setupDrivesFixture('document-embeds', { routes: [{ path: '/api/documents', app: documentRoutes }] });
  server = await startCollabTestServer(fx);
});

after(async () => {
  await server?.close();
  if (fx) {
    for (const table of ['document_suggestions', 'action_receipts', 'agent_action_approvers', 'agent_actions', 'messages', 'job_queue']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    }
    await fx.teardown();
  }
  await closeDb();
});

const images = (json: any) => json.content.filter((node: any) => node.type === 'image').map((node: any) => [node.attrs.src, node.attrs.alt]);
async function body(res: Response, status: number): Promise<any> {
  const text = await res.text();
  assert.equal(res.status, status, text);
  return JSON.parse(text);
}

test('a created document, its version and its copy keep the good reference and never the bad one', opts, async () => {
  const { member, member2 } = fx.people;
  const doc = (await body(await fx.request(member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, title: 'Page', json: content() }), 201)).document.id;
  const read = await body(await fx.request(member2, 'GET', `/api/documents/${doc}?content=1`), 200);
  assert.deepEqual(images(read.document.content_json), [[GOOD, 'Demo'], [null, 'Bad']]);
  assert.doesNotMatch(JSON.stringify(read), /invented-host/);

  const named = await body(await fx.request(member, 'POST', `/api/documents/${doc}/versions`, { name: 'One' }), 201);
  const version = await body(await fx.request(member2, 'GET', `/api/documents/${doc}/versions/${named.version.id}`), 200);
  assert.deepEqual(images(version.version.content_json), [[GOOD, 'Demo'], [null, 'Bad']]);

  const copy = (await body(await fx.request(member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, template: { document_id: doc } }), 201)).document.id;
  const copied = await body(await fx.request(member, 'GET', `/api/documents/${copy}?content=1`), 200);
  assert.deepEqual(images(copied.document.content_json), [[GOOD, 'Demo']]);

  const exported = await fx.request(member2, 'GET', `/api/documents/${doc}/export?format=markdown`);
  assert.equal(exported.status, 200);
  assert.ok((await exported.text()).includes(`[Demo](${LINK})`));
  const forAgent = await readDocumentForAgent(fx.orgId, member2, doc);
  assert.ok(JSON.stringify(forAgent).includes(`[Demo](${LINK})`));
  assert.doesNotMatch(JSON.stringify(forAgent), /deft-embed|<iframe/);
});

const contentOf = async (doc: string) => (await fx.client.query('SELECT content_json FROM documents WHERE id = $1 AND org_id = $2', [doc, fx.orgId])).rows[0].content_json;
const everyImage = (json: any): any[] => [...(json.type === 'image' ? [json] : []), ...(json.content ?? []).flatMap(everyImage)];
const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });

test('a created document stores what the schema reads: no other attribute, no reference in another form, no name over the limit', opts, async () => {
  const { member, member2 } = fx.people;
  const extra = { html: '<iframe src="https://invented-host.example.test"></iframe>', 'data-url': 'https://invented-host.example.test/pasted', width: 4 };
  const json = { type: 'doc', invented: 'invented-host', content: [
    { type: 'image', attrs: { ...image(GOOD, 'Demo').attrs, ...extra } },
    { type: 'image', attrs: { src: `\u0001\n ${GOOD}`, alt: 'Control', title: 'invented-host' } },
    { type: 'image', attrs: { src: GOOD, alt: 'n'.repeat(5000) } },
    { type: 'callout', attrs: { emoji: '💡', ...extra }, content: [{ type: 'image', attrs: { src: GOOD, alt: 'Inside', ...extra } }] },
  ] };
  const doc = (await body(await fx.request(member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, title: 'Extra', json }), 201)).document.id;
  const stored = await contentOf(doc);
  assert.doesNotMatch(JSON.stringify(stored), /invented|iframe|data-url|\\u0001/);
  assert.deepEqual(everyImage(stored).map((node) => [node.attrs.src, node.attrs.alt.length]), [[GOOD, 4], [null, 7], [GOOD, 200], [GOOD, 6]]);
  for (const node of everyImage(stored)) assert.deepEqual(Object.keys(node.attrs).sort(), ['alt', 'fileId', 'id', 'src', 'title']);
  // Someone who can't open the drive's document gets none of it.
  assert.equal((await fx.request(fx.people.outsider, 'GET', `/api/documents/${doc}?content=1`)).status, 404);
  assert.equal((await fx.request(member2, 'GET', `/api/documents/${doc}?content=1`)).status, 200);
});

test('an agent makes a link and no embed when it creates or edits, and keeps the one a person made', opts, async () => {
  const { member } = fx.people;
  const defty = await ensureDeftyMembership(fx.orgId);
  const marked = `<p data-deft-embed="youtube/${VIDEO}/90" data-name="Demo"><a href="${LINK}">Demo</a></p>`;
  const markdown = `[Demo](${LINK})\n\n${marked}\n\n![Demo](${GOOD})\n\n<div data-callout="" data-emoji="💡">${marked}</div>`;
  const created = await createDocumentFromParams({ orgId: fx.orgId, creatorId: member, params: { title: 'By an agent', drive_id: fx.workspaceDriveId, markdown } });
  assert.ok(created.ok);
  const made = await contentOf(created.documentId);
  assert.deepEqual(everyImage(made), []);
  assert.equal(JSON.stringify(made).split(LINK).length, 5);

  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Edited', json: { type: 'doc', content: [
    paragraph('p1', 'Intro'), { ...image(GOOD, 'Demo'), attrs: { src: GOOD, alt: 'Demo', id: 'e1' } },
    { type: 'callout', attrs: { emoji: '💡', id: 'c1' }, content: [paragraph('p2', 'Look at this'), { type: 'image', attrs: { src: GOOD, alt: 'Inside', id: 'e2' } }] },
  ] } });
  const forAgent = JSON.stringify(await readDocumentForAgent(fx.orgId, member, doc));
  assert.equal(forAgent.split('youtube.com/watch').length, 3);
  assert.doesNotMatch(forAgent, /deft-embed|data-name/);
  const edit = (ops: Parameters<typeof applyDocumentEditDirect>[0]['ops']) => applyDocumentEditDirect({
    orgId: fx.orgId, documentId: doc, agentUserId: defty, askerId: member, actionId: randomUUID(), summary: 'Edit', ops,
  });
  await edit([
    { op: 'replace', block_id: 'e1', markdown: `[Demo](${LINK})` },
    { op: 'replace', block_id: 'c1', markdown: `<div data-callout="" data-emoji="💡"><p>Watch this</p><p><a href="${LINK}">Inside</a></p></div>` },
    { op: 'append', markdown: marked },
  ]);
  const after = await contentOf(doc);
  assert.deepEqual(everyImage(after).map((node) => [node.attrs.src, node.attrs.alt]), [[GOOD, 'Demo'], [GOOD, 'Inside']]);
  assert.match(JSON.stringify(after), /Watch this/);
  assert.equal(after.content.at(-1).type, 'paragraph');
});

test('restoring a version brings the embed back, and only for someone who may edit', opts, async () => {
  const { member, member2, guest } = fx.people;
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Versions', json: { type: 'doc', content: [{ type: 'image', attrs: { src: GOOD, alt: 'Demo', id: 'e1' } }] } });
  const named = await body(await fx.request(member, 'POST', `/api/documents/${doc}/versions`, { name: 'With it' }), 201);
  await applyDocumentEditDirect({ orgId: fx.orgId, documentId: doc, agentUserId: await ensureDeftyMembership(fx.orgId), askerId: member, actionId: randomUUID(),
    summary: 'Remove', ops: [{ op: 'replace', block_id: 'e1', markdown: 'Gone' }] });
  assert.deepEqual(everyImage(await contentOf(doc)), []);
  await fx.share(doc, { user: guest }, 'view');
  assert.equal((await fx.request(guest, 'POST', `/api/documents/${doc}/versions/${named.version.id}/restore`)).status, 403);
  assert.deepEqual(everyImage(await contentOf(doc)), []);
  await body(await fx.request(member2, 'POST', `/api/documents/${doc}/versions/${named.version.id}/restore`), 200);
  assert.deepEqual(everyImage(await contentOf(doc)).map((node) => [node.attrs.src, node.attrs.alt]), [[GOOD, 'Demo']]);
});

test('a suggestion keeps the embed it repeats and adds only a link; the person who asked applies it', opts, async () => {
  const { member, member2 } = fx.people;
  const defty = await ensureDeftyMembership(fx.orgId);
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Suggested', json: { type: 'doc', content: [
    { type: 'callout', attrs: { emoji: '💡', id: 'c1' }, content: [paragraph('p1', 'Look at this'), { type: 'image', attrs: { src: GOOD, alt: 'Demo', id: 'e1' } }] },
  ] } });
  const [space, message, actionId] = [randomUUID(), randomUUID(), randomUUID()];
  await fx.client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'dm', 'dm', $3)", [space, fx.orgId, member]);
  for (const id of [member, defty]) await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), space, id]);
  await fx.client.query("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'A suggestion')", [message, fx.orgId, space, defty]);
  await fx.client.query(`INSERT INTO agent_actions (id, org_id, user_id, conversation_id, message_id, source, action, params, approval_tier, approval_status)
    VALUES ($1, $2, $3, $4, $5, 'mention', 'edit_document', $6, 'quick', 'pending')`, [actionId, fx.orgId, member, space, message, JSON.stringify({ document_id: doc, summary: 'Edit' })]);
  const { suggestionId } = await db.transaction((tx) => proposeDocumentEdit(tx, { orgId: fx.orgId, documentId: doc, actionId, askerId: member, agentUserId: defty, ops: [
    { op: 'replace', block_id: 'c1', markdown: `<div data-callout="" data-emoji="💡"><p>Watch this</p><p><a href="${LINK}">Demo</a></p></div>` },
    { op: 'append', markdown: `<p data-deft-embed="youtube/${VIDEO}/90"><a href="${LINK}">Again</a></p>` },
  ] }));
  const path = `/api/documents/${doc}/suggestions/${suggestionId}`;
  assert.equal((await fx.request(member2, 'GET', path)).status, 403);
  const review = await body(await fx.request(member, 'GET', path), 200);
  assert.equal((await fx.request(member2, 'POST', `${path}/apply`, { block_ids: 'all', revision: review.suggestion.revision })).status, 403);
  await body(await fx.request(member, 'POST', `${path}/apply`, { block_ids: 'all', revision: review.suggestion.revision }), 200);
  const after = await contentOf(doc);
  assert.deepEqual(everyImage(after).map((node) => [node.attrs.src, node.attrs.alt]), [[GOOD, 'Demo']]);
  assert.match(JSON.stringify(after), /Watch this/);
  assert.match(JSON.stringify(after.content.at(-1)), /Again/);
});

test('live editing keeps a good reference and takes a bad one out for everyone', opts, async (t) => {
  const { member, member2 } = fx.people;
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Live page' });
  const writer = connectCollab({ url: server.url, documentId: doc, token: await tokenFor(member, fx.orgId) });
  t.after(() => writer.destroy());
  await writer.waitSynced();
  writer.ydoc.transact(() => {
    writer.ydoc.getXmlFragment('default').insert(0, content().content.map((node) => {
      const element = new Y.XmlElement('image');
      for (const [name, value] of Object.entries(node.attrs)) element.setAttribute(name, value);
      return element;
    }));
  });
  const reader = connectCollab({ url: server.url, documentId: doc, token: await tokenFor(member2, fx.orgId) });
  t.after(() => reader.destroy());
  await reader.waitSynced();
  const live = () => reader.ydoc.getXmlFragment('default').toArray()
    .filter((node): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === 'image')
    .map((node) => [node.getAttribute('src'), node.getAttribute('alt'), node.getAttribute('title')]);
  await pollUntil(() => JSON.stringify(live()) === JSON.stringify([[GOOD, 'Demo', undefined], [undefined, 'Bad', undefined]]), 'the reader has only the good one', 15000);
  await pollUntil(async () => {
    const { rows: [row] } = await fx.client.query('SELECT content_json FROM documents WHERE id = $1', [doc]);
    return JSON.stringify(images(row.content_json)) === JSON.stringify([[GOOD, 'Demo'], [null, 'Bad']]);
  }, 'it is stored', 15000);
  const { rows: [row] } = await fx.client.query('SELECT content_json::text AS json, content_text FROM documents WHERE id = $1', [doc]);
  assert.doesNotMatch(row.json, /invented-host/);
  assert.ok(row.content_text.includes(`Demo: ${LINK}`));
});

test('only someone who may edit adds one, and only someone who may open the document reads it', opts, async (t) => {
  const { owner, admin, member, member2, guest, agentUser, outsider } = fx.people;
  const drive = await fx.insertDrive({ kind: 'private', name: 'Closed' });
  await fx.addDriveMember(drive, { user: member }, 'full');
  const gone = await fx.addPerson({ active: false });
  await fx.addDriveMember(drive, { user: gone }, 'edit');
  const doc = await fx.insertDocument({ driveId: drive, title: 'Closed page', json: { type: 'doc', content: [image(GOOD, 'Demo')] } });
  await fx.share(doc, { user: member2 }, 'view');
  await fx.share(doc, { user: guest }, 'view');

  for (const id of [member, member2, guest]) {
    const read = await body(await fx.request(id, 'GET', `/api/documents/${doc}?content=1`), 200);
    assert.deepEqual(images(read.document.content_json), [[GOOD, 'Demo']]);
  }
  for (const id of [owner, admin, agentUser, outsider]) {
    assert.equal((await fx.request(id, 'GET', `/api/documents/${doc}?content=1`)).status, 404);
    assert.equal((await fx.request(id, 'GET', `/api/documents/${doc}/export?format=markdown`)).status, 404);
  }
  assert.ok((await fx.request(gone, 'GET', `/api/documents/${doc}?content=1`)).status >= 400);

  // A viewer's own update to the live document is not taken.
  for (const id of [member2, guest]) {
    const viewer = connectCollab({ url: server.url, documentId: doc, token: await tokenFor(id, fx.orgId) });
    t.after(() => viewer.destroy());
    await viewer.waitSynced();
    const element = new Y.XmlElement('image');
    element.setAttribute('src', `deft-embed:youtube/${VIDEO}`);
    element.setAttribute('alt', 'Added by a viewer');
    viewer.ydoc.getXmlFragment('default').push([element]);
  }
  const editor = connectCollab({ url: server.url, documentId: doc, token: await tokenFor(member, fx.orgId) });
  t.after(() => editor.destroy());
  await editor.waitSynced();
  editor.typeText('typed by the editor');
  await pollUntil(async () => {
    const { rows: [row] } = await fx.client.query('SELECT content_text FROM documents WHERE id = $1', [doc]);
    return row.content_text.includes('typed by the editor');
  }, 'the editor is stored', 15000);
  const { rows: [row] } = await fx.client.query('SELECT content_json::text AS json FROM documents WHERE id = $1', [doc]);
  assert.doesNotMatch(row.json, /Added by a viewer/);
});
