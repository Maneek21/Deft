/**
 * A CSV import asked of Defty is for workspace members, by the role they have
 * now, and its answer names an app only where everybody who reads it is one.
 * The same goes for the projects and people in its answer about a plan.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import type { DeftyAudience } from '../src/lib/defty-audience.js';
import { DEFTY_EMAIL } from '../src/lib/defty-identity.js';
import { compileMessageModuleCsvImport } from '../src/lib/module-csv-import.js';
import { humanModuleActor, installModuleFromManifest, updateModuleInstallation } from '../src/lib/module-service.js';
import { compileMessageWorkspacePlanImport } from '../src/lib/workspace-plan-import.js';
import { handleAgentReply } from '../src/workers/handlers/agent-reply.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().replaceAll('-', '').slice(0, 10);
const org = `csv-org-${run}`;
const [owner, member, guest, former] = ['owner', 'member', 'guest', 'former'].map((name) => `csv-${name}-${run}`) as [string, string, string, string];
const rooms = { direct: `csv-direct-${run}`, members: `csv-members-${run}`, withGuest: `csv-with-guest-${run}` };
const uploads = join(process.cwd(), 'uploads');
const stored: string[] = [];
const client = new pg.Client({ connectionString: url ?? undefined });
let defty = '';

const table = (key: string, name: string, singular: string) => ({
  key, name, singular_name: singular,
  fields: [{ key: 'name', label: 'Name', type: 'text', required: true }],
  views: [{ key: 'table', name: 'Table', type: 'table', fields: ['name'] }],
});

before(async () => {
  if (skip) return;
  await client.connect();
  await mkdir(uploads, { recursive: true });
  await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)', [org]);
  defty = (await client.query('SELECT id FROM users WHERE email = $1', [DEFTY_EMAIL])).rows[0]?.id ?? '';
  if (!defty) {
    defty = `csv-defty-${run}`;
    await client.query(`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, 'Defty', 'agent', true, true)`, [defty, DEFTY_EMAIL]);
  }
  for (const [id, role, active] of [[owner, 'owner', true], [member, 'member', true], [guest, 'guest', true], [former, 'member', false]] as const) {
    await client.query(`INSERT INTO users (id, email, name, email_verified) VALUES ($1, $1 || '@example.test', $1, true)`, [id]);
    await client.query('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), org, id, role, active]);
  }
  await client.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)`, [randomUUID(), org, defty]);
  for (const [room, type, people] of [[rooms.direct, 'dm', [member]], [rooms.members, 'private', [member, owner]], [rooms.withGuest, 'private', [member, guest]]] as const) {
    await client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $1, $3, $4)', [room, org, type, member]);
    for (const person of [...people, defty]) await client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), room, person]);
  }
  // Two people with one first name, and a project, that the guest does not know.
  for (const name of ['Robin Field', 'Robin Lake']) {
    const id = randomUUID();
    await client.query(`INSERT INTO users (id, email, name, email_verified) VALUES ($1, $1 || '@example.test', $2, true)`, [id, name]);
    await client.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)`, [randomUUID(), org, id]);
  }
  await client.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Harbour', 'HRB', $3)`, [randomUUID(), org, member]);
  const actor = humanModuleActor({ orgId: org, userId: owner, role: 'owner' });
  await installModuleFromManifest(actor, {
    schema_version: '1', id: `test.deft.stockroom${run}`, slug: 'stockroom', version: '1.0.0', name: 'Stockroom',
    collections: [table('pallets', 'Pallets', 'Pallet'), table('couriers', 'Couriers', 'Courier')],
  }, { source: 'sideloaded' });
  await updateModuleInstallation(actor, 'stockroom', { agent_access: 'write' });
});

after(async () => {
  for (const file of stored) await rm(join(uploads, file), { force: true });
  if (!skip) await client.end();
  await closeDb();
});

/** Somebody's message with a CSV on it. */
async function csvMessage(author: string, room: string, content: string, csv: string): Promise<string> {
  const id = randomUUID();
  await client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [id, org, room, author, content]);
  await writeFile(join(uploads, `${id}.csv`), csv, 'utf8');
  stored.push(`${id}.csv`);
  await client.query(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key, message_id)
    VALUES ($1, $2, $3, 'list.csv', 'text/csv', $4, $5, $6)`, [randomUUID(), org, author, Buffer.byteLength(csv), `${id}.csv`, id]);
  return id;
}

const ORDINARY = 'An ordinary answer.';

/** What Defty posts in the room for that message. */
async function answer(author: string, room: string, content: string, csv = 'Name\nFirst\n'): Promise<string> {
  const messageId = await csvMessage(author, room, content, csv);
  await handleAgentReply({
    id: randomUUID(), name: 'agent-reply', attempts: 0, data: { orgId: org, spaceId: room, messageId, userId: author, content },
  } as any, {
    io: null, compileDraft: async () => null,
    runQuery: async () => ({ text: ORDINARY, pendingActions: [], executedActions: [], citations: [], model: 'test', tokensIn: 1, tokensOut: 1, withheld: false }) as any,
  });
  const { rows } = await client.query('SELECT content FROM messages WHERE org_id = $1 AND space_id = $2 AND user_id = $3 ORDER BY created_at DESC, id DESC LIMIT 1', [org, room, defty]);
  return String(rows[0]?.content);
}

const EITHER = '@Defty import this CSV into Stockroom';
const PALLETS = '@Defty import this CSV into the pallets of Stockroom';

test('members are told which parts of an app fit, and why a file does not', { skip }, async () => {
  for (const room of [rooms.direct, rooms.members]) {
    assert.match(await answer(member, room, EITHER), /Choose one: Stockroom \/ \w+, Stockroom \/ \w+\./, room);
    assert.match(await answer(member, room, PALLETS, 'Shelf\nA1\n'), /'Shelf' is not a field in Pallets/, room);
    assert.match(await answer(member, room, PALLETS), /an import of 1 Pallets record from list\.csv/, room);
  }
});

test('where a guest reads the answer it names nothing of an app', { skip }, async () => {
  const unclear = await answer(member, rooms.withGuest, EITHER);
  assert.match(unclear, /The import target is ambiguous\. Name the app and its collection/);
  const unfit = await answer(member, rooms.withGuest, PALLETS, 'Shelf\nA1\n');
  assert.match(unfit, /This CSV does not fit/);
  const prepared = await answer(member, rooms.withGuest, PALLETS);
  assert.match(prepared, /an import of 1 record from list\.csv/);
  for (const said of [unclear, unfit, prepared]) assert.doesNotMatch(said, /Stockroom|Pallet|Courier/);
});

test('for a guest, or somebody who left, there is no import', { skip }, async () => {
  assert.equal((await answer(guest, rooms.withGuest, EITHER)).trim(), ORDINARY);
  for (const person of [guest, former]) {
    for (const promptContent of [EITHER, PALLETS]) {
      const messageId = await csvMessage(person, rooms.withGuest, promptContent, 'Name\nFirst\n');
      assert.equal(await compileMessageModuleCsvImport({ orgId: org, userId: person, messageId, promptContent }), null);
    }
  }
});

const PLAN = '@Defty set up this project plan';
const plan = (project: string, prefix: string, assignee = '') => `Project,Prefix,Task,Assignee\n${project},${prefix},First step,${assignee}\n`;

test('an answer about a plan names projects and people where every reader is a member', { skip }, async () => {
  for (const room of [rooms.direct, rooms.members]) {
    assert.match(await answer(member, room, PLAN, plan('Harbour', 'OTH')), /prefix does not match existing project HRB/, room);
    assert.match(await answer(member, room, PLAN, plan('Harbour', 'HRB', 'Robin')), /'Robin' is ambiguous: Robin \w+, Robin \w+/, room);
    assert.match(await answer(member, room, PLAN, plan('Beacon', 'BCN')), /1 task across 1 project from list\.csv for full review, including 1 new project\./, room);
  }
});

test('where a guest reads it, an answer about a plan says nothing of them', { skip }, async () => {
  for (const csv of [plan('Harbour', 'OTH'), plan('Harbour', 'HRB', 'Robin')]) {
    const said = await answer(member, rooms.withGuest, PLAN, csv);
    assert.match(said, /^I can't prepare this plan as it is\. Ask me in a direct message and I can say why\./);
    assert.doesNotMatch(said, /HRB|Harbour|Robin|Field|Lake/);
  }
  for (const csv of [plan('Beacon', 'BCN'), plan('Harbour', 'HRB')]) {
    const said = await answer(member, rooms.withGuest, PLAN, csv);
    assert.match(said, /1 task across 1 project from list\.csv for full review\./);
    assert.doesNotMatch(said, /new project|HRB|Harbour/);
  }
  // What is wrong with the file itself is said as before.
  assert.match(await answer(member, rooms.withGuest, PLAN, 'Project\nHarbour\n'), /requires Project and Task columns/);
});

test('who reads an answer changes its words, not what is prepared', { skip }, async () => {
  const read = (readerIds: string[], narrowReaderIds: string[]): DeftyAudience => ({
    orgId: org, conversationId: rooms.withGuest, askerId: member, shared: true, readerIds, narrowReaderIds, agentProjectScopes: [],
  });
  // A guest, an agent, and readers nobody could name.
  const others = [read([guest, member], [guest]), read([defty, member], [defty]), read([], [])];
  for (const csv of [plan('Harbour', 'HRB'), plan('Beacon', 'BCN')]) {
    const messageId = await csvMessage(member, rooms.withGuest, PLAN, csv);
    const prepare = async (readers: DeftyAudience | null) => {
      const draft = await compileMessageWorkspacePlanImport({ orgId: org, actorUserId: member, messageId, promptContent: PLAN, readers });
      return { summary: draft?.summary, actions: draft?.actions };
    };
    const alone = await prepare(null);
    assert.equal(alone.actions?.length, 1);
    for (const readers of others) {
      const prepared = await prepare(readers);
      assert.deepEqual(prepared.actions, alone.actions);
      assert.doesNotMatch(prepared.summary!, /new project/);
    }
  }
  // Nobody gives a guest the reason in a direct message, so they are not sent there.
  for (const [asker, said] of [[member, "I can't prepare this plan as it is. Ask me in a direct message and I can say why."], [guest, "I can't prepare this plan as it is."]] as const) {
    const messageId = await csvMessage(asker, rooms.withGuest, PLAN, plan('Harbour', 'OTH'));
    assert.equal((await compileMessageWorkspacePlanImport({ orgId: org, actorUserId: asker, messageId, promptContent: PLAN, readers: others[0] }))?.clarification, said);
  }
  const messageId = await csvMessage(member, rooms.withGuest, EITHER, 'Name\nFirst\n');
  for (const audience of others) {
    const draft = await compileMessageModuleCsvImport({ orgId: org, userId: member, messageId, promptContent: EITHER, audience });
    assert.match(draft?.clarification ?? '', /Name the app and its collection/);
  }
});
