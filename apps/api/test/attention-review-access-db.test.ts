import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { agentActions, attentionItems } from '@deft/db/schema';
import { eq } from 'drizzle-orm';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { projectAttentionItemsForReader } from '../src/lib/attention.js';
import { closeDb, db } from '../src/lib/db.js';
import { humanApprovalGet, humanAttentionList } from '../src/lib/mcp-tools/human/domains/triage.js';
import { actionContentVisibleSql } from '../src/lib/module-action-visibility.js';
import { attentionPushPayload } from '../src/lib/web-push.js';
import { agentRoutes } from '../src/routes/agent.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Needs a disposable test database';
const orgId = randomUUID();
const employee = randomUUID();
const agent = randomUUID();
const project = randomUUID();
const owner = { id: randomUUID(), role: 'owner' as const, org_id: orgId };
const admin = { id: randomUUID(), role: 'admin' as const, org_id: orgId };
const leaver = { id: randomUUID(), role: 'member' as const, org_id: orgId };
type Reviewer = typeof owner | typeof admin;
const client = new pg.Client({ connectionString: url ?? undefined });
const q = (text: string, values: unknown[] = []) => client.query(text, values);
const mcpCtx = (person: Reviewer) => ({ org_id: orgId, user_id: person.id, role: person.role, scopes: ['read:workspace', 'approve:actions', 'read:tasks', 'write:workspace'] });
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
  await q("INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Shared project','SHR',$3)", [project, orgId, owner.id]);
  await q("INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,'Shared','agent',true,$3)",
    [agent, agent + '@example.test', employee]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
    VALUES($1,$2,$3,'Shared',$4,'custom','Test agent','standard',true,true,'custom_mcp',$5)`, [employee, orgId, agent, 'agent-' + employee, owner.id]);
});

after(async () => {
  if (!url) return;
  await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
  for (const table of ['attention_deliveries','attention_events','attention_items','action_receipts','agent_action_approvers','agent_actions',
    'task_activity','tasks','projects','notifications','messages','spaces','org_members','agent_employees']) {
    await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
  }
  await q('DELETE FROM orgs WHERE id=$1', [orgId]);
  await q('DELETE FROM users WHERE id=ANY($1::text[])', [[owner.id, admin.id, leaver.id, agent]]);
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

for (const room of ['private', 'dm', 'unknown']) {
  test(`Employee request with citation (${room}) preserves reviewer access and limits the preview`, { skip }, async () => {
    const space = randomUUID();
    const source_message_id = randomUUID();
    if (room !== 'unknown') {
      await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [space, orgId, 'room-' + space, room, owner.id]);
      for (const uid of [owner.id, leaver.id, agent]) {
        await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, uid]);
      }
      await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Discussion')",
        [source_message_id, orgId, space, leaver.id]);
    }
    const title = 'Supplies ' + randomUUID();
    const link = room === 'dm' ? { space_id: space } : {};
    const saved = await executeActionDirect('create_task', { title, resolved_project_id: project, source_message_id, ...link },
      orgId, agent, null, 'full', { source: 'mcp', agentEmployeeId: employee, forceApproval: true });
    assert.equal(saved.requiresApproval, true);
    const id = saved.actionId;
    assert.equal((await q('SELECT message_id FROM agent_actions WHERE id=$1', [id])).rows[0].message_id, null);
    assert.deepEqual((await approversOf(id)).map((r) => r.user_id), [admin.id, owner.id].sort());
    const stored = await db.select().from(attentionItems).where(eq(attentionItems.source_id, id));
    const outside = stored.find((row) => row.user_id === admin.id);
    assert.ok(outside);
    if (link.space_id) assert.ok(outside.link?.includes(source_message_id));
    const reveals = (s: string) => s.includes(title) || s.includes(source_message_id);
    const check: Record<string, boolean> = {};
    for (const person of [owner, admin]) {
      const [row] = await db.select({ shown: actionContentVisibleSql(person.role, { userId: person.id, orgId }) })
        .from(agentActions).where(eq(agentActions.id, id));
      const visible = person === owner || room === 'unknown';
      check[person.role + '-content'] = row?.shown === visible;
      const contents: Record<string, string> = {
        mcp: (await humanApprovalGet({ action_id: id }, mcpCtx(person))).content[0]!.text,
        triage: (await humanAttentionList({ lane: 'needs_you' }, mcpCtx(person))).content[0]!.text,
      };
      for (const [name, route, path] of [['pending', agentRoutes, '/actions/pending'], ['inbox', inboxRoutes, '/?kind=pending_approval'],
        ['attention', attentionRoutes, '/?lane=needs_you']] as const) {
        const response = await appFor(route, person).request(path);
        assert.equal(response.status, 200);
        contents[name] = await response.text();
      }
      for (const [name, text] of Object.entries(contents)) {
        assert.ok(text.includes(id), name);
        check[person.role + '-' + name] = visible ? text.includes(title) : !reveals(text);
      }
    }
    check.push = !reveals(await attentionPushPayload(outside));
    const inside = stored.find((row) => row.user_id === owner.id);
    assert.ok(inside);
    const [full, ...limited] = await projectAttentionItemsForReader([inside, outside, { ...outside, body: null }]);
    assert.ok(full?.body?.includes(title));
    if (link.space_id) assert.ok(full.link?.includes(source_message_id));
    const projected = JSON.stringify(limited);
    check.realtime = room === 'unknown' ? projected.includes(title) : !reveals(projected);
    assert.deepEqual(Object.keys(check).filter((key) => !check[key]), []);
    const result = await appFor(agentRoutes, owner).request(`/actions/${id}/reject`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'Done' }),
    });
    assert.equal(result.status, 200);
    assert.ok((await approversOf(id)).some((row) => row.user_id === owner.id && row.decision === 'rejected'));
  });
}

test('request previews ask for the requester only when a citation is not readable', { skip }, async (t) => {
  const { withReaderDraftItemBodies } = await import('../src/lib/attention.js');
  const msg = randomUUID(), space = randomUUID(), id = randomUUID();
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'private',$4)", [space, orgId, space, owner.id]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, owner.id]);
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Discussion')", [msg, orgId, space, owner.id]);
  await q(`INSERT INTO agent_actions(id,org_id,user_id,agent_employee_id,source,action,params,approval_tier,approval_status)
    VALUES($1,$2,$3,$4,'mcp','create_task',$5,'full','pending')`, [id, orgId, agent, employee, JSON.stringify({ source_message_id: msg })]);
  const item = { org_id: orgId, user_id: owner.id, source_type: 'agent_action', source_id: id, kind: 'approval',
    title: 'Review', body: 'Private words', metadata: {}, link: '/chat?message=' + msg };
  const query = pg.Client.prototype.query;
  let lookups = 0, citations = 0;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    if (text?.includes('bound_requester')) lookups++;
    if (text?.includes('audience(action_id, reader_id)')) citations++;
    return Reflect.apply(query, this, args);
  });
  assert.deepEqual(await withReaderDraftItemBodies([item, item]), [item, item]);
  assert.deepEqual([citations, lookups], [1, 0]);
  const outside = { ...item, user_id: admin.id };
  const [yes, no, own] = await withReaderDraftItemBodies([item, outside, { ...item, user_id: agent }]);
  assert.deepEqual([citations, lookups], [2, 1]);
  assert.deepEqual(yes, item);
  assert.equal(no?.body, 'create task');
  assert.equal(no?.link, '/inbox?lane=needs_you&action=' + id);
  assert.equal(own?.body, item.body);
  const [missing] = await withReaderDraftItemBodies([{ ...item, source_id: randomUUID() }]);
  assert.equal(missing?.body, null);
  assert.ok(missing?.link?.startsWith('/inbox?'));
});
