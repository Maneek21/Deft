/**
 * Before the sharing of an agent is saved, the preview says who gains and who
 * loses it: the people themselves, through teams too, not the settings.
 *
 *   pnpm --filter @deft/api test test/agent-access-audience-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { agentEmployeeRoutes } = await import('../src/routes/agent-employees.js');
const { closeDb } = await import('../src/lib/db.js');

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
let agent: string;
const team = randomUUID();
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('audience', { routes: [{ path: '/api/agent-employees', app: agentEmployeeRoutes }] });
  const { member, member2, owner, agentUser, outsider } = fx.people;
  agent = (await q('SELECT id FROM agent_employees WHERE user_id = $1', [agentUser])).rows[0].id;
  await q("INSERT INTO teams (id, org_id, name, handle, created_by) VALUES ($1, $2, 'Crew', $3, $4)", [team, fx.orgId, `crew-${team.slice(0, 6)}`, owner]);
  for (const user of [member, member2, owner, outsider]) {
    await q('INSERT INTO team_members (id, org_id, team_id, user_id) VALUES ($1, $2, $3, $4)', [randomUUID(), fx.orgId, team, user]);
  }
});

after(async () => {
  if (skip) return;
  await q('DELETE FROM team_members WHERE org_id = $1', [fx.orgId]);
  await q('DELETE FROM teams WHERE org_id = $1', [fx.orgId]);
  await fx.teardown();
  await closeDb();
});

const policy = (preset: string, users: string[] = [], teams: string[] = []) => ({ preset, allowed_user_ids: users, allowed_team_ids: teams });
async function preview(from: object, to: object) {
  await q('UPDATE agent_employees SET heartbeat_overrides = $1 WHERE id = $2', [JSON.stringify({ access_policy: from }), agent]);
  const response = await fx.request(fx.people.owner, 'PUT', `/api/agent-employees/${agent}/access-preset`, { ...to, dry_run: true });
  const body = await response.json() as any;
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.preview;
}

test('the preview names who gains and who loses the agent', { skip }, async () => {
  const { member, member2, guest } = fx.people;
  const nobody = { names: [], more: 0 };

  // The people of the team, chosen one by one: the same people.
  const same = await preview(policy('team', [], [team]), policy('private', [member, member2]));
  assert.deepEqual(same.audience, { gains: nobody, loses: nobody });
  assert.deepEqual(same.warnings, []);

  const fewer = await preview(policy('team', [], [team]), policy('private', [member]));
  assert.deepEqual(fewer.audience, { gains: nobody, loses: { names: ['member2'], more: 0 } });
  assert.deepEqual(fewer.warnings, ['People who could use this agent through a team no longer will.']);

  // Not chosen any more, but still in the team.
  assert.deepEqual((await preview(policy('team', [member], [team]), policy('team', [], [team]))).audience, { gains: nobody, loses: nobody });
  assert.deepEqual((await preview(policy('private', [member]), policy('private', [guest]))).audience,
    { gains: { names: ['guest'], more: 0 }, loses: { names: ['member'], more: 0 } });

  // The owner always keeps it; nobody of another workspace and no agent is counted.
  assert.deepEqual((await preview(policy('private'), policy('workspace'))).audience, { gains: { names: ['admin', 'guest', 'member', 'member2'], more: 0 }, loses: nobody });
});
