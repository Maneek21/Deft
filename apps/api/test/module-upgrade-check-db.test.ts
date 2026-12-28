import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { orgMembers, orgs, users } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import {
  archiveModuleRecord,
  createModuleRecord,
  createModuleSavedView,
  humanModuleActor,
  installModuleFromManifest,
} from '../src/lib/module-service.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { getIO, setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Check in the app editor asks the server for the update that Save makes, and
// the server takes it back. So a Check answers what Save would answer, and the
// database is the same to the row after it.
const canRun = Boolean(safeTestDatabaseUrl());
after(closeDb);

type Json = Record<string, any>;
const option = (value: string) => ({ value, label: value[0]!.toUpperCase() + value.slice(1) });

function shop(version = '1.0.0'): Json {
  return {
    schema_version: '1', id: 'com.example.check', slug: 'check-shop', version, name: 'Repair shop',
    collections: [
      {
        key: 'jobs', name: 'Jobs',
        fields: [
          { key: 'name', label: 'Name', type: 'text', required: true },
          { key: 'status', label: 'Status', type: 'single_select', options: [option('new'), option('waiting'), option('done')] },
          { key: 'phone', label: 'Phone', type: 'text' },
          { key: 'spare', label: 'Spare', type: 'text' },
          { key: 'customers', label: 'Customers', type: 'relation', target_collection: 'customers', multiple: true },
        ],
      },
      { key: 'customers', name: 'Customers', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }] },
    ],
  };
}

/** The next version of the shop, with its Jobs fields changed. */
function changed(edit: (fields: Json[], manifest: Json) => Json[], version = '1.0.1'): Json {
  const next = shop(version);
  next.collections[0].fields = edit(next.collections[0].fields, next);
  return next;
}
const editField = (key: string, patch: Json) => changed((fields) => fields.map((field) => field.key === key ? { ...field, ...patch } : field));
const withoutWaiting = () => editField('status', { options: [option('new'), option('done')] });
const harmless = () => changed((fields) => [...fields, { key: 'price', label: 'Price', type: 'number' }]);

async function person(orgId: string, role: 'owner' | 'admin' | 'member' | 'guest') {
  const userId = randomUUID();
  await db.insert(users).values({ id: userId, name: role, email: `${userId}@example.test` });
  await db.insert(orgMembers).values({ id: randomUUID(), org_id: orgId, user_id: userId, role, is_active: true });
  return userId;
}

async function seed() {
  const orgId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'Check', slug: `check-${orgId}` });
  const userId = await person(orgId, 'owner');
  const actor = humanModuleActor({ orgId, userId, role: 'owner', source: 'rest' });
  const installed = await installModuleFromManifest(actor, shop(), { source: 'sideloaded' });
  const create = async (data: Json, collection = 'jobs', relations: Record<string, string[]> = {}) => (await createModuleRecord(actor, {
    module_id: installed.module_id, collection_key: collection, data, relations,
    expected_manifest_digest: installed.manifest_digest, idempotency_key: randomUUID(),
  })).record!;
  /** The real route, as a signed-in person. `role` is what their sign-in says. */
  const send = async (path: 'upgrade' | 'upgrade/check', file: Json, as: { id?: string; role?: string; digest?: string } = {}) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user' as never, { id: as.id ?? userId, org_id: orgId, email: 'x@example.test', name: 'x', role: as.role ?? 'owner' } as never);
      await next();
    });
    app.route('/api/modules', moduleRoutes);
    const response = await app.request(`/api/modules/check-shop/${path}`, {
      method: 'POST', body: JSON.stringify(file),
      headers: { 'content-type': 'application/json', 'if-match': as.digest ?? installed.manifest_digest },
    });
    return { status: response.status, body: await response.json() as Json };
  };
  return { orgId, userId, actor, installed, create, send };
}

/** Every table: how many rows, and a digest of every row with the transaction that wrote it. */
async function snapshot(): Promise<Record<string, string>> {
  const tables = (await db.execute<{ name: string }>(
    sql`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows;
  const all = sql.join(tables.map(({ name }) => sql`SELECT ${name}::text AS name,
    count(*) || ':' || coalesce(md5(string_agg(t.xmin::text || t::text, '|' ORDER BY t.xmin::text || t::text)), '') AS state
    FROM ${sql.identifier(name)} t`), sql` UNION ALL `);
  const rows = (await db.execute<{ name: string; state: string }>(all)).rows;
  assert.ok(rows.length > 200);
  return Object.fromEntries(rows.map(({ name, state }) => [name, state]));
}

async function counted<T>(run: () => Promise<T>): Promise<{ result: T; signals: string[] }> {
  if (!getIO()) setupSocket(createServer());
  const io = getIO()!;
  const signals: string[] = [];
  const original = io.to;
  io.to = ((room: string) => { signals.push(room); return original.call(io, room); }) as typeof io.to;
  try {
    return { result: await run(), signals };
  } finally {
    io.to = original;
  }
}

/** A Check that is refused: in Save's own words, and without a trace. */
async function assertRefusedLikeSave(shopOf: Awaited<ReturnType<typeof seed>>, file: Json, message: RegExp, as?: Parameters<typeof shopOf.send>[2]) {
  const before = await snapshot();
  const { result: checked, signals } = await counted(() => shopOf.send('upgrade/check', file, as));
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(signals, []);
  assert.ok(checked.status >= 400, JSON.stringify(checked.body));
  assert.match(checked.body.error, message);
  assert.deepEqual(checked, await shopOf.send('upgrade', file, as));
  return checked;
}

const cases: Array<[string, RegExp, (shopOf: Awaited<ReturnType<typeof seed>>) => Promise<Json>]> = [
  ['a choice that was taken out and is still in use', /^Jobs → Status: has a value the new version does not allow in "Fan" and "Lamp"$|^Jobs → Status: has a value the new version does not allow in "Lamp" and "Fan"$/, async ({ create }) => {
    await create({ name: 'Lamp', status: 'waiting' });
    await create({ name: 'Fan', status: 'waiting' });
    await create({ name: 'Radio', status: 'new' });
    return withoutWaiting();
  }],
  ['a field that became required', /^Jobs → Phone: now required, but empty in "Lamp"$/, async ({ create }) => {
    await create({ name: 'Lamp' });
    return editField('phone', { required: true });
  }],
  ['a link that no longer fits', /^Some records link customers to more than one record, but the new app file allows only one$/, async ({ create }) => {
    const ada = await create({ name: 'Ada' }, 'customers');
    const ben = await create({ name: 'Ben' }, 'customers');
    await create({ name: 'Lamp' }, 'jobs', { customers: [ada.id, ben.id] });
    return editField('customers', { multiple: false });
  }],
  ['a link whose field points elsewhere', /^Existing links in customers do not fit version 1\.0\.1 of the app$/, async ({ create }) => {
    const ada = await create({ name: 'Ada' }, 'customers');
    await create({ name: 'Lamp' }, 'jobs', { customers: [ada.id] });
    return editField('customers', { target_collection: 'jobs' });
  }],
  ['a default title that would be empty', /^This update would leave 1 jobs record\(s\) without a name: /, async ({ create }) => {
    await create({ name: 'Lamp' });
    return changed((fields) => [{ key: 'heading', label: 'Title', type: 'text' }, ...fields.map((field) => ({ ...field, required: false }))]);
  }],
  ['an archived record', /^Jobs → Status: has a value the new version does not allow in "Old lamp"$/, async ({ create, actor, installed }) => {
    const old = await create({ name: 'Old lamp', status: 'waiting' });
    await archiveModuleRecord(actor, { record_id: old.id, expected_revision: old.revision, expected_manifest_digest: installed.manifest_digest, idempotency_key: randomUUID() });
    return withoutWaiting();
  }],
  ['a saved view of your own', /^Your saved view "Spare parts" does not fit version 1\.0\.1 of the app: Unknown field: spare$/, async ({ actor }) => {
    await createModuleSavedView(actor, 'check-shop', { collection_key: 'jobs', name: 'Spare parts', config: { type: 'table', fields: ['name', 'spare'], filters: [] } });
    return changed((fields) => fields.filter((field) => field.key !== 'spare'));
  }],
  ['a saved view of somebody else, whose name stays theirs', /^A view that another member saved does not fit version 1\.0\.1 of the app: Unknown field: spare$/, async ({ orgId }) => {
    const other = humanModuleActor({ orgId, userId: await person(orgId, 'member'), role: 'member', source: 'rest' });
    await createModuleSavedView(other, 'check-shop', { collection_key: 'jobs', name: 'My secret', config: { type: 'table', fields: ['name', 'spare'], filters: [] } });
    return changed((fields) => fields.filter((field) => field.key !== 'spare'));
  }],
  ['the installed version again', /^The installed app is 1\.0\.0 and this file is also 1\.0\.0\./, async () => shop()],
  ['a file that is not valid', /./, async () => ({ ...shop('1.0.1'), collections: [] })],
];

for (const [name, message, arrange] of cases) {
  test(`Check refuses what Save refuses, in the same words: ${name}`, { skip: !canRun }, async () => {
    const shopOf = await seed();
    await assertRefusedLikeSave(shopOf, await arrange(shopOf), message);
  });
}

test('a Check that passes keeps nothing, sends no signal, and Save then works', { skip: !canRun }, async () => {
  const { create, send, installed, actor, orgId } = await seed();
  const ada = await create({ name: 'Ada' }, 'customers');
  await create({ name: 'Lamp', status: 'waiting' }, 'jobs', { customers: [ada.id] });
  const old = await create({ name: 'Old lamp' });
  await archiveModuleRecord(actor, { record_id: old.id, expected_revision: old.revision, expected_manifest_digest: installed.manifest_digest, idempotency_key: randomUUID() });
  const before = await snapshot();
  const checked = await counted(() => send('upgrade/check', harmless()));
  assert.deepEqual(checked, { result: { status: 200, body: { ok: true, version: '1.0.1' } }, signals: [] });
  assert.deepEqual(await snapshot(), before);
  const saved = await counted(() => send('upgrade', harmless()));
  assert.equal(saved.result.status, 200);
  assert.equal(saved.result.body.module.manifest.version, '1.0.1');
  assert.deepEqual(saved.signals, [`org-members:${orgId}`]);
  // The person who still holds the old version is told so by both.
  await assertRefusedLikeSave({ send } as Awaited<ReturnType<typeof seed>>, changed((fields) => fields, '1.0.2'),
    /^The app changed before the update started\. Refresh and try again\.$/, { digest: installed.manifest_digest });
});

test('only a current owner or admin may Check, as with Save', { skip: !canRun }, async () => {
  const shopOf = await seed();
  await shopOf.create({ name: 'Secret job', status: 'waiting' });
  for (const role of ['member', 'guest'] as const) {
    const id = await person(shopOf.orgId, role);
    const refused = await assertRefusedLikeSave(shopOf, withoutWaiting(), /^Only workspace owners and admins can manage apps$/, { id, role });
    assert.equal(refused.status, 403);
    // A sign-in from before they lost the role says "admin"; the database decides.
    const stale = await assertRefusedLikeSave(shopOf, withoutWaiting(), /^Only active workspace owners and admins can manage apps$/, { id, role: 'admin' });
    assert.equal(stale.status, 403);
  }
  const elsewhere = await seed();
  const outsider = await assertRefusedLikeSave(shopOf, withoutWaiting(), /^Only active/, { id: elsewhere.userId });
  assert.doesNotMatch(JSON.stringify(outsider.body), /Secret job/);
});

test('one Check at a time: a second one is told so at once, without a connection or a lock, and Save is not limited', { skip: !canRun }, async () => {
  const [shopOf, other] = [await seed(), await seed()];
  await shopOf.create({ name: 'Lamp', status: 'waiting' });
  const before = await snapshot();
  // Somebody holds the app, so the first Check waits in its transaction.
  let letGo!: () => void;
  const gate = new Promise<void>((done) => { letGo = done; });
  let locked!: () => void;
  const isLocked = new Promise<void>((done) => { locked = done; });
  const holder = db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM module_installations WHERE org_id = ${shopOf.orgId} FOR UPDATE`);
    locked();
    await gate;
  });
  await isLocked;
  const first = shopOf.send('upgrade/check', harmless());
  try {
    const waits = async () => (await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)).rows[0]!.n;
    for (let tries = 0; await waits() === 0; tries += 1) {
      assert.ok(tries < 200, 'the first Check runs');
      await new Promise((done) => setTimeout(done, 25));
    }
    const busy = { status: 429, body: { error: 'Another check is running. Try again in a few seconds.', code: 'MODULE_CHECK_BUSY' } };
    const original = db.transaction;
    let opened = 0;
    db.transaction = ((...args: Parameters<typeof original>) => { opened += 1; return original.apply(db, args); }) as typeof original;
    try {
      assert.deepEqual(await shopOf.send('upgrade/check', withoutWaiting()), busy);
      assert.deepEqual(await other.send('upgrade/check', harmless()), busy);
    } finally {
      db.transaction = original;
    }
    assert.equal(opened, 0, 'no transaction was opened for them');
    assert.equal((await other.send('upgrade', harmless())).status, 200, 'Save goes on');
  } finally {
    letGo();
    await holder;
  }
  assert.equal((await first).status, 200);
  // Free again after a Check that passed, and after one that was refused.
  assert.equal((await shopOf.send('upgrade/check', withoutWaiting())).status, 400);
  assert.equal((await shopOf.send('upgrade/check', harmless())).status, 200);
  const rows = async () => (await snapshot()).module_records;
  assert.equal(await rows(), before.module_records);
});

test('a Check beside a Save never undoes or blocks it', { skip: !canRun }, async () => {
  const { orgId, create, send } = await seed();
  await create({ name: 'Lamp', status: 'waiting' });
  const [checked, saved] = await Promise.all([send('upgrade/check', harmless()), send('upgrade', harmless())]);
  assert.equal(saved.status, 200);
  // Before the Save it passes; after it, the version it started from is gone.
  assert.ok(checked.status === 200 || (checked.status === 409 && checked.body.code === 'MODULE_MANIFEST_STALE'), JSON.stringify(checked));
  const versions = await db.execute(sql`SELECT version, is_active FROM module_versions WHERE org_id = ${orgId} ORDER BY version`);
  assert.deepEqual(versions.rows, [{ version: '1.0.0', is_active: false }, { version: '1.0.1', is_active: true }]);
});

test('a Check of 5,000 records leaves every one as it was', { skip: !canRun }, async (t) => {
  const { orgId, create, send } = await seed();
  const first = await create({ name: 'Job 1', status: 'waiting' });
  const columns = (await db.execute<{ name: string }>(sql`SELECT column_name AS name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'module_records' AND is_generated = 'NEVER' ORDER BY ordinal_position`)).rows
    .map(({ name }) => name).filter((name) => !['id', 'create_idempotency_key'].includes(name));
  const list = sql.join(columns.map((name) => sql.identifier(name)), sql`, `);
  await db.execute(sql`INSERT INTO module_records (id, ${list})
    SELECT gen_random_uuid()::text, ${list} FROM module_records, generate_series(2, 5000) WHERE id = ${first.id} AND org_id = ${orgId}`);
  const before = await snapshot();
  const started = performance.now();
  const passed = await send('upgrade/check', harmless());
  const passedMs = Math.round(performance.now() - started);
  assert.deepEqual(passed, { status: 200, body: { ok: true, version: '1.0.1' } });
  const again = performance.now();
  const refused = await send('upgrade/check', withoutWaiting());
  const refusedMs = Math.round(performance.now() - again);
  assert.equal(refused.body.details.record_count, 5000);
  assert.deepEqual(await snapshot(), before);
  t.diagnostic(`5,000 records: a Check that passes ${passedMs} ms, one that is refused ${refusedMs} ms`);
});
