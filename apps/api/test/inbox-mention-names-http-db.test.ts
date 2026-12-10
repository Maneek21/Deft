/**
 * Lane SECFIX (ASTRA-02): an Inbox row's preview is plain text, and a chat
 * message stores a mention as `[[deft:kind:id]]`. The preview showed that raw
 * text. It now shows the name its reader may be told, as the chat's chip does:
 *
 * - `@Name` for a person the reader can see, `@PREFIX-N · Title` for a task
 *   they can see, the title of a document or Knowledge page they can open;
 * - the kind (`@Person`, `@Task`, `@Document`, `@Wiki`) for anything else, so a
 *   preview never tells a guest a name the chat would not;
 * - nothing for a token cut off by the preview's length limit.
 *
 * Covered: GET /api/attention, the projection the socket and the personal MCP
 * use (projectAttentionItemsForReader), and the legacy GET /api/inbox
 * (notification bodies and the DM preview).
 *
 * Run: pnpm --filter @deft/api test test/inbox-mention-names-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { nativeMentionKey, nativeMentionRef, type NativeMentionRef } from '@deft/shared';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { closeDb } = await import('../src/lib/db.js');
const { attentionRoutes } = await import('../src/routes/attention.js');
const { inboxRoutes } = await import('../src/routes/inbox.js');
const { projectAttentionItemsForReader } = await import('../src/lib/attention.js');
const { MENTION_PREVIEW_REF_LIMIT, mentionPreviewTexts, withMentionNames } = await import('../src/lib/mention-preview-text.js');

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().replace(/-/g, '').slice(0, 10);
const RAW_TOKEN = /\[\[deft:/;
let fx: DrivesFixture;
let task: string;
let taskLabel: string;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('mentionnames', {
    routes: [{ path: '/api/attention', app: attentionRoutes }, { path: '/api/inbox', app: inboxRoutes }],
  });
  const project = randomUUID();
  const prefix = `MN${run.slice(0, 6).toUpperCase()}`;
  task = randomUUID();
  taskLabel = `${prefix}-1 · Renew the lease`;
  await fx.client.query('INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, $5)',
    [project, fx.orgId, 'Mention names', prefix, fx.people.admin]);
  await fx.client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by)
    VALUES ($1, $2, $3, 1, 'Renew the lease', 'todo', 'p2', $4)`, [task, fx.orgId, project, fx.people.admin]);
});

after(async () => {
  if (skip) return;
  if (fx) {
    const orgs = [[fx.orgId, fx.otherOrgId]];
    for (const table of ['attention_events', 'attention_items', 'notifications', 'messages', 'tasks', 'projects']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
    }
    await fx.teardown();
  }
  await closeDb();
});

const person = (id: string) => `[[deft:person:${id}]]`;

/** A chat message in `spaceId`, as `author` sent it. */
async function message(spaceId: string, author: string, content: string): Promise<string> {
  const id = randomUUID();
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [id, fx.orgId, spaceId, author, content]);
  return id;
}

/** The reader's Inbox item about a message, with the body its notice stored (the first 200 characters). */
async function mentionItem(reader: string, messageId: string, content: string): Promise<string> {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO attention_items (id, org_id, user_id, lane, kind, dedupe_key, source_type, source_id, title, body, state, last_event_at)
    VALUES ($1, $2, $3, 'needs_you', 'mention', $4, 'message', $5, 'member2 mentioned you', $6, 'open_unseen', now())`,
  [id, fx.orgId, reader, `mention:${messageId}:${id}`, messageId, content.slice(0, 200)]);
  return id;
}

async function attentionBody(reader: string, itemId: string): Promise<string | null | undefined> {
  const response = await fx.request(reader, 'GET', '/api/attention?limit=100');
  assert.equal(response.status, 200, await response.clone().text());
  const { items } = await response.json() as { items: Array<{ id: string; body: string | null }> };
  const item = items.find((candidate) => candidate.id === itemId);
  assert(item, 'the item is in the reader\'s Inbox');
  return item.body;
}

test('GET /api/attention: a preview names what its reader may see and gives the kind for the rest', { skip }, async () => {
  const { admin, member, member2, guest } = fx.people;
  const content = `Ping ${person(admin)} and @${person(member)} about [[deft:task:${task}]].`;
  assert(content.length <= 200, 'the whole message fits the stored preview');
  const sent = await message(fx.spaces.team, member2, content);

  // A member sees everyone in the workspace and the task.
  assert.equal(await attentionBody(member, await mentionItem(member, sent, content)), `Ping @admin and @member about @${taskLabel}.`);
  // A guest sees the people of their chats only (the admin is in none), and no task of an unshared project.
  assert.equal(await attentionBody(guest, await mentionItem(guest, sent, content)), 'Ping @Person and @member about @Task.');

  // An id that names nobody, or no page, is its kind for everyone.
  const missing = randomUUID();
  const unknown = `Then [[deft:person:${missing}]] and [[deft:wiki_page:${missing}]].`;
  const unknownSent = await message(fx.spaces.team, member2, unknown);
  assert.equal(await attentionBody(member, await mentionItem(member, unknownSent, unknown)), 'Then @Person and @Wiki.');
});

test('GET /api/attention: a token cut off at 200 characters is dropped, and text with no token is untouched', { skip }, async () => {
  const { admin, member, member2 } = fx.people;
  const lead = `${'x'.repeat(132)} ${person(admin)} `;
  const content = `${lead}${person(member)} and more`;
  assert(content.slice(0, 200).endsWith('[[deft:person:'), 'the stored preview ends inside the second token');
  const sent = await message(fx.spaces.team, member2, content);
  assert.equal(await attentionBody(member, await mentionItem(member, sent, content)), `${'x'.repeat(132)} @admin`);

  const plain = 'See [the notes](https://example.test) and array[0], or [[a wiki link]].';
  const plainSent = await message(fx.spaces.team, member2, plain);
  assert.equal(await attentionBody(member, await mentionItem(member, plainSent, plain)), plain);
});

test('the projection used by the socket and the personal MCP names mentions for each item\'s own reader', { skip }, async () => {
  const { admin, member, guest } = fx.people;
  const item = (reader: string, body: string | null) => ({
    id: randomUUID(), org_id: fx.orgId, user_id: reader, kind: 'mention', source_type: 'message', source_id: randomUUID(),
    title: 'member2 mentioned you', body, metadata: {},
  });
  const body = `Ask ${person(admin)} about [[deft:task:${task}]]`;
  const [forMember, forGuest, untouched, empty] = await projectAttentionItemsForReader([
    item(member, body), item(guest, body), item(member, 'No mention here'), item(guest, null),
  ]);
  assert.equal(forMember!.body, `Ask @admin about @${taskLabel}`);
  assert.equal(forGuest!.body, 'Ask @Person about @Task');
  assert.equal(untouched!.body, 'No mention here');
  assert.equal(empty!.body, null);
  // A reader of another workspace is told nothing about this one's people.
  const [foreign] = await projectAttentionItemsForReader([{ ...item(fx.people.outsider, body), org_id: fx.otherOrgId }]);
  assert.equal(foreign!.body, 'Ask @Person about @Task');
});

test('a document is named only for a reader who can open it', { skip }, async () => {
  const { member, member2 } = fx.people;
  const drive = await fx.insertDrive({ kind: 'personal', ownerUserId: member });
  const document = await fx.insertDocument({ driveId: drive, title: 'Lease terms' });
  const body = `Read [[deft:document:${document}]] first`;
  const item = (reader: string) => ({
    org_id: fx.orgId, user_id: reader, kind: 'mention', source_type: 'message', source_id: randomUUID(), title: 'x', body, metadata: {},
  });
  const before = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  try {
    const [own, other] = await projectAttentionItemsForReader([item(member), item(member2)]);
    assert.equal(own!.body, 'Read @Lease terms first');
    assert.equal(other!.body, 'Read @Document first');
  } finally {
    if (before === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = before;
  }
});

test('names are looked up once per reader, in small batches, and a failed lookup shows kinds, never the raw text', { skip }, async () => {
  const { admin, member, guest } = fx.people;
  const calls: Array<{ reader: string; keys: string[] }> = [];
  const resolver = async (reader: { orgId: string; userId: string }, refs: NativeMentionRef[]) => {
    calls.push({ reader: reader.userId, keys: refs.map(nativeMentionKey) });
    return refs.map((ref) => ({ ref, state: 'available' as const, label: `${ref.resource_id} for ${reader.userId}` }));
  };
  const item = (reader: string, body: string | null) => ({ org_id: fx.orgId, user_id: reader, body });
  const shown = await withMentionNames([
    item(member, `a ${person('p1')} b ${person('p2')}`), item(guest, `c ${person('p1')}`),
    item(member, `d ${person('p1')}`), item(member, 'no token'), item(guest, null),
  ], resolver);
  assert.deepEqual(shown.map((row) => row.body), [
    `a @p1 for ${member} b @p2 for ${member}`, `c @p1 for ${guest}`, `d @p1 for ${member}`, 'no token', null,
  ]);
  assert.deepEqual(calls, [{ reader: member, keys: ['person:p1', 'person:p2'] }, { reader: guest, keys: ['person:p1'] }]);

  // Nothing to name: the resolver is not asked.
  calls.length = 0;
  assert.deepEqual(await mentionPreviewTexts({ orgId: fx.orgId, userId: member }, ['plain', null, 'a [[wiki link]]'], resolver), ['plain', null, 'a [[wiki link]]']);
  assert.deepEqual(calls, []);

  // Batches of at most 25, one after another; beyond the limit a reference shows its kind.
  const many = Array.from({ length: MENTION_PREVIEW_REF_LIMIT + 5 }, (_, at) => person(`u${at}`)).join(' ');
  const [text] = await mentionPreviewTexts({ orgId: fx.orgId, userId: member }, [many], resolver);
  assert(calls.length > 1 && calls.every((call) => call.keys.length <= 25), 'small batches');
  assert.equal(calls.flatMap((call) => call.keys).length, MENTION_PREVIEW_REF_LIMIT);
  assert.equal(text!.split(' ').filter((word) => word === '@Person').length, 5);
  assert.equal(RAW_TOKEN.test(text!), false);

  // A lookup that fails (here on its second batch) keeps what it had and shows kinds for the rest.
  let asked = 0;
  const failing = async (reader: { orgId: string; userId: string }, refs: NativeMentionRef[]) => {
    if (++asked > 1) throw new Error('database unavailable');
    return resolver(reader, refs);
  };
  const [partial] = await mentionPreviewTexts({ orgId: fx.orgId, userId: member }, [many], failing);
  assert.equal(RAW_TOKEN.test(partial!), false);
  assert.match(partial!, new RegExp(`^@u0 for ${member} `));
  assert.match(partial!, / @Person$/);

  // A label is used only for the reference it was asked for.
  const wrong = async (_reader: unknown, refs: NativeMentionRef[]) => refs.map(() => ({
    ref: nativeMentionRef('person', admin), state: 'available' as const, label: 'Somebody else',
  }));
  assert.deepEqual(await mentionPreviewTexts({ orgId: fx.orgId, userId: member }, [`hi ${person('p9')}`], wrong), ['hi @Person']);
});

test('legacy GET /api/inbox: notification bodies and the DM preview name mentions the same way', { skip }, async () => {
  const { admin, member, member2, guest } = fx.people;
  const body = `Ping ${person(admin)} about [[deft:task:${task}]]`;
  const sent = await message(fx.spaces.team, member2, body);
  const notice = async (reader: string) => {
    const id = randomUUID();
    await fx.client.query(`INSERT INTO notifications (id, org_id, user_id, type, title, body, link)
      VALUES ($1, $2, $3, 'mention', 'member2 mentioned you', $4, $5)`,
    [id, fx.orgId, reader, body, `/chat?space=${fx.spaces.team}&message=${sent}`]);
    return `notif:${id}`;
  };
  const dm = randomUUID();
  await fx.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)', [dm, fx.orgId, `dm-${run}`, 'dm', member2]);
  for (const user of [member, member2]) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), dm, user]);
  }
  await message(dm, member2, `Did ${person(admin)} reply about [[deft:task:${task}]]?`);

  const inbox = async (reader: string) => {
    const response = await fx.request(reader, 'GET', '/api/inbox?kind=mention,dm_unread&limit=100');
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json() as { items: Array<{ id: string; body: string | null; dm?: { last_message_preview: string | null } }> }).items;
  };
  const memberNotice = await notice(member);
  const guestNotice = await notice(guest);

  const memberItems = await inbox(member);
  assert.equal(memberItems.find((item) => item.id === memberNotice)?.body, `Ping @admin about @${taskLabel}`);
  const dmItem = memberItems.find((item) => item.id === `dm:${dm}`);
  assert.equal(dmItem?.body, `Did @admin reply about @${taskLabel}?`);
  assert.equal(dmItem?.dm?.last_message_preview, `Did @admin reply about @${taskLabel}?`);

  assert.equal((await inbox(guest)).find((item) => item.id === guestNotice)?.body, 'Ping @Person about @Task');
});

test('a name that is itself a mention token is never passed on as one, on either Inbox', { skip }, async () => {
  const { admin, member, member2 } = fx.people;
  // A name is its owner's text: one is a whole token for somebody else, one stops where a token could start.
  const tokenNamed = await fx.addPerson();
  const halfNamed = await fx.addPerson();
  await fx.client.query('UPDATE users SET name = $1 WHERE id = $2', [person(admin), tokenNamed]);
  await fx.client.query('UPDATE users SET name = $1 WHERE id = $2', ['Mallory [', halfNamed]);
  // The text after the second mention would finish the token its name started.
  const content = `Ask ${person(tokenNamed)} or ${person(halfNamed)}[deft:person:${admin}]] today`;
  assert(content.length <= 200, 'the whole message fits the stored preview');
  const sent = await message(fx.spaces.team, member2, content);
  const shown = `Ask @[deft:person:${admin}] or @Mallory[deft:person:${admin}]] today`;
  assert.doesNotMatch(shown, RAW_TOKEN);

  assert.equal(await attentionBody(member, await mentionItem(member, sent, content)), shown);

  const notice = randomUUID();
  await fx.client.query(`INSERT INTO notifications (id, org_id, user_id, type, title, body, link)
    VALUES ($1, $2, $3, 'mention', 'member2 mentioned you', $4, $5)`,
  [notice, fx.orgId, member, content, `/chat?space=${fx.spaces.team}&message=${sent}`]);
  const response = await fx.request(member, 'GET', '/api/inbox?kind=mention&limit=100');
  assert.equal(response.status, 200, await response.clone().text());
  const { items } = await response.json() as { items: Array<{ id: string; body: string | null }> };
  assert.equal(items.find((item) => item.id === `notif:${notice}`)?.body, shown);
});
