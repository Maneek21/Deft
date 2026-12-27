/**
 * Reminders of apps that came in a package: whichever way the package is
 * switched on again, its reminders start anew; switched off, what waits for
 * its apps is closed.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/app-date-reminders-packages-db.test.ts
 */
import './fixtures/app-run-enabled-env.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { buildDeftAppPackage, prepareModuleArtifact, NATIVE_CALENDAR_CONTRACTS, SANDBOX_EMAIL_SEND_PRIVATE_CONTRACT } from '@deft/app-kit';
import { appDateReminders } from '@deft/db/app-date-reminders';
import { mcpConnections } from '@deft/db/schema';
import { CAPABILITY_CONTRACT_VERSIONS, createCapabilityProviderDiscoverySnapshot } from '@deft/shared';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { buildPhase5ConnectedAppPackage, buildPhase5ConnectedPredecessorAppPackage, buildPhase5DependencyAppPackage } from './fixtures/phase5-connected-app-package.js';
import { runtimeSecurityPackage } from './fixtures/runtime-security-package.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { closeDb, db } from '../src/lib/db.js';
import { activateAttachmentApp, getAttachmentAppReviewContext, prepareAttachmentAppReview } from '../src/lib/app-attachment-review.js';
import { activateNativeApp, getNativeAppReviewContext, prepareNativeAppReview } from '../src/lib/app-native-review.js';
import { activateConnectedAppInstallation, activateConnectedAppUpgrade, prepareConnectedAppReview, prepareConnectedAppUpgradeReview } from '../src/lib/app-review-service.js';
import { activateRuntimeApp, getRuntimeAppReviewContext, prepareRuntimeAppReview } from '../src/lib/app-runtime-review.js';
import { activateAppInstallation, disableAppInstallation, enableAppInstallation, stageAppPackage, stageAppUpgrade } from '../src/lib/app-service.js';
import { persistAgentReplyWithActions } from '../src/lib/agent-action-proposals.js';
import { humanModuleActor, installModuleFromManifest, updateModuleInstallation } from '../src/lib/module-service.js';
import { raiseApprovalAttention } from '../src/lib/speed-inbox-refresh.js';

Object.assign(process.env, { DEFT_APP_NATIVE_CALENDAR_ENABLED: 'true', DEFT_APP_RUNTIME_CHANNEL_ENABLED: 'true', DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED: 'true',
  DEFT_APP_ATTACHMENT_BROKER_ENABLED: 'true', DEFT_APP_V5_RUNTIME_ACTIONS_ENABLED: 'true' });

const opts = { skip: !safeTestDatabaseUrl() && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
let fx: Awaited<ReturnType<typeof setupDrivesFixture>>;
const q = async (text: string, values: unknown[] = []) => (await fx.client.query(text, values)).rows;
const owner = () => humanModuleActor({ orgId: fx.orgId, userId: fx.people.owner, role: 'owner', source: 'rest' });

before(async () => { if (!opts.skip) fx = await setupDrivesFixture('app-date-packages'); });
const workspaces: string[] = [];
after(async () => {
  if (fx) {
    // The rest stays, as what other tests of packages made: versions and grants are kept for good.
    await q('DELETE FROM app_date_reminders WHERE org_id = ANY($1::text[])', [[fx.orgId, ...workspaces]]);
    await fx.client.end();
  }
  await closeDb();
});

const LONG_AGO = new Date('2001-01-01T00:00:00Z');
/** A reminder that has been on for long. */
async function remind(installationId: string, at: { orgId: string; userId?: string } = fx): Promise<void> {
  await db.insert(appDateReminders).values({ org_id: at.orgId, installation_id: installationId, collection_key: 'items', date_field: 'due', days_before: 0,
    recipient_user_id: at.userId ?? fx.people.member, stand_in_user_id: at.userId ?? fx.people.admin, starts_at: LONG_AGO });
}
/** The reminders of an app began anew a moment ago; from here on they have been on for long again. */
async function startedAnew(installationId: string): Promise<boolean> {
  const rows = await q('SELECT starts_at > now()::timestamp - interval \'1 day\' AS anew FROM app_date_reminders WHERE installation_id = $1', [installationId]);
  assert.equal(rows.length, 1);
  await q('UPDATE app_date_reminders SET starts_at = \'2001-01-01\' WHERE installation_id = $1', [installationId]);
  return rows[0]!.anew as boolean;
}
const installed = async (appId: string) => (await q(`SELECT DISTINCT module_installation_id AS id FROM app_module_bindings WHERE app_installation_id = $1`, [appId])).map((row) => String(row.id));
const epoch = async (appId: string) => (await q('SELECT lifecycle_epoch, grant_epoch FROM app_installations WHERE id = $1', [appId]))[0] as { lifecycle_epoch: number; grant_epoch: number };
const off = async (appId: string) => disableAppInstallation(owner(), appId, (await epoch(appId)).lifecycle_epoch);

async function moduleArtifact(slug: string) {
  const manifest = { schema_version: '1' as const, id: `test.${slug}`, slug, version: '1.0.0', name: slug, collections: [{ key: 'items', name: 'Items', singular_name: 'Item',
    fields: [{ key: 'title', label: 'Title', type: 'text' as const, required: true }, { key: 'due', label: 'Due', type: 'date' as const }],
    views: [{ key: 'all', name: 'All', type: 'table' as const, fields: ['title'] }], search: { title_field: 'title', subtitle_fields: [], fields: ['title'] } }],
    navigation: { default_collection: 'items', default_view: 'all' } };
  const artifact = await prepareModuleArtifact({ path: `modules/${slug}/deft.module.json`, manifest });
  return { manifest, artifact, reference: { module_id: manifest.id, version: manifest.version, manifest_path: artifact.path, manifest_digest: artifact.digest } };
}

type Review = { review_digest: string };
/** Switches a reviewed package on, off and on again. */
async function onOffOn(json: string, stage: { context: (id: string, version: string) => Promise<{ review_request: unknown }>; review: (id: string, request: unknown) => Promise<Review>; activate: (id: string, request: unknown) => Promise<unknown> },
  options: Parameters<typeof stageAppPackage>[2] = {}) {
  const staged = await stageAppPackage(owner(), json, options);
  const on = async () => {
    const { review_request } = await stage.context(staged.id, staged.version_id);
    const { review_digest } = await stage.review(staged.id, review_request);
    await stage.activate(staged.id, { ...review_request as object, expected_review_digest: review_digest, accept_host_policy: true });
  };
  await on();
  const [app] = await installed(staged.id);
  await remind(app!);
  await off(staged.id);
  assert.equal(await startedAnew(app!), false);
  await on();
  assert.equal(await startedAnew(app!), true);
}

test('a package without a review that is switched on again starts its reminders anew', opts, async () => {
  const part = await moduleArtifact('plain-again');
  const pkg = await buildDeftAppPackage({ manifest: { schema_version: '0', id: 'test.plain-again-app', version: '1.0.0', name: 'Plain', license: 'AGPL-3.0-only',
    compatibility: { app_protocol: '0' }, modules: [part.reference], navigation: [] }, artifacts: [part.artifact] });
  const staged = await stageAppPackage(owner(), pkg.json);
  await activateAppInstallation(owner(), staged.id, staged.package_digest);
  const [app] = await installed(staged.id);
  await remind(app!);
  await off(staged.id);
  await enableAppInstallation(owner(), staged.id, (await epoch(staged.id)).lifecycle_epoch);
  assert.equal(await startedAnew(app!), true);
});

const object = { type: 'object' as const, properties: { resource_id: { type: 'string' as const, maxLength: 120 } }, required: ['resource_id'], additionalProperties: false as const };

test('a runtime package that is switched on again starts its reminders anew', opts, async () => {
  const part = await moduleArtifact('runtime-again');
  const { json } = await buildDeftAppPackage({ manifest: { schema_version: '4', id: 'community.example.runtime-again', version: '1.0.0', name: 'Runtime', license: 'AGPL-3.0-only', compatibility: { app_protocol: '4' },
    modules: [part.reference], navigation: [], runtime_requirements: [{ key: 'operator', protocol_version: 'deft.app_runtime_channel.v1' }],
    private_capabilities: [{ key: 'action', version: '1', input_schema: object, output_schema: object }],
    runtime_actions: [{ key: 'perform_action', label: 'Perform action', capability_key: 'action', runtime_requirement_key: 'operator' }], experiences: [], public_actions: [] }, artifacts: [part.artifact] });
  await onOffOn(json, { context: (id, version) => getRuntimeAppReviewContext(owner(), id, version), review: (id, request) => prepareRuntimeAppReview(owner(), id, request), activate: (id, request) => activateRuntimeApp(owner(), id, request) });
});

test('a native package that is switched on again starts its reminders anew', opts, async () => {
  const part = await moduleArtifact('native-again');
  const { json } = await buildDeftAppPackage({ manifest: { schema_version: '6', id: 'community.example.native-again', version: '1.0.0', name: 'Native', license: 'AGPL-3.0-only', compatibility: { app_protocol: '6' },
    modules: [part.reference], navigation: [], runtime_requirements: [], runtime_actions: [], sync_descriptors: [], experiences: [], public_actions: [],
    private_capabilities: ['create', 'cancel'].map((name) => ({ key: `calendar_${name}`, version: '1', ...NATIVE_CALENDAR_CONTRACTS[`calendar.events.${name}.v1` as keyof typeof NATIVE_CALENDAR_CONTRACTS] })),
    native_actions: ['create', 'cancel'].map((name) => ({ key: `${name}_event`, label: `${name} event`, capability_key: `calendar_${name}`, operation: `calendar.events.${name}.v1` })) } as never, artifacts: [part.artifact] });
  await onOffOn(json, { context: (id, version) => getNativeAppReviewContext(owner(), id, version), review: (id, request) => prepareNativeAppReview(owner(), id, request), activate: (id, request) => activateNativeApp(owner(), id, request) });
});

test('a package with attachments that is switched on again starts its reminders anew', opts, async () => {
  const part = await moduleArtifact('attachment-again');
  const source = JSON.parse((await runtimeSecurityPackage()).json) as { manifest: Record<string, unknown>; artifacts: unknown[] };
  const { json } = await buildDeftAppPackage({ manifest: { ...source.manifest, id: 'community.example.attachment-again', modules: [part.reference] } as never, artifacts: [...source.artifacts, part.artifact] as never });
  const composition = { composition: true } as const;
  await onOffOn(json, { context: (id, version) => getAttachmentAppReviewContext(owner(), id, version, composition), review: (id, request) => prepareAttachmentAppReview(owner(), id, request, composition),
    activate: (id, request) => activateAttachmentApp(owner(), id, request, composition) }, { attachmentStage: true, attachmentComposition: true });
});

/** A workspace with only its owner: the packages below bring the same apps each time. */
async function connected() {
  const orgId = randomUUID(), userId = randomUUID(), connectionId = randomUUID();
  workspaces.push(orgId);
  await q('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $1)', [orgId, 'Connected']);
  await q('INSERT INTO users (id, name, email) VALUES ($1, $2, $3)', [userId, 'Owner', `${userId}@example.test`]);
  await q(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'owner')`, [randomUUID(), orgId, userId]);
  const actor = humanModuleActor({ orgId, userId, role: 'owner', source: 'rest' });
  const dependency = await stageAppPackage(actor, (await buildPhase5DependencyAppPackage()).json);
  await activateAppInstallation(actor, dependency.id, dependency.package_digest);
  await db.insert(mcpConnections).values({ id: connectionId, org_id: orgId, name: 'Mail', slug: `mail-${connectionId}`, server_url: 'https://mail.example.test/mcp', transport: 'streamable-http', auth_type: 'none', is_active: true, created_by: userId });
  const provider = { org_id: orgId, provider_kind: 'mcp' as const, provider_instance_id: connectionId };
  const { input_schema, output_schema } = SANDBOX_EMAIL_SEND_PRIVATE_CONTRACT;
  const snapshot = await createCapabilityProviderDiscoverySnapshot({ adapter_contract_version: CAPABILITY_CONTRACT_VERSIONS.mcp_adapter, provider, captured_at: '2026-08-31T12:00:00.000Z',
    operations: [{ identity: { provider, operation_name: 'send_email' }, title: 'Send', description: 'Send.', input_schema, output_schema }] });
  const capability = { discover: async () => ({ provider_kind: 'mcp' as const, snapshot, tools: [{ name: 'mcp__mail__send_email', originalName: 'send_email', description: 'Send', inputSchema: input_schema, outputSchema: output_schema,
    connectionId, connectionSlug: 'mail', isWrite: true, approvalTier: 'full-review' as const, rawTool: { name: 'send_email' } }] }) };
  return { actor, orgId, userId,
    off: async (appId: string) => disableAppInstallation(actor, appId, (await epoch(appId)).lifecycle_epoch),
    activate: async (appId: string, versionId: string, priorVersionId?: string) => {
      const [version] = await q('SELECT v.package_digest, g.snapshot_digest FROM app_versions v JOIN app_grant_snapshots g ON g.id = v.requested_grant_snapshot_id WHERE v.id = $1', [versionId]) as [{ package_digest: string; snapshot_digest: string }];
      const now = await epoch(appId);
      const request = { app_version_id: versionId, expected_package_digest: version.package_digest, expected_requested_snapshot_digest: version.snapshot_digest, expected_lifecycle_epoch: now.lifecycle_epoch, expected_grant_epoch: now.grant_epoch,
        connector_selections: [{ connector_requirement_key: 'mail_provider', mcp_connection_id: connectionId }] };
      if (priorVersionId) {
        const update = { ...request, schema_version: 'deft.connected_app_upgrade_request.v1' as const, prior_app_version_id: priorVersionId, pending_work_policy: 'supersede_pending_work' as const };
        const review = await prepareConnectedAppUpgradeReview(actor, appId, update, capability);
        return void await activateConnectedAppUpgrade(actor, appId, { ...update, expected_review_digest: review.connected_review.review_digest, expected_upgrade_review_digest: review.upgrade_review_digest, accept_host_policy: true }, capability);
      }
      const review = await prepareConnectedAppReview(actor, appId, request, capability);
      await activateConnectedAppInstallation(actor, appId, { ...request, expected_review_digest: review.review_digest, accept_host_policy: true, accept_module_adoptions: review.module_adoptions.length > 0 }, capability);
    },
  };
}

test('an app that was off starts its reminders anew when a connected package adopts it, and when that is switched on again', opts, async () => {
  const at = await connected();
  const built = await buildPhase5ConnectedAppPackage();
  const own = await installModuleFromManifest(at.actor, JSON.parse(built.package.artifacts[0]!.content), { source: 'sideloaded' });
  await remind(own.id, at);
  await updateModuleInstallation(at.actor, own.slug, { enabled: false });
  const staged = await stageAppPackage(at.actor, built.json);
  await at.activate(staged.id, staged.version_id);
  assert.deepEqual(await installed(staged.id), [own.id]);
  assert.equal(await startedAnew(own.id), true, 'adopted');
  await at.off(staged.id);
  await at.activate(staged.id, staged.version_id);
  assert.equal(await startedAnew(own.id), true, 'switched on again');
});

for (const [what, changes] of [['the same apps', {}], ['a newer app', { module_version: '9.0.0', add_campaign_code: true }]] as const) {
  test(`an update of a package to ${what} starts the reminders anew only when the package was off`, opts, async () => {
    for (const wasOff of [false, true]) {
      const at = await connected();
      const before = await stageAppPackage(at.actor, (await buildPhase5ConnectedPredecessorAppPackage()).json);
      const active = await activateAppInstallation(at.actor, before.id, before.package_digest);
      const [app] = await installed(before.id);
      await remind(app!, at);
      const next = await stageAppUpgrade(at.actor, before.id, (await buildPhase5ConnectedAppPackage(changes)).json, active.lifecycle_epoch);
      if (wasOff) await at.off(before.id);
      await at.activate(before.id, next.version_id, active.version_id);
      assert.deepEqual(await installed(before.id), [app]);
      assert.equal(await startedAnew(app!), wasOff);
    }
  });
}

test('a package that is switched off closes what waits for each of its apps, as an app from a file does', opts, async () => {
  const parts = [await moduleArtifact('waiting-one'), await moduleArtifact('waiting-two')];
  const pkg = await buildDeftAppPackage({ manifest: { schema_version: '0', id: 'test.waiting-app', version: '1.0.0', name: 'Waiting', license: 'AGPL-3.0-only',
    compatibility: { app_protocol: '0' }, modules: parts.map(({ reference }) => reference), navigation: [] }, artifacts: parts.map(({ artifact }) => artifact) });
  const staged = await stageAppPackage(owner(), pkg.json);
  await activateAppInstallation(owner(), staged.id, staged.package_digest);
  const other = await installModuleFromManifest(owner(), (await moduleArtifact('not-in-it')).manifest, { source: 'sideloaded' });
  await q(`UPDATE module_installations SET agent_access = 'write' WHERE org_id = $1`, [fx.orgId]);
  const [defty] = await q(`SELECT id FROM users WHERE email = 'deft-agent@system.local'`);
  const [{ digest }] = await q(`SELECT v.manifest_digest AS digest FROM module_versions v JOIN module_installations m ON m.id = v.installation_id WHERE m.org_id = $1 AND m.module_id = $2`, [fx.orgId, parts[1]!.manifest.id]) as [{ digest: string }];
  const reminder = (module_id: string) => ({ action: 'app_reminder_propose', params: { module_id, collection_key: 'items', date_field: 'due', days_before: 1, person: fx.people.member, stand_in: fx.people.admin }, approval_tier: 'full' as const });
  const { actions } = await persistAgentReplyWithActions({ orgId: fx.orgId, spaceId: fx.spaces.team, userId: fx.people.owner, agentUserId: defty?.id ?? fx.people.agentUser, content: 'I prepared it.', metadata: {}, pendingActions: [
    reminder(parts[0]!.manifest.id), reminder(parts[1]!.manifest.id), reminder(other.module_id),
    { action: 'module_record_create', params: { module_id: parts[1]!.manifest.id, collection_key: 'items', data: { title: 'New' }, relations: {}, expected_manifest_digest: digest, idempotency_key: randomUUID() }, approval_tier: 'quick' },
  ] });
  assert.equal(actions.length, 4);
  for (const { id } of actions) await raiseApprovalAttention(fx.orgId, id);
  const open = async () => (await q(`SELECT source_id FROM attention_items WHERE org_id = $1 AND source_type = 'agent_action' AND state <> 'resolved'`, [fx.orgId])).length;
  assert.ok(await open() >= 4);
  await off(staged.id);
  const rows = await q(`SELECT a.action, a.params ->> 'module_id' AS module_id, a.approval_status AS status, a.error, r.decision FROM agent_actions a LEFT JOIN action_receipts r ON r.action_id = a.id WHERE a.org_id = $1`, [fx.orgId]);
  const kept = rows.filter(({ status }) => status === 'pending');
  assert.deepEqual(kept.map(({ module_id }) => module_id), [other.module_id]);
  const closed = rows.filter(({ status }) => status !== 'pending');
  assert.deepEqual(closed.map(({ action, status, decision }) => [action, status, decision]).sort(), [['app_reminder_propose', 'expired', 'expired'], ['app_reminder_propose', 'expired', 'expired'], ['module_record_create', 'expired', 'expired']]);
  for (const { error } of closed) assert.match(String(error), /turned off before this action was reviewed/);
  const left = await q(`SELECT DISTINCT source_id FROM attention_items WHERE org_id = $1 AND source_type = 'agent_action' AND state <> 'resolved'`, [fx.orgId]);
  assert.deepEqual(left.map(({ source_id }) => source_id), [actions.find(({ params }) => (params as { module_id: string }).module_id === other.module_id)!.id]);
});
