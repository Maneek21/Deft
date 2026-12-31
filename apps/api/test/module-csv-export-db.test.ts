/** "Export this list" of an app: all records that match, as names and labels, only for those who may read the list. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { DeftModuleManifest } from '@deft/shared/modules';
import { moduleInstallations, resourceRelationSets } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { parseCsv } from '../src/lib/module-csv-import.js';
import { exporting, fileNamePart } from '../src/lib/task-csv-export.js';
import { archiveModuleRecord, createModuleRecord, humanModuleActor, installModuleFromManifest, readModuleListForExport, updateModuleInstallation, type ModuleInstallationView } from '../src/lib/module-service.js';
import { replaceResourceRelation } from '../src/lib/resource-relation-service.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { dropAppRecords } from './fixtures/app-records.js';
import { DAMAGED_MARK, damageAppFile } from './fixtures/damaged-app-file.js';
import { whileItWaits } from './fixtures/export-turns.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
const search = (field: string) => ({ title_field: field, subtitle_fields: [], fields: [field] });
const PLACES = {
  schema_version: '1', id: 'workspace.places', slug: 'places', version: '1.0.0', name: 'Places',
  collections: [{ key: 'places', name: 'Places', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }], search: search('name') }],
} as DeftModuleManifest;
const LOANS = {
  schema_version: '2', id: 'workspace.loans', slug: 'loans', version: '1.0.0', name: 'Loans',
  collections: [{
    key: 'loans', name: 'Loans & returns', search: { title_field: 'title', subtitle_fields: [], fields: ['title', 'notes'] },
    fields: [
      { key: 'title', label: 'Title', type: 'text', required: true },
      { key: 'notes', label: 'Notes, "all"', type: 'long_text' },
      { key: 'amount', label: 'Amount', type: 'number' },
      { key: 'paid', label: 'Paid', type: 'boolean' },
      { key: 'status', label: 'Status', type: 'single_select', options: [{ value: 'out', label: 'Handed out' }, { value: 'back', label: 'Back again' }] },
      { key: 'parts', label: 'Parts', type: 'multi_select', options: [{ value: 'lens', label: 'Long lens' }, { value: 'bag', label: 'Bag' }] },
      { key: 'words', label: 'Words', type: 'tags' },
      { key: 'due_on', label: 'Due on', type: 'date' },
      { key: 'seen_at', label: 'Seen at', type: 'datetime' },
      { key: 'who', label: 'Who', type: 'member' },
      { key: 'helpers', label: 'Helpers', type: 'member', multiple: true },
      { key: 'items', label: 'Items', type: 'relation', target_collection: 'items', multiple: true },
      { key: 'place', label: 'Place', type: 'resource_ref', target: { module_id: 'workspace.places', resource_type: 'places' } },
    ],
  }, { key: 'items', name: 'Items', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }], search: search('name') }],
} as unknown as DeftModuleManifest;

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let other: typeof ws;
const people: Record<string, string> = {};
let loans: ModuleInstallationView;
let places: ModuleInstallationView;
const actor = () => humanModuleActor({ orgId: ws.orgId, userId: people.owner!, role: 'owner', source: 'rest' });
const make = async (app: ModuleInstallationView, collection_key: string, data: Record<string, unknown>, relations: Record<string, string[]> = {}) =>
  (await createModuleRecord(actor(), { module_id: app.module_id, collection_key, data, relations, expected_manifest_digest: app.manifest_digest, idempotency_key: randomUUID() } as never)).record!.id;

/** The app as one person sees it. */
function as(userId: string, role = 'member', orgId = ws.orgId) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: userId, org_id: orgId, role, email: 'x@test.invalid', name: 'x' }); await next(); });
  app.route('/api/modules', moduleRoutes);
  return (what: 'export' | 'query', body: unknown, slug = 'loans') => app.request(`/api/modules/${slug}/records/${what}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
async function file(response: Response) {
  assert.equal(response.status, 200, response.status === 200 ? '' : await response.clone().text());
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], 'Excel reads UTF-8 by this mark');
  const text = new TextDecoder().decode(bytes);
  return { text, ...parseAny(text) };
}
/** Reads the file back without the 100-row limit of an import. */
function parseAny(text: string) {
  const rows: string[][] = [[]];
  for (const [, quoted, plain, end] of text.replace(/^\uFEFF/, '').matchAll(/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n)/g)) {
    rows.at(-1)!.push(quoted === undefined ? plain! : quoted.replaceAll('""', '"'));
    if (end === '\r\n') rows.push([]);
  }
  rows.pop();
  return { headers: rows[0]!, rows: rows.slice(1) };
}

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Loans');
  other = await createAgentAccessWorkspace('Another');
  people.owner = await ws.person('Olive Owner', 'owner');
  people.member = await ws.person('Mina Member');
  people.guest = await ws.person('Gus Guest', 'guest');
  people.left = await ws.person('Zoë Müller');
  people.outsider = await other.person('Otto Outsider', 'owner');
  places = await installModuleFromManifest(actor(), PLACES, { source: 'sideloaded' });
  loans = await installModuleFromManifest(actor(), LOANS, { source: 'sideloaded' });
  const camera = await make(loans, 'items', { name: 'Camera, big' });
  const tripod = await make(loans, 'items', { name: 'Tripod' });
  const studio = await make(places, 'places', { name: 'Studio Łódź' });
  const full = await make(loans, 'loans', {
    title: '=HYPERLINK("http://x.test","Preise, Größe")', notes: 'Line one, "quoted"\nline two\r\nline three', amount: -12.5, paid: true, status: 'out', parts: ['lens', 'bag'],
    words: ['spring', 'summer'], due_on: '2026-01-31', seen_at: '2026-01-31T23:30:00-08:00', who: people.left, helpers: [people.member, people.left],
  }, { items: [tripod, camera] });
  const ref = (installation: string, resource_type: string, resource_id: string) => ({
    schema_version: 'deft.resource_ref.v1', provider: { kind: 'module', provider_instance_id: installation }, resource_type, resource_id });
  await replaceResourceRelation(actor(), { schema_version: 'deft.resource_relation.v1', source: ref(loans.id, 'loans', full), relation_key: 'place',
    refs: [ref(places.id, 'places', studio)], expected_revision: 0, idempotency_key: randomUUID() });
  await ws.run(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${people.left}`);
  // 250 more, written as one: every fifth is back again.
  await ws.run(sql`INSERT INTO module_records (id, org_id, installation_id, collection_key, validated_version_id, data, search_title, search_text, created_by_actor_type, created_by_actor_id, updated_by_actor_type, updated_by_actor_id)
    SELECT gen_random_uuid()::text, r.org_id, r.installation_id, r.collection_key, r.validated_version_id,
      jsonb_build_object('title', 'Loan ' || lpad(n::text, 5, '0'), 'amount', n, 'status', CASE WHEN n % 5 = 0 THEN 'back' ELSE 'out' END, 'due_on', to_char(date '2026-01-01' + n, 'YYYY-MM-DD')),
      'Loan ' || lpad(n::text, 5, '0'), 'Loan ' || lpad(n::text, 5, '0'), 'human', ${people.owner}, 'human', ${people.owner}
    FROM module_records r, generate_series(1, 250) n WHERE r.id = ${full}`);
});

after(async () => {
  for (const one of [ws, other]) if (one) { await dropAppRecords(one); await one.drop(); }
  await closeDb();
});

const LIST = { collection_key: 'loans' };
const byTitle = { field: 'title', direction: 'asc' };

test('every field is a column by its label, and values are the names and labels people see', options, async () => {
  const response = await as(people.member!)('export', { ...LIST, search: 'HYPERLINK' });
  assert.match(response.headers.get('content-type')!, /^text\/csv; charset=utf-8$/);
  assert.match(response.headers.get('content-disposition')!, /^attachment; filename="loans-returns-\d{4}-\d{2}-\d{2}\.csv"/);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const { headers, rows, text } = await file(response);
  assert.deepEqual(headers, ['Title', 'Notes, "all"', 'Amount', 'Paid', 'Status', 'Parts', 'Words', 'Due on', 'Seen at', 'Who', 'Helpers', 'Items', 'Place']);
  assert.deepEqual(rows, [[
    `'=HYPERLINK("http://x.test","Preise, Größe")`, 'Line one, "quoted"\nline two\r\nline three', '-12.5', 'Yes', 'Handed out', 'Long lens; Bag',
    'spring; summer', '2026-01-31', '2026-01-31T23:30:00-08:00', 'Former member', 'Mina Member; Former member', 'Tripod; Camera, big', 'Studio Łódź',
  ]]);
  assert.deepEqual(parseCsv(text).rows, rows, 'the import that agents use reads the same cells');
});

test('the file names only the people the list names: who left or was never here is a former member', options, async () => {
  const person = as(people.member!);
  const title = 'Never here';
  const id = await make(loans, 'loans', { title, helpers: [people.owner, people.member] });
  await ws.run(sql`UPDATE module_records SET data = data || ${JSON.stringify({ who: people.outsider, helpers: [people.left, people.owner, people.outsider] })}::jsonb WHERE id = ${id}`);
  try {
    const listed = await (await person('query', { ...LIST, search: title })).json() as { records: Array<{ members: Array<{ field_key: string; members: Array<{ label: string }> }> }> };
    assert.deepEqual(listed.records[0]!.members.map((group) => group.members.map((one) => one.label)), [[], ['Olive Owner']]);
    const { rows, text } = await file(await person('export', { ...LIST, search: title }));
    assert.deepEqual(rows[0]!.slice(9, 11), ['Former member', 'Former member; Olive Owner; Former member']);
    assert.doesNotMatch(text, /Zoë|Otto/);
  } finally {
    await ws.run(sql`DELETE FROM module_mutation_receipts WHERE record_id = ${id}`);
    await ws.run(sql`DELETE FROM module_records WHERE id = ${id}`);
  }
});

test('a list whose name has no letters or digits is called list, and asks nothing about links to other apps', options, async () => {
  const signs = await installModuleFromManifest(actor(), {
    schema_version: '1', id: 'workspace.signs', slug: 'signs', version: '1.0.0', name: 'Signs',
    collections: [{ key: 'signs', name: '★ & ★', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }], search: search('name') }],
  } as DeftModuleManifest, { source: 'sideloaded' });
  await make(signs, 'signs', { name: 'Star' });
  const response = await as(people.member!)('export', { collection_key: 'signs' }, 'signs');
  assert.match(response.headers.get('content-disposition')!, /^attachment; filename="list-\d{4}-\d{2}-\d{2}\.csv"/);
  assert.deepEqual((await file(response)).rows, [['Star']]);

  // The tables that the rows of a list are read from.
  const tablesFor = async (module_id: string, collection_key: string) => {
    const tables: unknown[] = [];
    const watched = new Proxy(db, { get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (key !== 'select') return typeof value === 'function' ? value.bind(target) : value;
      return (...fields: []) => {
        const builder = target.select(...fields);
        const from = builder.from.bind(builder);
        builder.from = ((table: never) => { tables.push(table); return from(table); }) as typeof builder.from;
        return builder;
      };
    } });
    const list = await readModuleListForExport(watched, actor(), { module_id, collection_key, filters: [] }, 10);
    tables.length = 0;
    await list.rows(list.ids.slice(0, 1));
    return tables;
  };
  assert.equal((await tablesFor('workspace.signs', 'signs')).includes(resourceRelationSets), false);
  assert.equal((await tablesFor('workspace.loans', 'loans')).includes(resourceRelationSets), true);
});

test('a name without a letter or a digit is not the name of a file, whatever sign it leaves', () => {
  for (const name of ['\u2764\uFE0F', '\u2764\uFE0F \u2B50\uFE0F', '\u2605 & \u2605', '']) assert.equal(fileNamePart(name, 'list'), 'list', JSON.stringify(name));
  assert.equal(fileNamePart('\u2764\uFE0F'), 'project');
  for (const name of ['\u2764\uFE0F Loans', 'Loans \u2764\uFE0F', '\u2764\uFE0F\u200D\u{1F525} Loans']) assert.equal(fileNamePart(name, 'list'), 'loans', JSON.stringify(name));
  assert.equal(fileNamePart('Caf\u00e9 7', 'list'), 'caf\u00e9-7');
  assert.equal(fileNamePart('\u0928\u093f\u0927\u093f', 'list'), '\u0928\u093f\u0927\u093f', 'the marks of a script stay');
});

test('all pages are in the file, in the order of the list', options, async () => {
  const person = as(people.member!);
  for (const sort of [byTitle, { field: 'amount', direction: 'desc' }, undefined]) {
    const { rows } = await file(await person('export', { ...LIST, ...(sort && { sort }) }));
    assert.equal(rows.length, 251);
    const listed: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await (await person('query', { ...LIST, ...(sort && { sort }), limit: 50, ...(cursor && { cursor }) })).json() as { records: Array<{ data: { title: string } }>; next_cursor: string | null };
      listed.push(...page.records.map((record) => record.data.title));
      cursor = page.next_cursor;
    } while (cursor);
    assert.deepEqual(rows.map((row) => row[0]!.replace(/^'=/, '=')), listed);
  }
});

test('by a date, the earliest first, what has no date is last: on the last page and at the end of the file', options, async () => {
  const person = as(people.member!);
  const early = await make(loans, 'loans', { title: 'Dated first', due_on: '2025-12-31' });
  const late = await make(loans, 'loans', { title: 'Without a date' });
  try {
    // Edited last, so the usual order would put these two at the top.
    const ask = { ...LIST, sort: { field: 'due_on', direction: 'asc' } };
    const listed: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await (await person('query', { ...ask, limit: 50, ...(cursor && { cursor }) })).json() as { records: Array<{ data: { title: string } }>; next_cursor: string | null };
      listed.push(...page.records.map((record) => record.data.title));
      cursor = page.next_cursor;
    } while (cursor);
    assert.deepEqual([listed.length, listed[0], listed[1], listed.at(-1)], [253, 'Dated first', 'Loan 00001', 'Without a date']);
    const { rows } = await file(await person('export', ask));
    assert.deepEqual(rows.map((row) => row[0]!.replace(/^'=/, '=')), listed);
  } finally {
    for (const id of [early, late]) {
      await ws.run(sql`DELETE FROM module_mutation_receipts WHERE record_id = ${id}`);
      await ws.run(sql`DELETE FROM module_records WHERE id = ${id}`);
    }
  }
});

test('the search and the filters are kept', options, async () => {
  const person = as(people.member!);
  const back = { field: 'status', operator: 'eq', value: 'back' };
  assert.equal((await file(await person('export', { ...LIST, filters: [back] }))).rows.length, 50);
  const both = await file(await person('export', { ...LIST, search: 'Loan 0001', filters: [back], sort: byTitle }));
  assert.deepEqual(both.rows.map((row) => row[0]), ['Loan 00010', 'Loan 00015']);
  const soon = await file(await person('export', { ...LIST, filters: [{ field: 'due_on', operator: 'date_relative', value: 'next_30_days' }], today: '2026-01-31', sort: { field: 'due_on', direction: 'asc' } }));
  assert.equal(soon.rows.length, 31, '30 days, one loan a day and the first one');
  assert.equal(soon.rows.at(-1)![7], '2026-03-01');
});

test('nothing to export says so; a wrong question is refused as the list refuses it', options, async () => {
  const person = as(people.member!);
  const nothing = await person('export', { ...LIST, search: 'zzzzzz' });
  assert.equal(nothing.status, 422);
  assert.deepEqual(await nothing.json(), { error: 'No records match. Change the search or the filters, then try again.', code: 'NOTHING_TO_EXPORT' });
  for (const body of [{ collection_key: 'nope' }, { ...LIST, filters: [{ field: 'nope', operator: 'eq', value: 'x' }] }, { ...LIST, sort: { field: 'words' } }]) {
    const [exported, listed] = [await person('export', body), await person('query', body)];
    assert.deepEqual([exported.status, await exported.json()], [listed.status, await listed.json()]);
    assert.equal(exported.status, 400);
  }
  assert.equal((await person('export', { ...LIST, limit: 10 })).status, 400, 'a part of the list cannot be asked for');
  assert.equal(exporting.size, 0, 'and nobody is left waiting');
});

test('guests, another workspace and an app that is off get exactly what the list answers', options, async () => {
  const refused = async (person: ReturnType<typeof as>, status: number, code: string) => {
    const [exported, listed] = [await person('export', LIST), await person('query', LIST)];
    const body = await exported.json() as { code: string };
    assert.deepEqual([exported.status, body], [listed.status, await listed.json()]);
    assert.deepEqual([exported.status, body.code], [status, code]);
  };
  await refused(as(people.guest!, 'guest'), 404, 'MODULE_NOT_FOUND');
  await refused(as(people.outsider!, 'owner', other.orgId), 404, 'MODULE_NOT_FOUND');
  await updateModuleInstallation(actor(), 'loans', { enabled: false });
  try {
    await refused(as(people.member!), 409, 'MODULE_DISABLED');
    await refused(as(people.owner!, 'owner'), 409, 'MODULE_DISABLED');
  } finally {
    await updateModuleInstallation(actor(), 'loans', { enabled: true });
  }
});

test('a linked record in an app that is off now is not named', options, async () => {
  await updateModuleInstallation(actor(), 'places', { enabled: false });
  try {
    const { rows } = await file(await as(people.member!)('export', { ...LIST, search: 'HYPERLINK' }));
    assert.equal(rows[0]!.at(-1), 'Not available');
  } finally {
    await updateModuleInstallation(actor(), 'places', { enabled: true });
  }
});

test('a linked record in an app whose stored file is damaged is not named; a damaged file of the list itself is an error', options, async () => {
  const person = as(people.member!), ask = { ...LIST, search: 'HYPERLINK' };
  for (const how of ['unreadable', 'digest'] as const) {
    const restore = await damageAppFile(places.id, how);
    try {
      const { rows, text } = await file(await person('export', ask));
      assert.equal(rows[0]!.at(-1), 'Not available', how);
      assert.equal(rows[0]!.at(-2), 'Tripod; Camera, big', 'the rest is as before');
      assert.ok(!text.includes(DAMAGED_MARK));
    } finally { await restore(); }
    const restoreOwn = await damageAppFile(loans.id, how);
    try { assert.equal((await person('export', ask)).status, how === 'digest' ? 500 : 400, how); }
    finally { await restoreOwn(); }
  }
  assert.equal((await file(await person('export', ask))).rows[0]!.at(-1), 'Studio Łódź');
});

test('a database error while the links are named is an error, not a file without names', options, async () => {
  let installationsRead = 0;
  const failing = new Proxy(db, { get(target, key) {
    const value = Reflect.get(target, key) as unknown;
    if (key !== 'select') return typeof value === 'function' ? value.bind(target) : value;
    return (...fields: []) => {
      const builder = target.select(...fields);
      const from = builder.from.bind(builder);
      builder.from = ((table: never) => {
        // The first is the exported app, the second the app its records link to.
        if (table === moduleInstallations && ++installationsRead === 2) throw new Error('connection lost');
        return from(table);
      }) as typeof builder.from;
      return builder;
    };
  } });
  const list = await readModuleListForExport(failing, actor(), { module_id: 'workspace.loans', collection_key: 'loans', search: 'HYPERLINK', filters: [] }, 10);
  await assert.rejects(list.rows(list.ids), /connection lost/);
  assert.equal(installationsRead, 2);
});

test('linked records that are gone are one "Not available" after the names, as on the record’s page', options, async () => {
  const tours = await installModuleFromManifest(actor(), {
    schema_version: '2', id: 'workspace.tours', slug: 'tours', version: '1.0.0', name: 'Tours',
    collections: [{ key: 'tours', name: 'Tours', search: search('name'), fields: [{ key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'stops', label: 'Stops', type: 'resource_ref', target: { module_id: 'workspace.places', resource_type: 'places' }, multiple: true }] }],
  } as unknown as DeftModuleManifest, { source: 'sideloaded' });
  const stops: string[] = [];
  for (const name of ['Harbour', 'Market', 'Tower']) stops.push(await make(places, 'places', { name }));
  const tour = await make(tours, 'tours', { name: 'City walk' });
  const ref = (installation: string, resource_type: string, resource_id: string) => ({
    schema_version: 'deft.resource_ref.v1' as const, provider: { kind: 'module' as const, provider_instance_id: installation }, resource_type, resource_id });
  await replaceResourceRelation(actor(), { schema_version: 'deft.resource_relation.v1', source: ref(tours.id, 'tours', tour), relation_key: 'stops',
    refs: stops.map((id) => ref(places.id, 'places', id)), expected_revision: 0, idempotency_key: randomUUID() });
  for (const record_id of stops.slice(0, 2)) {
    await archiveModuleRecord(actor(), { record_id, expected_revision: 1, expected_manifest_digest: places.manifest_digest, idempotency_key: randomUUID() });
  }
  const { rows } = await file(await as(people.member!)('export', { collection_key: 'tours' }, 'tours'));
  assert.deepEqual(rows, [['City walk', 'Tower; Not available']]);
});

test('an export is in the audit log: who, how many, which list, and nothing from the records', options, async () => {
  await file(await as(people.member!)('export', { ...LIST, search: 'Loan 00015' }));
  const entries = (await ws.run(sql`SELECT actor_id, entity_type, entity_id, metadata FROM audit_log WHERE org_id = ${ws.orgId} AND action = 'module.records_exported' ORDER BY created_at DESC LIMIT 1`)).rows;
  assert.deepEqual(entries, [{ actor_id: people.member, entity_type: 'module_installation', entity_id: loans.id, metadata: { rows: 1, collection_key: 'loans' } }]);
});

test('the file is not given to somebody taken out of the workspace, or made a guest, meanwhile', options, async () => {
  const belongs = (yes: boolean, role = 'member') => db.execute(sql`UPDATE org_members SET is_active = ${yes}, role = ${role} WHERE org_id = ${ws.orgId} AND user_id = ${people.member}`);
  const entries = async () => (await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM audit_log WHERE org_id = ${ws.orgId} AND action = 'module.records_exported'`)).rows[0]!.n;
  const before = await entries();
  const ask = () => as(people.member!)('export', { collection_key: 'loans' });
  try {
    const refused = await whileItWaits(people.member!, ask, () => belongs(false));
    assert.equal(refused.status, 403);
    assert.equal((await refused.json() as { code: string }).code, 'ORG_MEMBERSHIP_INACTIVE');
    await belongs(true);
    const asGuest = await whileItWaits(people.member!, ask, () => belongs(true, 'guest'));
    assert.equal(asGuest.status, 404);
    assert.equal((await asGuest.json() as { code: string }).code, 'MODULE_NOT_FOUND');
    assert.equal(await entries(), before);
  } finally {
    await belongs(true);
  }
  await file(await whileItWaits(people.member!, ask, async () => undefined));
  assert.equal(await entries(), before + 1);
});

test('10,000 records are exported; one more is refused in words, never cut off', options, async () => {
  await ws.run(sql`INSERT INTO module_records (id, org_id, installation_id, collection_key, validated_version_id, data, search_title, search_text, created_by_actor_type, created_by_actor_id, updated_by_actor_type, updated_by_actor_id)
    SELECT gen_random_uuid()::text, r.org_id, r.installation_id, r.collection_key, r.validated_version_id, jsonb_build_object('title', 'Bulk ' || n, 'status', 'out'), 'Bulk ' || n, '', 'human', ${people.owner}, 'human', ${people.owner}
    FROM (SELECT * FROM module_records WHERE org_id = ${ws.orgId} AND collection_key = 'loans' LIMIT 1) r, generate_series(1, 9749) n`);
  const person = as(people.member!);
  assert.equal((await file(await person('export', LIST))).rows.length, 10_000);
  await make(loans, 'loans', { title: 'One more' });
  const refused = await person('export', LIST);
  assert.equal(refused.status, 422);
  assert.deepEqual(await refused.json(), { error: 'This list has more than 10,000 records. Add a search or a filter, then export again.', code: 'EXPORT_TOO_LARGE' });
});

test('one page may link to more records and people than one question to the database can name', options, async () => {
  const three = ['one', 'two', 'three'];
  const wide = await installModuleFromManifest(actor(), {
    schema_version: '2', id: 'workspace.wide', slug: 'wide', version: '1.0.0', name: 'Wide',
    collections: [{ key: 'wide', name: 'Wide', search: search('title'), fields: [
      { key: 'title', label: 'Title', type: 'text', required: true },
      ...three.map((key) => ({ key: `part_${key}`, label: `Part ${key}`, type: 'relation', target_collection: 'parts', multiple: true })),
      ...three.map((key) => ({ key: `place_${key}`, label: `Place ${key}`, type: 'resource_ref', target: { module_id: 'workspace.places', resource_type: 'places' }, multiple: true })),
      ...three.map((key) => ({ key: `who_${key}`, label: `Who ${key}`, type: 'member', multiple: true })),
    ] }, { key: 'parts', name: 'Parts', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }], search: search('name') }],
  } as unknown as DeftModuleManifest, { source: 'sideloaded' });
  const versions = async (id: string) => (await ws.run(sql`SELECT id FROM module_versions WHERE installation_id = ${id} AND is_active`)).rows[0]!.id as string;
  /** Writes `count` rows, numbered from 0, in parts: a busy machine cannot write them within the time one statement has. */
  const inParts = async (count: number, write: (rows: ReturnType<typeof sql>) => Promise<unknown>) => {
    for (let from = 0; from < count; from += 15_000) await write(sql`generate_series(${from}::integer, ${Math.min(count, from + 15_000) - 1}::integer) n`);
  };
  const records = async (app: ModuleInstallationView, collection: string, prefix: string, count: number, data: ReturnType<typeof sql>) => inParts(count, async (rows) => ws.run(sql`
    INSERT INTO module_records (id, org_id, installation_id, collection_key, validated_version_id, data, search_title, created_by_actor_type, created_by_actor_id, updated_by_actor_type, updated_by_actor_id)
    SELECT ${`${prefix}-${ws.orgId}-`} || n, ${ws.orgId}, ${app.id}, ${collection}, ${await versions(app.id)}, ${data}, ${`${prefix} `} || n, 'human', ${people.owner}, 'human', ${people.owner}
    FROM ${rows}`));
  // 250 records, 3 fields of each kind, 100 links in each: 75,000 of a kind, no two the same.
  const LINKS = 250 * 3 * 100;
  await records(wide, 'parts', 'Part', LINKS, sql`jsonb_build_object('name', 'Part ' || n)`);
  await records(places, 'places', 'Place', LINKS, sql`jsonb_build_object('name', 'Place ' || n)`);
  await records(wide, 'wide', 'Wide', 250, sql`jsonb_build_object('title', 'Wide ' || lpad(n::text, 3, '0'))
    || (SELECT jsonb_object_agg('who_' || (ARRAY['one', 'two', 'three'])[f + 1], (SELECT jsonb_agg(CASE WHEN i = 99 THEN ${people.member} ELSE 'gone-' || (n * 300 + f * 100 + i) END ORDER BY i) FROM generate_series(0, 99) i)) FROM generate_series(0, 2) f)`);
  // Postgres counts the rows by itself within minutes. Until then it takes the tables for small, and reads them whole for every link.
  await ws.run(sql`ANALYZE module_records`);
  await inParts(LINKS, (rows) => ws.run(sql`INSERT INTO module_record_relations (id, org_id, installation_id, field_key, source_record_id, target_record_id, position, created_by_actor_type, created_by_actor_id, updated_by_actor_type, updated_by_actor_id)
    SELECT gen_random_uuid()::text, ${ws.orgId}, ${wide.id}, 'part_' || (ARRAY['one', 'two', 'three'])[n / 100 % 3 + 1], ${`Wide-${ws.orgId}-`} || n / 300, ${`Part-${ws.orgId}-`} || n, n % 100, 'human', ${people.owner}, 'human', ${people.owner}
    FROM ${rows}`));
  await ws.run(sql`INSERT INTO resource_relation_sets (id, org_id, source_provider_kind, source_provider_instance_id, source_resource_type, source_resource_id, relation_key, revision, updated_by_actor_type, updated_by_actor_id)
    SELECT ${`set-${ws.orgId}-`} || n, ${ws.orgId}, 'module', ${wide.id}, 'wide', ${`Wide-${ws.orgId}-`} || n / 3, 'place_' || (ARRAY['one', 'two', 'three'])[n % 3 + 1], 1, 'human', ${people.owner} FROM generate_series(0, 749) n`);
  await inParts(LINKS, (rows) => ws.run(sql`INSERT INTO resource_relation_edges (id, org_id, relation_set_id, target_provider_kind, target_provider_instance_id, target_resource_type, target_resource_id, position, created_by_actor_type, created_by_actor_id)
    SELECT gen_random_uuid()::text, ${ws.orgId}, ${`set-${ws.orgId}-`} || n / 100, 'module', ${places.id}, 'places', ${`Place-${ws.orgId}-`} || n, n % 100, 'human', ${people.owner} FROM ${rows}`));
  await ws.run(sql`ANALYZE module_record_relations, resource_relation_sets, resource_relation_edges`);

  const { rows } = await file(await as(people.member!)('export', { collection_key: 'wide', sort: byTitle }, 'wide'));
  assert.equal(rows.length, 250);
  const run = (prefix: string, from: number) => Array.from({ length: 100 }, (_, at) => `${prefix} ${from + at}`).join('; ');
  const who = [...Array(99).fill('Former member'), 'Mina Member'].join('; ');
  rows.forEach((row, n) => assert.deepEqual(row, [`Wide ${String(n).padStart(3, '0')}`,
    ...[0, 1, 2].map((f) => run('Part', n * 300 + f * 100)), ...[0, 1, 2].map((f) => run('Place', n * 300 + f * 100)), who, who, who]));
});
