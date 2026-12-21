import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { taskDispatchNotice } from '../src/lib/agent-access-hint.js';
import { db } from '../src/lib/db.js';

test('task dispatch explains project, posting and access refusals and drops stale access advice on replay', async (t) => {
  const agent = {
    id: 'studio', user_id: 'user-studio', name: 'Studio', is_active: true,
    created_by: 'dana', ownerId: 'dana', heartbeat_overrides: { access_policy: { preset: 'private' } },
  };
  let visible = true;
  function rowsFor(fields: Record<string, unknown>) {
    if ('role' in fields) return [{ role: 'member' }];
    if (!visible) return [];
    if ('id' in fields && 'name' in fields && !('user_id' in fields)) return [{ id: 'dana', name: 'Dana' }];
    return [agent];
  }
  const select = (fields: Record<string, unknown>) => ({
    from() { return this; },
    innerJoin() { return this; },
    leftJoin() { return this; },
    where() {
      const rows = rowsFor(fields);
      return Object.assign(rows, { limit: () => rows });
    },
  });
  t.mock.method(db, 'select', select as unknown as typeof db.select);
  const assignment = { orgId: 'org', assignedBy: 'member', assigneeUserId: agent.user_id };
  const denied = (reason: 'project_not_allowed' | 'posting_only' | 'invoke_not_allowed', replay = false) =>
    taskDispatchNotice({ queued: false, reason }, { ...assignment, replay });
  assert.deepEqual(await denied('project_not_allowed'), {
    queued: false, reason: 'project_not_allowed', message: 'Studio won’t work on this task. It has no access to this project.',
  });
  assert.deepEqual(await denied('posting_only'), {
    queued: false, reason: 'posting_only', message: 'Studio won’t work on this task. It only posts messages.',
  });
  const askOwner = { queued: false, reason: 'invoke_not_allowed', message: 'Studio won’t respond. Ask Dana for access.' };
  assert.deepEqual(await denied('invoke_not_allowed'), askOwner);
  assert.deepEqual(await denied('invoke_not_allowed', true), askOwner);
  visible = false;
  assert.deepEqual(await denied('invoke_not_allowed'), {
    queued: false, reason: 'invoke_not_allowed', message: 'This agent won’t respond. Ask an admin for access.',
  });
  assert.equal(await denied('invoke_not_allowed', true), null);
  assert.equal(await taskDispatchNotice({ queued: true, employeeId: agent.id }, assignment), null);
});

test('POST /api/projects/:id/tasks includes the dispatch notice for the person assigning the task', () => {
  const projectsRouteSource = readFileSync(new URL('../src/routes/projects.ts', import.meta.url), 'utf8');
  assert.match(projectsRouteSource, /import \{ taskDispatchNotice, type TaskDispatchNotice \} from '\.\.\/lib\/agent-access-hint\.js'/);
  assert.match(projectsRouteSource, /agentDispatchNotice = await taskDispatchNotice\(agentDispatch, \{ orgId: user\.org_id, assignedBy: user\.id, assigneeUserId: task!\.assignee_id \}\)/);
  assert.match(projectsRouteSource, /agent_dispatch_notice:\s*agentDispatchNotice/);
});
