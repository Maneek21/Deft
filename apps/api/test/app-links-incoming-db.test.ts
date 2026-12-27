// The page of a linked record also lists what links to it from other apps.
import assert from 'node:assert/strict';
import test, { after, before, mock } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { getIO, setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { archiveModuleRecord, getModuleInstallation, getModuleRecord, listIncomingModuleLinks } from '../src/lib/module-service.js';
import { addPersonField, addRecord, CONTACTS_ID, dropLinkOrg, employeeActor, INVOICES_ID, link, ref, seedLinkOrg, setApp, web, whileRemoved, type LinkOrg } from './fixtures/app-links.js';

const url = safeTestDatabaseUrl();
const skip = !url;
let client: pg.Client;
let org: LinkOrg;
let other: LinkOrg;
let acme: string;
let globex: string;
let invoice: string;
const incoming = (company: string, query = '') => `/contacts/records/${company}/incoming-links${query}`;
const titles = (answer: { body: any }) => answer.body.links.map((item: { title: string }) => item.title);
const nothing = { links: [], next_cursor: null };

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  org = await seedLinkOrg(client);
  other = await seedLinkOrg(client);
  acme = await addRecord(org, 'contacts', 'Acme');
  globex = await addRecord(org, 'contacts', 'Globex');
  invoice = await addRecord(org, 'invoices', 'INV-1');
  await link(org, invoice, [acme]);
  await link(org, invoice, [acme, globex], 'also_for');
});

after(async () => {
  if (skip) return;
  for (const one of [org, other]) if (one) await dropLinkOrg(client, one);
  await client.end();
  await closeDb();
});
test('both directions: the invoice names its company, and the company lists the invoice with its app, type, field and address', { skip }, async () => {
  const outgoing = await web(org)(`/invoices/records/${invoice}/resource-relations/company`);
  assert.equal(outgoing.body.relation.items[0].resource.label, 'Acme');
  const answer = await web(org)(incoming(acme));
  assert.equal(answer.status, 200, answer.text);
  const row = { title: 'INV-1', app_name: 'Invoice desk', record_type: 'Invoice', href: `/modules/invoices/invoices/${invoice}` };
  assert.deepEqual(answer.body.links.map(({ id: _id, ...item }: any) => item), [{ ...row, field_label: 'Also for' }, { ...row, field_label: 'Billed to' }]);
  assert.equal(answer.body.next_cursor, null);
  assert.deepEqual((await web(org)(incoming(globex))).body.links.map((item: any) => item.field_label), ['Also for']);
});

test('a link that was taken away is gone, and pages hold every link once', { skip }, async () => {
  const busy = await addRecord(org, 'contacts', 'Busy');
  for (let n = 1; n <= 5; n += 1) await link(org, await addRecord(org, 'invoices', `B-${n}`), [busy]);
  const first = await web(org)(incoming(busy, '?limit=3'));
  assert.deepEqual(titles(first), ['B-1', 'B-2', 'B-3']);
  const second = await web(org)(incoming(busy, `?limit=3&cursor=${encodeURIComponent(first.body.next_cursor)}`));
  assert.deepEqual(titles(second), ['B-4', 'B-5']);
  assert.equal(second.body.next_cursor, null);
  const moved = first.body.links[0].href.split('/').at(-1);
  await link(org, moved, [], 'company', 1);
  assert.deepEqual(titles(await web(org)(incoming(busy))), ['B-2', 'B-3', 'B-4', 'B-5']);
});

test('a link of a field that points to another record type today is not listed, and a page of such links is passed over', { skip }, async () => {
  await addPersonField(org);
  const [target, alone] = [await addRecord(org, 'contacts', 'Moved'), await addRecord(org, 'contacts', 'Moved alone')];
  for (let n = 1; n <= 5; n += 1) await link(org, await addRecord(org, 'invoices', `OLD-${n}`), [target]);
  for (let n = 1; n <= 3; n += 1) await link(org, await addRecord(org, 'invoices', `ALONE-${n}`), [alone]);
  await link(org, await addRecord(org, 'invoices', 'Z-KEPT'), [target], 'also_for');
  assert.equal((await web(org)(incoming(target))).body.links.length, 6);
  // Written straight into the table: links to a company, under a field that points to people.
  await client.query(`UPDATE resource_relation_sets SET relation_key = 'person' WHERE org_id = $1 AND relation_key = 'company'
    AND id IN (SELECT relation_set_id FROM resource_relation_edges WHERE target_resource_id = ANY($2))`, [org.orgId, [target, alone]]);
  const answer = await web(org)(incoming(target, '?limit=2'));
  assert.deepEqual([titles(answer), answer.body.next_cursor], [['Z-KEPT'], null]);
  assert.deepEqual((await web(org)(incoming(alone, '?limit=2'))).body, nothing);
});

test('an archived record that links here is not named', { skip }, async () => {
  const target = await addRecord(org, 'contacts', 'Quiet');
  const gone = await addRecord(org, 'invoices', 'INV-GONE');
  await link(org, gone, [target]);
  assert.deepEqual(titles(await web(org)(incoming(target))), ['INV-GONE']);
  const installation = await getModuleInstallation(org.actor, { slug: 'invoices' });
  await archiveModuleRecord(org.actor, { record_id: gone, expected_revision: (await getModuleRecord(org.actor, gone)).revision,
    expected_manifest_digest: installation.manifest_digest, idempotency_key: `archive-${gone}` });
  assert.deepEqual((await web(org)(incoming(target))).body, nothing);
});

test('an app that is turned off or removed leaves no name and no count, to an owner either', { skip }, async () => {
  await setApp(org, 'invoices', { enabled: false });
  try {
    for (const role of ['owner', 'member'] as const) assert.deepEqual((await web(org, role)(incoming(acme, '?limit=1'))).body, nothing);
  } finally { await setApp(org, 'invoices', { enabled: true }); }
  await whileRemoved(client, org.invoices, async () => {
    assert.deepEqual((await web(org)(incoming(acme, '?limit=1'))).body, nothing);
  });
  assert.equal((await web(org)(incoming(acme))).body.links.length, 2, 'and they are back with the app');
  // The app of the page itself is off: the page has no answer, as before.
  await setApp(org, 'contacts', { enabled: false });
  try { assert.equal((await web(org)(incoming(acme))).status, 409); } finally { await setApp(org, 'contacts', { enabled: true }); }
});

test('an agent is listed only what it may read: access in both apps', { skip }, async () => {
  const read = () => listIncomingModuleLinks(employeeActor(org), acme, { expectedInstallationId: org.contacts, limit: 1 });
  await setApp(org, 'contacts', { agent_access: 'read' });
  await setApp(org, 'invoices', { agent_access: 'none' });
  assert.deepEqual(await read(), nothing);
  await setApp(org, 'invoices', { agent_access: 'read' });
  assert.equal((await read()).links[0]?.title, 'INV-1');
  await setApp(org, 'contacts', { agent_access: 'none' });
  await assert.rejects(read(), { code: 'MODULE_RECORD_NOT_FOUND' });
});

test('a guest and another workspace get the answer of a missing app or record', { skip }, async () => {
  const guest = await web(org, 'guest')(incoming(acme));
  assert.equal(guest.status, 404);
  assert.deepEqual(guest.body, { error: 'App not found', code: 'MODULE_NOT_FOUND' });
  const foreign = await web(other)(incoming(acme));
  assert.equal(foreign.status, 404);
  assert.doesNotMatch(foreign.text, /INV|Acme/);
});

test('a stored link that names a record of another workspace shows nothing, on either side', { skip }, async () => {
  // Written straight into the table: the product itself refuses it.
  const theirs = await addRecord(other, 'invoices', 'THEIRS');
  await link(other, theirs, [await addRecord(other, 'contacts', 'Their company')]);
  const target = await addRecord(org, 'contacts', 'Ours');
  await client.query(`UPDATE resource_relation_edges SET target_provider_instance_id = $1, target_resource_id = $2 WHERE org_id = $3`, [org.contacts, target, other.orgId]);
  assert.deepEqual((await web(org)(incoming(target))).body, nothing);
  const outgoing = await web(other)(`/invoices/records/${theirs}/resource-relations/company`);
  assert.deepEqual(outgoing.body.relation.items.map((item: any) => item.state), ['unavailable']);
  assert.doesNotMatch(outgoing.text, /Ours/);
});

test('saving and removing links is announced once, with the ids of the record that holds them only; a replay is not', { skip }, async () => {
  if (!getIO()) setupSocket(createServer());
  const sent: { room: string; event: string; payload: unknown }[] = [];
  let down = false;
  const to = mock.method(getIO()!, 'to', (room: string) => ({ emit: (event: string, payload: unknown) => {
    if (down) throw new Error('no connection');
    return sent.push({ room, event, payload }) > 0;
  } }) as never);
  const warn = mock.method(console, 'warn', () => undefined);
  try {
    const company = await addRecord(org, 'contacts', 'Announced');
    const holder = await addRecord(org, 'invoices', 'INV-LIVE');
    const { revision } = await getModuleRecord(org.actor, holder);
    const event = { room: `org-members:${org.orgId}`, event: 'module:record:changed', payload: { change: 'updated', installation_id: org.invoices, module_id: INVOICES_ID,
      record_id: holder, collection_key: 'invoices', revision } };
    const put = (body: unknown) => web(org)(`/invoices/records/${holder}/resource-relations/company`, { method: 'PUT', body });
    const add = { refs: [ref(org.contacts, 'companies', company)], expected_revision: 0, idempotency_key: randomUUID() };
    for (const [body, replayed, events] of [
      [add, false, [event]],
      [add, true, []],
      [{ ...add, idempotency_key: randomUUID() }, undefined, []], // refused: the links changed since
      [{ refs: [], expected_revision: 1, idempotency_key: randomUUID() }, false, [event]],
    ] as const) {
      sent.length = 0;
      const answer = await put(body);
      assert.deepEqual([answer.status, answer.body.relation?.replayed], replayed === undefined ? [409, undefined] : [200, replayed], answer.text);
      assert.deepEqual(sent, events);
      for (const target of [company, org.contacts, CONTACTS_ID]) assert.ok(!JSON.stringify(sent).includes(target), target);
    }

    down = true;
    const quiet = await put({ ...add, expected_revision: 2, idempotency_key: randomUUID() });
    assert.equal(quiet.status, 200, quiet.text);
    assert.deepEqual(titles(await web(org)(incoming(company))), ['INV-LIVE'], 'saved, though nobody could be told');
    assert.equal(warn.mock.callCount(), 1);
  } finally { to.mock.restore(); warn.mock.restore(); }
});
