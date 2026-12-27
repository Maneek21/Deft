/** "Export this list" of an app: all records that match, as names and labels, only for those who may read the list. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { DeftModuleManifest } from '@deft/shared/modules';
import { closeDb } from '../src/lib/db.js';
import { parseCsv } from '../src/lib/module-csv-import.js';
import { exporting } from '../src/lib/task-csv-export.js';
import { createModuleRecord, humanModuleActor, installModuleFromManifest, updateModuleInstallation, type ModuleInstallationView } from '../src/lib/module-service.js';
import { replaceResourceRelation } from '../src/lib/resource-relation-service.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { dropAppRecords } from './fixtures/app-records.js';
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
  return (what: 'export' | 'query', body: unknown) => app.request(`/api/modules/loans/records/${what}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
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
    'spring; summer', '2026-01-31', '2026-01-31T23:30:00-08:00', 'Zoë Müller', 'Mina Member; Zoë Müller', 'Tripod; Camera, big', 'Studio Łódź',
  ]]);
  assert.deepEqual(parseCsv(text).rows, rows, 'the import that agents use reads the same cells');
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
    assert.equal(rows[0]!.at(-1), 'Unavailable resource');
  } finally {
    await updateModuleInstallation(actor(), 'places', { enabled: true });
  }
});

test('an export is in the audit log: who, how many, which list, and nothing from the records', options, async () => {
  await file(await as(people.member!)('export', { ...LIST, search: 'Loan 00015' }));
  const entries = (await ws.run(sql`SELECT actor_id, entity_type, entity_id, metadata FROM audit_log WHERE org_id = ${ws.orgId} AND action = 'module.records_exported' ORDER BY created_at DESC LIMIT 1`)).rows;
  assert.deepEqual(entries, [{ actor_id: people.member, entity_type: 'module_installation', entity_id: loans.id, metadata: { rows: 1, collection_key: 'loans' } }]);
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
