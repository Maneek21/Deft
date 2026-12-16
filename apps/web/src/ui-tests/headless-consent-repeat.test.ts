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
import { serverScopes } from './server-scopes';

const { act, createElement } = React;
const { Window } = createRequire(new URL('../../../../packages/doc-schema/package.json', import.meta.url))('happy-dom');
const compile = (path: string) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  fileName: 'page.tsx',
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const settings = compile('../app/(app)/settings/mcp-access/page.tsx');
const authorize = compile('../app/oauth/authorize/page.tsx');

type Submission = { name: string; scopes: string[] };

async function mount(t: TestContext, page: string, overrides: Record<string, unknown> = {}) {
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
    './page.module.css': { default: {} },
    'next/link': { default: 'a' },
    '@/lib/oauth-access-preset': presets,
    '@/components/app-header-context': { useSetPageContext() {} },
    '@/components/settings-steps': { SettingsSteps: () => null },
    '@/lib/api': { api: {
      get: async () => Response.json({ tokens: [], grants: [], revoked_tokens: [], revoked_grants: [] }),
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

test('authorization with no records retains batch rights and sends only the checked permissions', async t => {
  const params = new URLSearchParams('client_id=example');
  const user = { email: 'reader@example.test', role: 'member' };
  const submissions: string[] = [];
  const { document, click } = await mount(t, authorize, {
    'next/navigation': { useRouter: () => ({}), useSearchParams: () => params },
    '@/lib/auth-context': { useAuth: () => ({ user, loading: false }) },
    '@/components/auth-screen': { AuthAlert: 'aside', AuthScreen: 'main', AuthCard: 'article' },
    '@/components/controls/checkbox': checkbox,
    '@/lib/oauth-redirect-target': redirect,
    '@/lib/api': { api: {
      get: async () => Response.json({
        client: { client_name: 'Example' }, scopes: ['invoke:apps'],
        available_scopes: ['read:apps', 'invoke:apps', 'read:app-runs', 'read:tasks', 'offline_access'],
      }),
      post: async (_: string, body: { scope: string }) => {
        submissions.push(body.scope);
        return Response.json({ error_description: 'Recorded' }, { status: 400 });
      },
    } },
  });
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

for (const finish of ['Connect another app', 'Your connections']) {
  test(finish + ' starts a fresh connection for the same client', async t => {
    const { document, win, sent, click } = await mount(t, settings);
    const select = async (value: string) => {
      const menu = document.querySelector('fieldset select')!;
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
