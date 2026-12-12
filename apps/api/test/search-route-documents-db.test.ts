/**
 * GET /api/search's documents group, which the command palette lists
 * (Connected Documents, plan Task A2): a document is found by its text or by
 * its title, the start of a title included ("Ret" finds "Retro notes"),
 * ranked title-prefix first, then full-text rank, then newest, at most 8.
 * Only documents the caller can open are found, through either match
 * (lib/document-access.ts); a deleted document never is.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/search-route-documents-db.test.ts
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { closeDb } from '../src/lib/db.js';
import * as searchRoute from '../src/routes/search.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
/** The member's My drive: nobody else can open what is in it. */
let membersDrive: string;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('a2-search', { routes: [{ path: '/api/search', app: searchRoute.searchRoutes }] });
  membersDrive = await fx.insertDrive({ kind: 'personal', ownerUserId: fx.people.member });
});

after(async () => {
  if (skip) return;
  if (fx) await fx.teardown();
  await closeDb();
});

type DocumentHit = { id: string; title: string; icon: string | null; url: string };
type SearchBody = { documents: DocumentHit[] };

const docJson = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

async function searchAs(userId: string, q: string): Promise<SearchBody> {
  const res = await fx.request(userId, 'GET', `/api/search?q=${encodeURIComponent(q)}`);
  assert.equal(res.status, 200);
  return await res.json() as SearchBody;
}

const found = async (userId: string, q: string) => (await searchAs(userId, q)).documents.map((row) => row.id);

/** Sets a document's updated_at `minutesAgo` minutes in the past. */
async function touch(documentId: string, minutesAgo: number): Promise<void> {
  await fx.client.query(`UPDATE documents SET updated_at = now() - make_interval(mins => $2::int) WHERE id = $1`, [documentId, minutesAgo]);
}

test('typing the start of a title ("Ret") finds "Retro notes"; a word from the body still finds it', { skip }, async () => {
  const { member } = fx.people;
  const retro = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Retro notes', json: docJson('we walked through the quarterly roadmap') });

  assert.deepEqual(await found(member, 'Ret'), [retro]);
  assert.deepEqual(await found(member, 'ret'), [retro], 'the start of a title, in any case');
  assert.deepEqual(await found(member, '  Ret  '), [retro], 'the query is trimmed');
  assert.deepEqual(await found(member, 'tro no'), [retro], 'any part of the title');
  assert.deepEqual(await found(member, 'roadmap'), [retro], 'a word from the body');

  const [hit] = (await searchAs(member, 'Ret')).documents;
  assert.equal(hit!.title, 'Retro notes');
  assert.equal(hit!.url, `/d/${retro}`);
});

test('%, _ and \\ in the query match themselves, not every title', { skip }, async () => {
  const { member } = fx.people;
  const insert = (title: string) => fx.insertDocument({ driveId: fx.workspaceDriveId, title });
  const hundred = await insert('100% done');
  const fiftyOff = await insert('50% off');
  const aFifty = await insert('a 50% thing');
  await insert('500 items');
  const snake = await insert('snake_case zebra');
  await insert('snakeXcase zebra');
  const slash = await insert('back\\slash path');
  await insert('backslash path');

  assert.deepEqual((await found(member, '%')).sort(), [hundred, fiftyOff, aFifty].sort(), 'a % only where the title has one');
  assert.deepEqual(await found(member, '50%'), [fiftyOff, aFifty], '"50%" is not "50" followed by anything; its start comes first');
  assert.deepEqual(await found(member, '_'), [snake]);
  assert.deepEqual(await found(member, 'e_c'), [snake], 'an _ is not any one character');
  assert.deepEqual(await found(member, '\\'), [slash]);
  assert.deepEqual(await found(member, 'k\\s'), [slash]);
});

test('a person who can\'t open a document never sees its title: it isn\'t found by title or by text', { skip }, async () => {
  const { member, member2, guest, outsider } = fx.people;
  const hidden = await fx.insertDocument({ driveId: membersDrive, title: 'Hidden ledger', json: docJson('confidential budget figures') });

  for (const q of ['Hid', 'hidden led', 'confidential']) {
    assert.deepEqual(await found(member, q), [hidden], `the owner finds it by "${q}"`);
    for (const [name, userId] of [['member2', member2], ['guest', guest], ['outsider', outsider]] as const) {
      const body = await searchAs(userId, q);
      assert.deepEqual(body.documents, [], `${name} doesn't find it by "${q}"`);
      assert.ok(!JSON.stringify(body).includes('Hidden ledger'), `${name} never sees the title for "${q}"`);
      assert.deepEqual(await searchRoute.searchRouteDocumentsQuery({ orgId: fx.orgId, userId, q }), [], `${name}, the query itself, "${q}"`);
    }
  }
});

test('a guest finds only the documents shared with them; a deleted document is never found', { skip }, async () => {
  const { member, guest } = fx.people;
  const shared = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Guestbook shared', json: docJson('visitor welcome') });
  await fx.share(shared, { user: guest }, 'view');
  const unshared = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Guestbook private', json: docJson('visitor welcome') });
  await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Guestbook removed', json: docJson('visitor welcome'), deleted: true });

  assert.deepEqual(await found(guest, 'Guestb'), [shared], 'by title');
  assert.deepEqual(await found(guest, 'visitor'), [shared], 'by text');
  assert.deepEqual((await found(member, 'Guestb')).sort(), [shared, unshared].sort());
  assert.deepEqual((await found(member, 'visitor')).sort(), [shared, unshared].sort());

  // Deleted after it was found: gone by title and by text, for everyone.
  await fx.client.query('UPDATE documents SET is_deleted = true, deleted_at = now() WHERE id = $1', [shared]);
  assert.deepEqual(await found(guest, 'Guestb'), []);
  assert.deepEqual(await found(guest, 'visitor'), []);
  assert.deepEqual(await found(member, 'Guestb'), [unshared]);
  assert.deepEqual(await found(member, 'removed'), []);
});

test('a title that starts with the query comes first, then the full-text rank, then the newest', { skip }, async () => {
  const { member } = fx.people;
  const insert = async (title: string, body: string, minutesAgo: number) => {
    const id = await fx.insertDocument({ driveId: fx.workspaceDriveId, title, json: docJson(body) });
    await touch(id, minutesAgo);
    return id;
  };
  const review = await insert('Kayak review', 'a day out', 3 * 1440);         // starts with it; a title word
  const kayaking = await insert('Kayaking day', 'a day out', 1440);           // starts with it; no word
  const kayaker = await insert('Kayaker sync', 'a day out', 1);               // starts with it; no word; newest
  const rental = await insert('Rental kayak', 'a day out', 5 * 1440);         // a title word: ranks above a body word
  const tripNew = await insert('Trip notes', 'bring the kayak', 60);          // a body word
  const tripOld = await insert('Trip notes', 'bring the kayak', 2 * 1440);    // the same rank, older
  await insert('Trip notes', 'bring the canoe', 0);
  await fx.client.query(`UPDATE documents SET icon = '🛶' WHERE id = $1`, [review]);

  assert.deepEqual(await found(member, 'kayak'), [review, kayaker, kayaking, rental, tripNew, tripOld]);
  assert.deepEqual(await found(member, 'KAYAK'), [review, kayaker, kayaking, rental, tripNew, tripOld]);
  // No full-text match for "kay": the titles that start with it, newest first, then the one that has it.
  assert.deepEqual(await found(member, ' kay'), [kayaker, kayaking, review, rental]);
  assert.equal((await searchAs(member, 'kayak')).documents[0]!.icon, '🛶');

  // The route answers with its query's rows, in its order.
  const direct = await searchRoute.searchRouteDocumentsQuery({ orgId: fx.orgId, userId: member, q: 'kayak' });
  assert.deepEqual(direct.map((row) => row.id), await found(member, 'kayak'));
});

test('at most 8 documents, or the limit given', { skip }, async () => {
  const { member } = fx.people;
  for (let at = 0; at < 10; at += 1) await fx.insertDocument({ driveId: fx.workspaceDriveId, title: `Limitword ${at}` });
  assert.equal((await found(member, 'Limitw')).length, 8);
  assert.equal((await searchRoute.searchRouteDocumentsQuery({ orgId: fx.orgId, userId: member, q: 'Limitw' })).length, 8);
  assert.equal((await searchRoute.searchRouteDocumentsQuery({ orgId: fx.orgId, userId: member, q: 'Limitw', limit: 3 })).length, 3);
});

test('the planning test\'s search statement is the route\'s own query', async () => {
  const source = await readFile(fileURLToPath(new URL('./document-access-planning-db.test.ts', import.meta.url)), 'utf8');
  const entries = source.match(/\['search',[^\]]*\]/g) ?? [];
  assert.equal(entries.length, 1, 'one search statement');
  assert.match(entries[0]!, /^\['search', searchRouteDocumentsQuery\(\{[^}]*\}\)\.toSQL\(\)\]$/);
  assert.match(source, /import \{[^}]*\bsearchRouteDocumentsQuery\b[^}]*\} from '\.\.\/src\/routes\/search\.js';/);
});
