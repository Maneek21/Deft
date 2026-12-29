import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after } from 'node:test';
import { createResourceSyncServices, syntheticKeyrings } from './fixtures/resource-sync-services.js';
import { createReviewedResourceSyncFixture } from './fixtures/resource-sync-v5.js';

// The built-in Defty has a readable id, not a UUID. The owner's review, the private turn and the saved history all
// work with it, through the real service.
Object.assign(process.env, { DEFT_APPS_ENABLED: 'true', DEFT_APP_RUNS_ENABLED: 'true',
  DEFT_APP_RUN_APP_ORIGIN_ENABLED: 'true', DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED: 'true', DEFT_APP_PRIVATE_DEFTY_ENABLED: 'true' });
process.env.DEFT_APP_RUN_KEYRINGS = syntheticKeyrings('seeded-defty');
const safe = Boolean((await import('./fixtures/safe-test-database.js')).safeTestDatabaseUrl());
after(async () => { await (await import('../src/lib/db.js')).closeDb(); });

const SEEDED_DEFTY = 'deft-system-agent';

test('the seeded Defty is reviewed, answers a private turn, and what was sealed opens again', { skip: !safe }, async (t) => {
  const [{ db }, s, { and, eq, sql }, web, { resourceSyncWebAuthority }, { AppPrivateDeftyService }, contract, { dropWorkspace }] = await Promise.all([
    import('../src/lib/db.js'), import('@deft/db/schema'), import('drizzle-orm'), import('../src/lib/web-sessions.js'),
    import('../src/lib/app-resource-sync-web-authority.js'), import('../src/lib/app-private-defty-service.js'),
    import('../src/lib/app-private-defty-contract.js'), import('./fixtures/drop-workspace.js'),
  ]);
  const { keys, clock, admission, channel } = await createResourceSyncServices();
  t.after(() => keys.destroy());
  const owned = await createReviewedResourceSyncFixture({ keys, clock });
  t.after(() => dropWorkspace(owned.org_id, [owned.owner_user_id, owned.operator_user_id]));
  const defty = (await (await import('../src/lib/ensure-defty-membership.js')).ensureDeftyEmployee(owned.org_id)).userId;
  assert.equal(defty, SEEDED_DEFTY, 'the seed made Defty');
  const spaceId = randomUUID();
  await (await import('../src/lib/ensure-agent-conversation-space.js')).ensureAgentConversationSpace({
    orgId: owned.org_id, userId: owned.owner_user_id, agentUserId: defty, conversationId: spaceId, title: 'Seeded Defty' });

  // One saved private record, through the real channel.
  assert.equal((await admission.admitDue({ org_id: owned.org_id, resource_binding_id: owned.binding_id })).state, 'created');
  const credential = await owned.management.issueOperatorSession(owned.operator_actor, owned.binding_id);
  const identity = { schema_version: 'deft.app_runtime_channel.v2' as const, audience: 'app_resource_sync' as const,
    session_id: credential.session_id, session_token: credential.session_token };
  const claim = await channel.claim({ ...identity, max_claims: 1 });
  assert.ok(claim);
  const attempt = { ...identity, run_id: claim.run_id, attempt_id: claim.attempt_id, claim_token: claim.claim_token, sequence: claim.sequence };
  assert.ok(await channel.start(attempt));
  assert.ok(await channel.complete({ ...attempt, status: 'returned', provider_succeeded: true,
    page: { schema_version: 'deft.app_sync_page.v1', upserts: [{ id: 'record-1', revision: 'r1', data: { subject: 'Kite repair' } }],
      tombstones: [], next_cursor: null, has_more: false } }));
  const [projection] = await db.select().from(s.appResourceProjections).where(and(
    eq(s.appResourceProjections.org_id, owned.org_id), eq(s.appResourceProjections.resource_binding_id, owned.binding_id)));

  const provider = createServer((req, res) => {
    req.resume().on('end', () => res.setHeader('content-type', 'application/json')
      .end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'Bring the blue kite.' } }] })));
  });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => { provider.closeAllConnections(); provider.close(() => resolve()); }));
  const address = provider.address();
  assert.ok(address && typeof address !== 'string');
  await db.update(s.orgs).set({ ai_config: { api_keys: { openai: (await import('../src/lib/encryption.js')).encrypt('synthetic-model-key') },
    ai_models: { reason: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: `http://127.0.0.1:${address.port}/v1` } } } })
    .where(eq(s.orgs.id, owned.org_id));

  const [owner] = await db.select().from(s.users).where(eq(s.users.id, owned.owner_user_id));
  const session = await web.createWebSession({ id: owner!.id, email: owner!.email, org_id: owned.org_id });
  const { guard, web_session } = await resourceSyncWebAuthority(`Bearer ${session.accessToken}`);
  const caller = { org_id: owned.org_id, user_id: owned.owner_user_id, sid: web_session.sid, guard };
  const service = new AppPrivateDeftyService(keys);

  const review = await service.prepare(caller, { schema_version: 'deft.app_private_defty_review.v1', space_id: spaceId,
    ref: { schema_version: 'deft.resource_ref.v2', provider: { kind: 'app_runtime', provider_instance_id: owned.registration_id },
      resource_type: 'email_message', resource_id: projection!.id },
    field_keys: ['subject'], expires_at: new Date(Date.now() + 600_000).toISOString() });
  assert.equal(review.snapshot.defty_user_id, SEEDED_DEFTY);
  await service.accept(caller, { review_token: review.review_token, review_digest: review.review_digest, accept_access: true });
  const answer = await service.turn(caller, spaceId, { schema_version: 'deft.app_private_defty_turn.v1',
    request_id: randomUUID(), prompt: 'Which kite?' });
  assert.equal(answer.text, 'Bring the blue kite.');

  const stored = await db.execute(sql`SELECT content, metadata FROM messages WHERE org_id = ${owned.org_id} AND space_id = ${spaceId}`);
  assert.equal(stored.rows.length, 2);
  assert.doesNotMatch(JSON.stringify(stored.rows), /kite/i, 'only sealed text is stored');
  const history = await new AppPrivateDeftyService(keys).history(caller, spaceId);
  assert.deepEqual(history.messages.map((message) => [message.role, message.text]), [['user', 'Which kite?'], ['assistant', 'Bring the blue kite.']]);

  // Only this one field takes such an id.
  const parsed = contract.PrivateDeftyGrantSnapshot;
  for (const field of ['owner_user_id', 'operator_user_id', 'space_id', 'seal_id'] as const) {
    assert.equal(parsed.safeParse({ ...review.snapshot, [field]: SEEDED_DEFTY }).success, false, field);
  }
  for (const id of ['', ' deft', 'a b', 'x'.repeat(129), 'a\u0000b', '../a']) {
    assert.equal(parsed.safeParse({ ...review.snapshot, defty_user_id: id }).success, false, JSON.stringify(id));
  }
});
