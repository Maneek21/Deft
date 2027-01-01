// Early fallback approver assignment when the original asker can no longer review an action.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import {
  humanApprovalApprove,
  humanApprovalGet,
  humanApprovalList,
  humanApprovalReject,
} from '../src/lib/mcp-tools/human/domains/triage.js';
import type { HumanToolContext } from '../src/lib/mcp-tools/human/shared.js';
import { agentRoutes } from '../src/routes/agent.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { inboxRoutes, type InboxItem } from '../src/routes/inbox.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';

const orgId = randomUUID();
const mixedOrgId = randomUUID();

const people = {
  owner: { id: randomUUID(), role: 'owner' as const, active: true },
  admin: { id: randomUUID(), role: 'admin' as const, active: true },
  leaver: { id: randomUUID(), role: 'member' as const, active: false },
  activeMember: { id: randomUUID(), role: 'member' as const, active: true },
  rejoiner: { id: randomUUID(), role: 'member' as const, active: true },
  guest: { id: randomUUID(), role: 'guest' as const, active: true },
};
const mixedPeople = {
  owner: { id: randomUUID(), role: 'owner' as const, active: true },
  admin: { id: randomUUID(), role: 'admin' as const, active: true },
  leaver: { id: randomUUID(), role: 'member' as const, active: false },
};

const agents = {
  shared: { employee: randomUUID(), user: randomUUID() },
  paused: { employee: randomUUID(), user: randomUUID() },
  personal: { employee: randomUUID(), user: randomUUID() },
  ownerOnly: { employee: randomUUID(), user: randomUUID() },
  mixedShared: { employee: randomUUID(), user: randomUUID() },
};

const projectId = randomUUID();
const rooms = {
  publicRoom: randomUUID(),
  mixedPrivate: randomUUID(),
  mixedDm: randomUUID(),
};
const messages = {
  mixedPrivateMsg: randomUUID(),
  mixedDmMsg: randomUUID(),
};

let client: pg.Client;
let seeded = false;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

function appFor(
  route: Hono,
  actor: { id: string; org_id: string; role: string },
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { ...actor, email: `${actor.id}@example.test` } as never);
    await next();
  });
  app.route('/', route);
  return app;
}

function mcpCtx(
  actor: { id: string; org_id: string; role: 'owner' | 'admin' | 'member' | 'guest' },
  scopes: string[] = ['read:workspace', 'write:workspace', 'approve:actions', 'write:tasks'],
): HumanToolContext {
  return {
    org_id: actor.org_id,
    user_id: actor.id,
    role: actor.role,
    scopes,
  };
}

async function approversOf(actionId: string): Promise<Array<{ user_id: string; decision: string }>> {
  const res = await q(
    'SELECT user_id, decision FROM agent_action_approvers WHERE action_id = $1 ORDER BY user_id',
    [actionId],
  );
  return res.rows as Array<{ user_id: string; decision: string }>;
}

async function insertAction(opts: {
  org_id?: string;
  user_id: string;
  agent_employee_id?: string | null;
  source?: string;
  action?: string;
  params?: Record<string, unknown>;
  approval_tier?: 'auto' | 'quick' | 'full';
  approval_status?: 'pending' | 'approved' | 'rejected' | 'expired';
  conversation_id?: string | null;
  message_id?: string | null;
  created_at?: Date;
}): Promise<string> {
  const id = randomUUID();
  await q(
    `INSERT INTO agent_actions(
      id, org_id, user_id, agent_employee_id, source, action, params,
      approval_tier, approval_status, conversation_id, message_id, created_at
    ) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::approval_status,$10,$11,$12)`,
    [
      id,
      opts.org_id ?? orgId,
      opts.user_id,
      opts.agent_employee_id ?? null,
      opts.source ?? 'chat',
      opts.action ?? 'create_task',
      JSON.stringify(opts.params ?? { title: `Secret work ${id}`, resolved_project_id: projectId }),
      opts.approval_tier ?? 'full',
      opts.approval_status ?? 'pending',
      opts.conversation_id ?? null,
      opts.message_id ?? null,
      opts.created_at ?? new Date(),
    ],
  );
  return id;
}

async function insertExistingAttentionItem(actorId: string, actionId: string) {
  const itemId = randomUUID();
  const now = new Date();
  await q(
    `INSERT INTO attention_items(
      id, org_id, user_id, kind, lane, state, title, body, link,
      source_type, source_id, source_event_id, dedupe_key, version, last_event_at, created_at, updated_at
    ) VALUES($1,$2,$3,'approval_requested','needs_you','open_unseen','Approval requested',NULL,$4,'agent_action',$5,$6,$7,1,$8,$8,$8)`,
    [
      itemId,
      orgId,
      actorId,
      `/inbox?tab=approvals&action=${actionId}`,
      actionId,
      `approval-requested:${actionId}`,
      `approval:${actionId}`,
      now,
    ],
  );
  await q(
    `INSERT INTO attention_events(
      id, org_id, attention_item_id, user_id, event_type, source_event_id, payload, created_at
    ) VALUES($1,$2,$3,$4,'source_event',$5,'{}'::jsonb,$6)`,
    [randomUUID(), orgId, itemId, actorId, `approval-requested:${actionId}`, now],
  );
  return itemId;
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  for (const [id, name] of [[orgId, 'Fallback Main'], [mixedOrgId, 'Fallback Mixed']] as const) {
    await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [id, name, `fallback-${id}`]);
  }
  seeded = true;

  for (const [name, p] of Object.entries(people)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [p.id, `${p.id}@example.test`, name]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,$5)', [randomUUID(), orgId, p.id, p.role, p.active]);
  }
  for (const [name, p] of Object.entries(mixedPeople)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [p.id, `${p.id}@example.test`, `mixed-${name}`]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,$5)', [randomUUID(), mixedOrgId, p.id, p.role, p.active]);
  }

  // Project for create_task approvals
  await q(
    "INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Main Project','MAIN',$3)",
    [projectId, orgId, people.owner.id],
  );

  // Agents
  const seedAgent = async (
    targetOrg: string,
    agent: { employee: string; user: string },
    opts: { name: string; runtime_kind: string; is_active: boolean; created_by: string; heartbeat_overrides?: Record<string, unknown> },
  ) => {
    await q(
      "INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,$3,'agent',true,$4)",
      [agent.user, `${agent.user}@example.test`, opts.name, agent.employee],
    );
    await q(
      `INSERT INTO agent_employees(
        id, org_id, user_id, name, slug, role, system_prompt, trust_level,
        is_active, is_byoa, runtime_kind, created_by, heartbeat_overrides
      ) VALUES($1,$2,$3,$4,$5,'custom','Test agent','standard',$6,true,$7,$8,$9::jsonb)`,
      [
        agent.employee,
        targetOrg,
        agent.user,
        opts.name,
        `agent-${agent.employee}`,
        opts.is_active,
        opts.runtime_kind,
        opts.created_by,
        JSON.stringify(opts.heartbeat_overrides ?? {}),
      ],
    );
  };

  await seedAgent(orgId, agents.shared, { name: 'Shared', runtime_kind: 'custom_mcp', is_active: true, created_by: people.owner.id });
  await seedAgent(orgId, agents.paused, { name: 'Paused', runtime_kind: 'custom_mcp', is_active: false, created_by: people.owner.id });
  await seedAgent(orgId, agents.personal, {
    name: 'Personal',
    runtime_kind: 'claude_code',
    is_active: false,
    created_by: people.leaver.id,
    heartbeat_overrides: { personal_agent: 'claude' },
  });
  await seedAgent(orgId, agents.ownerOnly, {
    name: 'OwnerOnly',
    runtime_kind: 'claude_code',
    is_active: false,
    created_by: people.leaver.id,
  });
  await seedAgent(mixedOrgId, agents.mixedShared, { name: 'MixedShared', runtime_kind: 'custom_mcp', is_active: true, created_by: mixedPeople.owner.id });

  // Rooms
  await q("INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,'general','public',$3,false)", [rooms.publicRoom, orgId, people.owner.id]);
  for (const uid of [people.owner.id, people.admin.id, people.activeMember.id, agents.shared.user, agents.paused.user]) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), rooms.publicRoom, uid]);
  }

  // Mixed org rooms: mixedOwner + mixedLeaver + mixedShared are seated; mixedAdmin is NOT seated in either!
  await q("INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,'secret-room','private',$3,false)", [rooms.mixedPrivate, mixedOrgId, mixedPeople.owner.id]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,'dm-owner-leaver','dm',$3,false)", [rooms.mixedDm, mixedOrgId, mixedPeople.owner.id]);
  for (const spaceId of [rooms.mixedPrivate, rooms.mixedDm]) {
    for (const uid of [mixedPeople.owner.id, mixedPeople.leaver.id, agents.mixedShared.user]) {
      await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), spaceId, uid]);
    }
  }
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Private room discussion')", [messages.mixedPrivateMsg, mixedOrgId, rooms.mixedPrivate, mixedPeople.leaver.id]);
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Private DM discussion')", [messages.mixedDmMsg, mixedOrgId, rooms.mixedDm, mixedPeople.leaver.id]);
});

after(async () => {
  if (seeded) {
    const orgsList = [orgId, mixedOrgId];
    await q('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [Object.values(rooms)]);
    for (const table of [
      'attention_events',
      'attention_items',
      'action_receipts',
      'agent_action_approvers',
      'agent_actions',
      'agent_plans',
      'wiki_ops_log',
      'wiki_pages',
      'task_activity',
      'tasks',
      'projects',
      'notifications',
      'messages',
      'spaces',
      'org_members',
      'agent_employees',
    ]) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgsList]);
    }
    await q('DELETE FROM orgs WHERE id = ANY($1::text[])', [orgsList]);
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [[
      ...Object.values(people).map((p) => p.id),
      ...Object.values(mixedPeople).map((p) => p.id),
      ...Object.values(agents).map((a) => a.user),
    ]]);
  }
  await client?.end();
  await closeDb();
});

const expectedAdminIds = () => [people.owner.id, people.admin.id].sort();
const mainActor = (who: 'owner' | 'admin' | 'activeMember' | 'guest') => ({
  id: people[who].id,
  org_id: orgId,
  role: people[who].role,
});

test('Inbox assigns a waiting request only on its page between items at the same instant', { skip }, async () => {
  const app = appFor(inboxRoutes, mainActor('owner'));
  const at = '2026-06-06T10:20:30.123456';
  const prefix = randomUUID();
  const before = prefix + '-z', waiting = prefix + '-m', after = prefix + '-a';
  const notification = randomUUID();
  try {
    await q(`INSERT INTO notifications(id,org_id,user_id,type,title,created_at)
      VALUES ($1,$2,$3,'mention','Mention',$4::timestamp)`, [notification, orgId, people.owner.id, at]);
    for (const id of [after, waiting, before]) {
      await q(`INSERT INTO agent_actions(id,org_id,user_id,source,action,params,approval_tier,approval_status,created_at)
        VALUES ($1,$2,$3,'chat','create_task',$4::jsonb,'full','pending',$5::timestamp)`,
      [id, orgId, id === waiting ? people.leaver.id : people.owner.id,
        JSON.stringify({ title: id === waiting ? 'Review this request' : 'Own request', resolved_project_id: projectId }), at]);
    }

    let cursor = '';
    for (const id of [`notif:${notification}`, `approval:${before}`, `approval:${waiting}`, `approval:${after}`]) {
      const res = await app.request('/?limit=1' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      assert.equal(res.status, 200);
      const page = await res.json() as { items: InboxItem[]; unread_count: number; next_cursor: string };
      assert.equal(page.unread_count, 4);
      assert.deepEqual(page.items.map((item) => item.id), [id]);
      const item = page.items[0]!;
      assert.equal(page.next_cursor, `${at}|${item.source}|${id}`);
      cursor = page.next_cursor;
      if (id === `approval:${waiting}`) {
        assert.equal(item.approval?.content_redacted, undefined);
        assert.equal(item.approval?.params.title, 'Review this request');
        assert.deepEqual((await approversOf(waiting)).map((row) => row.user_id), expectedAdminIds());
      } else if (id !== `approval:${after}`) {
        assert.deepEqual(await approversOf(waiting), [], 'later pages have no effect on this read');
      }
    }
    const end = await app.request('/?limit=1&cursor=' + encodeURIComponent(cursor));
    assert.equal(end.status, 200);
    assert.deepEqual((await end.json() as { items: InboxItem[] }).items, []);
  } finally {
    await q('DELETE FROM notifications WHERE org_id=$1 AND id=$2', [orgId, notification]);
    await q('DELETE FROM agent_actions WHERE org_id=$1 AND id=ANY($2::text[])', [orgId, [before, waiting, after]]);
  }
});

test('deciding a request does not give the other reviewer lasting access to earlier page history or a restricted plan task', { skip }, async () => {
  const { contentVisibleActionIds } = await import('../src/lib/action-content.js');
  const { _forgetBadgeBackfillsForTest } = await import('../src/lib/attention.js');
  const { raiseApprovalAttention } = await import('../src/lib/speed-inbox-refresh.js');
  const page = randomUUID(), task = randomUUID(), plan = randomUUID();
  const owner = mainActor('owner'), admin = mainActor('admin');
  const now = Date.now();
  await q(`INSERT INTO wiki_pages(id,org_id,slug,title,content,version,scope,created_via,type,user_id,created_at,updated_at)
    VALUES($1,$2,$1,'History','Current',4,'org','manual','fact',$3,$4,$5)`,
  [page, orgId, owner.id, new Date(now - 5000), new Date(now - 2000)]);
  await q(`INSERT INTO wiki_ops_log(id,org_id,operation,page_id,details,performed_by,created_at)
    VALUES($1,$2,'update',$3,'{"changed_fields":["scope","space_id"],"previous_version":3,"version":4}','system',$4)`,
  [randomUUID(), orgId, page, new Date(now - 2000)]);
  await q(`INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by,metadata)
    VALUES($1,$2,$3,10001,'Restricted','todo',$4,'{"visibility":"restricted"}')`, [task, orgId, projectId, owner.id]);
  await q(`INSERT INTO agent_plans(id,org_id,user_id,conversation_id,title,steps,context,status)
    VALUES($1,$2,$3,$4,'A plan','[]',$5,'paused')`, [plan, orgId, owner.id, rooms.publicRoom, JSON.stringify({ task_id: task })]);
  const request = { user_id: agents.shared.user, agent_employee_id: agents.shared.employee, source: 'mcp',
    action: 'task_create', conversation_id: rooms.publicRoom };
  const pageRequest = (age: number) => insertAction({ ...request, created_at: new Date(now - age),
    params: { project_id: projectId, title: 'Page request', page_id: page } });
  const earlier = await pageRequest(3000);
  const later = await pageRequest(1000);
  const step = await insertAction({ ...request, params: { project_id: projectId, title: 'Plan step' } });
  await q('UPDATE agent_actions SET plan_id=$2 WHERE id=$1', [step, plan]);
  const restricted = [earlier, step];
  const unassigned = async () => {
    for (const id of restricted) assert.deepEqual(await approversOf(id), []);
  };

  _forgetBadgeBackfillsForTest();
  const attention = appFor(attentionRoutes, admin);
  assert.equal((await attention.request('/?lane=needs_you&count_only=1')).status, 200);
  await unassigned();
  await raiseApprovalAttention(orgId, earlier, 'existing');
  await unassigned();
  for (const [route, path] of [
    [attentionRoutes, '/?lane=needs_you'], [agentRoutes, '/actions/pending'], [inboxRoutes, '/?kind=pending_approval'],
    [dashboardRoutes, '/'], [dashboardRoutes, '/agent-activity'],
  ] as const) {
    const res = await appFor(route, admin).request(path);
    assert.equal(res.status, 200, path);
    const text = await res.text();
    for (const id of restricted) assert.ok(text.includes(id), `pending request in ${path}`);
    await unassigned();
  }
  assert.deepEqual((await approversOf(later)).map((r) => r.user_id), expectedAdminIds());
  const list = await humanApprovalList({ status: 'pending', limit: 50 }, mcpCtx(admin));
  assert.ok(!list.isError);
  for (const id of restricted) {
    assert.ok(list.content[0]!.text.includes(id));
    const get = await humanApprovalGet({ action_id: id }, mcpCtx(admin));
    assert.ok(!get.isError);
    assert.equal(JSON.parse(get.content[0]!.text).params.title, id === earlier ? 'Page request' : 'Plan step');
  }
  await unassigned();
  for (const [id, verb, decision] of [[earlier, 'approve', 'approved'], [step, 'reject', 'rejected']] as const) {
    const res = await appFor(agentRoutes, owner).request(`/actions/${id}/${verb}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(verb === 'approve' ? {} : { reason: 'Declined' }),
    });
    assert.equal(res.status, 200, await res.text());
    assert.deepEqual(await approversOf(id), [{ user_id: owner.id, decision }]);
    assert.equal((await contentVisibleActionIds(admin, [id])).has(id), false);
  }
  _forgetBadgeBackfillsForTest();
});

test('first answer for owner and admin gives full content and assigns approvers across every surface without warm-up', { skip }, async (t) => {
  const mkPending = (tag: string) => insertAction({
    user_id: people.leaver.id,
    action: 'create_task',
    params: { title: `Full words ${tag}`, resolved_project_id: projectId },
  });

  for (const role of ['owner', 'admin'] as const) {
    await t.test(`GET /actions/pending (${role})`, async () => {
      const id = await mkPending(`pending-${role}`);
      assert.deepEqual(await approversOf(id), []);
      const res = await appFor(agentRoutes, mainActor(role)).request('/actions/pending');
      assert.equal(res.status, 200);
      const body = await res.json() as { actions: Array<Record<string, any>> };
      const row = body.actions.find((a) => a.id === id);
      assert.ok(row, 'action listed');
      assert.equal(row.content_redacted, undefined, 'not redacted on first answer');
      assert.equal(row.params?.title, `Full words pending-${role}`);
      assert.deepEqual((await approversOf(id)).map((r) => r.user_id), expectedAdminIds());
    });

    await t.test(`GET /inbox (${role}) and count_only unchanged`, async () => {
      const id = await mkPending(`inbox-${role}`);
      const app = appFor(inboxRoutes, mainActor(role));
      const beforeCountRes = await app.request('/?count_only=1');
      assert.equal(beforeCountRes.status, 200);
      const beforeCount = (await beforeCountRes.json() as { unread_count: number }).unread_count;
      // count_only must not assign fallback approvers.
      assert.deepEqual(await approversOf(id), [], 'count_only must not insert approvers');

      const res = await app.request('/?kind=pending_approval');
      assert.equal(res.status, 200);
      const body = await res.json() as { items: Array<Record<string, any>> };
      const item = body.items.find((i) => i.approval?.action_id === id);
      assert.ok(item, 'approval listed in inbox');
      assert.equal(item.approval.content_redacted, undefined, 'not redacted on first answer');
      assert.equal(item.approval.params?.title, `Full words inbox-${role}`);
      assert.deepEqual((await approversOf(id)).map((r) => r.user_id), expectedAdminIds());

      const afterCountRes = await app.request('/?count_only=1');
      assert.equal((await afterCountRes.json() as { unread_count: number }).unread_count, beforeCount);
    });

    await t.test(`GET /attention (${role}) hydrateApprovals and count_only unchanged`, async () => {
      const id = await mkPending(`attention-${role}`);
      // Pre-create attention item + source event so ensureAttentionBackfillForUser does not backfill it;
      // hydrateApprovals must perform the early fallback assignment before reading content.
      await insertExistingAttentionItem(people[role].id, id);
      const app = appFor(attentionRoutes, mainActor(role));

      const beforeCountRes = await app.request('/?count_only=1&lane=needs_you');
      assert.equal(beforeCountRes.status, 200);
      const beforeCounts = (await beforeCountRes.json() as { counts: Record<string, number> }).counts;
      assert.deepEqual(await approversOf(id), [], 'attention count_only must not insert approvers');

      const res = await app.request('/?lane=needs_you');
      assert.equal(res.status, 200);
      const body = await res.json() as { items: Array<Record<string, any>> };
      const item = body.items.find((i) => i.source_id === id);
      assert.ok(item?.approval, 'attention approval hydrated');
      assert.equal(item.approval.content_redacted, undefined, 'not redacted on first answer');
      assert.equal(item.approval.params?.title, `Full words attention-${role}`);
      assert.deepEqual((await approversOf(id)).map((r) => r.user_id), expectedAdminIds());

      const afterCountRes = await app.request('/?count_only=1&lane=needs_you');
      assert.deepEqual((await afterCountRes.json() as { counts: Record<string, number> }).counts, beforeCounts);
    });

    await t.test(`GET /dashboard (${role}) recentAgentActivity`, async () => {
      const id = await mkPending(`dash-${role}`);
      const res = await appFor(dashboardRoutes, mainActor(role)).request('/');
      assert.equal(res.status, 200);
      const body = await res.json() as { agent_activity: Array<Record<string, any>> };
      const row = body.agent_activity.find((a) => a.id === id);
      assert.ok(row, 'action present in dashboard agent_activity');
      assert.equal(row.content_redacted, undefined, 'not redacted on first answer');
      assert.deepEqual((await approversOf(id)).map((r) => r.user_id), expectedAdminIds());
    });

    await t.test(`GET /dashboard/agent-activity (${role})`, async () => {
      const id = await mkPending(`dash-act-${role}`);
      const res = await appFor(dashboardRoutes, mainActor(role)).request('/agent-activity');
      assert.equal(res.status, 200);
      const body = await res.json() as Array<Record<string, any>>;
      const row = body.find((a) => a.id === id);
      assert.ok(row, 'action present in dashboard/agent-activity');
      assert.equal(row.content_redacted, undefined, 'not redacted on first answer');
      assert.equal(row.params?.title, `Full words dash-act-${role}`);
      assert.deepEqual((await approversOf(id)).map((r) => r.user_id), expectedAdminIds());
    });

    await t.test(`MCP approval_list (${role})`, async () => {
      const id = await mkPending(`mcp-list-${role}`);
      const result = await humanApprovalList({ status: 'pending', limit: 50 }, mcpCtx(mainActor(role)));
      assert.ok(!result.isError);
      const rows = JSON.parse(result.content[0]!.text) as Array<Record<string, any>>;
      const row = rows.find((a) => a.id === id);
      assert.ok(row, 'action present in MCP approval_list');
      assert.equal(row.content_redacted, undefined, 'not redacted on first answer');
      assert.equal(row.params?.title, `Full words mcp-list-${role}`);
      assert.deepEqual((await approversOf(id)).map((r) => r.user_id), expectedAdminIds());
    });

    await t.test(`MCP approval_get (${role})`, async () => {
      const id = await mkPending(`mcp-get-${role}`);
      const result = await humanApprovalGet({ action_id: id }, mcpCtx(mainActor(role)));
      assert.ok(!result.isError);
      const row = JSON.parse(result.content[0]!.text) as Record<string, any>;
      assert.equal(row.id, id);
      assert.equal(row.content_redacted, undefined, 'not redacted on first answer');
      assert.equal(row.params?.title, `Full words mcp-get-${role}`);
      assert.deepEqual((await approversOf(id)).map((r) => r.user_id), expectedAdminIds());
    });
  }
});

test('approve and reject via API and MCP assign fallback approvers BEFORE recording the decision', { skip }, async (t) => {
  await t.test('API approve before any listing', async () => {
    const id = await insertAction({
      user_id: agents.shared.user,
      agent_employee_id: agents.shared.employee,
      source: 'mcp',
      action: 'task_create',
      params: { title: 'API direct approve task', project_id: projectId },
    });
    assert.deepEqual(await approversOf(id), []);
    const res = await appFor(agentRoutes, mainActor('owner')).request(`/actions/${id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as Record<string, any>;
    assert.equal(body.status, 'approved');
    const approvers = await approversOf(id);
    assert.deepEqual(
      approvers,
      [
        { user_id: people.owner.id, decision: 'approved' },
        { user_id: people.admin.id, decision: 'superseded' },
      ].sort((a, b) => a.user_id.localeCompare(b.user_id)),
      'other eligible admin must be superseded, proving assignment ran before decision',
    );
  });

  await t.test('API reject before any listing', async () => {
    const id = await insertAction({
      user_id: people.leaver.id,
      action: 'create_task',
      params: { title: 'API direct reject task', resolved_project_id: projectId },
    });
    assert.deepEqual(await approversOf(id), []);
    const res = await appFor(agentRoutes, mainActor('admin')).request(`/actions/${id}/reject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'Not needed' }),
    });
    assert.equal(res.status, 200);
    const approvers = await approversOf(id);
    assert.deepEqual(
      approvers,
      [
        { user_id: people.admin.id, decision: 'rejected' },
        { user_id: people.owner.id, decision: 'superseded' },
      ].sort((a, b) => a.user_id.localeCompare(b.user_id)),
      'other eligible owner must be superseded, proving assignment ran before decision',
    );
  });

  await t.test('MCP approval_approve before any listing', async () => {
    const id = await insertAction({
      user_id: agents.shared.user,
      agent_employee_id: agents.shared.employee,
      source: 'mcp',
      action: 'task_create',
      params: { title: 'MCP direct approve task', project_id: projectId },
    });
    assert.deepEqual(await approversOf(id), []);
    const result = await humanApprovalApprove({ action_id: id }, mcpCtx(mainActor('owner')));
    assert.ok(!result.isError, result.content[0]?.text);
    const body = JSON.parse(result.content[0]!.text) as Record<string, any>;
    assert.equal(body.status, 'approved');
    const approvers = await approversOf(id);
    assert.deepEqual(
      approvers,
      [
        { user_id: people.owner.id, decision: 'approved' },
        { user_id: people.admin.id, decision: 'superseded' },
      ].sort((a, b) => a.user_id.localeCompare(b.user_id)),
    );
  });

  await t.test('MCP approval_reject before any listing', async () => {
    const id = await insertAction({
      user_id: people.leaver.id,
      action: 'create_task',
      params: { title: 'MCP direct reject task', resolved_project_id: projectId },
    });
    assert.deepEqual(await approversOf(id), []);
    const result = await humanApprovalReject({ action_id: id, reason: 'Declined' }, mcpCtx(mainActor('admin')));
    assert.ok(!result.isError, result.content[0]?.text);
    const approvers = await approversOf(id);
    assert.deepEqual(
      approvers,
      [
        { user_id: people.admin.id, decision: 'rejected' },
        { user_id: people.owner.id, decision: 'superseded' },
      ].sort((a, b) => a.user_id.localeCompare(b.user_id)),
    );
  });
});

test('mixed-admin private room and params.source_message_id citations perform NO early assignment and never expose cited content', { skip }, async (t) => {
  const mixedOwner = { id: mixedPeople.owner.id, org_id: mixedOrgId, role: 'owner' as const };
  const mixedAdmin = { id: mixedPeople.admin.id, org_id: mixedOrgId, role: 'admin' as const };

  const verifyAllOrNothing = async (actionId: string, secretText: string, expectedAdminInPending: boolean) => {
    const adminInbox = appFor(inboxRoutes, mixedAdmin);
    const beforeCount = (await (await adminInbox.request('/?count_only=1')).json() as { unread_count: number }).unread_count;

    // Seated owner reads every surface
    const ownerPending = await (await appFor(agentRoutes, mixedOwner).request('/actions/pending')).json() as { actions: Array<Record<string, any>> };
    const ownerPendingRow = ownerPending.actions.find((a) => a.id === actionId);
    assert.ok(ownerPendingRow, 'seated owner still sees action in pending');
    assert.equal(ownerPendingRow.content_redacted, undefined, 'seated owner still gets unredacted content');
    assert.equal(ownerPendingRow.params?.title, secretText);

    await appFor(inboxRoutes, mixedOwner).request('/?kind=pending_approval');
    await appFor(dashboardRoutes, mixedOwner).request('/agent-activity');
    await humanApprovalList({ status: 'pending' }, mcpCtx(mixedOwner));
    await humanApprovalGet({ action_id: actionId }, mcpCtx(mixedOwner));

    assert.deepEqual(await approversOf(actionId), [], 'all-or-nothing: zero approver rows inserted');

    // Excluded admin's inbox count must be unchanged
    const afterCount = (await (await adminInbox.request('/?count_only=1')).json() as { unread_count: number }).unread_count;
    assert.equal(afterCount, beforeCount, 'excluded admin inbox count unchanged');

    // Excluded admin reads pending, inbox, dashboard/agent-activity, MCP list & get: secret never exposed
    const adminPendingRes = await appFor(agentRoutes, mixedAdmin).request('/actions/pending');
    const adminPending = await adminPendingRes.json() as { actions: Array<Record<string, any>> };
    const adminPendingRow = adminPending.actions.find((a) => a.id === actionId);
    if (expectedAdminInPending) {
      assert.ok(adminPendingRow, 'admin sees redacted row');
      assert.equal(adminPendingRow.content_redacted, true);
      assert.deepEqual(adminPendingRow.params, { redacted: true });
    } else {
      assert.equal(adminPendingRow, undefined, 'admin not in room does not see pending row');
    }
    assert.ok(!JSON.stringify(adminPending).includes(secretText), 'secret not in pending response');

    const adminInboxFull = await (await adminInbox.request('/?kind=pending_approval')).json();
    assert.ok(!JSON.stringify(adminInboxFull).includes(secretText), 'secret not in inbox response');

    const adminDash = await (await appFor(dashboardRoutes, mixedAdmin).request('/agent-activity')).json();
    assert.ok(!JSON.stringify(adminDash).includes(secretText), 'secret not in dashboard activity response');

    const adminMcpList = await humanApprovalList({ status: 'pending' }, mcpCtx(mixedAdmin));
    assert.ok(!adminMcpList.content[0]!.text.includes(secretText), 'secret not in MCP approval_list');

    const adminMcpGet = await humanApprovalGet({ action_id: actionId }, mcpCtx(mixedAdmin));
    assert.ok(!adminMcpGet.content[0]!.text.includes(secretText), 'secret not in MCP approval_get');

    assert.deepEqual(await approversOf(actionId), [], 'still zero approver rows after excluded admin reads');
  };

  await t.test('cited private room message only in params.source_message_id', async () => {
    const id = await insertAction({
      org_id: mixedOrgId,
      user_id: agents.mixedShared.user,
      agent_employee_id: agents.mixedShared.employee,
      source: 'mcp',
      action: 'task_create',
      params: { title: 'Private room cited secret', source_message_id: messages.mixedPrivateMsg },
      message_id: null,
      conversation_id: null,
    });
    await verifyAllOrNothing(id, 'Private room cited secret', true);
  });

  await t.test('cited DM message only in params.source_message_id', async () => {
    const id = await insertAction({
      org_id: mixedOrgId,
      user_id: agents.mixedShared.user,
      agent_employee_id: agents.mixedShared.employee,
      source: 'mcp',
      action: 'task_create',
      params: { title: 'DM cited secret', source_message_id: messages.mixedDmMsg },
      message_id: null,
      conversation_id: null,
    });
    await verifyAllOrNothing(id, 'DM cited secret', true);
  });

  await t.test('mixed private source room on Defty action', async () => {
    const id = await insertAction({
      org_id: mixedOrgId,
      user_id: mixedPeople.leaver.id,
      source: 'chat',
      action: 'create_task',
      params: { title: 'Private room Defty secret' },
      conversation_id: rooms.mixedPrivate,
      message_id: null,
    });
    await verifyAllOrNothing(id, 'Private room Defty secret', false);
  });
});

test('boundary rules: eligibility, exclusions, existing assignments, and concurrent admins', { skip }, async (t) => {
  await t.test('active asker and rejoined asker get nobody new', async () => {
    const activeId = await insertAction({ user_id: people.activeMember.id, params: { title: 'Active asker work' } });
    const rejoinId = await insertAction({ user_id: people.rejoiner.id, params: { title: 'Rejoined asker work' } });
    await appFor(dashboardRoutes, mainActor('owner')).request('/agent-activity');
    await appFor(agentRoutes, mainActor('owner')).request('/actions/pending');
    await humanApprovalList({ status: 'pending' }, mcpCtx(mainActor('owner')));
    assert.deepEqual(await approversOf(activeId), []);
    assert.deepEqual(await approversOf(rejoinId), []);
  });

  await t.test('guest asker is fallback-eligible', async () => {
    const guestActionId = await insertAction({
      user_id: people.guest.id,
      params: { title: 'Guest asker proposal', resolved_project_id: projectId },
    });
    const res = await appFor(agentRoutes, mainActor('owner')).request('/actions/pending');
    const body = await res.json() as { actions: Array<Record<string, any>> };
    const row = body.actions.find((a) => a.id === guestActionId);
    assert.ok(row);
    assert.equal(row.content_redacted, undefined);
    assert.equal(row.params?.title, 'Guest asker proposal');
    assert.deepEqual((await approversOf(guestActionId)).map((r) => r.user_id), expectedAdminIds());
  });

  await t.test('paused non-personal agent action is still reviewable and gets assigned', async () => {
    const pausedId = await insertAction({
      user_id: agents.paused.user,
      agent_employee_id: agents.paused.employee,
      source: 'mcp',
      action: 'task_create',
      params: { title: 'Paused non-personal proposal' },
    });
    const res = await appFor(agentRoutes, mainActor('owner')).request('/actions/pending');
    const body = await res.json() as { actions: Array<Record<string, any>> };
    const row = body.actions.find((a) => a.id === pausedId);
    assert.ok(row, 'paused non-personal agent action is reviewable');
    assert.equal(row.content_redacted, undefined);
    assert.equal(row.params?.title, 'Paused non-personal proposal');
    assert.deepEqual((await approversOf(pausedId)).map((r) => r.user_id), expectedAdminIds());
  });

  await t.test('personal agent and owner-only agent are NEVER assigned', async () => {
    const personalId = await insertAction({
      user_id: agents.personal.user,
      agent_employee_id: agents.personal.employee,
      source: 'mcp',
      action: 'task_create',
      params: { title: 'Personal agent work' },
    });
    const ownerOnlyId = await insertAction({
      user_id: agents.ownerOnly.user,
      agent_employee_id: agents.ownerOnly.employee,
      source: 'mcp',
      action: 'task_create',
      params: { title: 'Owner only agent work' },
    });
    await appFor(agentRoutes, mainActor('owner')).request('/actions/pending');
    await appFor(dashboardRoutes, mainActor('owner')).request('/agent-activity');
    await humanApprovalList({ status: 'all' }, mcpCtx(mainActor('owner')));
    assert.deepEqual(await approversOf(personalId), []);
    assert.deepEqual(await approversOf(ownerOnlyId), []);
  });

  await t.test('non-admin member and guest callers never trigger assignment', async () => {
    const id = await insertAction({ user_id: people.leaver.id, params: { title: 'Member/guest caller test' } });
    for (const caller of ['activeMember', 'guest'] as const) {
      await appFor(agentRoutes, mainActor(caller)).request('/actions/pending');
      await appFor(inboxRoutes, mainActor(caller)).request('/?kind=pending_approval');
      await appFor(dashboardRoutes, mainActor(caller)).request('/agent-activity');
      await humanApprovalList({ status: 'pending' }, mcpCtx(mainActor(caller)));
    }
    assert.deepEqual(await approversOf(id), []);
  });

  await t.test('a project lead and a former assignee do not become fallback reviewers', async () => {
    const id = await insertAction({ user_id: people.leaver.id });
    await q('UPDATE projects SET lead_id=$2 WHERE id=$1', [projectId, people.activeMember.id]);
    await q('INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) VALUES($1,$2,$3,$4)',
      [randomUUID(), orgId, id, people.leaver.id]);
    try {
      const pending = async (actor: { id: string; role: string; org_id: string }) => {
        const res = await appFor(agentRoutes, actor).request('/actions/pending');
        assert.equal(res.status, 200);
        const body = await res.json() as { actions: Array<{ id: string; params?: { title?: string } }> };
        return body.actions.find((a) => a.id === id);
      };
      for (const who of ['activeMember', 'guest'] as const) assert.equal(await pending(mainActor(who)), undefined);
      const former = { ...people.leaver, org_id: orgId };
      assert.equal(await pending(former), undefined);
      assert.deepEqual((await approversOf(id)).map((row) => row.user_id), [former.id]);
      assert.equal((await pending(mainActor('admin')))?.params?.title, `Secret work ${id}`);
      assert.deepEqual((await approversOf(id)).map((row) => row.user_id), [...expectedAdminIds(), former.id].sort());
      for (const who of ['activeMember', 'guest'] as const) assert.equal(await pending(mainActor(who)), undefined);
      assert.equal(await pending(former), undefined);
    } finally {
      await q('UPDATE projects SET lead_id=$2 WHERE id=$1', [projectId, people.owner.id]);
    }
  });

  await t.test('edit_document and decided actions are NEVER assigned', async () => {
    const editDocId = await insertAction({
      user_id: people.leaver.id,
      action: 'edit_document',
      params: { title: 'Doc suggestion' },
    });
    const approvedId = await insertAction({ user_id: people.leaver.id, approval_status: 'approved' });
    const rejectedId = await insertAction({ user_id: people.leaver.id, approval_status: 'rejected' });
    const expiredId = await insertAction({ user_id: people.leaver.id, approval_status: 'expired' });

    await appFor(agentRoutes, mainActor('owner')).request('/actions/pending');
    await appFor(dashboardRoutes, mainActor('owner')).request('/agent-activity');
    await humanApprovalList({ status: 'all' }, mcpCtx(mainActor('owner')));

    for (const id of [editDocId, approvedId, rejectedId, expiredId]) {
      assert.deepEqual(await approversOf(id), [], `must not assign ${id}`);
    }
  });

  await t.test('existing active eligible assigned admin is preserved and late/other admin is NOT added', async () => {
    const id = await insertAction({
      user_id: people.leaver.id,
      params: { title: 'Already assigned to owner only' },
    });
    await q(
      "INSERT INTO agent_action_approvers(id,org_id,action_id,user_id,decision) VALUES($1,$2,$3,$4,'pending')",
      [randomUUID(), orgId, id, people.owner.id],
    );

    // Other active admin reads pending, inbox, dashboard/agent-activity, MCP
    const adminPending = await (await appFor(agentRoutes, mainActor('admin')).request('/actions/pending')).json() as { actions: Array<Record<string, any>> };
    assert.equal(adminPending.actions.find((a) => a.id === id), undefined, 'unassigned admin does not review it');
    await appFor(inboxRoutes, mainActor('admin')).request('/?kind=pending_approval');
    await appFor(dashboardRoutes, mainActor('admin')).request('/agent-activity');
    await humanApprovalList({ status: 'pending' }, mcpCtx(mainActor('admin')));
    await appFor(agentRoutes, mainActor('owner')).request('/actions/pending');

    assert.deepEqual(await approversOf(id), [{ user_id: people.owner.id, decision: 'pending' }]);
  });

  await t.test('two admins reading concurrently each get one row and full content with no error', async () => {
    const id = await insertAction({
      user_id: people.leaver.id,
      params: { title: 'Concurrent first answer', resolved_project_id: projectId },
    });
    const [ownerRes, adminRes] = await Promise.all([
      appFor(agentRoutes, mainActor('owner')).request('/actions/pending'),
      appFor(agentRoutes, mainActor('admin')).request('/actions/pending'),
    ]);
    assert.equal(ownerRes.status, 200);
    assert.equal(adminRes.status, 200);
    const [ownerBody, adminBody] = await Promise.all([
      ownerRes.json() as Promise<{ actions: Array<Record<string, any>> }>,
      adminRes.json() as Promise<{ actions: Array<Record<string, any>> }>,
    ]);
    for (const body of [ownerBody, adminBody]) {
      const row = body.actions.find((a) => a.id === id);
      assert.ok(row);
      assert.equal(row.content_redacted, undefined);
      assert.equal(row.params?.title, 'Concurrent first answer');
    }
    assert.deepEqual(
      await approversOf(id),
      expectedAdminIds().map((user_id) => ({ user_id, decision: 'pending' })),
    );
  });
});

// Start the page snapshot first, then commit the competing change before
// the page tries to assign anyone. A simultaneous Promise.all alone need
// not overlap the two snapshots.
test('a competing assignment or demotion after page selection is respected', { skip }, async (t) => {
  const { withFallbackSnapshot, ensureFallbackActionApprovers } = await import('../src/lib/action-fallback-approvers.js');
  const { readActionContentAnswers } = await import('../src/lib/action-content.js');
  const { sql } = await import('drizzle-orm');
  const owner = mainActor('owner');
  for (const change of ['assignment', 'demotion'] as const) {
    await t.test(change, async () => {
      const id = await insertAction({ user_id: people.leaver.id, params: { title: 'Snapshot change' } });
      let attempts = 0;
      try {
        const visible = await withFallbackSnapshot(async (tx) => {
          await tx.execute(sql`SELECT id FROM agent_actions WHERE org_id = ${orgId} AND id = ${id}`);
          if (++attempts === 1) {
            if (change === 'assignment') {
              await q(`INSERT INTO agent_action_approvers(id,org_id,action_id,user_id)
                VALUES ($1,$2,$3,$4),($5,$2,$3,$6)`,
              [randomUUID(), orgId, id, owner.id, randomUUID(), people.admin.id]);
            } else {
              await q("UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2", [orgId, people.admin.id]);
            }
          }
          await ensureFallbackActionApprovers(owner, [id], tx);
          return (await readActionContentAnswers(tx, owner, [id])).get(id)?.visible;
        });
        assert.equal(visible, true, 'first answer includes the request');
        assert.deepEqual((await approversOf(id)).map((row) => row.user_id),
          change === 'assignment' ? expectedAdminIds() : [owner.id]);
        assert.ok(attempts > 1, 'transaction took a new snapshot');
      } finally {
        if (change === 'demotion') {
          await q("UPDATE org_members SET role='admin' WHERE org_id=$1 AND user_id=$2", [orgId, people.admin.id]);
        }
      }
    });
  }
});

test('a decision, changed page readers and competing assignments between eligibility and lock', { skip }, async (t) => {
  const { ensureFallbackActionApprovers } = await import('../src/lib/action-fallback-approvers.js');
  const { DEADLOCK_ATTEMPTS } = await import('../src/lib/deadlock.js');
  const owner = mainActor('owner'), admin = mainActor('admin');
  const original = pg.Client.prototype.query;
  let intervene: (attempt: number) => Promise<void>;
  let attempts = 0;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    const result = Reflect.apply(original, this, args);
    if (this === client || !text?.includes('fallback_admin') || text.includes('fallback_req') || !result?.then) return result;
    return result.then(async (answer: any) => {
      if (answer.rows.length) await intervene(++attempts);
      return answer;
    });
  });
  await t.test('the decision wins', async () => {
    const id = await insertAction({ user_id: people.leaver.id });
    intervene = async () => { await q("UPDATE agent_actions SET approval_status='rejected' WHERE id=$1", [id]); };
    await ensureFallbackActionApprovers(owner, [id]);
    assert.equal(attempts, 1);
    assert.deepEqual(await approversOf(id), []);
  });
  await t.test('a change to page readers invalidates the eligibility answer', async () => {
    const page = randomUUID();
    await q(`INSERT INTO wiki_pages(id,org_id,slug,title,content,version,scope,created_via,type,user_id,created_at)
      VALUES($1,$2,$1,'A page','Text',1,'org','manual','fact',$3,now() - interval '1 minute')`, [page, orgId, owner.id]);
    const id = await insertAction({ user_id: people.leaver.id, created_at: new Date(Date.now() - 5000),
      params: { page_id: page, title: 'Earlier words' } });
    attempts = 0;
    intervene = async () => {
      await q(`WITH changed AS (
        UPDATE wiki_pages SET scope='space',space_id=$2,version=2,updated_at=now() WHERE id=$1 RETURNING id,org_id
      ) INSERT INTO wiki_ops_log(id,org_id,operation,page_id,details,performed_by,created_at)
        SELECT $3,org_id,'update',id,'{"changed_fields":["scope","space_id"],"previous_version":1,"version":2}','system',now() FROM changed`,
      [page, rooms.publicRoom, randomUUID()]);
    };
    await ensureFallbackActionApprovers(owner, [id]);
    assert.equal(attempts, 1);
    assert.deepEqual(await approversOf(id), []);
  });
  await t.test('both readers reach the lock together and each gets one row', async () => {
    const id = await insertAction({ user_id: people.leaver.id });
    attempts = 0;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const timer = setTimeout(release, 10000);
    try {
      intervene = async (n) => { if (n === 2) release(); await ready; };
      await Promise.all([owner, admin].map((actor) => ensureFallbackActionApprovers(actor, [id])));
      assert.equal(attempts, 2);
      assert.deepEqual((await approversOf(id)).map((r) => r.user_id), expectedAdminIds());
    } finally { clearTimeout(timer); }
  });
  for (const surface of ['Home', 'agent-activity', 'Inbox'] as const) {
    await t.test(`both reviewers get the full request on their first simultaneous ${surface} read`, async () => {
      const title = 'Concurrent ' + surface;
      const id = await insertAction({ user_id: people.leaver.id, params: { title } });
      attempts = 0;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => { release = resolve; });
      const timer = setTimeout(release, 10000);
      try {
        intervene = async (n) => { if (n === 2) release(); await ready; };
        await Promise.all([owner, admin].map(async (actor) => {
          const res = surface === 'Inbox' ? await appFor(inboxRoutes, actor).request('/?kind=pending_approval')
            : await appFor(dashboardRoutes, actor).request(surface === 'Home' ? '/' : '/agent-activity');
          assert.equal(res.status, 200);
          const body = await res.json() as any;
          const row = surface === 'Inbox' ? body.items.find((i: any) => i.approval?.action_id === id)?.approval
            : (surface === 'Home' ? body.agent_activity : body).find((a: any) => a.id === id);
          assert.ok(row);
          // Home's summary omits params for everyone.
          if (surface === 'Home') assert.equal(row.viewer_can_review, true);
          else assert.equal(row.params?.title, title);
          assert.equal(row.content_redacted, undefined);
        }));
        assert.equal(attempts, 2);
        assert.deepEqual((await approversOf(id)).map((r) => r.user_id), expectedAdminIds());
      } finally { clearTimeout(timer); }
    });
  }
  for (const priorOrg of [mixedOrgId, orgId]) {
    const reason = priorOrg === orgId ? 'an existing admin' : 'a mismatched workspace';
    await t.test(`${reason} blocks the whole set on the first attempt`, async () => {
      const id = await insertAction({ user_id: people.leaver.id });
      const priorUser = priorOrg === orgId ? admin.id : owner.id;
      await q('INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) VALUES($1,$2,$3,$4)',
        [randomUUID(), priorOrg, id, priorUser]);
      const { withFallbackSnapshot } = await import('../src/lib/action-fallback-approvers.js');
      let reads = 0;
      attempts = 0;
      await withFallbackSnapshot(async (tx, assign) => {
        reads++;
        assert.ok(assign);
        await ensureFallbackActionApprovers(owner, [id], tx);
      });
      assert.equal(reads, 1);
      assert.equal(attempts, 0);
      const rows = await q('SELECT org_id,user_id FROM agent_action_approvers WHERE action_id=$1', [id]);
      assert.deepEqual(rows.rows, [{ org_id: priorOrg, user_id: priorUser }]);
    });
  }
  await t.test('a page still answers when every assignment attempt conflicts', async () => {
    const id = await insertAction({ user_id: people.leaver.id });
    attempts = 0;
    intervene = async () => { await q('UPDATE agent_actions SET approval_status=approval_status WHERE id=$1', [id]); };
    const res = await appFor(dashboardRoutes, owner).request('/agent-activity');
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes(id));
    assert.equal(attempts, DEADLOCK_ATTEMPTS);
    assert.deepEqual(await approversOf(id), []);
  });
});

test('an incomplete insert rolls back even the successful rows before re-reading', { skip }, async (t) => {
  const { withFallbackSnapshot, ensureFallbackActionApprovers } = await import('../src/lib/action-fallback-approvers.js');
  const original = pg.Client.prototype.query;
  let keep = 0;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    const result = Reflect.apply(original, this, args);
    if (!text?.includes('INSERT INTO "agent_action_approvers"') || !text.includes('RETURNING 1')) return result;
    return result.then((answer: any) => ({ ...answer, rows: answer.rows.slice(0, keep) }));
  });
  for (const count of [0, 1]) {
    const id = await insertAction({ user_id: people.leaver.id });
    let reads = 0;
    await withFallbackSnapshot(async (tx, assign) => {
      assert.ok(assign);
      assert.deepEqual(await approversOf(id), []);
      keep = ++reads === 1 ? count : 2;
      await ensureFallbackActionApprovers(mainActor('owner'), [id], tx);
    });
    assert.equal(reads, 2);
    assert.deepEqual((await approversOf(id)).map((r) => r.user_id), expectedAdminIds());
  }
});

test('Attention backfills an untouched request without assigning anyone on a badge read', { skip }, async () => {
  const { _forgetBadgeBackfillsForTest } = await import('../src/lib/attention.js');
  _forgetBadgeBackfillsForTest();
  const id = await insertAction({ user_id: people.leaver.id });
  const app = appFor(attentionRoutes, mainActor('owner'));
  const counts = await app.request('/?lane=needs_you&count_only=1');
  assert.equal(counts.status, 200);
  assert.ok((await counts.json() as { counts: { needs_you: { count: number } } }).counts.needs_you.count > 0);
  assert.deepEqual(await approversOf(id), []);
  const page = await app.request('/?lane=needs_you');
  assert.equal(page.status, 200);
  assert.ok((await page.json() as { items: Array<{ source_id: string }> }).items.some((item) => item.source_id === id));
  assert.deepEqual((await approversOf(id)).map((r) => r.user_id), expectedAdminIds());
});

test('Attention keeps an untouched group unassigned when reviewers have different room access', { skip }, async () => {
  const id = await insertAction({ org_id: mixedOrgId, user_id: mixedPeople.leaver.id, conversation_id: rooms.mixedPrivate });
  const owner = appFor(attentionRoutes, { id: mixedPeople.owner.id, org_id: mixedOrgId, role: 'owner' });
  const page = await owner.request('/?lane=needs_you');
  assert.equal(page.status, 200);
  assert.ok((await page.json() as { items: Array<{ source_id: string }> }).items.some((item) => item.source_id === id));
  assert.deepEqual(await approversOf(id), []);
});

test('Attention counts and lists keep cited requests redacted for a reviewer outside the conversation', { skip }, async () => {
  const { _forgetBadgeBackfillsForTest } = await import('../src/lib/attention.js');
  _forgetBadgeBackfillsForTest();
  const admin = { id: mixedPeople.admin.id, org_id: mixedOrgId, role: 'admin' as const };
  const ids: string[] = [];
  for (const source_message_id of [messages.mixedPrivateMsg, messages.mixedDmMsg]) {
    ids.push(await insertAction({ org_id: mixedOrgId, user_id: agents.mixedShared.user, agent_employee_id: agents.mixedShared.employee,
      source: 'mcp', action: 'task_create', params: { title: 'Cited request', source_message_id } }));
  }
  const app = appFor(attentionRoutes, admin);
  for (const path of ['/?count_only=1', '/?lane=needs_you']) {
    const response = await app.request(path);
    assert.equal(response.status, 200);
    const text = await response.text();
    for (const id of ids) assert.deepEqual(await approversOf(id), []);
    for (const value of ['Cited request', messages.mixedPrivateMsg, messages.mixedDmMsg]) assert.ok(!text.includes(value));
    const pending = await appFor(agentRoutes, admin).request('/actions/pending');
    const rows = (await pending.json() as { actions: Array<{ id: string; content_redacted?: boolean }> }).actions;
    for (const id of ids) assert.equal(rows.find((row) => row.id === id)?.content_redacted, true);
  }
});

test('Attention rechecks membership between a badge and the first page', { skip }, async () => {
  const { _forgetBadgeBackfillsForTest } = await import('../src/lib/attention.js');
  _forgetBadgeBackfillsForTest();
  const id = await insertAction({ user_id: people.leaver.id });
  const app = appFor(attentionRoutes, mainActor('admin'));
  assert.equal((await app.request('/?lane=needs_you&count_only=1')).status, 200);
  assert.deepEqual(await approversOf(id), []);
  try {
    await q("UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2", [orgId, people.admin.id]);
    const page = await app.request('/?lane=needs_you');
    assert.equal(page.status, 200);
    assert.ok(!(await page.text()).includes(id));
    assert.deepEqual(await approversOf(id), []);
  } finally {
    await q("UPDATE org_members SET role='admin' WHERE org_id=$1 AND user_id=$2", [orgId, people.admin.id]);
  }
  const page = await appFor(attentionRoutes, mainActor('owner')).request('/?lane=needs_you');
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes(id));
  assert.deepEqual((await approversOf(id)).map((r) => r.user_id), expectedAdminIds());
});

test('Reviewers already assigned keep their decision but read a cited request only inside its room', { skip }, async () => {
  const admin = { id: mixedPeople.admin.id, org_id: mixedOrgId, role: 'admin' as const };
  const owner = { id: mixedPeople.owner.id, org_id: mixedOrgId, role: 'owner' as const };
  for (const source_message_id of [messages.mixedPrivateMsg, messages.mixedDmMsg]) {
    const title = 'Renew supplies ' + randomUUID();
    const id = await insertAction({ org_id: mixedOrgId, user_id: agents.mixedShared.user, agent_employee_id: agents.mixedShared.employee,
      source: 'mcp', action: 'task_create', params: { title, source_message_id } });
    for (const person of [admin, owner]) {
      await q('INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) VALUES($1,$2,$3,$4)',
        [randomUUID(), mixedOrgId, id, person.id]);
    }
    const assigned = await approversOf(id);
    for (const person of [admin, owner]) {
      const allowed = person === owner;
      const { db } = await import('../src/lib/db.js');
      const { agentActions } = await import('@deft/db/schema');
      const { eq } = await import('drizzle-orm');
      const { actionContentVisibleSql } = await import('../src/lib/module-action-visibility.js');
      const [answer] = await db.select({ shown: actionContentVisibleSql(person.role, { userId: person.id, orgId: person.org_id }) })
        .from(agentActions).where(eq(agentActions.id, id));
      assert.equal(answer?.shown, allowed);
      const pending = await appFor(agentRoutes, person).request('/actions/pending');
      assert.equal(pending.status, 200);
      const row = (await pending.json() as { actions: Array<Record<string, any>> }).actions.find((item) => item.id === id);
      assert.ok(row);
      assert.equal(row.viewer_can_approve, true);
      assert.equal(row.content_redacted === true, !allowed);
      const attention = await appFor(attentionRoutes, person).request('/?lane=needs_you');
      assert.equal(attention.status, 200);
      const item = (await attention.json() as { items: Array<Record<string, any>> }).items.find((entry) => entry.source_id === id);
      assert.ok(item?.approval);
      assert.equal(item.approval.viewer_can_approve, true);
      const mcp = await humanApprovalGet({ action_id: id }, mcpCtx(person));
      for (const text of [JSON.stringify(row), JSON.stringify(item), mcp.content[0]!.text]) {
        assert.equal(text.includes(title), allowed);
        assert.equal(text.includes(source_message_id), allowed);
      }
    }
    assert.deepEqual(await approversOf(id), assigned);
    const rejected = await appFor(agentRoutes, owner).request(`/actions/${id}/reject`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'No longer needed' }),
    });
    assert.equal(rejected.status, 200);
    assert.ok((await approversOf(id)).some((row) => row.user_id === owner.id && row.decision === 'rejected'));
  }
});

test('Saving an employee request keeps its citation private across review surfaces and notifications', { skip }, async () => {
  const { executeActionDirect } = await import('../src/lib/agent-actions.js');
  const { attentionPushPayload } = await import('../src/lib/web-push.js');
  const { projectAttentionItemsForReader } = await import('../src/lib/attention.js');
  const { db } = await import('../src/lib/db.js');
  const { attentionItems } = await import('@deft/db/schema');
  const { eq } = await import('drizzle-orm');
  const project = randomUUID();
  await q("INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Shared project','SHR',$3)",
    [project, mixedOrgId, mixedPeople.owner.id]);
  for (const source_message_id of [messages.mixedPrivateMsg, messages.mixedDmMsg]) {
    const title = 'New supplies ' + randomUUID();
    const link = source_message_id === messages.mixedDmMsg ? { space_id: rooms.mixedDm } : {};
    const saved = await executeActionDirect('create_task', { title, resolved_project_id: project, source_message_id, ...link },
      mixedOrgId, agents.mixedShared.user, null, 'full', { source: 'mcp', agentEmployeeId: agents.mixedShared.employee, forceApproval: true });
    assert.equal(saved.requiresApproval, true);
    const id = saved.actionId;
    assert.equal((await q('SELECT message_id FROM agent_actions WHERE id=$1', [id])).rows[0].message_id, null);
    assert.deepEqual((await approversOf(id)).map((r) => r.user_id), [mixedPeople.admin.id, mixedPeople.owner.id].sort());
    const stored = await db.select().from(attentionItems).where(eq(attentionItems.source_id, id));
    const outside = stored.find((row) => row.user_id === mixedPeople.admin.id);
    assert.ok(outside);
    const push = await attentionPushPayload(outside);
    const projected = JSON.stringify(await projectAttentionItemsForReader([outside, { ...outside, body: null }]));
    if (link.space_id) assert.ok(outside.link?.includes(source_message_id));
    const responses: Record<string, boolean> = {};
    for (const person of [mixedPeople.admin, mixedPeople.owner]) {
      const actor = { id: person.id, role: person.role, org_id: mixedOrgId };
      for (const [name, route, path] of [['pending', agentRoutes, '/actions/pending'], ['inbox', inboxRoutes, '/?kind=pending_approval'],
        ['attention', attentionRoutes, '/?lane=needs_you']] as const) {
        const response = await appFor(route, actor).request(path);
        assert.equal(response.status, 200);
        const text = await response.text();
        assert.ok(text.includes(id), name);
        responses[person.role + '-' + name] = text.includes(title) || text.includes(source_message_id);
      }
    }
    assert.deepEqual({ ...responses, push: push.includes(title) || push.includes(source_message_id),
      realtime: projected.includes(title) || projected.includes(source_message_id) }, {
      'admin-pending': false, 'admin-inbox': false, 'admin-attention': false,
      'owner-pending': true, 'owner-inbox': true, 'owner-attention': true, push: false, realtime: false,
    });
  }
});

test('A citation with no matching message does not hide an otherwise readable request', { skip }, async () => {
  const { requestHumanApproval } = await import('../src/lib/mcp-tools/cooperative.js');
  const employee = agents.mixedShared.employee;
  const project = randomUUID();
  await q("INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'New project','NEW',$3)",
    [project, mixedOrgId, mixedPeople.owner.id]);
  const title = 'Supplies ' + randomUUID();
  const source_message_id = randomUUID();
  const saved = await requestHumanApproval({ action: 'task_create', summary: title, params: { title, project_id: project, source_message_id } },
    { org_id: mixedOrgId, employee_id: employee, employee_slug: 'agent-' + employee, trust_level: 'conservative', runtime_request_key: randomUUID() });
  assert.notEqual(saved.isError, true, saved.content[0]?.text);
  const [row] = (await q("SELECT id,message_id FROM agent_actions WHERE org_id=$1 AND params->>'source_message_id'=$2",
    [mixedOrgId, source_message_id])).rows;
  assert.ok(row);
  assert.equal(row.message_id, null);
  const pending = await appFor(agentRoutes, { ...mixedPeople.admin, org_id: mixedOrgId }).request('/actions/pending');
  const actions = (await pending.json() as { actions: Array<Record<string, any>> }).actions;
  assert.equal(actions.find((action) => action.id === row.id)?.params?.title, title);
});

test('A capture follows its existing message and archive rules for a seated reviewer', { skip }, async () => {
  const user = mixedPeople.owner.id;
  const agent = agents.mixedShared;
  const { eq } = await import('drizzle-orm');
  const { db } = await import('../src/lib/db.js');
  const { agentActions } = await import('@deft/db/schema');
  const { actionContentVisibleSql } = await import('../src/lib/module-action-visibility.js');
  const { contentVisibleActionIds } = await import('../src/lib/action-content.js');
  const viewer = { id: user, org_id: mixedOrgId, role: 'owner' as const };
  const check = async (id: string, expected: boolean) => {
    const [row] = await db.select({ shown: actionContentVisibleSql('owner', { orgId: mixedOrgId, userId: user }) })
      .from(agentActions).where(eq(agentActions.id, id));
    assert.equal(row?.shown, expected);
    assert.equal((await contentVisibleActionIds(viewer, [id])).has(id), expected);
  };
  try {
    await q("UPDATE agent_employees SET runtime_kind='defty_system', slug='defty-system',is_byoa=false WHERE id=$1", [agent.employee]);
    const id = await insertAction({ org_id: mixedOrgId, user_id: mixedPeople.leaver.id, agent_employee_id: agent.employee,
      source: 'defty_capture', action: 'create_task', message_id: messages.mixedPrivateMsg,
      params: { title: 'Capture', source_user_id: mixedPeople.leaver.id, source_space_id: rooms.mixedPrivate, source_message_id: messages.mixedPrivateMsg } });
    await q('INSERT INTO agent_action_approvers(id,org_id,action_id,user_id) VALUES($1,$2,$3,$4)', [randomUUID(), mixedOrgId, id, user]);
    await check(id, true);
    await q('UPDATE messages SET is_deleted=true WHERE id=$1', [messages.mixedPrivateMsg]);
    await check(id, false);
    await q('UPDATE messages SET is_deleted=false WHERE id=$1', [messages.mixedPrivateMsg]);
    await q('UPDATE spaces SET is_archived=true WHERE id=$1', [rooms.mixedPrivate]);
    await check(id, false);
  } finally {
    await q('UPDATE messages SET is_deleted=false WHERE id=$1', [messages.mixedPrivateMsg]);
    await q('UPDATE spaces SET is_archived=false WHERE id=$1', [rooms.mixedPrivate]);
    await q("UPDATE agent_employees SET runtime_kind='custom_mcp',slug=$2,is_byoa=true WHERE id=$1", [agent.employee, 'agent-' + agent.employee]);
  }
});

test('Attention batches readable previews without looking up requesters and withholds unknown previews', { skip }, async (t) => {
  const { withReaderDraftItemBodies } = await import('../src/lib/attention.js');
  const msg = messages.mixedPrivateMsg;
  const id = await insertAction({ org_id: mixedOrgId, user_id: agents.mixedShared.user,
    agent_employee_id: agents.mixedShared.employee, source: 'mcp', action: 'task_create',
    params: { title: 'Discussion', source_message_id: msg } });
  const item = { org_id: mixedOrgId, user_id: mixedPeople.owner.id, source_type: 'agent_action', source_id: id,
    kind: 'approval', title: 'Review', body: 'Private words', metadata: {}, link: '/chat?message=' + msg };
  const query = pg.Client.prototype.query;
  let lookups = 0, ordinary = 0, fail = false, undecided = false;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    if (text?.includes('bound_requester')) lookups++;
    else if (text?.includes('AS content_reader(action_id, user_id)')) {
      ordinary++;
      if (fail) throw new Error('preview temporarily unavailable');
      if (undecided) {
        // Make a true ordinary predicate unknown inside PostgreSQL. Keep
        // the query bindings and the full requester check unchanged.
        const sql = text.replace(', false) AS visible', ' AND NULL::boolean, false) AS visible');
        assert.notEqual(sql, text);
        args[0] = typeof args[0] === 'string' ? sql : { ...args[0], text: sql };
      }
    }
    return Reflect.apply(query, this, args);
  });
  assert.deepEqual(await withReaderDraftItemBodies([item, item]), [item, item]);
  assert.deepEqual([ordinary, lookups], [1, 0]);
  const [outside] = await withReaderDraftItemBodies([{ ...item, user_id: mixedPeople.admin.id }]);
  assert.deepEqual([ordinary, lookups], [2, 1]);
  assert.equal(outside?.body, 'task create');
  assert.equal(outside?.link, '/inbox?lane=needs_you&action=' + id);
  undecided = true;
  assert.deepEqual(await withReaderDraftItemBodies([item]), [item]);
  assert.deepEqual([ordinary, lookups], [3, 2]);
  undecided = false;
  const [missing] = await withReaderDraftItemBodies([{ ...item, source_id: randomUUID() }]);
  assert.equal(missing?.body, null);
  assert.ok(missing?.link?.startsWith('/inbox?'));
  assert.deepEqual([ordinary, lookups], [3, 2], 'a missing request needs no visibility query');
  fail = true;
  const [error] = await withReaderDraftItemBodies([item]);
  assert.equal(error?.body, 'task create');
  assert.equal(error?.link, outside?.link);
});

test('Attention keeps reader pairs separate in either order, across roles and workspaces', { skip }, async () => {
  const { withReaderDraftItemBodies } = await import('../src/lib/attention.js');
  const person = people.activeMember.id;
  await q("INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'admin')", [randomUUID(), mixedOrgId, person]);
  const own = await insertAction({ user_id: person, params: { title: 'My request' } });
  const item = { org_id: orgId, user_id: person, source_type: 'agent_action', source_id: own, kind: 'approval',
    title: 'Review', body: 'Private words', metadata: {}, link: '/chat?message=review' };
  const guest = { ...item, user_id: people.guest.id };
  const former = { ...item, user_id: people.leaver.id };
  for (const [space, msg] of [[rooms.mixedPrivate, messages.mixedPrivateMsg], [rooms.mixedDm, messages.mixedDmMsg]] as const) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, person]);
    const id = await insertAction({ org_id: mixedOrgId, user_id: agents.mixedShared.user,
      agent_employee_id: agents.mixedShared.employee, source: 'mcp', action: 'task_create',
      params: { title: 'Discussion', source_message_id: msg } });
    const inside = { ...item, org_id: mixedOrgId, source_id: id, link: '/chat?message=' + msg };
    const outside = { ...inside, user_id: mixedPeople.admin.id };
    const wrongWorkspace = { ...inside, org_id: orgId };
    const hidden = (row: typeof item, body: string | null) =>
      ({ ...row, body, link: '/inbox?lane=needs_you&action=' + row.source_id });
    const input = [inside, outside, item, guest, former, wrongWorkspace];
    const expected = [inside, hidden(outside, 'task create'), item, hidden(guest, 'create task'),
      hidden(former, 'create task'), hidden(wrongWorkspace, null)];
    assert.deepEqual(await withReaderDraftItemBodies(input), expected);
    assert.deepEqual(await withReaderDraftItemBodies(input.reverse()), expected.reverse());
  }
});
