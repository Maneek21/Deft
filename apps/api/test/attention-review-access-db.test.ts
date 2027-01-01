import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { humanAttentionList } from '../src/lib/mcp-tools/human/domains/triage.js';
import { agentRoutes } from '../src/routes/agent.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Needs a disposable test database';
const orgId = randomUUID();
const owner = { id: randomUUID(), role: 'owner' as const, org_id: orgId };
const admin = { id: randomUUID(), role: 'admin' as const, org_id: orgId };
const leaver = { id: randomUUID(), role: 'member' as const, org_id: orgId };
type Reviewer = typeof owner | typeof admin;
const client = new pg.Client({ connectionString: url ?? undefined });
const q = (text: string, values: unknown[] = []) => client.query(text, values);
const mcpCtx = (person: Reviewer) => ({ org_id: orgId, user_id: person.id, role: person.role, scopes: ['read:workspace','approve:actions','read:tasks'] });
function appFor(route: Hono, actor: Reviewer) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { ...actor, email: actor.id + '@example.test' } as never);
    await next();
  });
  app.route('/', route);
  return app;
}
const approversOf = async (id: string) =>
  (await q('SELECT user_id,decision FROM agent_action_approvers WHERE action_id=$1 ORDER BY user_id', [id])).rows;

before(async () => {
  if (!url) return;
  await client.connect();
  await q("INSERT INTO orgs(id,name,slug) VALUES($1,'Review',$2)", [orgId,'review-' + orgId]);
  for (const person of [owner, admin, leaver]) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [person.id, person.id + '@example.test', person.role]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,$5)', [randomUUID(), orgId, person.id, person.role, person !== leaver]);
  }
});

after(async () => {
  if (!url) return;
  await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
  for (const table of ['attention_deliveries','attention_events','attention_items','action_receipts','agent_action_approvers','agent_actions',
    'task_activity','tasks','projects','notifications','messages','spaces','org_members','agent_employees']) {
    await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
  }
  await q('DELETE FROM orgs WHERE id=$1', [orgId]);
  await q('DELETE FROM users WHERE id=ANY($1::text[])', [[owner.id, admin.id, leaver.id]]);
  await client.end();
  await closeDb();
});

for (const first of ['badge', 'list', 'MCP']) {
  test(`A first ${first} read projects the request without assigning reviewers`, { skip }, async () => {
    const id = randomUUID();
    const space = randomUUID();
    await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'private',$4)", [space,orgId,'source-' + space,owner.id]);
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(),space,owner.id]);
    const title = 'Purchase ' + id;
    await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,approval_tier,approval_status,source,conversation_id)
      VALUES($1,$2,$3,'create_task',$4,'full','pending','chat',$5)`, [id,orgId,leaver.id,JSON.stringify({title}),space]);
    const app = appFor(attentionRoutes, owner);
    if (first === 'badge') {
      const response = await app.request('/?count_only=1&lane=needs_you');
      assert.equal(response.status, 200);
      assert.ok((await response.json() as any).counts.needs_you.count > 0);
    } else if (first === 'MCP') {
      const result = await humanAttentionList({ lane: 'needs_you' }, mcpCtx(owner));
      assert.ok(result.content[0]!.text.includes(id));
    } else {
      assert.ok((await (await app.request('/?lane=needs_you')).text()).includes(id));
    }
    assert.deepEqual(await approversOf(id), []);
    for (const [route, path] of [[attentionRoutes, '/?lane=needs_you'], [agentRoutes, '/actions/pending'],
      [inboxRoutes, '/?kind=pending_approval']] as const) {
      const response = await appFor(route, owner).request(path);
      assert.equal(response.status, 200);
      assert.ok((await response.text()).includes(title), path);
      assert.ok(!(await (await appFor(route, admin).request(path)).text()).includes(id), path);
    }
    assert.deepEqual(await approversOf(id), []);
    const result = await appFor(agentRoutes, owner).request(`/actions/${id}/reject`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'Done' }),
    });
    assert.equal(result.status, 200);
    assert.ok((await approversOf(id)).some((row) => row.user_id === owner.id && row.decision === 'rejected'));
  });
}
