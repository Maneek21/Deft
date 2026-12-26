import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The Enter that accepts a word from an input method belongs to the word. Safari ends the composition before that key,
// so the key comes with isComposing false and only its key code, 229, tells. Made-up names only.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const from = (file: string) => JSON.stringify(path.join(web, 'src', file));

let browser: any, script: string;
before(async () => {
  const out = await build({
    stdin: {
      contents: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { TemplateEditorDialog } from ${from('components/template-editor-dialog.tsx')};
import { ExperienceComposeAddressControl } from ${from('components/apps/experience-compose-controls-recipients.tsx')};
import { TaskQuickCreate } from ${from('components/task-quick-create.tsx')};
import { NamingForm } from ${from('components/naming-form.tsx')};
const Address = () => { const [value, onChange] = useState([]); const [pendingText, onPendingTextChange] = useState(''); return createElement(ExperienceComposeAddressControl, { label: 'To', value, onChange, pendingText, onPendingTextChange }); };
const template = { id: 't1', name: 'Open day', description: null, updated_at: '2026-12-01T10:00:00.000Z', tasks: [{ title: 'Book the hall' }] };
const views = { address: [Address, {}], naming: [NamingForm, { label: 'Edit Night shift', initial: { name: 'Night shift', handle: 'night', description: null }, onSave: async () => null, onCancel() { window.__closed = true; } }], task: [TaskQuickCreate, { projectId: 'p1', onClose() { window.__closed = true; }, onCreated() {} }], template: [TemplateEditorDialog, { template, onClose() {}, onSaved() {} }] };
createRoot(document.getElementById('root')).render(createElement(...views[window.__view]));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
  });
  script = out.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function mount(view: string) {
  const tab = await browser.newPage();
  tab.setDefaultTimeout(6000);
  await tab.route('**/*', (route: any) => (new URL(route.request().url()).pathname === '/page'
    ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
    : route.fulfill({ contentType: 'application/json', body: '[]' })));
  await tab.goto('http://127.0.0.1/page');
  await tab.evaluate((name: string) => { (window as any).__view = name; }, view);
  await tab.addScriptTag({ content: script });
  // A dialog takes the focus one frame after it opens; words typed before that would leave the field with it.
  if (view === 'template') await tab.waitForFunction(() => document.activeElement !== document.body);
  return tab;
}
/** The Enter that ends a word, as Safari sends it. */
const acceptWord = (field: any) => field.evaluate((input: HTMLInputElement) => {
  input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: input.value }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }));
});

for (const [view, label, typed, removes] of [
  ['template', 'Add a label to Book the hall', '広報', 'Remove label 広報 from Book the hall'],
  ['address', 'To', 'mika@example.test', 'Remove mika@example.test from To'],
] as const) {
  test(`${view}: the Enter that accepts a word keeps it in the field, and the next Enter adds it`, async () => {
    const tab = await mount(view);
    const field = tab.getByLabel(label, { exact: true }).last();
    await field.fill(typed);
    await acceptWord(field);
    assert.equal(await field.inputValue(), typed);
    assert.equal(await tab.getByRole('button', { name: removes }).count(), 0);
    await field.press('Enter');
    await tab.getByRole('button', { name: removes }).waitFor();
    assert.equal(await field.inputValue(), '');
    await tab.close();
  });
}

for (const [view, label] of [['task', 'Task title'], ['naming', 'Name']] as const) test(`${view}: it stays open at the Escape that gives up a word, and closes at the next Escape`, async () => {
  const tab = await mount(view);
  const closed = () => tab.evaluate(() => (window as any).__closed === true);
  await tab.getByLabel(label, { exact: true }).evaluate((input: HTMLInputElement) => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }));
  });
  assert.equal(await closed(), false);
  await tab.getByLabel(label, { exact: true }).press('Escape');
  assert.equal(await closed(), true);
  await tab.close();
});

test('task: the Enter that accepts a word creates no task, and the next Enter creates it', async () => {
  const tab = await mount('task');
  const sent: string[] = [];
  tab.on('request', (request: any) => { if (request.method() === 'POST' && request.url().endsWith('/api/projects/p1/tasks')) sent.push(request.postDataJSON().title); });
  const field = tab.getByLabel('Task title', { exact: true });
  await field.fill('資料');
  await acceptWord(field);
  await field.fill('資料を送る');
  const created = tab.waitForRequest((request: any) => request.method() === 'POST' && request.url().endsWith('/api/projects/p1/tasks'));
  await field.press('Enter');
  await created;
  assert.deepEqual(sent, ['資料を送る']);
  await tab.close();
});
