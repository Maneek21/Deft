import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as icons from 'lucide-react';
import ts from 'typescript';
import * as checkbox from '../components/controls/checkbox';
import * as presets from '../lib/oauth-access-preset';
import * as redirect from '../lib/oauth-redirect-target';
import * as returnAddress from '../lib/return-address';
import { serverScopes } from './server-scopes';
import * as copyTextLib from '../lib/copy-text';

const { act, createElement } = React;
const { Window } = createRequire(new URL('../../../../packages/doc-schema/package.json', import.meta.url))('happy-dom');
const compile = (path: string) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  fileName: 'page.tsx',
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const settings = compile('../app/(app)/settings/mcp-access/page.tsx');
const authorize = compile('../app/oauth/authorize/page.tsx');

type Submission = { name: string; scopes: string[] };

async function mount(t: TestContext, page: string, overrides: Record<string, unknown> = {}, guest = false) {
  const win = new Window();
  const document: Document = win.document;
  const globals = { window: win, document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  t.after(async () => {
    await act(async () => root.unmount());
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
    await win.happyDOM.close();
  });
  const sent: Submission[] = [];
  const fixtures: Record<string, unknown> = {
    react: React,
    'react/jsx-runtime': jsxRuntime,
    'lucide-react': icons,
    '@/lib/copy-text': copyTextLib,
    './page.module.css': { default: {} },
    'next/link': { __esModule: true, default: 'a' },
    '@/lib/oauth-access-preset': presets,
    '@/components/app-header-context': { useSetPageContext() {} },
    '@/components/settings-steps': { SettingsSteps: () => null },
    '@/components/agent-schedules': { OwnAgentSchedules: () => null },
    '@/components/personal-agents-card': { PersonalAgentsCard: () => null },
    '@/lib/api': { api: {
      get: async () => Response.json({ is_guest: guest, tokens: [], grants: [], revoked_tokens: [], revoked_grants: [] }),
      post: async (path: string, body: Submission) => {
        assert.equal(path, '/api/mcp-access/tokens');
        sent.push(structuredClone(body));
        return Response.json({ token: 'fixture', token_id: String(sent.length) });
      },
    } },
    ...overrides,
  };
  const exports = {} as { default: React.ComponentType };
  new Function('require', 'exports', page)((id: string) => {
    if (!Object.hasOwn(fixtures, id)) throw new Error(`Unexpected consent dependency: ${id}`);
    return fixtures[id];
  }, exports);
  await act(async () => root.render(createElement(exports.default)));

  const click = async (name: string) => {
    const button = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === name);
    assert.ok(button && !button.disabled, name);
    await act(async () => button.click());
  };
  return { document, win, sent, click };
}

test('the consent fixture rejects unlisted dependencies', async t => {
  await assert.rejects(mount(t, "require('node:path')"), /Unexpected consent dependency: node:path/);
});

test('the consent fixture rejects inherited keys', async t => {
  await assert.rejects(mount(t, "require('constructor')"), /Unexpected consent dependency: constructor/);
});

async function authorization(t: TestContext, scopes: string[], available = scopes, role: string | null = 'member', mode = 'client-requested') {
  const params = new URLSearchParams('client_id=example');
  const user = { email: 'reader@example.test', role };
  const submissions: string[] = [];
  const { document, click } = await mount(t, authorize, {
    'next/navigation': { useRouter: () => ({}), useSearchParams: () => params },
    '@/lib/auth-context': { useAuth: () => ({ user, loading: false }) },
    '@/components/auth-screen': { AuthAlert: 'aside', AuthScreen: 'main', AuthCard: 'article' },
    '@/components/controls/checkbox': checkbox,
    '@/lib/oauth-redirect-target': redirect,
    '@/lib/return-address': returnAddress,
    '@/lib/api': { api: {
      get: async () => Response.json({
        client: { client_name: 'Example' }, scopes, available_scopes: available, scope_selection_mode: mode,
      }),
      post: async (_: string, body: { scope: string }) => {
        submissions.push(body.scope);
        return Response.json({ error_description: 'Recorded' }, { status: 400 });
      },
    } },
  });
  return { document, click, submissions };
}

for (const read of ['read:apps', 'read:app-runs']) {
  test(read + ' with task changes describes only the selected data', async t => {
    const scopes = [read, 'write:tasks'];
    const { document, click, submissions } = await authorization(t, scopes);
    assert.match(document.body.textContent!, /read the selected data/);
    assert.doesNotMatch(document.body.textContent!, /can read your accessible workspace context/);
    await click('Allow access');
    assert.deepEqual(submissions, [scopes.join(' ')]);
  });
}

test('authorization explains how to request an unavailable prerequisite', async t => {
  const { document } = await authorization(t, ['invoke:apps']);
  assert.match(document.body.textContent!, /request.*reconnect/i);
  assert.doesNotMatch(document.body.textContent!, /choose read:apps/i);
});

test('task writes remain available when invocation has no prerequisite', async t => {
  const scopes = ['write:tasks', 'invoke:apps'];
  const { document, click, submissions } = await authorization(t, scopes);
  const actions = document.querySelector('ul')!.textContent!;
  assert.match(actions, /Create tasks.*bulk updates/);
  assert.doesNotMatch(actions, /Run reviewed App actions|Propose batches|Cancel unsent/);
  assert.match(document.body.textContent!, /invoke:apps alone/i);
  await click('Allow access');
  assert.deepEqual(submissions, [scopes.join(' ')]);
});

const guestScopes = ['read:modules', 'write:modules', 'read:apps', 'invoke:apps', 'read:app-runs'];
function checkGuest(text: string) {
  assert.match(text, /own action batches/i);
  assert.match(text, /cancel unsent work/i);
  assert.doesNotMatch(text, /Run reviewed App actions|Propose batches|List and inspect|Manage App records|Run record actions/i);
}

test('guest authorization keeps batch controls and submits exactly the requested scopes', async t => {
  const { document, click, submissions } = await authorization(t, guestScopes, guestScopes, 'guest');
  checkGuest(document.body.textContent!);
  await click('Allow access');
  assert.deepEqual(submissions, [guestScopes.join(' ')]);
});

for (const scope of ['approve:actions', 'write:workspace']) {
  test('guest authorization excludes approvals for ' + scope, async t => {
    const { document, click, submissions } = await authorization(t, [scope], ['approve:actions', 'write:workspace'], 'guest');
    const text = document.body.textContent!;
    assert.match(text, /approve:actions\s*Unavailable to guests/);
    assert.doesNotMatch(text, /Approve or reject|Included with workspace write|Manage inbox, approvals/i);
    if (scope === 'approve:actions') {
      assert.match(text, /no access for your current role/i);
      assert.ok(Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Allow access')!.disabled);
    } else assert.match(document.querySelector('ul')!.textContent!, /Drive documents/);
    await click('Requested access');
    await click('Allow access');
    assert.deepEqual(submissions, ['write:workspace']);
  });
}

for (const role of ['guest', null]) {
  test('Full workspace omits approval access when role is ' + (role ?? 'unknown'), async t => {
    const scopes = ['read:workspace', 'write:workspace', 'approve:actions'];
    const { document, click, submissions } = await authorization(t, ['read:workspace'], scopes, role, 'deft-choice');
    await click('Full workspace');
    assert.doesNotMatch(document.body.textContent!, /Included with workspace write/);
    await click('Allow access');
    assert.deepEqual(submissions, ['read:workspace write:workspace']);
  });
}

test('guest authorization does not claim write access from inactive App scopes', async t => {
  const scopes = guestScopes.slice(0, -1);
  const { document } = await authorization(t, scopes, scopes, 'guest');
  assert.doesNotMatch(document.body.textContent!, /invoke:apps alone/i);
  assert.match(document.body.textContent!, /no access for your current role/i);
  assert.doesNotMatch(document.body.textContent!, /make the changes|Workspace helper access/i);
});

for (const state of ['delayed', 'failed', 'missing', 'malformed']) {
  test('Settings preserves choices while membership is ' + state, async t => {
    let resolve!: (response: Response) => void;
    const pending = new Promise<Response>(done => { resolve = done; });
    const sent: Submission[] = [];
    let calls = 0;
    const { document, win, click } = await mount(t, settings, {
      '@/lib/api': { api: {
        get: async (path: string) => {
          if (path !== '/api/mcp-access/tokens') return Response.json({});
          if (calls++ > 0) return Response.json({ tokens: [], is_guest: true });
          if (state === 'delayed') return pending;
          if (state === 'failed') return new Response(null, { status: 503 });
          return Response.json({ tokens: [], is_guest: state === 'missing' ? undefined : 'false' });
        },
        post: async (_: string, body: Submission) => {
          sent.push(body);
          return Response.json({ token: 'fixture', token_id: '1' });
        },
      } },
    });
    await click('Add connection');
    const custom = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.startsWith('Custom MCP client'))!;
    await act(async () => custom.click());
    await click('Review access');
    const menu = document.querySelector<HTMLSelectElement>('fieldset select')!;
    const box = (scope: string) => Array.from(document.querySelectorAll('fieldset label'))
      .find(row => row.querySelector('code')?.textContent === scope)!.querySelector('input')!;
    await act(async () => box('write:workspace').click());
    const approval = box('approve:actions');
    assert.ok(!approval.checked && approval.disabled);
    assert.doesNotMatch(approval.closest('label')!.textContent!, /Included with workspace write/);
    const select = async (id: string) => {
      menu.value = id;
      await act(async () => { menu.dispatchEvent(new win.Event('change', { bubbles: true })); });
    };
    await select('read');
    assert.match(document.querySelector('fieldset h3 + p')!.textContent!, /read.*Drive documents.*can open/i);
    await select('operate');
    const operate = document.querySelector('fieldset h3 + p')!.textContent!;
    for (const cue of [/edit Drive documents.*suggestion/i, /tasks/i, /post messages/i, /wiki/i,
      /app records/i, /calendar/i, /inbox/i, /approvals/i, /projects/i, /agents/i]) assert.match(operate, cue);
    await select('apps');
    assert.doesNotMatch(document.body.textContent!, /Manage App records|Run reviewed App actions|Propose batches|List and inspect|Run record actions/i);
    assert.match(document.body.textContent!, /workspace role/i);
    const next = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Continue to connect')!;
    assert.ok(next.disabled);
    assert.equal(sent.length, 0);
    if (state === 'delayed') {
      assert.equal(document.querySelector('[role="status"]')?.textContent, 'Checking your workspace role.');
      await act(async () => resolve(Response.json({ tokens: [], is_guest: true })));
    } else {
      await click('Retry role check');
    }
    assert.equal(menu.value, 'apps');
    checkGuest(document.body.textContent!);
    await click('Continue to connect');
    await click('Generate token');
    assert.deepEqual(sent.map(body => body.scopes), [[
      'read:modules', 'write:modules', 'read:tasks', 'write:tasks', 'read:apps', 'invoke:apps', 'read:app-runs',
    ]]);
  });
}

test('refresh clears previous membership even for a resumed token form', async t => {
  let calls = 0;
  let posts = 0;
  const { document, win, click } = await mount(t, settings, {
    '@/lib/api': { api: {
      get: async (path: string) => {
        if (path !== '/api/mcp-access/tokens') return Response.json({});
        calls++;
        if (calls === 2) return new Response(null, { status: 503 });
        return Response.json({ tokens: [], is_guest: calls > 2 });
      },
      post: async () => {
        posts++;
        return Response.json({ token: 'fixture', token_id: '1' });
      },
    } },
  });
  await click('Add connection');
  const custom = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.startsWith('Custom MCP client'))!;
  await act(async () => custom.click());
  await click('Review access');
  const menu = document.querySelector<HTMLSelectElement>('fieldset select')!;
  menu.value = 'apps';
  await act(async () => { menu.dispatchEvent(new win.Event('change', { bubbles: true })); });
  await click('Continue to connect');
  assert.match(document.querySelector('form')!.textContent!, /Run reviewed App actions/);
  await click('\u2190 Your connections');
  await click('Refresh');
  await click('Resume setup');
  const form = document.querySelector('form')!;
  assert.doesNotMatch(form.textContent!, /Run reviewed App actions/);
  assert.ok(form.querySelector('button')!.disabled);
  await act(async () => { form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true })); });
  assert.equal(posts, 0);
  await click('Retry role check');
  checkGuest(form.textContent!);
  await click('Generate token');
  assert.equal(posts, 1);
});

test('an existing connection with inactive invocation explains how to reconnect', async t => {
  const { document } = await mount(t, settings, {
    '@/lib/api': { api: { get: async () => Response.json({
      is_guest: false, tokens: [{ id: '1', name: 'Sample', scopes: ['invoke:apps'] }],
    }) } },
  });
  const access = Array.from(document.querySelectorAll('h3')).find(node => node.textContent === 'Access')!.parentElement!;
  assert.match(access.textContent!, /reconnect|new connection/i);
  assert.doesNotMatch(access.textContent!, /choose.*here/i);
});

for (const [who, guest, scopes, says, not, short] of [
  ['alone', false, ['ask:defty', 'offline_access'], /Can ask Defty to write from a text it sends along\..*It uses your workspace's AI provider and its key\./, /Can make changes|Read-only/, 'Can ask Defty to write'],
  ['with something to read', false, ['read:workspace', 'ask:defty'], /Read-only access within its granted permissions\. Can ask Defty to write/, /Can make changes/, 'Read-only · Can ask Defty to write'],
  ['not, but may write', false, ['read:tasks', 'write:tasks', 'offline_access'], /Can make changes within its granted permissions\./, /Can ask Defty/, 'Can make changes'],
  ['of a guest', true, ['ask:defty'], /No permissions granted\..*Unavailable to guests\./, /Can ask Defty/, 'No access'],
] as const) {
  test(`a connection that may ask Defty to write, ${who}, says what that means`, async t => {
    const { document } = await mount(t, settings, {
      '@/lib/api': { api: { get: async () => Response.json({ is_guest: guest, tokens: [{ id: '1', name: 'Sample', scopes }] }) } },
    });
    const access = Array.from(document.querySelectorAll('h3')).find(node => node.textContent === 'Access')!.parentElement!;
    assert.match(access.textContent!, says);
    assert.doesNotMatch(access.textContent!, not);
    // Its row says it too: an app has a connection for each thing it was allowed to do, all by the same name.
    assert.equal(access.closest('details')!.querySelector('summary')!.textContent, `SamplePersonal token · ${short} · Not used yet`);
  });
}

async function customTokenForm(t: TestContext, guest = false) {
  const { document, click, sent } = await mount(t, settings, {}, guest);
  await click('Add connection');
  const custom = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.startsWith('Custom MCP client'))!;
  await act(async () => custom.click());
  await click('Review access');
  const box = (scope: string) => Array.from(document.querySelectorAll('fieldset label'))
    .find(row => row.querySelector('code')?.textContent === scope)!.querySelector('input')!;
  return { box, click, sent };
}

test('guest custom tokens cannot select or submit approvals', async t => {
  const { box, click, sent } = await customTokenForm(t, true);
  const approval = box('approve:actions');
  assert.ok(approval.disabled && !approval.checked);
  await act(async () => approval.click());
  await act(async () => box('write:workspace').click());
  assert.ok(approval.disabled && !approval.checked);
  await click('Continue to connect');
  await click('Generate token');
  assert.deepEqual(sent[0]!.scopes, [...serverScopes('REMOTE_MCP_DEFAULT_READ_SCOPES'), 'write:workspace']);
});

test('an approval choice does not select or submit workspace write', async t => {
  const { box, click, sent } = await customTokenForm(t);
  await act(async () => box('approve:actions').click());
  assert.equal(box('write:workspace').checked, false);
  assert.match(box('approve:actions').closest('label')!.textContent!, /permission to make that change/i);
  await click('Continue to connect');
  await click('Generate token');
  assert.deepEqual(sent[0]!.scopes, [...serverScopes('REMOTE_MCP_DEFAULT_READ_SCOPES'), 'approve:actions']);
});

test('a custom token shows included approvals without changing its requested permissions', async t => {
  const { box, click, sent } = await customTokenForm(t);
  const write = box('write:workspace');
  const approve = box('approve:actions');
  assert.ok(!approve.checked && !approve.disabled);
  await act(async () => write.click());
  assert.ok(approve.checked && approve.disabled, 'workspace write includes approval decisions');
  assert.match(approve.closest('label')!.textContent!, /included with workspace write/i);
  await act(async () => write.click());
  assert.ok(!approve.checked && !approve.disabled);
  await act(async () => approve.click());
  await act(async () => write.click());
  assert.ok(approve.checked && approve.disabled);
  await act(async () => write.click());
  assert.ok(approve.checked && !approve.disabled, 'an independent choice survives');
  await act(async () => approve.click());
  await act(async () => write.click());
  await click('Continue to connect');
  await click('Generate token');
  assert.deepEqual(sent[0]!.scopes, [...serverScopes('REMOTE_MCP_DEFAULT_READ_SCOPES'), 'write:workspace']);
});

test('guest Settings shows batch controls through token creation', async t => {
  const { document, win, click, sent } = await mount(t, settings, {}, true);
  await click('Add connection');
  const custom = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.startsWith('Custom MCP client'))!;
  await act(async () => custom.click());
  await click('Review access');
  const menu = document.querySelector<HTMLSelectElement>('fieldset select')!;
  menu.value = 'apps';
  await act(async () => { menu.dispatchEvent(new win.Event('change', { bubbles: true })); });
  checkGuest(document.body.textContent!);
  await click('Continue to connect');
  checkGuest(document.querySelector('form')!.textContent!);
  await click('Generate token');
  for (const scope of guestScopes) assert.ok(sent[0]!.scopes.includes(scope), scope);
});

test('authorization with no records retains batch rights and sends only the checked permissions', async t => {
  const { document, click, submissions } = await authorization(t, ['invoke:apps'],
    ['read:apps', 'invoke:apps', 'read:app-runs', 'read:tasks', 'offline_access']);
  assert.doesNotMatch(document.body.textContent!, /reconnect/i);
  assert.match(document.body.textContent!, /choose read:apps/i);
  const toggle = async (name: string) => {
    const label = Array.from(document.querySelectorAll('label')).find(row => row.querySelector('strong')?.textContent === name)!;
    await act(async () => label.querySelector('input')!.click());
  };
  const actions = () => document.querySelector('ul')!.textContent!;
  for (const name of ['read:apps', 'invoke:apps', 'read:app-runs']) {
    assert.equal(Array.from(document.querySelectorAll('label')).filter(label => label.textContent?.includes(name)).length, 1, name);
  }
  assert.match(document.body.textContent!, /invoke:apps alone/i);
  await toggle('invoke:apps');
  await toggle('read:apps');
  assert.match(document.body.textContent!, /List and inspect available App actions/);
  assert.match(document.body.textContent!, /read-only connector/);
  await toggle('read:apps');
  await toggle('invoke:apps');
  await toggle('read:apps');
  assert.match(actions(), /propose.*batch.*review/i);
  assert.doesNotMatch(document.body.textContent!, /can read your accessible workspace context/i);
  assert.doesNotMatch(actions(), /cancel unsent|Run reviewed App actions/i);
  await click('Allow access');
  await toggle('read:apps');
  await toggle('read:app-runs');
  assert.match(actions(), /cancel unsent/i);
  assert.doesNotMatch(document.body.textContent!, /can read your accessible workspace context/i);
  assert.doesNotMatch(actions(), /propose.*batch/i);
  await click('Allow access');
  await toggle('read:tasks');
  await toggle('Offline access request');
  await click('Tasks');
  await click('Allow access');
  assert.deepEqual(submissions, ['invoke:apps read:apps', 'invoke:apps read:app-runs', 'read:tasks offline_access']);
});

test('personal setup names the checkbox separately from its scope through creation and revocation', async t => {
  const name = 'Task reader';
  const token = { id: '1', name, scopes: ['read:tasks'], token_prefix: 'fixture', last_used_at: null };
  const sent: Submission[] = [];
  let revoked = false;
  const { document, win, click } = await mount(t, settings, {
    '@/lib/api': { api: {
      get: async () => Response.json({
        is_guest: false, tokens: sent.length && !revoked ? [token] : [],
        revoked_tokens: revoked ? [{ ...token, revoked_at: '2026-01-01T00:00:00Z' }] : [],
      }),
      post: async (_: string, body: Submission) => {
        sent.push(body);
        return Response.json({ token: 'fixture', token_id: token.id });
      },
      delete: async (path: string) => {
        assert.equal(path, '/api/mcp-access/tokens/1');
        revoked = true;
        return Response.json({});
      },
    } },
  });
  const button = (prefix: string) => Array.from(document.querySelectorAll('button'))
    .find(node => node.textContent?.trim().startsWith(prefix))!;
  await click('Add connection');
  await act(async () => button('Claude Code').click());
  await click('Review access');
  const menu = document.querySelector<HTMLSelectElement>('fieldset select')!;
  menu.value = 'custom';
  await act(async () => { menu.dispatchEvent(new win.Event('change', { bubbles: true })); });
  const boxes = Array.from(document.querySelectorAll<HTMLInputElement>('fieldset input[type=checkbox]'));
  for (const box of boxes) if (box.checked) await act(async () => box.click());
  assert.ok(button('Continue to connect').disabled);
  const task = boxes.find(box => box.closest('label')!.querySelector('code')?.textContent === 'read:tasks')!;
  const label = document.getElementById(task.getAttribute('aria-labelledby') ?? '') ?? task.closest('label')!;
  assert.equal(label.textContent?.trim(), 'Read tasks, comments and progress');
  const ids = Array.from(document.querySelectorAll('[id]'), node => node.id);
  for (const box of boxes) {
    const row = box.closest('label')!;
    const code = row.querySelector('code')!;
    assert.ok(code.textContent && !code.hidden);
    assert.equal(box.getAttribute('aria-describedby'), code.id);
    assert.equal(ids.filter(id => id === code.id).length, 1);
    const title = document.getElementById(box.getAttribute('aria-labelledby')!);
    assert.ok(title && row.contains(title) && !title.contains(code));
    assert.equal(ids.filter(id => id === title.id).length, 1);
  }
  await act(async () => task.click());
  await click('Continue to connect');
  const fill = async (selector: string) => {
    const input = document.querySelector<HTMLInputElement>(selector)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!.call(input, name);
      input.dispatchEvent(new win.Event('input', { bubbles: true }));
    });
  };
  await fill('form input');
  await click('Generate token');
  assert.deepEqual(sent, [{ name, scopes: ['read:tasks'] }]);
  const saved = document.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  assert.equal(saved.closest('label')!.textContent, 'I have saved this token securely.');
  assert.ok(button('Check connection').disabled);
  await act(async () => saved.click());
  await click('Check connection');
  assert.match(document.body.textContent!, /Waiting for the first request/);
  await click('Your connections');
  await fill('input[type=search]');
  const summary = Array.from(document.querySelectorAll('summary')).find(node => node.textContent?.includes(name))!;
  await act(async () => summary.click());
  await click('Revoke access');
  await click('Keep connection');
  assert.equal(revoked, false);
  await click('Revoke access');
  await click('Confirm revoke');
  assert.match(document.body.textContent!, /No matching connections/);
  await act(async () => button('Connection history').click());
  assert.ok(Array.from(document.querySelectorAll('summary')).some(node => node.textContent?.includes(name)));
});

for (const finish of ['Connect another app', 'Your connections']) {
  test(finish + ' starts a fresh connection for the same client', async t => {
    const { document, win, sent, click } = await mount(t, settings);
    const select = async (value: string) => {
      const menu = document.querySelector<HTMLSelectElement>('fieldset select')!;
      menu.value = value;
      await act(async () => { menu.dispatchEvent(new win.Event('change', { bubbles: true })); });
    };
    const checked = () => Array.from(document.querySelectorAll('fieldset input:checked'), input =>
      input.closest('label')!.querySelector('code')!.textContent);
    const toggle = async (scope: string) => {
      const row = Array.from(document.querySelectorAll('fieldset label')).find(label => label.querySelector('code')?.textContent === scope)!;
      await act(async () => row.querySelector('input')!.click());
    };
    const nameField = () => document.querySelector<HTMLInputElement>('form input')!;
    const defaults = serverScopes('REMOTE_MCP_DEFAULT_READ_SCOPES');
    await click('Add connection');
    const custom = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.startsWith('Custom MCP client'))!;
    await act(async () => custom.click());
    await click('Review access');
    await select('apps');
    await select('custom');
    assert.deepEqual(checked(), ['read:tasks', 'read:modules']);
    await toggle('read:modules');
    await toggle('invoke:apps');
    await click('Continue to connect');
    assert.match(document.querySelector('form')!.textContent!, /Read-only.*invoke:apps alone/i);
    assert.doesNotMatch(document.querySelector('form')!.textContent!, /choose.*here/i);
    await click('Back');
    assert.deepEqual(checked(), ['read:tasks', 'invoke:apps']);
    await toggle('read:apps');
    await click('Continue to connect');
    assert.match(document.querySelector('form')!.textContent!, /make changes.*propose.*batch.*review/i);
    await click('Back');
    await toggle('read:apps');
    await toggle('read:app-runs');
    await click('Continue to connect');
    assert.match(document.querySelector('form')!.textContent!, /make changes.*cancel unsent/i);
    await click('Back');
    await toggle('read:app-runs');
    await toggle('invoke:apps');
    await toggle('read:modules');
    await toggle('write:tasks');
    await toggle('read:app-private-resources');
    await click('Continue to connect');
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!.call(nameField(), 'First connection');
      nameField().dispatchEvent(new win.Event('input', { bubbles: true }));
    });
    await click('Generate token');
    assert.deepEqual(sent[0], { name: 'First connection', scopes: ['read:tasks', 'read:modules', 'write:tasks', 'read:app-private-resources'] });
    await act(async () => document.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    await click('Check connection');
    await click(finish);
    if (finish === 'Your connections') await click('Add connection');
    await click('Review access');
    assert.equal(document.querySelector<HTMLSelectElement>('fieldset select')!.value, 'custom');
    assert.deepEqual(checked(), defaults);
    await click('Continue to connect');
    assert.equal(nameField().value, 'Custom MCP client');
    await click('Generate token');
    assert.deepEqual(sent[1], { name: 'Custom MCP client', scopes: defaults });
    assert.equal(sent.length, 2);
  });
}
