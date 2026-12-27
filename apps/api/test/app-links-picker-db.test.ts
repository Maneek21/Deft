// Choosing a record of another app to link to: the search runs on the server,
// over every record, and the first page stays short.
import assert from 'node:assert/strict';
import test, { after, before, mock } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { ResourceAuthorizationError } from '../src/lib/resource-authorization.js';
import { moduleResourceProviderAdapter } from '../src/lib/resource-provider-adapters.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { addRecord, archive, dropLinkOrg, link, questionsDuring, seedLinkOrg, setApp, web, whileRemoved, type LinkOrg } from './fixtures/app-links.js';

const url = safeTestDatabaseUrl();
const skip = !url;
let client: pg.Client;
let org: LinkOrg;
let other: LinkOrg;
let invoice: string;
const options = (query = '', limit?: number) => `/invoices/records/${invoice}/resource-relations/company/options?${new URLSearchParams({ q: query, ...(limit ? { limit: String(limit) } : {}) })}`;
const labels = (answer: { body: any }) => answer.body.options.map((option: { label: string }) => option.label);

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  org = await seedLinkOrg(client);
  other = await seedLinkOrg(client);
  for (let n = 1; n <= 150; n += 1) await addRecord(org, 'contacts', `Company ${String(n).padStart(3, '0')}`);
  await addRecord(org, 'contacts', 'Zeta 100% Wool');
  await addRecord(org, 'contacts', 'Company 777 the person', 'contacts');
  await addRecord(other, 'contacts', 'Company 888 elsewhere');
  invoice = await addRecord(org, 'invoices', 'INV-1');
});

after(async () => {
  if (skip) return;
  for (const one of [org, other]) if (one) await dropLinkOrg(client, one);
  await client.end();
  await closeDb();
});
test('the first page is short, in order, and says there is more', { skip }, async () => {
  const first = await web(org)(options());
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(labels(first), Array.from({ length: 25 }, (_, n) => `Company ${String(n + 1).padStart(3, '0')}`));
  assert.equal(first.body.has_more, true);
});

test('up to a hundred can be shown, and only while there are others the answer says so', { skip }, async () => {
  const hundred = await web(org)(options('Company', 100));
  assert.deepEqual([hundred.body.options.length, hundred.body.has_more], [100, true]);
  const all = await web(org)(options('Company 0', 100));
  assert.deepEqual([all.body.options.length, all.body.has_more], [99, false]);
  assert.equal((await web(org)(options('Company', 101))).status, 400);
});

test('the database is asked for the words, the record type and one more than is shown', { skip }, async () => {
  for (const [limit, asked] of [[undefined, 26], [100, 101]] as const) {
    const { questions } = await questionsDuring(() => web(org)(options('company 1', limit)));
    const search = questions.filter(({ values }) => values.includes('%company 1%'));
    assert.equal(search.length, 1);
    assert.match(search[0]!.text, /"collection_key" = \$\d+.*"search_title" ILIKE.*limit \$\d+$/is);
    assert.deepEqual(search[0]!.values, [org.orgId, org.contacts, 'companies', false, '%company 1%', asked]);
  }
});

test('a record past the first hundred is found by its name, in any case, and can be linked', { skip }, async () => {
  for (const query of ['Company 101', 'company 150', '149']) {
    const found = await web(org)(options(query));
    assert.deepEqual(labels(found), [query === '149' ? 'Company 149' : query.replace('company', 'Company')]);
    assert.equal(found.body.has_more, false);
  }
  const chosen = (await web(org)(options('Company 150'))).body.options[0];
  await link(org, invoice, [chosen.ref.resource_id]);
  const saved = await web(org)(`/invoices/records/${invoice}/resource-relations/company`);
  assert.equal(saved.body.relation.items[0].resource.label, 'Company 150');
});

test('signs in a search are letters, not patterns', { skip }, async () => {
  assert.deepEqual(labels(await web(org)(options('100%'))), ['Zeta 100% Wool']);
  assert.deepEqual(labels(await web(org)(options('Company_1'))), []);
  assert.deepEqual(labels(await web(org)(options('%'))), ['Zeta 100% Wool']);
});

test('only the record type the field names, and only this workspace', { skip }, async () => {
  assert.deepEqual(labels(await web(org)(options('777'))), []);
  assert.deepEqual(labels(await web(org)(options('888'))), []);
  const foreign = await web(other)(options());
  assert.equal(foreign.status, 404);
  assert.doesNotMatch(foreign.text, /Company/);
});

test('a guest gets the answer of a missing app', { skip }, async () => {
  const answer = await web(org, 'guest')(options('Company 101'));
  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { error: 'App not found', code: 'MODULE_NOT_FOUND' });
});

test('an app that is turned off or removed offers nothing, to an owner either', { skip }, async () => {
  await setApp(org, 'contacts', { enabled: false });
  try {
    for (const role of ['owner', 'member'] as const) {
      const off = await web(org, role)(options('Company 101'));
      assert.equal(off.status, 409);
      assert.doesNotMatch(off.text, /Company|options|has_more/);
    }
  } finally { await setApp(org, 'contacts', { enabled: true }); }
  await whileRemoved(client, org.contacts, async () => {
    const gone = await web(org)(options('Company 101'));
    assert.equal(gone.status, 404);
    assert.doesNotMatch(gone.text, /Company|options|has_more/);
  });
});

test('a record archived or closed in the same moment is left out, and only a failure is an error', { skip }, async () => {
  const [gone, shut] = [await addRecord(org, 'contacts', 'Moment A'), await addRecord(org, 'contacts', 'Moment B')];
  await addRecord(org, 'contacts', 'Moment C');
  const resolveMany = moduleResourceProviderAdapter.resolveMany.bind(moduleResourceProviderAdapter);
  // Between the search and the check of what it found.
  const during = async (meanwhile: typeof resolveMany) => {
    const between = mock.method(moduleResourceProviderAdapter, 'resolveMany', meanwhile);
    try { return await web(org)(options('Moment')); } finally { between.mock.restore(); }
  };
  const left = await during(async (context, refs) => {
    await archive(org, 'contacts', gone);
    return (await resolveMany(context, refs)).map((outcome, index) => refs[index]!.resource_id !== shut ? outcome
      : { ok: false, error: new ResourceAuthorizationError('Resource access denied', 'RESOURCE_ACCESS_DENIED', 403) });
  });
  assert.equal(left.status, 200, left.text);
  assert.deepEqual([labels(left), left.body.has_more], [['Moment C'], false]);

  const log = mock.method(console, 'error', () => undefined);
  try {
    // The whole question fails, or that for one record: never a list that is only shorter.
    for (const failing of [
      async () => { throw new Error('connection lost'); },
      async (context, refs) => (await resolveMany(context, refs)).map((outcome, index) => index > 0 ? outcome
        : { ok: false, error: new ResourceAuthorizationError('Resource provider failed safely', 'RESOURCE_PROVIDER_FAILURE', 500) }),
    ] as (typeof resolveMany)[]) {
      const failed = await during(failing);
      assert.equal(failed.status, 500);
      assert.deepEqual(failed.body, { error: 'App request failed', code: 'INTERNAL_ERROR' });
    }
  } finally { log.mock.restore(); }
});
