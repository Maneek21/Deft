import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { syntheticKeyrings } from './fixtures/resource-sync-services.js';

// Settings of a connected app read this answer; it also says when the server refreshes nothing in the background.
Object.assign(process.env, { DEFT_APPS_ENABLED: 'true', DEFT_APP_RUNS_ENABLED: 'true', DEFT_APP_RUN_APP_ORIGIN_ENABLED: 'true',
  DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED: 'true', DEFT_APP_ATTACHMENT_BROKER_ENABLED: 'true', DEFT_APP_OWNER_CONNECTIONS_ENABLED: 'true' });
process.env.DEFT_APP_RUN_KEYRINGS = syntheticKeyrings('scheduler-off');
const safe = Boolean((await import('./fixtures/safe-test-database.js')).safeTestDatabaseUrl());
after(async () => { await (await import('../src/lib/db.js')).closeDb(); });

test('the context says when the scheduler is off, and is as before when it is on', { skip: !safe }, async (t) => {
  const [{ appResourceObservationRoutes }, { createWebSession }, { createAgentAccessWorkspace }, { dropWorkspace }] = await Promise.all([
    import('../src/routes/app-resource-observations.js'), import('../src/lib/web-sessions.js'),
    import('./fixtures/agent-access-workspace.js'), import('./fixtures/drop-workspace.js'),
  ]);
  const ws = await createAgentAccessWorkspace('Scheduler off');
  const owner = await ws.person('Olive Owner', 'owner');
  t.after(() => dropWorkspace(ws.orgId, [owner]));
  const { accessToken } = await createWebSession({ id: owner, email: `${owner}@test.invalid`, org_id: ws.orgId });
  const installation_id = randomUUID();
  const read = async () => {
    const response = await appResourceObservationRoutes.request(`/installations/${installation_id}/context`, { headers: { authorization: `Bearer ${accessToken}` } });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const context = { schema_version: 'deft.app_resource_observation_context.v1', installation_id, org_id: ws.orgId, owner_user_id: owner, targets: [] };
  process.env.DEFT_APP_RESOURCE_SYNC_SCHEDULER_ENABLED = 'true';
  assert.deepEqual(await read(), context);
  for (const off of ['false', 'TRUE', undefined]) {
    if (off === undefined) delete process.env.DEFT_APP_RESOURCE_SYNC_SCHEDULER_ENABLED; else process.env.DEFT_APP_RESOURCE_SYNC_SCHEDULER_ENABLED = off;
    assert.deepEqual(await read(), { ...context, scheduler_off: true }, String(off));
  }
});
