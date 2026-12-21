import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '@/lib/api';
import { TaskQuickCreate, type TaskQuickCreateResult } from '@/components/task-quick-create';

const here = dirname(fileURLToPath(import.meta.url));
const requireDoc = createRequire(resolve(here, '..', '..', '..', '..', 'packages', 'doc-schema', 'package.json'));
const { Window } = requireDoc('happy-dom') as { Window: new (opts?: { url?: string }) => any };

const projectNotice = {
  queued: false,
  reason: 'project_not_allowed',
  message: 'Studio won’t work on this task. It has no access to this project.',
} as const;

test('TaskQuickCreate reads 201 response body, surfaces agent_dispatch_notice to caller and status banner, and prevents duplicate submits', async () => {
  const win = new Window({ url: 'https://workspace.example.test/tasks' });
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevLocalStorage = (globalThis as any).localStorage;
  const prevSessionStorage = (globalThis as any).sessionStorage;
  const prevHtmlElement = (globalThis as any).HTMLElement;
  const prevNode = (globalThis as any).Node;
  const prevRaf = (globalThis as any).requestAnimationFrame;
  const prevCaf = (globalThis as any).cancelAnimationFrame;
  const prevGetComputedStyle = (globalThis as any).getComputedStyle;
  const prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  const origGet = api.get.bind(api);
  const origPost = api.post.bind(api);

  Object.assign(globalThis, {
    window: win,
    document: win.document,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    getComputedStyle: win.getComputedStyle.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
    React,
  });

  let postCalls = 0;
  let readBodyCount = 0;
  const createdResults: Array<TaskQuickCreateResult | undefined> = [];

  (api as any).get = async (url: string) => {
    if (url === '/api/members') {
      return Response.json([{ id: 'user-studio', name: 'Studio', avatar_url: null, kind: 'agent' }]);
    }
    return Response.json({});
  };

  (api as any).post = async (url: string, body: Record<string, unknown>) => {
    postCalls++;
    assert.equal(url, '/api/projects/proj-1/tasks');
    assert.equal(body.assignee_id, 'user-studio');
    assert.equal(body.description, '<p>Return Array&lt;string&gt;<br>never null</p>', 'typed text is saved as it reads');
    return {
      ok: true,
      status: 201,
      json: async () => {
        readBodyCount++;
        return {
          id: 'task-saved-1',
          number: 42,
          project_prefix: 'ENG',
          title: body.title,
          assignee_id: 'user-studio',
          agent_dispatch_notice: { ...projectNotice },
        };
      },
    };
  };

  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(createElement(TaskQuickCreate, {
        projectId: 'proj-1',
        initialTitle: 'Triage release notes',
        initialDescription: 'Return Array<string>\nnever null',
        defaultAssigneeId: 'user-studio',
        onClose() {},
        onCreated(result?: TaskQuickCreateResult) {
          createdResults.push(result);
        },
      }));
    });

    const form = win.document.querySelector('form');
    assert.ok(form, 'TaskQuickCreate form must render');

    await act(async () => {
      form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
    });

    assert.equal(postCalls, 1);
    assert.equal(readBodyCount, 1, 'TaskQuickCreate must read the 201 JSON response body');
    assert.equal(createdResults.length, 1);
    assert.deepEqual(
      createdResults[0]?.agentDispatchNotice,
      projectNotice,
      'onCreated must receive agentDispatchNotice so host page can show toast after closing dialog',
    );
    assert.equal(createdResults[0]?.task?.id, 'task-saved-1');

    const statusEls = Array.from(win.document.querySelectorAll('[role="status"]')).map((el: any) => el.textContent ?? '');
    assert.ok(
      statusEls.some((msg) => msg.includes(projectNotice.message)),
      'TaskQuickCreate must also display inline role="status" notice when kept open',
    );

    // Submitting again after the task is already saved must NOT create a duplicate
    await act(async () => {
      form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.equal(postCalls, 1, 'already-saved task must not submit a duplicate POST');
  } finally {
    await act(async () => {
      root.unmount();
    });
    (api as any).get = origGet;
    (api as any).post = origPost;
    if (prevWindow === undefined) delete (globalThis as any).window; else (globalThis as any).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as any).document; else (globalThis as any).document = prevDocument;
    if (prevLocalStorage === undefined) delete (globalThis as any).localStorage; else (globalThis as any).localStorage = prevLocalStorage;
    if (prevSessionStorage === undefined) delete (globalThis as any).sessionStorage; else (globalThis as any).sessionStorage = prevSessionStorage;
    if (prevHtmlElement === undefined) delete (globalThis as any).HTMLElement; else (globalThis as any).HTMLElement = prevHtmlElement;
    if (prevNode === undefined) delete (globalThis as any).Node; else (globalThis as any).Node = prevNode;
    if (prevRaf === undefined) delete (globalThis as any).requestAnimationFrame; else (globalThis as any).requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete (globalThis as any).cancelAnimationFrame; else (globalThis as any).cancelAnimationFrame = prevCaf;
    if (prevGetComputedStyle === undefined) delete (globalThis as any).getComputedStyle; else (globalThis as any).getComputedStyle = prevGetComputedStyle;
    if (prevAct === undefined) delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT; else (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct;
    await win.happyDOM.close();
  }
});

test('task dispatch explains project, posting and access refusals and drops stale access advice on replay', async (t) => {
  // Use the API's real dispatch and access rules without opening a database in the web suite.
  const dbModule = 'data:text/javascript,export const db = {}';
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './db.js' && context.parentURL?.includes('/api/src/lib/')) {
        return { shortCircuit: true, url: dbModule };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { db } = await import(dbModule);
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
  db.select = (fields: Record<string, unknown>) => ({
    from() { return this; },
    innerJoin() { return this; },
    leftJoin() { return this; },
    where() {
      const rows = rowsFor(fields);
      return Object.assign(rows, { limit: () => rows });
    },
  });
  const { taskDispatchNotice } = await import(new URL('../../../api/src/lib/agent-access-hint.ts', import.meta.url).href);
  const assignment = { orgId: 'org', assignedBy: 'member', assigneeUserId: agent.user_id };
  const denied = (reason: string, replay = false) => taskDispatchNotice({ queued: false, reason }, { ...assignment, replay });
  assert.deepEqual(await denied('project_not_allowed'), projectNotice);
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
  assert.equal(await taskDispatchNotice({ queued: true }, assignment), null);
});

test('POST /api/projects/:id/tasks and tasks/page.tsx propagate and surface agent_dispatch_notice with Open task recovery', () => {
  const projectsRouteSource = readFileSync(resolve(here, '..', '..', '..', 'api', 'src', 'routes', 'projects.ts'), 'utf8');
  assert.match(projectsRouteSource, /import \{ taskDispatchNotice, type TaskDispatchNotice \} from '\.\.\/lib\/agent-access-hint\.js'/);
  assert.match(projectsRouteSource, /agentDispatchNotice = await taskDispatchNotice\(agentDispatch, \{ orgId: user\.org_id, assignedBy: user\.id, assigneeUserId: task!\.assignee_id \}\)/);
  assert.match(projectsRouteSource, /agent_dispatch_notice:\s*agentDispatchNotice/);

  const tasksPageSource = readFileSync(resolve(here, '..', 'app', '(app)', 'tasks', 'page.tsx'), 'utf8');
  assert.match(tasksPageSource, /showAgentDispatchNotice/);
  assert.match(tasksPageSource, /label:\s*'Open task'/);
  assert.match(tasksPageSource, /result\?\.agentDispatchNotice/);
});
