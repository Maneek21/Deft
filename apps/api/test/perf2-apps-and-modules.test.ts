import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { parseAttachmentAppManifest } from '@deft/app-kit/core';
import {
  digestSupportedModuleManifest,
  parseSupportedDeftModuleManifest,
} from '@deft/shared/modules';
import {
  APP_AUTHORITY_MANIFEST_CACHE_ENTRIES,
  createAppAuthorityManifestParser,
} from '../src/lib/app-authority-manifest.js';
import { withAppDataBinaryIo } from '../src/lib/app-data-io-limits.js';
import {
  connectionProfileDigest,
  loadAppConnectionSessionRegistry,
} from '../src/lib/app-connection-session-registry.js';
import { verifyManifest } from '../src/lib/module-service.js';
import { tryExecuteInstalledTool } from '../src/lib/app-installed-tool-discovery.js';
import { markWorkIntentsExpiredForActions } from '../src/lib/work-intents.js';
import { db, closeDb } from '../src/lib/db.js';
import { agentActions, orgs, users, workIntents } from '@deft/db/schema';

const manifestFixture = () =>
  JSON.parse(readFileSync(new URL('./fixtures/runtime-security-manifest.json', import.meta.url), 'utf8'));

const hasTestDb = Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL === process.env.DEFT_TEST_DATABASE_URL);

after(async () => {
  await closeDb();
});

test('app-authority-manifest LRU retains 64 entries before evicting oldest', () => {
  assert.equal(APP_AUTHORITY_MANIFEST_CACHE_ENTRIES, 64);
  let calls = 0;
  const parse = createAppAuthorityManifestParser((raw) => {
    calls++;
    return parseAttachmentAppManifest(raw);
  });
  const base = manifestFixture();
  const scope = { org_id: 'org-perf2', app_version_id: 'ver-perf2' };
  const first = { ...base, version: '1.0.0' };
  parse(first, scope);
  assert.equal(calls, 1);
  // Fill 63 more entries (total = 64, at capacity).
  for (let i = 1; i < 64; i++) {
    parse({ ...base, version: `1.0.${i}` }, scope);
  }
  assert.equal(calls, 64);
  // Accessing the first entry hits the cache and refreshes its recency.
  parse(first, scope);
  assert.equal(calls, 64);
  // Adding the 65th entry evicts the least-recently-used entry (1.0.1), not 1.0.0.
  parse({ ...base, version: '1.0.64' }, scope);
  assert.equal(calls, 65);
  parse(first, scope);
  assert.equal(calls, 65);
  parse({ ...base, version: '1.0.1' }, scope);
  assert.equal(calls, 66);
});

test('app-data-io-limits drain() scans waiting queue so blocked owner does not starve another owner', async () => {
  const gate = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  };
  const ownerA = { org_id: 'perf2-drain', user_id: 'owner-a' };
  const ownerB = { org_id: 'perf2-drain', user_id: 'owner-b' };
  const ownerC = { org_id: 'perf2-drain', user_id: 'owner-c' };
  const holdA = gate();
  const holdC = gate();
  const holdCRelease = gate();
  const active: Promise<unknown>[] = [];

  // Fill global capacity (8): Owner A holds 4 (at perOwner=4), Owner C holds 4.
  for (let i = 0; i < 4; i++) active.push(withAppDataBinaryIo(ownerA, 'file_read', () => holdA.promise));
  active.push(withAppDataBinaryIo(ownerC, 'file_read', () => holdCRelease.promise));
  for (let i = 0; i < 3; i++) active.push(withAppDataBinaryIo(ownerC, 'file_read', () => holdC.promise));

  // Queue Owner A FIRST (blocked by perOwner=4 even when global drops to 7),
  // then Owner B SECOND (eligible as soon as global drops to 7).
  const waiterA = withAppDataBinaryIo(ownerA, 'file_read', async () => 'owner-a-admitted');
  let ownerBAdmitted = false;
  const waiterB = withAppDataBinaryIo(ownerB, 'file_read', async () => {
    ownerBAdmitted = true;
    return 'owner-b-admitted';
  });

  // Free only one slot held by Owner C. Without queue scanning, waiterA would
  // head-of-line block waiterB until the 2s timeout expires.
  holdCRelease.release();
  assert.equal(await waiterB, 'owner-b-admitted');
  assert.equal(ownerBAdmitted, true);

  holdA.release();
  holdC.release();
  assert.equal(await waiterA, 'owner-a-admitted');
  await Promise.all(active);
});

test('loadAppConnectionSessionRegistry memoizes static config by lstat identity and invalidates on replace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deft-perf2-reg-'));
  const path = join(dir, 'reviewed-http.json');
  const token1 = 'a'.repeat(43);
  const token2 = 'c'.repeat(43);
  const profile = {
    schema_version: 'deft.app_connection_profile.v1' as const,
    key: 'mail',
    provider_id: 'google_mail',
    operator_user_id: randomUUID(),
    runtime_requirement_key: 'mail',
    resource_key: 'messages',
    action_keys: ['send_message'],
    authorization_origin: 'https://accounts.google.com',
    credential_custody: 'runtime' as const,
    executable: false as const,
  };
  const entry = {
    org_id: randomUUID(),
    installation_id: randomUUID(),
    runtime_registration_id: randomUUID(),
    runtime_epoch: 1,
    profile,
    endpoint: 'https://runtime.example.test/v1/connections',
    runtime_auth_token: 'b'.repeat(43),
    authority_token_sha256: 'sha256:' + createHash('sha256').update(token1).digest('hex'),
  };
  const scope = {
    org_id: entry.org_id,
    owner_user_id: profile.operator_user_id,
    installation_id: entry.installation_id,
    app_version_id: randomUUID(),
    grant_snapshot_id: randomUUID(),
    package_digest: 'sha256:' + '1'.repeat(64),
    grant_snapshot_digest: 'sha256:' + '2'.repeat(64),
    lifecycle_epoch: 1,
    grant_epoch: 1,
    target_key: 'personal',
    resource_key: 'messages',
    resource_binding_id: randomUUID(),
    runtime_registration_id: entry.runtime_registration_id,
    operator_user_id: profile.operator_user_id,
    runtime_epoch: entry.runtime_epoch,
    profile_digest: connectionProfileDigest(profile),
    consent_expires_at: new Date(Date.now() + 600_000).toISOString(),
  };
  const writeConfig = async (entries: unknown[]) => {
    await writeFile(path, JSON.stringify({ schema_version: 'deft.app_connection_http_registrations.v1', entries }), { mode: 0o600 });
    await chmod(path, 0o600);
  };
  try {
    await writeConfig([entry]);
    const first = await loadAppConnectionSessionRegistry(path, undefined, { trustedSuccessors: false });
    const second = await loadAppConnectionSessionRegistry(path, undefined, { trustedSuccessors: false });
    assert.strictEqual(first, second, 'unchanged stat identity reuses memoized base registry');
    first.authenticate(scope, 'Bearer ' + token1);

    // Replace file with different size/mtime and new token.
    await writeConfig([
      { ...entry, authority_token_sha256: 'sha256:' + createHash('sha256').update(token2).digest('hex') },
      { ...entry, installation_id: randomUUID(), runtime_registration_id: randomUUID(), runtime_epoch: 2 },
    ]);
    const third = await loadAppConnectionSessionRegistry(path, undefined, { trustedSuccessors: false });
    assert.notStrictEqual(first, third, 'stat change invalidates memoized registry');
    assert.throws(() => third.authenticate(scope, 'Bearer ' + token1));
    third.authenticate(scope, 'Bearer ' + token2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('verifyManifest content cache isolates returned clones and catches direct manifest tampering', async () => {
  const validManifest = parseSupportedDeftModuleManifest({
    schema_version: '2',
    id: 'org.example.perf2crm',
    name: 'Perf2 CRM',
    slug: 'perf2-crm',
    version: '1.0.0',
    collections: [
      {
        key: 'contacts',
        name: 'Contacts',
        singular_name: 'Contact',
        fields: [{ key: 'name', label: 'Name', type: 'text', required: true }],
      },
    ],
  });
  const digest = await digestSupportedModuleManifest(validManifest);
  const versionRow = {
    id: randomUUID(),
    org_id: randomUUID(),
    installation_id: randomUUID(),
    version: '1.0.0',
    manifest: validManifest,
    manifest_digest: digest,
    is_active: true,
    created_at: new Date(),
    updated_at: new Date(),
  } as any;

  const first = await verifyManifest(versionRow);
  const second = await verifyManifest(versionRow);
  assert.deepEqual(first, second);
  assert.notStrictEqual(first, second);
  first.name = 'poisoned';
  assert.equal((await verifyManifest(versionRow)).name, 'Perf2 CRM');

  // Simulating a direct SQL edit to manifest content with same id & advertised digest
  // must miss the content-verified cache and fail digest verification.
  await assert.rejects(() =>
    verifyManifest({
      ...versionRow,
      manifest: { ...validManifest, name: 'Tampered CRM' },
    }),
  );
});

test('incremental response byte length matches JSON.stringify byte length exactly', () => {
  const checkpoint = { generation: 3, cursor_sequence: 42, last_applied_at: '2026-12-31T00:00:00.000Z', freshness: 'unknown' as const };
  const base = Buffer.byteLength(JSON.stringify({ items: [], next_cursor: null, checkpoint }), 'utf8');
  const samples = [
    { id: '1', label: 'Hello 🌍 world', data: { note: 'café "quoted" \n line' } },
    { id: '2', label: 'Second row', data: { n: 123, ok: true } },
    { id: '3', label: 'Third — 日本語', data: { x: 'a'.repeat(50) } },
  ];
  const cursor = 'abc123.def456';
  let itemsBytes = 0;
  const items: typeof samples = [];
  for (const sample of samples) {
    itemsBytes += (items.length > 0 ? 1 : 0) + Buffer.byteLength(JSON.stringify(sample), 'utf8');
    items.push(sample);
    for (const nextCursor of [null, cursor]) {
      const cursorDelta = nextCursor === null ? 0 : Buffer.byteLength(JSON.stringify(nextCursor), 'utf8') - 4;
      const incremental = base + itemsBytes + cursorDelta;
      const exact = Buffer.byteLength(JSON.stringify({ items, next_cursor: nextCursor, checkpoint }), 'utf8');
      assert.equal(incremental, exact);
    }
  }
});

test('tryExecuteInstalledTool returns matched:false when workspace has no apps', { skip: !hasTestDb }, async () => {
  const orgId = randomUUID();
  const userId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'Perf2 Empty', slug: `perf2-empty-${orgId.slice(0, 8)}` });
  await db.insert(users).values({ id: userId, email: `perf2-${userId.slice(0, 8)}@example.test`, name: 'Perf2 User' });
  try {
    const outcome = await tryExecuteInstalledTool('nonexistent_tool', {}, {
      kind: 'defty',
      org_id: orgId,
      user_id: userId,
    });
    assert.deepEqual(outcome, { matched: false });
  } finally {
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(orgs).where(eq(orgs.id, orgId));
  }
});

test('markWorkIntentsExpiredForActions batches updates and rejects spoofed actions', { skip: !hasTestDb }, async () => {
  const orgId = randomUUID();
  const userId = randomUUID();
  const intentA = randomUUID();
  const intentB = randomUUID();
  const intentSpoof = randomUUID();
  const actionA = randomUUID();
  const actionB = randomUUID();
  const spoofAction = randomUUID();

  await db.insert(orgs).values({ id: orgId, name: 'Perf2 Intents', slug: `perf2-intents-${orgId.slice(0, 8)}` });
  await db.insert(users).values({ id: userId, email: `perf2-i-${userId.slice(0, 8)}@example.test`, name: 'Perf2 User' });
  try {
    await db.insert(workIntents).values([
      { id: intentA, org_id: orgId, source_user_id: userId, kind: 'task_candidate', status: 'proposed', title: 'Intent A', summary: 'A', proposed_action: 'task_create', proposed_params: {}, dedupe_key: `perf2:a:${intentA}` },
      { id: intentB, org_id: orgId, source_user_id: userId, kind: 'task_candidate', status: 'proposed', title: 'Intent B', summary: 'B', proposed_action: 'task_create', proposed_params: {}, dedupe_key: `perf2:b:${intentB}` },
      { id: intentSpoof, org_id: orgId, source_user_id: userId, kind: 'task_candidate', status: 'proposed', title: 'Intent Spoof', summary: 'S', proposed_action: 'task_create', proposed_params: {}, dedupe_key: `perf2:s:${intentSpoof}` },
    ]);
    await db.insert(agentActions).values([
      { id: actionA, org_id: orgId, user_id: userId, action: 'task_create', params: { work_intent_id: intentA }, source: 'defty_capture', approval_tier: 'quick', approval_status: 'expired' },
      { id: actionB, org_id: orgId, user_id: userId, action: 'task_create', params: { work_intent_id: intentB }, source: 'defty_capture', approval_tier: 'quick', approval_status: 'expired' },
      { id: spoofAction, org_id: orgId, user_id: userId, action: 'task_create', params: { work_intent_id: intentA }, source: 'user_chat', approval_tier: 'quick', approval_status: 'expired' },
    ]);

    const expired = await markWorkIntentsExpiredForActions({
      orgId,
      actions: [
        { id: actionA, params: { work_intent_id: intentA } },
        { id: actionB, params: { work_intent_id: intentB } },
        { id: spoofAction, params: { work_intent_id: intentSpoof } },
        { id: actionA, params: { work_intent_id: intentSpoof } },
      ],
      reason: 'Timed out',
    });
    assert.equal(expired, 2);

    const rows = await db.select({ id: workIntents.id, status: workIntents.status, converted_action_id: workIntents.converted_action_id })
      .from(workIntents).where(eq(workIntents.org_id, orgId));
    const byId = new Map(rows.map((r) => [r.id, r]));
    assert.equal(byId.get(intentA)?.status, 'expired');
    assert.equal(byId.get(intentA)?.converted_action_id, actionA);
    assert.equal(byId.get(intentB)?.status, 'expired');
    assert.equal(byId.get(intentB)?.converted_action_id, actionB);
    assert.equal(byId.get(intentSpoof)?.status, 'proposed');
    assert.equal(byId.get(intentSpoof)?.converted_action_id, null);
  } finally {
    await db.delete(workIntents).where(eq(workIntents.org_id, orgId));
    await db.delete(agentActions).where(eq(agentActions.org_id, orgId));
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(orgs).where(eq(orgs.id, orgId));
  }
});
