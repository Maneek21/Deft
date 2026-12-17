import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
// CI-only setup follows app-runtime-upgrade-continuity-db.test.ts. Its
// fixture is local to that test and cannot be imported without running it.
import { runtimeSecurityPackage } from './fixtures/runtime-security-package.js';
const target = process.env.DEFT_TEST_DATABASE_URL;
const safe = Boolean(process.env.CI === 'true' && target && target === process.env.DATABASE_URL && /(?:_test|deft_test)/.test(new URL(target).pathname));

test('real trusted upgrade rolls back, retries once and recovers a lost acknowledgement', { skip: !safe, timeout: 600000 }, async t => {
  Object.assign(process.env, { DEFT_APPS_ENABLED: 'true', DEFT_APP_PRIVATE_STATE_ENABLED: 'true', DEFT_APP_RUNS_ENABLED: 'true',
    DEFT_APP_RUN_APP_ORIGIN_ENABLED: 'true', DEFT_APP_ATTACHMENT_BROKER_ENABLED: 'true', DEFT_APP_RUNTIME_CHANNEL_ENABLED: 'true',
    DEFT_APP_V5_RUNTIME_ACTIONS_ENABLED: 'true', DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED: 'true', DEFT_APP_OWNER_CONNECTIONS_ENABLED: 'true',
    DEFT_APP_EXPERIENCE_RESOURCE_EXPOSURE_ENABLED: 'true', DEFT_PUBLIC_URL: 'https://host.example' });
  const ring = (id: string) => ({ current: id, keys: { [id]: createHash('sha256').update('upgrade-continuity:' + id).digest('base64') } });
  process.env.DEFT_APP_RUN_KEYRINGS = JSON.stringify({ schema_version: 'deft.app_run_keyring.v1', run_encryption: ring('p2-enc'),
    receipt_signing: ring('p2-sign'), fingerprint: ring('p2-fp') });
  const [{ Hono }, { db, closeDb }, s, d, kit, web, { authMiddleware }, { appRoutes }, blob, owner, connectionRoutes, observations,
    runtime, attachments, sessions, continuation, background, actionAuthority, attachmentAuthority] = await Promise.all([
    import('hono'), import('../src/lib/db.js'), import('@deft/db/schema'), import('drizzle-orm'), import('@deft/app-kit'),
    import('../src/lib/web-sessions.js'), import('../src/middleware/auth.js'), import('../src/routes/apps.js'), import('../src/routes/app-attachments.js'),
    import('../src/routes/app-owner-connections.js'), import('../src/routes/app-connection-sessions.js'), import('../src/routes/app-resource-observations.js'),
    import('../src/lib/app-run-runtime.js'), import('../src/lib/app-attachment-runtime.js'), import('../src/lib/app-connection-session-authority.js'),
    import('../src/lib/app-connection-consent-continuation-service.js'), import('../src/lib/app-runtime-background-access.js'),
    import('../src/lib/app-runtime-authority.js'), import('../src/lib/app-attachment-sync-authority.js'),
  ]);
  await runtime.getAppRunRuntime();
  const { and, eq } = d;
  const directory = await mkdtemp(join(tmpdir(), 'deft-p2-continuity-')), configPath = join(directory, 'transport.json');
  const previousConfig = process.env.DEFT_APP_CONNECTION_HTTP_CONFIG, realFetch = globalThis.fetch;
  process.env.DEFT_APP_CONNECTION_HTTP_CONFIG = configPath;
  const app = new Hono(); app.use('/api/apps/*', authMiddleware); app.route('/api/apps', appRoutes);
  app.route('/api/app-owner-connections', owner.appOwnerConnectionRoutes); app.route('/api/app-connection-sessions', connectionRoutes.appConnectionSessionRoutes);
  app.route('/api/app-resource-observations', observations.appResourceObservationRoutes);
  app.route('/api/app-experiences', (await import('../src/routes/app-experiences.js')).appExperienceRoutes);
  const entries: any[] = [], installed: any[] = [], dispatches: any[] = [], authorityChecks: string[] = [];
  let failDelivery = false,losePrepareReply = false;
  const preparedReplies=new Map<string,any>();
  const digest = (value: unknown) => 'sha256:' + createHash('sha256').update(kit.canonicalConnectionReattachmentJson(value)).digest('hex');
  const generations = new Map<string, number>();
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== 'runtime.example.test') throw Error("Unexpected outbound request");
    const body = JSON.parse(String(init?.body)), account = { account_ref: 'account_' + body.scope.owner_user_id.replaceAll('-', ''), label: 'Synthetic account' };
    assert.equal((init?.headers as Record<string,string>).Authorization, 'Bearer ' + 'r'.repeat(43));
    dispatches.push({ schema: body.schema_version, operation: body.operation, scope: body.scope });
    const reply = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    if (body.schema_version === background.CHANNEL_INSTALL_SCHEMA) {
      const pool = db.$client as unknown as { totalCount: number; idleCount: number };
      assert.equal(pool.totalCount - pool.idleCount, 0, 'successor issuance commits before the Runtime delivery network call');
      if (failDelivery) return new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } });
      for (const item of body.channels) {
        const credential = item.channel.credential;
        const allowed = item.kind === 'action'
          ? await db.transaction(tx => actionAuthority.loadLiveRuntimeAuthority(tx, body.scope.org_id, credential.session_id, actionAuthority.hashAppRuntimeToken(credential.session_token), () => new Date()))
          : await db.transaction(async tx => attachmentAuthority.loadLiveAttachmentSyncAuthority(tx, { org_id: body.scope.org_id, session_id: credential.session_id,
            token_hash: (await import('../src/lib/app-attachment-policy.js')).hashAppAttachmentSessionToken(credential.session_token), clock: () => new Date() }));
        assert.ok(allowed, 'Runtime proves each delivered session against current Host authority');
        installed.push({ ...item, scope: body.scope });
      }
      return reply({ schema_version: 'deft.app_runtime_channel_install_result.v1', installed: body.channels.map((item: any) => ({ kind: item.kind,
        runtime_registration_id: item.channel.registration.runtime_registration_id, session_id: item.channel.credential.session_id, expires_at: item.channel.technical_renewal.expires_at })) });
    }
    if (body.schema_version === 'deft.app_connection_runtime.v2') {
      if (body.operation === 'begin') { generations.set(account.account_ref, 1); return reply({ state: 'awaiting_callback', runtime_session_ref: randomUUID(), authorization_url: 'https://provider.example/authorize' }); }
      return reply({ state: 'connected', account });
    }
    const reattach = body.schema_version === 'deft.app_connection_reattach_runtime.v2';
    assert.ok(reattach || body.schema_version === 'deft.app_connection_consent_continuation_runtime.v1');
    const path = reattach ? 'reattach-authority' : 'consent-continuation-authority';
    const checked = await app.request('/api/app-connection-sessions/runtime/' + path, { method: 'POST', headers: {
      authorization: 'Bearer ' + 'a'.repeat(43), 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const verdict = await checked.json() as any;
    assert.equal(checked.status, 200, JSON.stringify(verdict)); authorityChecks.push(path);
    const generation = generations.get(account.account_ref) ?? 1;
    if (body.operation === 'prepare') {
      const eligible={schema_version:body.schema_version,session_id:body.session_id,state:'eligible',account,custody_generation:generation,custody_digest:'sha256:'+'c'.repeat(64)};
      if(reattach){preparedReplies.set(body.session_id,eligible);if(losePrepareReply){losePrepareReply=false;throw Error('synthetic lost prepare acknowledgement');}}
      return reply(eligible);
    }
    if(reattach&&body.operation==='status'&&preparedReplies.has(body.session_id))return reply(preparedReplies.get(body.session_id));
    if(reattach&&body.operation==='activate')preparedReplies.delete(body.session_id);
    const runtime_session_ref = randomUUID(), custody_generation = reattach ? generation + 1 : generation;
    const result: any = { schema_version: body.schema_version, session_id: body.session_id, state: 'connected', account, runtime_session_ref, custody_generation, receipt_digest: 'sha256:' + '0'.repeat(64) };
    if (reattach) {
      const [stored] = await db.select().from(s.appConnectionSessions).where(and(eq(s.appConnectionSessions.org_id, body.scope.org_id), eq(s.appConnectionSessions.session_id, body.session_id)));
      result.receipt_digest = (await import('../src/lib/app-connection-reattachment-service.js')).connectionReattachmentReceiptDigest(stored!.record as any, result);
      generations.set(account.account_ref, custody_generation);
    } else result.receipt_digest = digest(kit.appConnectionConsentContinuationReceiptValue(body, body.review, runtime_session_ref));
    return reply(result);
  }) as typeof fetch;
  t.after(async () => { globalThis.fetch = realFetch; process.env.DEFT_APP_CONNECTION_HTTP_CONFIG = previousConfig;
    await attachments.shutdownAppAttachmentRuntime(); await runtime.shutdownAppRunRuntime(); await closeDb(); await rm(directory, { recursive: true, force: true }); });
  const writeConfig = () => writeFile(configPath, JSON.stringify({ schema_version: 'deft.app_connection_http_registrations.v1', entries }), { mode: 0o600 });
  const call = async (path: string, token: string, value?: unknown, method?: string) => {
    const response = await app.request(path, { method: method ?? (value === undefined ? 'GET' : 'POST'), headers: { authorization: 'Bearer ' + token,
      ...(value === undefined ? {} : { 'content-type': 'application/json' }) }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
    const body = await response.json() as any; assert.ok(response.ok, path + ': ' + response.status + ' ' + JSON.stringify(body)); return body;
  };
  const fixture = async (trusted = true, persistent = true, shared = false, stores = false, shortConsent = false) => {
    entries.length = 0;
    const org = randomUUID(), person = randomUUID(), admin = randomUUID();
    await db.insert(s.orgs).values({ id: org, name: 'Upgrade continuity', slug: 'p2-' + org });
    await db.insert(s.users).values([person, admin].map(id => ({ id, name: 'Synthetic owner', email: id + '@example.test' })));
    await db.insert(s.orgMembers).values([{ org_id: org, user_id: person, role: 'owner', is_active: true }, { org_id: org, user_id: admin, role: 'admin', is_active: true }]);
    const ownerWeb = await web.createWebSession({ id: person, org_id: org, email: person + '@example.test' });
    const adminWeb = await web.createWebSession({ id: admin, org_id: org, email: admin + '@example.test' });
    const pack = JSON.parse((await runtimeSecurityPackage()).json); pack.manifest.id = 'community.example.continuity.a' + org.replaceAll('-', '');
    if (stores) pack.manifest.record_stores = ['alpha', 'beta'].map(key => ({ schema_version: 'deft.app_record_store.v1', key, resource_key: 'inbox',
      runtime_requirement_key: 'sync_provider', max_record_bytes: 1024, max_files: 0, max_file_bytes: 1024, max_total_file_bytes: 1024 }));
    const operatorId = shared ? admin : person;
    pack.manifest.owner_connections = [{ key: 'account', resource_key: 'inbox', action_keys: ['send_message'], max_consent_seconds: 86400 * 90,
      allow_until_revoked: true, provider_profile_key: 'test_provider', runtime_requirement_key: 'sync_provider' }];
    const packageJson = (await kit.buildDeftAppPackage({ manifest: pack.manifest, artifacts: pack.artifacts })).json;
    const { app: installation } = await call('/api/apps/blob/composition/stage', adminWeb.accessToken, JSON.parse(packageJson));
    const context = await call(`/api/apps/blob/composition/${installation.id}/context?app_version_id=${installation.version_id}`, adminWeb.accessToken);
    const { review } = await call(`/api/apps/blob/composition/${installation.id}/review`, adminWeb.accessToken, context.review_request);
    await call(`/api/apps/blob/composition/${installation.id}/activate`, adminWeb.accessToken, { ...context.review_request, expected_review_digest: review.review_digest, accept_host_policy: true });
    const current = async () => (await db.select().from(s.appInstallations).where(eq(s.appInstallations.id, installation.id)))[0]!;
    const state = await current(), [version] = await db.select().from(s.appVersions).where(eq(s.appVersions.id, state.active_version_id!)),
      [grant] = await db.select().from(s.appGrantSnapshots).where(eq(s.appGrantSnapshots.id, state.active_grant_snapshot_id!));
    const entry = { org_id: org, installation_id: installation.id, runtime_registration_id: randomUUID(), runtime_epoch: 1, connection_protocol: 'v2',
      profile: { schema_version: 'deft.app_connection_profile.v1', key: 'test_provider', provider_id: 'test_provider', operator_user_id: operatorId,
        runtime_requirement_key: 'sync_provider', resource_key: 'inbox', action_keys: ['send_message'], authorization_origin: 'https://provider.example', credential_custody: 'runtime', executable: false },
      endpoint: 'https://runtime.example.test/v1/connections', runtime_auth_token: 'r'.repeat(43), authority_token_sha256: 'sha256:' + createHash('sha256').update('a'.repeat(43)).digest('hex') };
    entries.push(entry); await writeConfig();
    const input = { installation_id: installation.id, policy_key: 'account', operator_user_id: operatorId,
      limits: { max_records_per_page: 1, max_page_bytes: 65536, max_retained_records: 100, max_retained_bytes: 1048576, min_interval_seconds: 60 },
      expected_app_version_id: version!.id, expected_package_digest: version!.package_digest, expected_grant_snapshot_digest: grant!.snapshot_digest,
      expected_lifecycle_epoch: state.lifecycle_epoch, expected_grant_epoch: state.grant_epoch };
    const { review: admissionReview } = await call('/api/app-owner-connections/admissions/review', adminWeb.accessToken, input);
    const { admission } = await call('/api/app-owner-connections/admissions/activate', adminWeb.accessToken, { ...input, expected_review_digest: admissionReview.review_digest, accept_host_policy: true });
    const ownerContext = await call(`/api/app-owner-connections/${installation.id}/context`, ownerWeb.accessToken);
    const resourceInput = { ...ownerContext.policies[0].admission.resource_request, consent_expires_at: new Date(Date.now() + (shortConsent ? 30000 : 3600000)).toISOString() };
    const { review: resourceReview } = await call('/api/app-owner-connections/resources/review', ownerWeb.accessToken, resourceInput);
    const { binding } = await call('/api/app-owner-connections/resources/activate', ownerWeb.accessToken, { ...resourceInput, expected_review_digest: resourceReview.review_digest, accept_host_policy: true });
    entry.runtime_registration_id = binding.registration_id; await writeConfig();
    const actionInput = { ...admission, owner_resource_binding_id: binding.binding_id, action_key: 'send_message' };
    const { review: actionReview } = await call('/api/app-owner-connections/actions/review', ownerWeb.accessToken, actionInput);
    await call('/api/app-owner-connections/actions/activate', ownerWeb.accessToken, { ...actionInput, expected_review_digest: actionReview.review_digest, accept_host_policy: true });
    const { actor, guard, web_session } = await (await import('../src/lib/app-resource-sync-web-authority.js')).resourceSyncWebAuthority('Bearer ' + ownerWeb.accessToken);
    const caller = { org_id: org, user_id: person, sid: web_session.sid, access_expires_at: web_session.expires_at };
    const begin = await call('/api/app-connection-sessions/v2/begin', ownerWeb.accessToken,
      { installation_id: installation.id, target_key: resourceInput.target_key });
    let connected: any = await call('/api/app-connection-sessions/v2/callback', ownerWeb.accessToken,
      { session_id: begin.session_id, state: begin.callback_state, outcome: 'authorized', code: 'synthetic-code' });
    if (persistent) {
      const continuationService = new continuation.AppConnectionConsentContinuationService(caller, guard);
      const reviewed = await continuationService.review({ installation_id: installation.id, target_key: resourceInput.target_key, source_session_id: connected.session_id,
        request_id: randomUUID(), consent_expires_at: null, consent_lifetime: 'until_revoked' });
      connected = await continuationService.activate({ session_id: reviewed.session_id, review_digest: reviewed.review_digest });

    }
    const observationService = new (await import('../src/lib/app-resource-observation-service.js')).AppResourceObservationService();
    const observation = await observationService.review(actor, { connection_session_id: connected.session_id, request_id: randomUUID(), interval_seconds: 60,
      expires_at: persistent ? null : resourceInput.consent_expires_at, ...(persistent ? { consent_lifetime: 'until_revoked' } : {}) }, guard);
    await observationService.activate(actor, { consent_id: observation.consent_id, review_digest: observation.review_digest }, guard);
    if (stores) {
      const data = new (await import('../src/lib/app-data-service.js')).AppDataService(caller, guard);
      for (const store_key of ['alpha', 'beta']) {
        const review = await data.review(connected.session_id, { store_key, expires_at: null, consent_lifetime: 'until_revoked' });
        await data.activate(connected.session_id, { store_key, consent_id: review.snapshot.consent_id, accept_host_policy: true, expected_review_digest: review.review_digest,
          expires_at: null, consent_lifetime: 'until_revoked' });
      }
    }
    if (trusted) await call(`/api/apps/${installation.id}/upgrade-trust`, adminWeb.accessToken, { trusted: true, expected_revision: 0 }, 'PUT');
    return { org, person, admin, installation, ownerWeb, adminWeb, current, manifest: pack.manifest, artifacts: pack.artifacts, connected, binding, actor, guard, caller, entry };
  };
  const upgrade = async (f: Awaited<ReturnType<typeof fixture>>, number: number, mutate?: (manifest: any) => void) => {
    const manifest = structuredClone(f.manifest); manifest.version = '9.0.' + number;
    const bundle = JSON.parse(f.artifacts[0].content);
    const artifact = await kit.prepareDeftExperienceArtifact(f.artifacts[0].path, { ...bundle, worker_source: bundle.worker_source + '\n// code release ' + number });
    manifest.experiences[0].artifact_digest = artifact.digest; mutate?.(manifest);
    const pack = await kit.buildDeftAppPackage({ manifest, artifacts: [artifact] }), prior = await f.current(), root = `/api/apps/blob/composition/${f.installation.id}/upgrade`;
    const staged = await call(root + '/stage', f.adminWeb.accessToken, { schema_version: 'deft.app_attachment_upgrade_stage.v1', package_json: pack.json, expected_lifecycle_epoch: prior.lifecycle_epoch });
    const context = await call(root + '/context?app_version_id=' + staged.app_version_id, f.adminWeb.accessToken);
    const { review } = await call(root + '/review', f.adminWeb.accessToken, context.review_request);
    const input = { ...context.review_request, expected_review_digest: review.review_digest, accept_host_policy: true };
    const { activateAttachmentUpgrade } = await import('../src/lib/app-runtime-upgrade.js');
    const { actor, guard } = await (await import('../src/lib/app-resource-sync-web-authority.js')).resourceSyncWebAuthority('Bearer ' + f.adminWeb.accessToken);
    const apply = (body = input, failBeforePointerSwap = false) =>
      activateAttachmentUpgrade(actor, f.installation.id, body, { guard, testHooks: { failBeforePointerSwap } });
    const effects = async () => {
      const logs = await db.select({action:s.auditLog.action,id:s.auditLog.id}).from(s.auditLog)
        .where(eq(s.auditLog.org_id,f.org)).orderBy(s.auditLog.id);
      const grants = await db.select({id:s.appGrantSnapshots.id}).from(s.appGrantSnapshots)
        .where(eq(s.appGrantSnapshots.org_id,f.org)).orderBy(s.appGrantSnapshots.id);
      const sessions = await db.select({id:s.appConnectionSessions.session_id}).from(s.appConnectionSessions)
        .where(eq(s.appConnectionSessions.org_id,f.org)).orderBy(s.appConnectionSessions.session_id);
      return {installation:await f.current(),logs,grants,sessions,dispatches:dispatches.length};
    };
    const before=await effects();
    const endpoint=f.entry.endpoint;
    f.entry.endpoint='https://replacement.example.test/v1/connections';await writeConfig();
    await assert.rejects(apply(),{status:503,code:'APP_CONNECTION_PROFILE_UNAVAILABLE'});
    assert.deepEqual(await effects(),before);
    f.entry.endpoint=endpoint;await writeConfig();
    await assert.rejects(apply(input,true),/Injected runtime upgrade pointer rollback/);
    assert.deepEqual(await effects(),before);
    // The real executor has inserted the continuity proof, activation audit
    // and pointer update when its final guard runs. Observe them on that same
    // connection, then abort before commit and compare physical state.
    let sawProof=false;
    const lateGuard=Object.assign(async(tx:Parameters<typeof guard>[0])=>{
      await guard(tx);
      const proofs=await tx.select({id:s.auditLog.id}).from(s.auditLog).where(and(
        eq(s.auditLog.org_id,f.org),eq(s.auditLog.action,'app.upgrade_continuity.authorized')));
      if(proofs.length){assert.equal(proofs.length,1);sawProof=true;throw Error('late approval rollback');}
    },{current_web_session_expires_at:guard.current_web_session_expires_at});
    await assert.rejects(activateAttachmentUpgrade(actor,f.installation.id,input,{guard:lateGuard}),/late approval rollback/);
    assert.equal(sawProof,true);
    assert.deepEqual(await effects(),before);
    const changed={...input,expected_review_digest:'sha256:'+'0'.repeat(64)};
    await assert.rejects(apply(changed),{status:409});
    assert.deepEqual(await effects(),before);
    // Lose the successful response after the real executor has committed.
    await assert.rejects(apply().then(()=>{throw Error('ack lost');}),/ack lost/);
    const committed=await effects();
    assert.equal(committed.installation.active_version_id,staged.app_version_id);
    assert.equal(committed.grants.length,before.grants.length+1);
    assert.equal(committed.logs.filter(row=>row.action==='app.upgrade_continuity.authorized').length,1);
    assert.equal(committed.logs.filter(row=>row.action==='app.upgrade_continuity.completed').length,1);
    assert.ok(committed.sessions.length>before.sessions.length);
    for(const body of [input,changed]){
      await assert.rejects(apply(body),{status:409});
      assert.deepEqual(await effects(),committed);
    }
    const recovered=await call(root+'/context?app_version_id='+staged.app_version_id,f.adminWeb.accessToken);
    assert.equal(recovered.review_request,null);
    assert.equal(recovered.current_activation.review_digest,review.review_digest);
    assert.equal(recovered.current_activation.grant_snapshot_id,committed.installation.active_grant_snapshot_id);
  };
  await upgrade(await fixture(),1);
});