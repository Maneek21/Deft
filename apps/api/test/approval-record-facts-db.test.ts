/**
 * What the card of an agent's change to an app record names (lib/approval-record-facts.ts): the app, the record, the
 * people and the linked records, only as the person who looks at it may read them; and "asked" only when somebody did.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import type { DeftModuleManifest } from '@deft/shared/modules';
import { closeDb, db } from '../src/lib/db.js';
import { approvalReviewFacts } from '../src/lib/approval-review-facts.js';
import { recordActionFacts } from '../src/lib/approval-record-facts.js';
import { archiveModuleRecord, createModuleRecord, humanModuleActor, installModuleFromManifest, updateModuleInstallation } from '../src/lib/module-service.js';
import { MODULE_MCP_WRITE_TOOLS } from '../src/lib/mcp-tools/modules.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { dropAppRecords } from './fixtures/app-records.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { agentMayChangeRecords } from './fixtures/agent-may-change-records.js';

const options = { skip: !safeTestDatabaseUrl() };
const MANIFEST = {
  schema_version: '1', id: 'workspace.calendar', slug: 'content', version: '1.0.0', name: 'Content calendar',
  collections: [{
    key: 'pieces', name: 'Pieces', singular_name: 'Piece',
    fields: [
      { key: 'title', label: 'Title', type: 'text', required: true },
      { key: 'author', label: 'Author', type: 'member', required: false },
      { key: 'brief', label: 'Brief', type: 'long_text', required: false },
      { key: 'renews_on', label: 'Renews on', type: 'date', required: false },
      { key: 'state', label: 'Where it stands', type: 'single_select', required: false, options: [{ value: 'on', label: 'Running' }, { value: 'paused', label: 'Paused' }, { value: 'ended', label: 'Ended' }] },
      { key: 'campaign', label: 'Campaign', type: 'relation', target_collection: 'campaigns', required: false },
    ],
    search: { title_field: 'title', subtitle_fields: [], fields: ['title'] },
  }, {
    key: 'campaigns', name: 'Campaigns', fields: [{ key: 'title', label: 'Title', type: 'text', required: true }],
    search: { title_field: 'title', subtitle_fields: [], fields: ['title'] },
  }],
} as unknown as DeftModuleManifest;

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: ReturnType<typeof humanModuleActor>;
let ownerId = '', priya = '', tom = '', guest = '', digest = '', piece = '', spring = '', summer = '';
let agent: { id: string; userId: string; name: string };

const FIELDS = { title: { label: 'Title', type: 'text' }, author: { label: 'Author', type: 'member' }, brief: { label: 'Brief', type: 'long_text' }, campaign: { label: 'Campaign', type: 'relation' } };
const factsOf = async (id: string, viewer = ownerId, role = 'owner') => (await approvalReviewFacts({ id: viewer, org_id: ws.orgId, role }, [id])).get(id)!;
async function propose(tool: string, args: Record<string, unknown>): Promise<string> {
  const answer = await MODULE_MCP_WRITE_TOOLS[tool]!({ expected_manifest_digest: digest, idempotency_key: randomUUID(), ...args }, {
    org_id: ws.orgId, employee_id: agent.id, employee_slug: agent.name, trust_level: 'conservative',
  });
  const { approval_id: id } = JSON.parse(answer.content[0]!.text) as { approval_id?: string };
  assert.ok(id, answer.content[0]!.text);
  return id;
}
const record = async (collection: string, data: Record<string, unknown>, relations: Record<string, string[]> = {}) => (await createModuleRecord(owner, {
  module_id: MANIFEST.id, collection_key: collection, data: data as never, relations, expected_manifest_digest: digest, idempotency_key: randomUUID(),
})).mutation.record_id;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Record cards');
  ownerId = await ws.person('Maya Lind', 'owner');
  priya = await ws.person('Priya Nair');
  tom = await ws.person('Tom Berg');
  guest = await ws.person('Gil Arnaud', 'guest');
  // Private: its owner reviews what it proposes, and has asked for nothing.
  agent = await ws.agent('Otto', ownerId, { preset: 'private' });
  await agentMayChangeRecords(ws.orgId, agent.id);
  owner = humanModuleActor({ orgId: ws.orgId, userId: ownerId, role: 'owner', source: 'rest' });
  digest = (await installModuleFromManifest(owner, MANIFEST, { source: 'sideloaded' })).manifest_digest;
  await updateModuleInstallation(owner, 'content', { agent_access: 'write' });
  spring = await record('campaigns', { title: 'Spring sale' });
  summer = await record('campaigns', { title: 'Meet the studio' });
  piece = await record('pieces', { title: 'How we plan a calmer checkout', author: tom }, { campaign: [spring] });
});

after(async () => {
  if (ws) { await dropAppRecords(ws); await ws.drop(); }
  await closeDb();
});

test('a change names the app, the record, the people and the links, with the values it replaces', options, async () => {
  const id = await propose('module_record_update', { record_id: piece, patch: { author: priya }, relations: { campaign: [summer] }, expected_revision: 1 });
  const facts = await factsOf(id);
  assert.deepEqual(facts.target, { kind: 'place', id: piece, name: 'Content calendar', record: 'How we plan a calmer checkout' });
  assert.deepEqual(facts.record_facts, {
    names: { [priya]: 'Priya Nair', [tom]: 'Tom Berg', [spring]: 'Spring sale', [summer]: 'Meet the studio' },
    before: { author: tom, campaign: [spring] },
    fields: { author: FIELDS.author, campaign: FIELDS.campaign },
  });
});

test('the fields of a change and the choices it holds are given as the app calls them, to a reader of the app', options, async () => {
  const contract = await record('pieces', { title: 'Hosting', renews_on: '2027-01-15', state: 'on' });
  const params = { record_id: contract, patch: { renews_on: '2027-02-15', state: 'paused' }, expected_revision: 1 };
  assert.deepEqual((await factsOf(await propose('module_record_update', params))).record_facts, {
    names: {}, before: { renews_on: '2027-01-15', state: 'on' },
    fields: { renews_on: { label: 'Renews on', type: 'date' }, state: { label: 'Where it stands', type: 'single_select', options: [{ value: 'on', label: 'Running' }, { value: 'paused', label: 'Paused' }] } },
  });
  const row = { id: 'a', action: 'module_record_update', approval_status: 'pending', params };
  const seen = async (role: string) => (await recordActionFacts({ id: guest, org_id: ws.orgId, role }, [row], async () => new Map())).get('a')!.record_facts.fields;
  assert.equal(await seen('guest'), undefined);
});

test('archive names its record, and a new record names its people and links', options, async () => {
  const archive = await factsOf(await propose('module_record_archive', { record_id: piece, expected_revision: 1 }));
  assert.deepEqual([archive.target?.name, archive.target?.kind === 'place' && archive.target.record], ['Content calendar', 'How we plan a calmer checkout']);
  const created = await factsOf(await propose('module_record_create', {
    module_id: MANIFEST.id, collection_key: 'pieces', data: { title: 'New', author: priya }, relations: { campaign: [summer] },
  }));
  assert.equal(created.target?.name, 'Content calendar');
  assert.deepEqual(created.record_facts, { names: { [priya]: 'Priya Nair', [summer]: 'Meet the studio' }, fields: { title: FIELDS.title, author: FIELDS.author, campaign: FIELDS.campaign } });
});

test('a cleared field gives the value it loses, and its person by name', options, async () => {
  const facts = await factsOf(await propose('module_record_update', { record_id: piece, patch: { title: 'New title' }, unset_fields: ['author', 'brief'], expected_revision: 1 }));
  assert.deepEqual(facts.record_facts, { names: { [tom]: 'Tom Berg' }, before: { title: 'How we plan a calmer checkout', author: tom },
    fields: { title: FIELDS.title, author: FIELDS.author, brief: FIELDS.brief } }, 'the brief was empty');
});

test('nobody is said to have asked unless the server recorded a request', options, async () => {
  const id = await propose('module_record_archive', { record_id: piece, expected_revision: 1 });
  assert.equal((await factsOf(id)).asked, false);
  // A message to the agent that the server delivered, and that the proposal answers.
  const room = await ws.room('dm', [ownerId, agent.userId]);
  const message = await ws.say(room, ownerId, 'archive the checkout piece');
  const event = randomUUID();
  await ws.run(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, status, idempotency_key, payload, created_at)
    VALUES (${event}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${room}, ${ownerId}, 'delivered', ${`message:${message}:employee:${agent.id}`}, '{"author_role":"owner"}'::jsonb, now() - interval '1 minute')`);
  await ws.run(sql`UPDATE agent_actions SET channel_event_id = ${event} WHERE id = ${id}`);
  const asked = await factsOf(id);
  assert.deepEqual([asked.asked, asked.requested_by_name], [undefined, 'Maya Lind']);
});

test('what this reader may not read is not named: a guest, a closed app, an archived record, another workspace', options, async () => {
  const rows = [{ id: 'a', action: 'module_record_update', approval_status: 'pending', params: { record_id: piece, patch: { author: priya }, relations: { campaign: [summer] } } }];
  const nobody = async () => new Map<string, string>();
  const seen = async (viewer: { id: string; org_id: string; role: string | null }) => (await recordActionFacts(viewer, rows, nobody)).get('a')!;
  const hidden = { target: null, record_facts: { names: { [priya]: null, [summer]: null } } };
  assert.deepEqual(await seen({ id: guest, org_id: ws.orgId, role: 'guest' }), hidden);
  assert.deepEqual(await seen({ id: ownerId, org_id: ws.orgId, role: null }), hidden, 'somebody who left');
  assert.deepEqual(await seen({ id: ownerId, org_id: randomUUID(), role: 'owner' }), hidden, 'another workspace');

  const linked = await record('campaigns', { title: 'Gone soon' });
  const id = await propose('module_record_update', { record_id: piece, relations: { campaign: [linked] }, expected_revision: 1 });
  await archiveModuleRecord(owner, { record_id: linked, expected_revision: 1, expected_manifest_digest: digest });
  assert.equal((await factsOf(id)).record_facts?.names[linked], null, 'an archived record');

  const [action] = (await ws.run(sql`SELECT params FROM agent_actions WHERE id = ${id}`)).rows as Array<{ params: unknown }>;
  await updateModuleInstallation(owner, 'content', { enabled: false });
  // Turning the app off ends the proposal; a card that is still open keeps what it proposed.
  await ws.run(sql`UPDATE agent_actions SET approval_status = 'pending', params = ${JSON.stringify(action!.params)}::jsonb WHERE id = ${id}`);
  const off = await factsOf(id);
  assert.deepEqual([off.target, off.record_facts?.names[linked], off.record_facts?.before], [null, null, undefined], 'an app that is off');
});

/** The card of a new record while its app is on, and after the app was turned off under it. */
async function newRecordBeforeAndAfterOff() {
  await updateModuleInstallation(owner, 'content', { enabled: true });
  const id = await propose('module_record_create', { module_id: MANIFEST.id, collection_key: 'pieces', data: { title: 'New', author: priya } });
  const on = await factsOf(id);
  const [action] = (await ws.run(sql`SELECT params FROM agent_actions WHERE id = ${id}`)).rows as Array<{ params: unknown }>;
  await updateModuleInstallation(owner, 'content', { enabled: false });
  await ws.run(sql`UPDATE agent_actions SET approval_status = 'pending', params = ${JSON.stringify(action!.params)}::jsonb WHERE id = ${id}`);
  const off = await factsOf(id);
  await updateModuleInstallation(owner, 'content', { enabled: true });
  return { on, off };
}

test('without the app file what looks like an id is not looked up as a person', options, async () => {
  const { on, off } = await newRecordBeforeAndAfterOff();
  assert.deepEqual(on.record_facts, { names: { [priya]: 'Priya Nair' }, fields: { title: FIELDS.title, author: FIELDS.author } });
  // Priya is somebody this reader may see: it is the field that is not known.
  assert.deepEqual(off.record_facts, { names: { [priya]: null } });
});

test('the app of a new record is named from the file this reader may read, and else said to have no name here', options, async () => {
  const { on, off } = await newRecordBeforeAndAfterOff();
  assert.deepEqual(on.target, { kind: 'place', id: MANIFEST.id, name: 'Content calendar' });
  assert.deepEqual(off.target, { kind: 'place', id: '', name: null });
});

test('one broken app is not named, says so in the log in one line for each record, and leaves the other cards whole', options, async () => {
  const other = { ...MANIFEST, id: 'workspace.other', slug: 'other', name: 'Other app' } as DeftModuleManifest;
  const otherDigest = (await installModuleFromManifest(owner, other, { source: 'sideloaded' })).manifest_digest;
  await updateModuleInstallation(owner, 'other', { agent_access: 'write' });
  const create = await propose('module_record_create', { module_id: MANIFEST.id, collection_key: 'pieces', data: { title: 'Quiet words' } });
  const change = await propose('module_record_update', { record_id: piece, patch: { author: priya }, relations: { campaign: [summer] }, expected_revision: 1 });
  const whole = await propose('module_record_create', { module_id: other.id, collection_key: 'pieces', data: { title: 'Fine' }, expected_manifest_digest: otherDigest });
  const warnings: string[] = [];
  const warn = console.warn;
  const read = async () => {
    warnings.length = 0;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    try { return await approvalReviewFacts({ id: ownerId, org_id: ws.orgId, role: 'owner' }, [create, change, whole]); } finally { console.warn = warn; }
  };
  // A stored file never changes in Deft, so only a hand can break it: its digest is then wrong.
  const storedName = (name: string) => db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = 'replica'`);
    await tx.execute(sql`UPDATE module_versions SET manifest = manifest || ${JSON.stringify({ name })}::jsonb WHERE org_id = ${ws.orgId} AND manifest->>'id' = ${MANIFEST.id}`);
  });
  const quiet = (ids: number) => {
    assert.deepEqual([warnings.length, new Set(warnings).size], [ids, ids], warnings.join('; '));
    assert.doesNotMatch(warnings.join('; '), /Quiet words|calmer checkout|Meet the studio|Priya/);
  };

  await storedName('Changed by hand');
  const broken = await read();
  assert.deepEqual([broken.get(create)!.target, broken.get(change)!.target, broken.get(whole)!.target?.name], [{ kind: 'place', id: '', name: null }, null, 'Other app']);
  assert.deepEqual(broken.get(change)!.record_facts?.names, { [priya]: null, [summer]: null });
  quiet(3);
  await storedName(MANIFEST.name);

  // A record whose title cannot be made: here, one with a field that its app does not know.
  await ws.run(sql`UPDATE module_records SET data = data || '{"unknown_field":"x"}'::jsonb WHERE id = ${summer}`);
  const untitled = await read();
  assert.equal(untitled.get(change)!.record_facts?.names[summer], null);
  assert.equal(untitled.get(change)!.target?.name, 'Content calendar');
  quiet(1);
  await ws.run(sql`UPDATE module_records SET data = data - 'unknown_field' WHERE id = ${summer}`);
});
