/**
 * 168 M4, hostile tests written blind from the spec: "a document-body mention
 * opens at the tag".
 *
 * A person tagged in a document body gets one document_mention whose link is
 * `/d/<documentId>?block=<blockId>`: the id of the NEAREST enclosing block that
 * carries a valid block id (a BLOCK_ID_TYPES node whose attrs.id matches
 * /^[A-Za-z0-9_-]{1,64}$/), around that recipient's FIRST tag in reading order
 * (depth-first document order). No valid enclosing id: the plain
 * `/d/<documentId>`. listItem, tableRow, tableCell, the doc root and the
 * mention node itself never count. Metadata stays `{ document_id }`, title and
 * body are unchanged, one notification per recipient, each recipient gets their
 * own first tag's block, and who is told is unchanged.
 *
 * All content here is made up.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-mention-anchor-hostile-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { jsonToText } from '@deft/doc-schema';
import { closeDb } from '../src/lib/db.js';
import { deliverNativeMention, handleNativeMentionPublication } from '../src/lib/native-mentions.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

/** The store listener; null if the module is missing (a RED run). */
const mentions = await import('../src/lib/document-mentions.js').catch(() => null) as null | {
  scanStoredDocumentMentions(e: unknown): Promise<void>;
};

const skip = !safeTestDatabaseUrl();
const flagBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
let fx: DrivesFixture;

type Json = Parameters<typeof jsonToText>[0];

// ---- content builders (made-up content only) ----

const text = (value: string) => ({ type: 'text', text: value });
const mention = (kind: 'person' | 'document', id: string) => ({ type: 'nativeMention', attrs: { kind, id } });
const tag = (userId: string) => mention('person', userId);
/** A block of `type`; `id` undefined means no id key at all; any other value (even a non-string) is written as attrs.id. */
const block = (type: string, id: unknown, content: unknown[], extra: Record<string, unknown> = {}) =>
  ({ type, attrs: { ...extra, ...(id === undefined ? {} : { id }) }, content });
const p = (id: unknown, ...inline: unknown[]) => block('paragraph', id, inline);
const li = (...content: unknown[]) => ({ type: 'listItem', content });
const docOf = (...blocks: unknown[]): Json => ({ type: 'doc', content: blocks }) as Json;

// ---- fixture ----

before(async () => {
  if (skip) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  fx = await setupDrivesFixture('mention-anchor-hostile');
});

after(async () => {
  if (flagBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flagBefore;
  if (skip) return;
  if (fx) {
    const q = (statement: string) => fx.client.query(statement, [fx.orgId]);
    await q('DELETE FROM native_reference_states WHERE org_id = $1');
    await q('DELETE FROM job_queue WHERE org_id = $1');
    await fx.teardown();
  }
  await closeDb();
});

let revision = 0;
/**
 * A derived store of `json` by `by` (a person's id, or the event's editors and agents): the row is written, then
 * the stored listener runs, as F7 does. The json is round-tripped through JSON first so what the listener sees is
 * exactly what is stored (no `undefined` values).
 */
async function store(documentId: string, json: Json, by: string | { editorIds?: string[]; agentUserIds?: string[] }): Promise<void> {
  const { editorIds = [], agentUserIds = [] } = typeof by === 'string' ? { editorIds: [by] } : by;
  const normalized = JSON.parse(JSON.stringify(json)) as Json;
  const { rows: [row] } = await fx.client.query('SELECT content_json FROM documents WHERE id = $1', [documentId]);
  revision += 1;
  let plain = '';
  try { plain = jsonToText(normalized); } catch { plain = ''; }
  await fx.client.query('UPDATE documents SET content_json = $2::jsonb, content_text = $3, revision = $4 WHERE id = $1',
    [documentId, JSON.stringify(normalized), plain, revision]);
  assert.ok(mentions, 'lib/document-mentions.ts exists');
  await mentions.scanStoredDocumentMentions({
    orgId: fx.orgId, documentId, editorIds, agentUserIds, actionIds: [], askerIds: [],
    previousJson: row.content_json, json: normalized, sizeBytes: 0, at: new Date(), revision,
  });
}

/** Runs queued jobs named `names`, as the worker would, until none is left (5 rounds at most). */
async function runQueued(names: string[]): Promise<void> {
  for (let round = 0; round < 5; round++) {
    const { rows } = await fx.client.query(`SELECT id, name, data FROM job_queue WHERE org_id = $1 AND status = 'pending'
      AND name = ANY($2::text[]) ORDER BY created_at, id`, [fx.orgId, names]);
    if (rows.length === 0) return;
    for (const job of rows) {
      await fx.client.query(`UPDATE job_queue SET status = 'completed', completed_at = now() WHERE id = $1`, [job.id]);
      if (job.name === 'native-mention-publish') await handleNativeMentionPublication(job.data);
      else await deliverNativeMention(job.data.orgId, job.data.deliveryId);
    }
  }
}
const drain = () => runQueued(['native-mention-publish', 'native-mention-deliver']);

/** The document_mention notifications `userId` has for `documentId`. */
async function toldAbout(userId: string, documentId: string): Promise<any[]> {
  const { rows } = await fx.client.query(`SELECT user_id, title, body, link, metadata FROM notifications
    WHERE org_id = $1 AND user_id = $2 AND type = 'document_mention' AND metadata->>'document_id' = $3 ORDER BY created_at`,
  [fx.orgId, userId, documentId]);
  return rows;
}
const linksFor = async (userId: string, documentId: string) => (await toldAbout(userId, documentId)).map((row) => row.link as string);
const anchored = (documentId: string, blockId: string) => `/d/${documentId}?block=${blockId}`;
const plainLink = (documentId: string) => `/d/${documentId}`;

/** The recipients of the native mention deliveries of `documentId`, sorted. */
async function deliveryRecipients(documentId: string): Promise<string[]> {
  const { rows } = await fx.client.query(`SELECT d.recipient_user_id FROM native_mention_deliveries d
    JOIN native_reference_states s ON s.id = d.source_state_id WHERE s.org_id = $1 AND s.source_id = $2`, [fx.orgId, documentId]);
  return rows.map((row) => row.recipient_user_id as string).sort();
}

/** `n` fresh active members of the workspace (each can open a Workspace-drive document). */
async function newMembers(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await fx.addPerson());
  return ids;
}

const newDoc = (title: string) => fx.insertDocument({ driveId: fx.workspaceDriveId, title });

// ---- tests ----

test('every container type: the nearest enclosing block with a valid id is the anchor; listItem, tableRow, tableCell, detailsContent never are', { skip }, async () => {
  const { member } = fx.people;
  const [inBq, inBqPara, inDetails, inCalloutPastBadDetails, inTable, inOl, inTaskList, inHeading, inSummary, inCellPara] = await newMembers(10);
  const id = await newDoc('Containers plan');
  await store(id, docOf(
    p('p-top', text('Opening words')),
    // blockquote > paragraph without id: the blockquote.
    block('blockquote', 'bq', [p(undefined, text('Quote for '), tag(inBq!))]),
    // blockquote > paragraph with id: the paragraph (nearest).
    block('blockquote', 'bq2', [p('bq2-inner', tag(inBqPara!))]),
    // callout > details > detailsContent > paragraph (no id): details.
    block('callout', 'co', [
      block('details', 'de', [
        { type: 'detailsSummary', content: [text('Summary')] },
        { type: 'detailsContent', content: [p(undefined, tag(inDetails!))] },
      ]),
    ], { variant: 'info' }),
    // callout > details (bad id) > detailsContent (an id, but not a block type) > paragraph (empty id): the callout.
    block('callout', 'co2', [
      block('details', 'bad id', [
        { type: 'detailsSummary', content: [text('Another summary')] },
        { type: 'detailsContent', attrs: { id: 'dc-not-a-block' }, content: [p('', tag(inCalloutPastBadDetails!))] },
      ]),
    ]),
    // table > tableRow (id) > tableCell (id) > paragraph (no id): the table, never the row or cell.
    block('table', 'tb', [
      { type: 'tableRow', attrs: { id: 'tr-1' }, content: [
        { type: 'tableCell', attrs: { id: 'tc-1', colspan: 1, rowspan: 1 }, content: [p(undefined, tag(inTable!))] },
        { type: 'tableCell', attrs: { id: 'tc-2' }, content: [p('cell-para', tag(inCellPara!))] },
      ] },
    ]),
    // orderedList > listItem (id) > paragraph (no id): the list, never the listItem.
    block('orderedList', 'ol', [{ type: 'listItem', attrs: { id: 'li-1' }, content: [p(undefined, tag(inOl!))] }], { start: 1 }),
    // taskList > taskItem > paragraph (no id): the taskList.
    block('taskList', 'tl', [{ type: 'taskItem', attrs: { checked: false, id: 'ti-1' }, content: [p(undefined, tag(inTaskList!))] }]),
    // A tag straight in a heading.
    block('heading', 'hd', [text('Heading for '), tag(inHeading!)], { level: 3 }),
    // A tag straight in a details summary: the details.
    block('details', 'ds-parent', [
      { type: 'detailsSummary', content: [text('Ask '), tag(inSummary!)] },
      { type: 'detailsContent', content: [p(undefined, text('Hidden words'))] },
    ]),
  ), member);
  await drain();
  const expected: Array<[string, string]> = [
    [inBq!, 'bq'], [inBqPara!, 'bq2-inner'], [inDetails!, 'de'], [inCalloutPastBadDetails!, 'co2'], [inTable!, 'tb'],
    [inCellPara!, 'cell-para'], [inOl!, 'ol'], [inTaskList!, 'tl'], [inHeading!, 'hd'], [inSummary!, 'ds-parent'],
  ];
  for (const [user, blockId] of expected) {
    assert.deepEqual(await linksFor(user, id), [anchored(id, blockId)], `expected ${blockId}`);
  }
});

test('things that are not an enclosing block never anchor: the doc root, a preceding heading, a listItem or table cell id, the mention\'s own (user) id', { skip }, async () => {
  const { member } = fx.people;
  const [afterHeading, listItemOnly, cellOnly, bare] = await newMembers(4);
  const id = await newDoc('Nothing encloses');
  await store(id, {
    type: 'doc', attrs: { id: 'root-id' }, content: [
      // A heading with an id BEFORE the paragraph: it doesn't enclose it.
      block('heading', 'h-before', [text('Section')], { level: 2 }),
      p(undefined, text('Under the heading '), tag(afterHeading!)),
      // Only the listItem has an id; the list and paragraph have none.
      block('bulletList', undefined, [{ type: 'listItem', attrs: { id: 'li-only' }, content: [p(undefined, tag(listItemOnly!))] }]),
      // Only the row and cell have ids; the table has none.
      block('table', undefined, [{ type: 'tableRow', attrs: { id: 'tr-only' }, content: [
        { type: 'tableCell', attrs: { id: 'tc-only' }, content: [p(undefined, tag(cellOnly!))] },
      ] }]),
      // A paragraph with no id at the top: the mention's attrs.id (a user UUID, which matches the id pattern) is not a block.
      p(undefined, tag(bare!)),
    ],
  } as Json, member);
  await drain();
  for (const user of [afterHeading!, listItemOnly!, cellOnly!, bare!]) {
    assert.deepEqual(await linksFor(user, id), [plainLink(id)], `plain link for ${user}`);
  }
  // In particular, no link names the recipient's own id, the root's id or a list item / cell / row.
  const { rows } = await fx.client.query(`SELECT link FROM notifications WHERE org_id = $1 AND type = 'document_mention'
    AND metadata->>'document_id' = $2`, [fx.orgId, id]);
  for (const { link } of rows) assert.equal(link.includes('?'), false, link);
});

test('invalid string ids on the nearest block are skipped for the next valid enclosing block; valid edge ids are used as they are', { skip }, async () => {
  const { member } = fx.people;
  const invalid: string[] = [
    '', 'x'.repeat(65), 'has/slash', '../up', 'has?query', 'has#hash', 'a&b=c', '50%25', 'café', 'pаra' /* Cyrillic a */,
    'ｐ１' /* fullwidth p1 */, 'has space', ' lead', 'trail ', 'dot.id', 'p1\n', '\np1', '<script>', 'semi;colon',
    '"quote', "'apos", 'tab\tid', 'emoji\u{1F600}', 'plus+id', 'eq=id',
    // (No \u0000: Postgres jsonb refuses it, which would fail the store, not the anchor.)
  ];
  const valid: string[] = ['x'.repeat(64), 'A', '_', '-', '0', '__proto__', 'constructor', 'Mixed_Case-09', '---', '0123456789'];
  const people = await newMembers(invalid.length + valid.length);
  const id = await newDoc('Odd ids');
  const blocks: unknown[] = [];
  invalid.forEach((bad, i) => blocks.push(block('blockquote', `q-bad-${i}`, [p(bad, text(`Case ${i} `), tag(people[i]!))])));
  valid.forEach((good, i) => blocks.push(block('blockquote', `q-good-${i}`, [p(good, tag(people[invalid.length + i]!))])));
  await store(id, docOf(...blocks), member);
  await drain();
  for (let i = 0; i < invalid.length; i++) {
    const links = await linksFor(people[i]!, id);
    assert.deepEqual(links, [anchored(id, `q-bad-${i}`)], `invalid id ${JSON.stringify(invalid[i])} falls back to its blockquote`);
  }
  for (let i = 0; i < valid.length; i++) {
    const links = await linksFor(people[invalid.length + i]!, id);
    assert.deepEqual(links, [anchored(id, valid[i]!)], `valid id ${JSON.stringify(valid[i])} is the anchor`);
  }
});

test('non-string ids (null, boolean, array, object) are not block ids, even when String() of them would match the pattern', { skip }, async () => {
  // Hostile: a check like BLOCK_ID_RE.test(attrs.id) coerces `true` to "true" and ['p-arr'] to "p-arr" and passes.
  // The node does not carry that id, so the link would point at a block that doesn't exist.
  const { member } = fx.people;
  const odd: unknown[] = [null, true, false, ['p-arr'], { id: 'p-obj' }, ['a', 'b']];
  const people = await newMembers(odd.length);
  const id = await newDoc('Typed ids');
  await store(id, docOf(...odd.map((value, i) => block('blockquote', `q-typed-${i}`, [p(value, tag(people[i]!))]))), member);
  await drain();
  for (let i = 0; i < odd.length; i++) {
    assert.deepEqual(await linksFor(people[i]!, id), [anchored(id, `q-typed-${i}`)], `id ${JSON.stringify(odd[i])} is skipped`);
  }
});

test('a numeric id: either taken as its digits or skipped for the enclosing block, never anything else (spec is silent)', { skip }, async () => {
  // Ambiguity: the spec says a valid id "matches" the pattern; 123 is a JSON number. Either reading is accepted here.
  const { member } = fx.people;
  const [who] = await newMembers(1);
  const id = await newDoc('Numeric id');
  await store(id, docOf(block('bulletList', 'l-num', [li(p(123, tag(who!)))])), member);
  await drain();
  const links = await linksFor(who!, id);
  assert.equal(links.length, 1);
  assert.ok([anchored(id, '123'), anchored(id, 'l-num')].includes(links[0]!), links[0]);
});

test('reading order is depth-first: a tag deep in an earlier block beats a shallower tag later in the same list item', { skip }, async () => {
  const { member } = fx.people;
  const [x, y, z] = await newMembers(3);
  const id = await newDoc('Order plan');
  await store(id, docOf(
    block('bulletList', 'l-outer', [
      // The listItem's nested list comes BEFORE its paragraph: x's first tag in document order is 'deep'.
      { type: 'listItem', content: [
        block('bulletList', 'l-inner', [li(li(p('deep', tag(x!))))]),
        p('shallow', tag(x!)),
      ] },
    ]),
    // A table read row by row: y's first tag is row 1 cell 2, before row 2 cell 1.
    block('table', 't-order', [
      { type: 'tableRow', content: [
        { type: 'tableCell', content: [p('r1c1', text('Empty cell'))] },
        { type: 'tableCell', content: [p('r1c2', tag(y!))] },
      ] },
      { type: 'tableRow', content: [
        { type: 'tableCell', content: [p('r2c1', tag(y!), tag(z!))] },
        { type: 'tableCell', content: [p('r2c2', tag(z!))] },
      ] },
    ]),
  ), member);
  await drain();
  assert.deepEqual(await linksFor(x!, id), [anchored(id, 'deep')], 'depth-first, not breadth-first');
  assert.deepEqual(await linksFor(y!, id), [anchored(id, 'r1c2')]);
  assert.deepEqual(await linksFor(z!, id), [anchored(id, 'r2c1')]);
});

test("each recipient gets their own first tag, never another person's; two people in one block share it", { skip }, async () => {
  const { member } = fx.people;
  const [x, y, w] = await newMembers(3);
  const id = await newDoc('Who is where');
  await store(id, docOf(
    p('p1', text('First '), tag(x!)),
    p('p2', tag(y!), text(' and '), tag(x!)),
    p('p3', tag(y!), tag(w!)),
    p('p4', tag(w!), tag(x!)),
  ), member);
  await drain();
  assert.deepEqual(await linksFor(x!, id), [anchored(id, 'p1')]);
  assert.deepEqual(await linksFor(y!, id), [anchored(id, 'p2')]);
  assert.deepEqual(await linksFor(w!, id), [anchored(id, 'p3')]);

  // Two people whose FIRST tags are in the same block both get it.
  const [a, b] = await newMembers(2);
  const same = await newDoc('Same block');
  await store(same, docOf(p('p-none', text('Lead in')), p('p-both', tag(a!), text(' with '), tag(b!)), p('p-after', tag(b!), tag(a!))), member);
  await drain();
  assert.deepEqual(await linksFor(a!, same), [anchored(same, 'p-both')]);
  assert.deepEqual(await linksFor(b!, same), [anchored(same, 'p-both')]);
});

test("the first tag decides: if it has no valid enclosing id the link is plain, even when a later tag sits in an anchored block", { skip }, async () => {
  const { member } = fx.people;
  const [x, y] = await newMembers(2);
  const id = await newDoc('First tag rules');
  await store(id, docOf(
    p(undefined, text('No id here '), tag(x!)),
    p('p-second', tag(x!)),
    block('bulletList', 'bad id', [li(p('also bad!', tag(y!)))]),
    p('p-y-later', tag(y!)),
  ), member);
  await drain();
  assert.deepEqual(await linksFor(x!, id), [plainLink(id)]);
  assert.deepEqual(await linksFor(y!, id), [plainLink(id)]);
});

test("a document-kind mention whose id is a person's id is not that person's tag, and doesn't decide their anchor", { skip }, async () => {
  const { member } = fx.people;
  const [x, y] = await newMembers(2);
  const id = await newDoc('Kinds plan');
  await store(id, docOf(
    p('p-doc-kind', text('See '), mention('document', x!), mention('document', y!)),
    p('p-person-kind', text('Ask '), tag(x!)),
  ), member);
  await drain();
  assert.deepEqual(await linksFor(x!, id), [anchored(id, 'p-person-kind')]);
  assert.deepEqual(await linksFor(y!, id), [], 'a document-kind node naming a user id tells nobody');
});

test('who is told is unchanged: the author, an agent and a guest who cannot open it get nothing; one notification, one delivery, one Inbox item each', { skip }, async () => {
  const { member, agentUser, guest } = fx.people;
  const [x, y] = await newMembers(2);
  const id = await newDoc('Team block plan');
  const body = (...more: unknown[]) => docOf(
    p('p-team', tag(member), tag(agentUser), tag(guest), tag(x!), tag(y!)),
    p('p-again', tag(x!), tag(y!), tag(agentUser)),
    ...more,
  );
  await store(id, body(), member);
  await drain();
  // Saving again (more text, same people, and another block) tells nobody again.
  await store(id, body(p('p-more', text('More words '), tag(x!))), member);
  await drain();
  assert.deepEqual(await linksFor(x!, id), [anchored(id, 'p-team')]);
  assert.deepEqual(await linksFor(y!, id), [anchored(id, 'p-team')]);
  for (const nobody of [member, agentUser, guest]) assert.deepEqual(await toldAbout(nobody, id), [], `${nobody} is not told`);
  assert.deepEqual(await deliveryRecipients(id), [x!, y!].sort());
  for (const user of [x!, y!]) {
    const { rows: [row] } = await fx.client.query(`SELECT count(*)::int AS n FROM attention_items WHERE org_id = $1 AND user_id = $2
      AND dedupe_key = $3`, [fx.orgId, user, `document_mention:${id}:${user}`]);
    assert.equal(row.n, 1, 'one Inbox item');
  }
});

test('a later save by another editor that adds an EARLIER tag: a new recipient gets the new first block; someone already told gets nothing new and keeps their link', { skip }, async () => {
  const { member, member2 } = fx.people;
  const [x, y] = await newMembers(2);
  const id = await newDoc('Two editors');
  await store(id, docOf(p('p-intro', text('Hello')), p('p-late', text('Late '), tag(x!))), member);
  await drain();
  assert.deepEqual(await linksFor(x!, id), [anchored(id, 'p-late')]);

  // member2 adds an earlier block tagging x again, y (new), member (the first author, now a recipient) and member2 (this save's author).
  await store(id, docOf(
    p('p-early', tag(y!), tag(x!), tag(member), tag(member2)),
    p('p-intro', text('Hello')),
    p('p-late', text('Late '), tag(x!), tag(y!)),
  ), member2);
  await drain();
  assert.deepEqual(await linksFor(x!, id), [anchored(id, 'p-late')], 'x is not told again, and the old link is not rewritten');
  assert.deepEqual(await linksFor(y!, id), [anchored(id, 'p-early')]);
  assert.deepEqual(await linksFor(member, id), [anchored(id, 'p-early')], "the first author is told by the second editor's save");
  assert.deepEqual(await toldAbout(member2, id), [], "this save's author is not told");

  // A third save that moves everyone around tells nobody again.
  await store(id, docOf(p('p-last', tag(member2), tag(member), tag(y!), tag(x!))), member);
  await drain();
  assert.equal((await toldAbout(x!, id)).length, 1);
  assert.equal((await toldAbout(y!, id)).length, 1);
  assert.equal((await toldAbout(member, id)).length, 1);
  assert.deepEqual(await linksFor(member2, id), [anchored(id, 'p-last')], 'member2, tagged by member now, is told once at their first tag');
  assert.deepEqual(await deliveryRecipients(id), [x!, y!, member, member2].sort());
});

test('metadata is { document_id } only; title and body are the same as an unanchored notice; no document text is in the link', { skip }, async () => {
  const { member } = fx.people;
  const [x] = await newMembers(1);
  const words = 'Confidential Zebra Quartz';
  const withAnchor = await newDoc('Twin plan');
  const withoutAnchor = await newDoc('Twin plan');
  await store(withAnchor, docOf(p('p-twin', text(`${words} `), tag(x!))), member);
  await store(withoutAnchor, docOf(p(undefined, text(`${words} `), tag(x!))), member);
  await drain();
  const [a] = await toldAbout(x!, withAnchor);
  const [b] = await toldAbout(x!, withoutAnchor);
  assert.ok(a && b);
  assert.equal(a.link, anchored(withAnchor, 'p-twin'));
  assert.equal(b.link, plainLink(withoutAnchor));
  // delivery_policy is the notification layer's own record, on every notice; the mention adds only document_id.
  const own = ({ delivery_policy: _policy, ...rest }: Record<string, unknown>) => rest;
  assert.deepEqual(own(a.metadata), { document_id: withAnchor });
  assert.deepEqual(own(b.metadata), { document_id: withoutAnchor });
  assert.equal(a.title, b.title, 'the title does not change with an anchor');
  assert.equal(a.body, b.body, 'the body does not change with an anchor');
  for (const word of ['Confidential', 'Zebra', 'Quartz']) {
    for (const row of [a, b]) assert.equal(`${row.link} ${row.title} ${row.body ?? ''}`.includes(word), false, word);
  }
  // The anchor is not echoed into the title or body either.
  assert.equal(`${a.title} ${a.body ?? ''}`.includes('p-twin'), false);
});

test('deep nesting: the nearest valid id wins through 40 levels of blockquotes with missing and invalid ids', { skip }, async () => {
  const { member } = fx.people;
  const [outerOnly, innerToo] = await newMembers(2);
  const nest = (innerId: unknown, who: string) => {
    let node: unknown = p(undefined, text('Deep '), tag(who));
    for (let level = 39; level >= 0; level--) {
      const levelId = level === 0 ? 'outer-most' : level === 39 ? innerId : level % 2 === 0 ? `bad id ${level}` : undefined;
      node = block('blockquote', levelId, [node]);
    }
    return node;
  };
  const id = await newDoc('Deep plan');
  await store(id, docOf(nest(undefined, outerOnly!), nest('inner-most', innerToo!)), member);
  await drain();
  assert.deepEqual(await linksFor(outerOnly!, id), [anchored(id, 'outer-most')]);
  assert.deepEqual(await linksFor(innerToo!, id), [anchored(id, 'inner-most')]);
});

test('malformed content around the tag (null children, string content, null attrs, attrs without id) does not break the anchor', { skip }, async () => {
  // Hostile: stored JSON is not schema-checked here. Production content should be well-formed, so a crash here is a
  // robustness bug, not a spec violation; the expectation is the spec's rule applied to the nodes that are there.
  const { member } = fx.people;
  const [x, y] = await newMembers(2);
  const id = await newDoc('Messy plan');
  await store(id, {
    type: 'doc', content: [
      null,
      { type: 'paragraph', attrs: { id: 'p-string-content' }, content: 'not an array' },
      { type: 'paragraph' },
      block('blockquote', 'bq-m', [
        { type: 'bulletList', attrs: null, content: [{ type: 'listItem', content: [null, { type: 'paragraph', attrs: {}, content: [null, tag(x!)] }] }] },
      ]),
      { type: 'paragraph', attrs: { id: 'p-y' }, content: [{ type: 'text' }, tag(y!)] },
    ],
  } as unknown as Json, member);
  await drain();
  assert.deepEqual(await linksFor(x!, id), [anchored(id, 'bq-m')]);
  assert.deepEqual(await linksFor(y!, id), [anchored(id, 'p-y')]);
});

test('content that changes, or stops being an object, between publication and delivery never throws and never yields a bad link', { skip }, async () => {
  // Ambiguity: the spec doesn't say whether the anchor is fixed at publication or read at delivery. Either block is
  // accepted; a suppressed delivery (nothing sent) is accepted too. What is not accepted: a throw, two notices, or a
  // link that is neither plain nor a valid ?block=.
  const { member } = fx.people;
  const [x, y] = await newMembers(2);
  const validLink = (documentId: string) => new RegExp(`^/d/${documentId}(\\?block=[A-Za-z0-9_-]{1,64})?$`);

  const moved = await newDoc('Moving plan');
  await store(moved, docOf(p('p-old', tag(x!))), member);
  await runQueued(['native-mention-publish']);
  await fx.client.query('UPDATE documents SET content_json = $2::jsonb WHERE id = $1',
    [moved, JSON.stringify(docOf(p('p-new', tag(x!)), p('p-old', text('Was here'))))]);
  await runQueued(['native-mention-deliver']);
  const movedLinks = await linksFor(x!, moved);
  assert.ok(movedLinks.length <= 1, JSON.stringify(movedLinks));
  if (movedLinks.length === 1) assert.ok([anchored(moved, 'p-old'), anchored(moved, 'p-new')].includes(movedLinks[0]!), movedLinks[0]);

  const broken = await newDoc('Broken plan');
  await store(broken, docOf(p('p-was', tag(y!))), member);
  await runQueued(['native-mention-publish']);
  let replaced = true;
  try {
    await fx.client.query(`UPDATE documents SET content_json = '"just a string"'::jsonb WHERE id = $1`, [broken]);
  } catch {
    replaced = false; // a constraint keeps content_json an object: nothing more to test here
  }
  await runQueued(['native-mention-deliver']);
  const brokenLinks = await linksFor(y!, broken);
  assert.ok(brokenLinks.length <= 1, JSON.stringify(brokenLinks));
  if (brokenLinks.length === 1) {
    assert.match(brokenLinks[0]!, validLink(broken));
    assert.ok([plainLink(broken), anchored(broken, 'p-was')].includes(brokenLinks[0]!), brokenLinks[0]);
  }
  if (replaced) {
    // And an array, for good measure, on a fresh delivery.
    const arrayDoc = await newDoc('Array plan');
    const [z] = await newMembers(1);
    await store(arrayDoc, docOf(p('p-arr-was', tag(z!))), member);
    await runQueued(['native-mention-publish']);
    await fx.client.query(`UPDATE documents SET content_json = '[{"type":"paragraph","attrs":{"id":"p-in-array"}}]'::jsonb WHERE id = $1`, [arrayDoc]);
    await runQueued(['native-mention-deliver']);
    const arrayLinks = await linksFor(z!, arrayDoc);
    assert.ok(arrayLinks.length <= 1);
    if (arrayLinks.length === 1) assert.ok([plainLink(arrayDoc), anchored(arrayDoc, 'p-arr-was')].includes(arrayLinks[0]!), arrayLinks[0]);
  }
});
