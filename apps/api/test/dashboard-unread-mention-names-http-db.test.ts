/**
 * Lane SECFIX: the dashboard's Unread card previews the last message of each
 * chat with unread messages. GET /api/dashboard sent the first 80 characters
 * of the stored text, so a mention showed as `[[deft:person:…]]`, often cut in
 * half. It now sends the names its reader may be told, by the Inbox's rule
 * (lib/mention-preview-text.ts), and cuts to 80 characters after naming:
 *
 * - `@Name` for a person the reader can see, the kind (`@Person`, `@Task`)
 *   for anyone or anything else: a guest is told no more than the chat tells;
 * - a mention that would cross character 80 is shown whole or not at all;
 * - a person who is unknown or no longer in the workspace reads as the Inbox
 *   shows them.
 *
 * Run: pnpm --filter @deft/api test test/dashboard-unread-mention-names-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { closeDb } = await import('../src/lib/db.js');
const { dashboardRoutes } = await import('../src/routes/dashboard.js');
const { mentionPreviewTexts } = await import('../src/lib/mention-preview-text.js');

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().replace(/-/g, '').slice(0, 10);
let fx: DrivesFixture;
let task: string;
let taskLabel: string;
let chats = 0;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('dashunread', { routes: [{ path: '/api/dashboard', app: dashboardRoutes }] });
  const project = randomUUID();
  const prefix = `DU${run.slice(0, 6).toUpperCase()}`;
  task = randomUUID();
  taskLabel = `${prefix}-1 · Renew the lease`;
  await fx.client.query('INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, $5)',
    [project, fx.orgId, 'Unread names', prefix, fx.people.admin]);
  await fx.client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by)
    VALUES ($1, $2, $3, 1, 'Renew the lease', 'todo', 'p2', $4)`, [task, fx.orgId, project, fx.people.admin]);
});

after(async () => {
  if (skip) return;
  if (fx) {
    const orgs = [[fx.orgId, fx.otherOrgId]];
    for (const table of ['messages', 'tasks', 'projects']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
    }
    await fx.teardown();
  }
  await closeDb();
});

const person = (id: string) => `[[deft:person:${id}]]`;
const RAW_TOKEN = /\[\[|deft:/;

/** A chat of its own for `members`, with `content` as its only message, sent by `author`. */
async function chat(members: string[], author: string, content: string): Promise<string> {
  const id = randomUUID();
  chats += 1;
  await fx.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)',
    [id, fx.orgId, `unread-${run}-${chats}`, 'public', author]);
  for (const user of new Set([...members, author])) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  }
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [randomUUID(), fx.orgId, id, author, content]);
  return id;
}

type Unread = { space_id: string; unread_count: number; last_message: string | null; last_message_by: string | null };

/** The reader's Unread card row for `spaceId`, from GET /api/dashboard. */
async function unread(reader: string, spaceId: string): Promise<Unread> {
  const response = await fx.request(reader, 'GET', '/api/dashboard');
  assert.equal(response.status, 200, await response.clone().text());
  const { unread_spaces: rows } = await response.json() as { unread_spaces: Unread[] };
  const row = rows.find((candidate) => candidate.space_id === spaceId);
  assert(row, 'the chat is on the reader\'s Unread card');
  return row;
}

test('(a) a mention on the Unread card reads as the name its reader may be told, never as the stored token', { skip }, async () => {
  const { admin, member, member2, guest } = fx.people;
  const content = `Ping ${person(admin)} and @${person(member)} about [[deft:task:${task}]].`;
  const space = await chat([member, guest], member2, content);

  // A member sees everyone in the workspace and the task.
  const forMember = await unread(member, space);
  assert.equal(forMember.last_message, `Ping @admin and @member about @${taskLabel}.`);
  assert.equal(forMember.last_message_by, 'member2');
  assert.equal(forMember.unread_count, 1);
  // A guest shares a chat with the member but none with the admin, and cannot see the task.
  assert.equal((await unread(guest, space)).last_message, 'Ping @Person and @member about @Task.');
});

test('(b) a mention that would cross character 80 comes out whole or not at all', { skip }, async () => {
  const { admin, member, member2 } = fx.people;
  const crossing = (lead: number) => `${'x'.repeat(lead)} ${person(admin)} and more`;
  // The old preview, the first 80 stored characters, ended inside the token in each case.
  for (const lead of [40, 60, 70, 75]) {
    const old = crossing(lead).slice(0, 80);
    assert.ok(old.includes('[[') && !old.includes(']]'), `lead ${lead}: the stored token crosses character 80`);
  }
  // "@admin" fits within 80 shown characters: it is whole, and the text after it runs up to the limit, which
  // leaves room for the "…" that marks a cut (the preview is the push alert's plain text, lib/message-preview-text.ts).
  assert.equal((await unread(member, await chat([member], member2, crossing(40)))).last_message, `${'x'.repeat(40)} @admin and more`);
  assert.equal((await unread(member, await chat([member], member2, crossing(70)))).last_message, `${'x'.repeat(70)} @admin a…`);
  // It does not fit: it is left out, with the space before it.
  assert.equal((await unread(member, await chat([member], member2, crossing(75)))).last_message, `${'x'.repeat(75)}…`);

  for (const lead of [40, 60, 70, 73, 74, 75, 79, 80, 120]) {
    const shown = (await unread(member, await chat([member], member2, crossing(lead)))).last_message!;
    assert.ok(shown.length <= 80, `lead ${lead}: at most 80 characters`);
    assert.doesNotMatch(shown, RAW_TOKEN, `lead ${lead}: nothing of the stored token`);
    assert.equal(shown.includes('@'), shown.includes('@admin'), `lead ${lead}: the name is whole or absent`);
  }

  // A message with no mention is its first 79 characters and "…"; one that fits is whole, with no "…".
  assert.equal((await unread(member, await chat([member], member2, 'y'.repeat(200)))).last_message, `${'y'.repeat(79)}…`);
  assert.equal((await unread(member, await chat([member], member2, 'z'.repeat(80)))).last_message, 'z'.repeat(80));
  assert.equal((await unread(member, await chat([member], member2, 'Lunch at one?'))).last_message, 'Lunch at one?');
});

test('(c) a person who is unknown, or no longer in the workspace, reads as the Inbox shows them', { skip }, async () => {
  const { member, member2 } = fx.people;
  const reader = { orgId: fx.orgId, userId: member };
  // An id that names nobody.
  const nobody = `Ask ${person(randomUUID())} first`;
  const [inboxNobody] = await mentionPreviewTexts(reader, [nobody]);
  assert.equal(inboxNobody, 'Ask @Person first');
  assert.equal((await unread(member, await chat([member], member2, nobody))).last_message, inboxNobody);

  // Someone who has left the workspace.
  const left = await fx.addPerson({ active: false });
  const gone = `Thanks ${person(left)} for the notes`;
  const [inboxGone] = await mentionPreviewTexts(reader, [gone]);
  assert.equal(inboxGone, 'Thanks @Person for the notes');
  assert.equal((await unread(member, await chat([member], member2, gone))).last_message, inboxGone);

  // Someone of another workspace is nobody here.
  const foreign = `Loop in ${person(fx.people.outsider)} too`;
  assert.equal((await unread(member, await chat([member], member2, foreign))).last_message, 'Loop in @Person too');
});
