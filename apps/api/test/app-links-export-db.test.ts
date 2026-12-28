// The workspace export holds the links between records of different apps.
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportWorkspace } from '../src/lib/workspace-export/export.js';
import { NOT_INCLUDED, type ExportScope } from '../src/lib/workspace-export/format.js';
import { addRecord, archive, CONTACTS_ID, dropLinkOrg, link, seedLinkOrg, setApp, whileRemoved, type LinkOrg } from './fixtures/app-links.js';

const url = safeTestDatabaseUrl();
const skip = !url;
let client: pg.Client;
let org: LinkOrg;
let other: LinkOrg;
let scratch: string;
let acme: string;
let globex: string;
let invoice: string;
let counter = 0;
const LINKS = 'data/modules/invoices/links.jsonl';

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  scratch = await mkdtemp(join(tmpdir(), 'deft-app-links-'));
  org = await seedLinkOrg(client);
  other = await seedLinkOrg(client);
  acme = await addRecord(org, 'contacts', 'Acme');
  globex = await addRecord(org, 'contacts', 'Globex');
  invoice = await addRecord(org, 'invoices', 'INV-1');
  await link(org, invoice, [acme]);
  await link(org, invoice, [globex, acme], 'also_for');
  await link(other, await addRecord(other, 'invoices', 'THEIRS'), [await addRecord(other, 'contacts', 'Their company')]);
});

after(async () => {
  if (skip) return;
  for (const one of [org, other]) if (one) await dropLinkOrg(client, one);
  await client.end();
  await closeDb();
});
after(async () => { if (scratch) await rm(scratch, { recursive: true, force: true }); });

async function run(scope: ExportScope) {
  const { root, manifest } = await exportWorkspace({ databaseUrl: url!, workspace: org.slug, scope, outDir: join(scratch, `export-${++counter}`), uploadsDir: scratch });
  const text = (path: string) => readFile(join(root, path), 'utf8');
  const rows = async (path: string) => (await text(path)).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const has = (path: string) => stat(join(root, path)).then(() => true, () => false);
  return { manifest, text, rows, has };
}

test('every link is written with the app, type and record it points to, and every end is in the export', { skip }, async () => {
  for (const scope of [{ kind: 'workspace' }, { kind: 'member', member: org.member }] as const) {
    const exported = await run(scope);
    const links = await exported.rows(LINKS);
    assert.deepEqual(links.map(({ created_at: _at, ...row }) => row), [
      { field: 'also_for', source_record_id: invoice, target_module_id: CONTACTS_ID, target_collection: 'companies', target_record_id: globex, position: 0 },
      { field: 'also_for', source_record_id: invoice, target_module_id: CONTACTS_ID, target_collection: 'companies', target_record_id: acme, position: 1 },
      { field: 'company', source_record_id: invoice, target_module_id: CONTACTS_ID, target_collection: 'companies', target_record_id: acme, position: 0 },
    ]);
    // What a program that loads the export does: follow each link through modules.jsonl to a record.
    const modules = await exported.rows('data/modules.jsonl');
    for (const row of links) {
      const target = modules.find((module) => module.module_id === row.target_module_id)!;
      const records = await exported.rows(`${target.folder}/collections/${row.target_collection}.jsonl`);
      assert.ok(records.some((record) => record.id === row.target_record_id));
    }
    assert.equal(exported.manifest.datasets.find((dataset) => dataset.path === LINKS)?.records, 3);
    assert.match(await exported.text('README.txt'), /3 {2}Links between app records {2}\(data\/modules\/invoices\/links\.jsonl\)/);
    assert.match(await exported.text('SHA256SUMS'), /data\/modules\/invoices\/links\.jsonl/);
  }
});

test('the schema says which app a link field points to', { skip }, async () => {
  const schema = JSON.parse(await (await run({ kind: 'workspace' })).text('data/modules/invoices/schema.json'));
  const field = schema.collections[0].fields.find((item: any) => item.key === 'company');
  assert.deepEqual([field.type, field.target_module_id, field.target_collection], ['resource_ref', CONTACTS_ID, 'companies']);
});

test('one person gets no link to or from an app that is turned off; the whole workspace keeps it', { skip }, async () => {
  await setApp(org, 'contacts', { enabled: false });
  try {
    const own = await run({ kind: 'member', member: org.member });
    assert.deepEqual(await own.rows(LINKS), []);
    assert.equal((await run({ kind: 'workspace' }).then((whole) => whole.rows(LINKS))).length, 3);
  } finally { await setApp(org, 'contacts', { enabled: true }); }
  await setApp(org, 'invoices', { enabled: false });
  try { assert.equal(await (await run({ kind: 'member', member: org.member })).has(LINKS), false); } finally { await setApp(org, 'invoices', { enabled: true }); }
});

test('a linked record that is archived is left out, and the numbers of the others show no gap', { skip }, async () => {
  const [gone, stays] = [await addRecord(org, 'contacts', 'Gone Ltd'), await addRecord(org, 'contacts', 'Stays Ltd')];
  const source = await addRecord(org, 'invoices', 'GAP');
  await link(org, source, [acme, gone, stays], 'also_for');
  await archive(org, 'contacts', gone);
  try {
    for (const scope of [{ kind: 'workspace' }, { kind: 'member', member: org.member }] as const) {
      const whole = await run(scope);
      const own = (await whole.rows(LINKS)).filter((row) => row.source_record_id === source);
      assert.deepEqual(own.map((row) => [row.target_record_id, row.position]), [[acme, 0], [stays, 1]]);
      assert.ok(!(await whole.text(LINKS)).includes(gone));
      assert.doesNotMatch(await whole.text('data/modules/contacts/collections/companies.jsonl'), /Gone Ltd/);
    }
  } finally { await link(org, source, [], 'also_for', 1); }
});

test('a removed app, a guest and another workspace: no link', { skip }, async () => {
  await whileRemoved(client, org.contacts, async () => {
    for (const scope of [{ kind: 'workspace' }, { kind: 'member', member: org.member }] as const) assert.deepEqual(await (await run(scope)).rows(LINKS), []);
  });
  assert.equal(await (await run({ kind: 'member', member: org.guest })).has(LINKS), false);
  // A stored link that names a record of another workspace, written straight into the table.
  const theirs = (await client.query('SELECT id FROM module_records WHERE org_id = $1 AND collection_key = $2', [other.orgId, 'companies'])).rows[0].id;
  const odd = await addRecord(org, 'invoices', 'ODD');
  const spare = await addRecord(org, 'contacts', 'Spare');
  await link(org, odd, [spare]);
  await client.query('UPDATE resource_relation_edges SET target_provider_instance_id = $1, target_resource_id = $2 WHERE target_resource_id = $3', [other.contacts, theirs, spare]);
  const whole = await run({ kind: 'workspace' });
  assert.equal((await whole.rows(LINKS)).length, 3);
  assert.ok(!(await whole.text(LINKS)).includes(theirs));
});

test('the export says which links it leaves out', () => {
  assert.ok(NOT_INCLUDED.some((line) => /Links between app records are included when both records are/.test(line)));
});
