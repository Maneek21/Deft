import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { agentActions, agentEmployees, orgMembers, webSessions } from '@deft/db/schema';
import { documents } from '@deft/db/documents';

const healthy = {
  id: 'employee', org_id: 'org', user_id: null as string | null, name: 'Robin', slug: 'robin', trust_level: 'standard',
  is_active: true, is_deleted: false, runtime_kind: 'external', unhealthy: false,
  unhealthy_reason: null as string | null, disabled_tools: [] as string[],
  ownerLeft: false,
};
let employee: typeof healthy | null;
let documentKind: 'document' | 'spreadsheet';
let action: {
  id: string; org_id: string; user_id: string; agent_employee_id: string | null;
  action: string; approval_status: string; created_at: Date; executed_at: Date | null; params: {};
  result: unknown;
};
const decisions: string[] = [];
beforeEach(() => {
  employee = { ...healthy };
  documentKind = 'document';
  action = {
    id: 'proposal', org_id: 'org', user_id: 'owner', agent_employee_id: 'employee',
    action: 'external_decision', approval_status: 'pending', created_at: new Date(), executed_at: null,
    params: {}, result: null,
  };
  decisions.length = 0;
});

// Exercise the public approval entry point. The reviewer and source stay
// current so the only changing authority is the employee behind the proposal.
function rows(table: unknown) {
  if (table === agentActions) return [action];
  if (table === documents) return [{ kind: documentKind }];
  if (table === agentEmployees) return employee ? [employee] : [];
  if (table === orgMembers) return [{ role: 'owner' }];
  if (table === webSessions) return [{ id: 'session', expires_at: new Date(Date.now() + 60_000) }];
  throw new Error('Unexpected approval lookup');
}
const dialect = new PgDialect();
mock.module(new URL('../src/lib/db.ts', import.meta.url).href, {
  namedExports: {
    ...await import('../src/lib/db.js'),
    withDbAdvisoryLease: async (_key: string, _options: unknown, run: (lease: { lost: boolean }) => Promise<unknown>) =>
      ({ acquired: true, value: await run({ lost: false }) }),
    db: {
      select: () => ({ from: (table: unknown) => ({ where: () => ({ limit: async () => rows(table) }) }) }),
      execute: async (statement: SQL) => {
        // Observe the mirror's claim without running a real nomination.
        if (/^\s*UPDATE agent_actions/i.test(dialect.sqlToQuery(statement).sql)) decisions.push('mirror claim');
        return { rows: [] };
      },
    },
  },
});
mock.module(new URL('../src/lib/external-decisions.ts', import.meta.url).href, {
  namedExports: {
    ...await import('../src/lib/external-decisions.js'),
    authorizeExternalDecision: async () => {
      decisions.push('external authorization');
      return { ok: true, decision: { state: 'authorized' } };
    },
  },
});
const { approveAction, approvalEmployeeContext, _setAppRunApprovalResolverForTest } = await import('../src/lib/agent-approval-resolver.js');
_setAppRunApprovalResolverForTest({
  approve: async () => {
    decisions.push('App release');
    return { status: 'approved' };
  },
} as Parameters<typeof _setAppRunApprovalResolverForTest>[0]);

function approve() {
  return approveAction(action.id, action.user_id, { humanWebSessionId: 'session' });
}

for (const kind of ['external_decision', 'app_record_mirror_nominate', 'app_run_invoke', 'task_create']) {
  for (const [state, change, code, message] of [
    ['paused', { is_active: false }, 'EMPLOYEE_MISSING', /Robin is paused.*resume/i],
    ['deleted', { is_active: false, is_deleted: true }, 'EMPLOYEE_MISSING', /removed.*another agent/i],
    ['stopped and paused', { unhealthy: true, is_active: false }, 'INVALID_STATE', /Robin was stopped.*restart/i],
    ['stopped', { unhealthy: true, unhealthy_reason: 'Repeated errors' }, 'INVALID_STATE', /Robin was stopped.*Repeated errors.*restart/i],
  ] as const) {
    test(kind + ' refuses an employee that is now ' + state + ' before any decision', async () => {
      action.action = kind;
      employee = { ...healthy, ...change };
      const result = await approve();
      assert.deepEqual(decisions, []);
      assert.equal(result.status, 'error');
      assert.equal(result.code, code);
      assert.ok('employeeRefusal' in result && result.employeeRefusal);
      assert.match(result.message, message);
    });
  }
}

for (const stopped of [false, true]) {
  test('only the workspace owner can ' + (stopped ? 'restart' : 'resume') + ' a protected agent', async () => {
    employee = { ...healthy, user_id: 'protected', is_active: false, unhealthy: stopped, unhealthy_reason: 'Repeated errors' };
    const result = await approve();
    assert.equal(result.status, 'error');
    assert.equal(result.code, stopped ? 'INVALID_STATE' : 'EMPLOYEE_MISSING');
    assert.match(result.message, stopped ? /Repeated errors.*the workspace owner restarts it/i : /the workspace owner can resume it/i);
    assert.doesNotMatch(result.message, /admin/i);
    assert.deepEqual(decisions, []);
  });
}

for (const [stored, tool, kind] of [
  ['create_document', 'document_create', 'document'],
  ['comment_on_document', 'document_comment', 'document'],
  ['edit_document', 'document_edit', 'document'],
  ['edit_document', 'sheet_write_cells', 'spreadsheet'],
  ['task_create', 'request_human_approval', 'document'],
] as const) {
  test('approval checks the proposing tool ' + tool + ' for ' + stored, async () => {
    action.action = stored;
    action.params = tool === 'request_human_approval' ? { requested_by_agent: 'robin' } : { document_id: 'doc' };
    documentKind = kind;
    const row = action as typeof agentActions.$inferSelect;
    if (stored === 'edit_document') {
      employee = { ...healthy, disabled_tools: [kind === 'document' ? 'sheet_write_cells' : 'document_edit'] };
      assert.ok('employee_id' in (await approvalEmployeeContext(row))!);
    }
    employee = { ...healthy, disabled_tools: [tool] };
    assert.deepEqual(await approvalEmployeeContext(row), {
      status: 'error', code: 'FORBIDDEN', employeeRefusal: true,
      message: 'This tool is disabled for Robin. Ask an owner or admin to turn it on.',
    });
  });
}

for (const name of ['request_external_decision', 'external_decision']) {
  test('disabling ' + name + ' prevents authorizing an outstanding decision', async () => {
    employee = { ...healthy, disabled_tools: [name] };
    const result = await approve();
    assert.deepEqual(decisions, []);
    assert.equal(result.status, 'error');
    assert.equal(result.code, 'FORBIDDEN');
  });
}

test('a missing or foreign employee cannot authorize an external decision', async () => {
  employee = null;
  const absent = await approve();
  assert.equal(absent.status, 'error');
  assert.equal(absent.code, 'EMPLOYEE_MISSING');
  employee = { ...healthy, org_id: 'elsewhere' };
  const foreign = await approve();
  assert.equal(foreign.status, 'error');
  assert.equal(foreign.code, 'FORBIDDEN');
  assert.deepEqual(decisions, []);
});

test('an active employee can still receive authorization and a human nomination still reaches its own claim', async () => {
  assert.equal((await approve()).status, 'approved');
  action.action = 'app_record_mirror_nominate';
  action.agent_employee_id = null;
  await approve();
  assert.deepEqual(decisions, ['external authorization', 'mirror claim']);
});

test('a completed decision is returned without authorizing again after the employee is paused', async () => {
  employee = { ...healthy, is_active: false };
  action.approval_status = 'approved';
  action.executed_at = new Date();
  action.result = { state: 'authorized' };
  const result = await approve();
  assert.equal(result.status, 'approved');
  assert.equal(result.decidedElsewhere, true);
  assert.deepEqual(result.result, action.result);
  assert.deepEqual(decisions, []);
});

// The web route and personal MCP also approve native proposals through a
// separate claim path. Stop at the claim so the test cannot execute a task.
mock.module(new URL('../src/lib/agent-action-execution-lease.ts', import.meta.url).href, {
  namedExports: {
    ...await import('../src/lib/agent-action-execution-lease.js'),
    claimPendingApproval: async () => { decisions.push('native claim'); return null; },
  },
});
const { approveActionAsReviewer } = await import('../src/routes/agent.js');
const app = new Hono();
app.post('/approve', c => approveActionAsReviewer(c, { id: 'owner', org_id: 'org', role: 'owner' }, action.id));

test('a paused employee cannot have a native task claimed through the reviewer route', async () => {
  action.action = 'create_task';
  employee = { ...healthy, is_active: false };
  const response = await app.request('/approve', { method: 'POST' });
  assert.deepEqual(decisions, []);
  assert.equal(response.status, 400);
  const result = await response.json() as { error: string; code: string };
  assert.equal(result.code, 'EMPLOYEE_MISSING');
  assert.match(result.error, /Robin is paused.*resume/i);
});

test('the active system agent can still submit a native task while hidden from the employee list', async () => {
  action.action = 'create_task';
  employee = { ...healthy, runtime_kind: 'defty_system', is_deleted: true };
  await app.request('/approve', { method: 'POST' });
  assert.deepEqual(decisions, ['native claim']);
});

for (const [state, change] of [
  ['paused', { is_active: false }],
  ['active but stopped', { is_active: true, unhealthy: true }],
] as const) {
  test('approval explains takeover when the owner left and the agent is ' + state, async () => {
    employee = { ...healthy, ...change, ownerLeft: true };
    const result = await approve();
    assert.equal(result.status, 'error');
    assert.ok('employeeRefusal' in result && result.employeeRefusal);
    assert.equal(result.message, 'Its owner has left. Take it over first.');
    assert.equal(result.code, 'EMPLOYEE_MISSING');
    assert.deepEqual(decisions, []);
  });
}

test('a running legacy agent can still receive approval after its owner left', async () => {
  employee = { ...healthy, ownerLeft: true };
  assert.equal((await approve()).status, 'approved');
  assert.deepEqual(decisions, ['external authorization']);
});
