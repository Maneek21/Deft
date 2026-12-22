import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { actionReceipts, agentActions, agentEmployees, messages, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { searchNativeMentions } from '../src/lib/native-mentions.js';
import { generateReceipt } from '../src/lib/receipts.js';
import { agentRoutes } from '../src/routes/agent.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { memberRoutes } from '../src/routes/members.js';
import { messageRoutes } from '../src/routes/messages.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
after(closeDb);

for (const method of ['PATCH', 'PUT']) {
  test(`${method} renames the agent on earlier messages, mentions, members, approvals and receipts without changing its handle`, options, async (t) => {
    const fx = await setupDrivesFixture('rename', { routes: [
      { path: '/api/agent-employees', app: agentEmployeeRoutes },
      { path: '/api/messages', app: messageRoutes },
      { path: '/api/members', app: memberRoutes },
      { path: '/api/inbox', app: inboxRoutes },
      { path: '/api/agent', app: agentRoutes },
    ] });
    const { orgId, people: { owner, member, agentUser }, spaces: { team } } = fx;
    t.after(async () => {
      await db.delete(actionReceipts).where(eq(actionReceipts.org_id, orgId));
      await db.delete(agentActions).where(eq(agentActions.org_id, orgId));
      await db.delete(messages).where(eq(messages.org_id, orgId));
      await fx.teardown();
    });
    const [agent] = await db.select({ id: agentEmployees.id, name: agentEmployees.name, slug: agentEmployees.slug }).from(agentEmployees)
      .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.user_id, agentUser)));
    assert.ok(agent);
    await db.update(users).set({ name: agent.name }).where(eq(users.id, agentUser));
    const [message] = await db.insert(messages).values({
      org_id: orgId, user_id: agentUser, space_id: team, content: 'Earlier update',
    }).returning({ id: messages.id });
    assert.ok(message);
    const action = {
      org_id: orgId, user_id: member, agent_employee_id: agent.id, approval_tier: 'full' as const,
      action: 'post_message', params: { space_id: team, content: 'Update' },
    };
    const actions = await db.insert(agentActions).values([action, { ...action, approval_status: 'approved' }])
      .returning({ id: agentActions.id, status: agentActions.approval_status });
    const pending = actions.find(row => row.status === 'pending');
    const approved = actions.find(row => row.status === 'approved');
    assert.ok(pending && approved);
    assert.ok(await generateReceipt({
      orgId, actionId: approved.id, employeeId: agent.id, proposer: 'employee', proposerId: agent.id,
      approverId: member, decision: 'approved', actionName: action.action, actionParams: action.params,
    }));

    const name = 'Release helper';
    const response = await fx.request(owner, method, `/api/agent-employees/${agent.id}`, { name });
    assert.equal(response.status, 200);
    const renamed = await response.json();
    assert.equal(renamed.slug, agent.slug);
    const get = async (path: string) => {
      const result = await fx.request(member, 'GET', path);
      assert.equal(result.status, 200, path);
      return result.json();
    };
    const chat = await get(`/api/messages/${team}`);
    const members = await get('/api/members');
    const mentions = await searchNativeMentions({ orgId, userId: member }, name, team);
    const inbox = await get('/api/inbox');
    const { receipt, verified } = await get(`/api/agent/actions/${approved.id}/receipt`);
    assert.equal(verified, true);
    assert.deepEqual({
      employee: renamed.name,
      message: chat.messages.find((row: { id: string }) => row.id === message.id)?.user_name,
      member: members.find((row: { id: string }) => row.id === agentUser)?.name,
      mention: mentions.find(row => row.ref.resource_id === agentUser)?.label,
      approval: inbox.items.find((row: { id: string }) => row.id === `approval:${pending.id}`)?.approval.employee_name,
      receipt: receipt.proposer_name,
    }, { employee: name, message: name, member: name, mention: name, approval: name, receipt: name });
  });

  test(`${method} rolls back a rename if an older clone would overwrite another agent's account`, options, async (t) => {
    const fx = await setupDrivesFixture('shared', { routes: [{ path: '/api/agent-employees', app: agentEmployeeRoutes }] });
    t.after(() => fx.teardown());
    const { orgId, people: { owner, agentUser } } = fx;
    const [account] = await db.select({ name: users.name }).from(users).where(eq(users.id, agentUser));
    const [clone] = await db.insert(agentEmployees).values({
      org_id: orgId, user_id: agentUser, name: 'Older clone', slug: 'older-clone',
      role: 'custom', system_prompt: 'Test.', created_by: owner,
    }).returning({ id: agentEmployees.id, name: agentEmployees.name });
    assert.ok(account && clone);

    const response = await fx.request(owner, method, `/api/agent-employees/${clone.id}`, { name: 'New name' });
    assert.equal(response.status, 403);
    const [saved] = await db.select({ account: users.name, employee: agentEmployees.name }).from(agentEmployees)
      .innerJoin(users, eq(users.id, agentEmployees.user_id))
      .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, clone.id)));
    assert.deepEqual(saved, { account: account.name, employee: clone.name });
  });
}
