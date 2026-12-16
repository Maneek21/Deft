import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { act, createElement } from 'react';
import ts from 'typescript';
import * as presets from '../lib/oauth-access-preset';
import { serverScopes } from './server-scopes';

const require = createRequire(import.meta.url);
const { Window } = createRequire(new URL('../../../../packages/doc-schema/package.json', import.meta.url))('happy-dom');
const source = readFileSync(new URL('../app/(app)/settings/mcp-access/page.tsx', import.meta.url), 'utf8');
const page = ts.transpileModule(source, {
  fileName: 'page.tsx',
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

type Submission = { name: string; scopes: string[] };

for (const finish of ['Connect another app', 'Your connections']) {
  test(finish + ' starts a fresh connection for the same client', async t => {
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
    };
    const exports = {} as { default: React.ComponentType };
    new Function('require', 'exports', page)((id: string) => fixtures[id] ?? require(id), exports);
    await act(async () => root.render(createElement(exports.default)));

    const click = async (name: string) => {
      const button = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === name);
      assert.ok(button && !button.disabled, name);
      await act(async () => button.click());
    };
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
    assert.match(document.querySelector('form')!.textContent!, /Read-only.*require read:modules/);
    await click('Back');
    assert.deepEqual(checked(), ['read:tasks', 'invoke:apps']);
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
