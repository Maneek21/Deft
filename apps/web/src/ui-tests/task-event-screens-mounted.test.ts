import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Which task events make a screen beside the Tasks page read again: the calendar, a view of tasks in a document and the
// task lists of an app. The real screens in a browser, with the network, socket and sign-in replaced (test/mounted).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import useSWR, { SWRConfig } from 'swr';
import { readByTheFrame } from '@/lib/shared-lists';
import { announceProjectsAgain } from '@/lib/project-changes';
import { EditorContent, useEditor } from '@tiptap/react';
import { Document } from '@tiptap/extension-document';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Text } from '@tiptap/extension-text';
import { api } from '@/lib/api';
import { sessionSWRKey, setActiveSessionCacheScope } from '@/lib/session-cache';
import { useModuleRealtime } from '@/hooks/use-modules';
import { TaskViewWithView } from '@/components/documents/task-view-node';
import CalendarPage from ${JSON.stringify(path.join(web, 'src/app/(app)/calendar/page.tsx'))};
setActiveSessionCacheScope('mounted-session');
// The app's frame asks for them after a lost connection.
window.__projectsAgain = announceProjectsAgain;
localStorage.setItem('deft-access-token', 'mounted-test-token');
function AppTasks() {
  useModuleRealtime();
  useSWR(sessionSWRKey('mounted-session', '/api/modules/crm/task-queue'), async () => (await api.get('/api/modules/crm/task-queue')).json(), { revalidateOnFocus: false });
  return null;
}
function InDocument() {
  const editor = useEditor({ immediatelyRender: false, extensions: [Document, Paragraph, Text, TaskViewWithView], content: { type: 'doc', content: [{ type: 'taskView' }, { type: 'paragraph' }] } });
  return createElement(EditorContent, { editor });
}
createRoot(document.getElementById('root')).render(createElement('div', null, createElement(CalendarPage), createElement(SWRConfig, { value: { use: [readByTheFrame] } }, createElement(InDocument)), createElement(AppTasks)));`;

async function mount(t: any) {
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => (route.request().url().startsWith(`${ORIGIN}/`) ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }) : route.abort()));
  await page.goto(`${ORIGIN}/calendar`);
  await page.evaluate(() => {
    (window as any).__deftApiOverride = (_method: string, bare: string) => {
      if (bare === '/api/calendar') return { body: { tasks: [], events: [], notes: [], reminders: [], documents: [], automations: [] } };
      if (bare === '/api/task-views/rows') return { body: { rows: [] } };
      if (bare === '/api/projects') return { body: [{ id: 'p1', name: (window as any).__projectName ?? 'Harbor Lit Fest', can_post_update: false }] };
      return { body: [] };
    };
  });
  await page.addScriptTag({ content: result.outputFiles[0].text });
  return { page, errors };
}

test('the calendar, a view of tasks in a document and the task lists of an app read again only for what they show', async (t) => {
  const { page, errors } = await mount(t);
  const READS = { calendar: '/api/calendar', document: '/api/task-views/rows', app: '/api/modules/crm/task-queue' };
  const reads = (): Promise<Record<string, number>> => page.evaluate((paths: Record<string, string>) => Object.fromEntries(Object.entries(paths)
    .map(([name, address]) => [name, (window as any).__deftApiCalls.filter((call: any) => call.path.split('?')[0] === address).length])), READS);
  await page.getByText('No tasks to show.').waitFor();
  await page.waitForTimeout(500);
  const cases: Array<[string, string[] | undefined, string[]]> = [
    ['only its place on the board', ['sort_order'], []],
    ['a field the calendar does not show', ['estimation', 'sort_order'], ['document', 'app']],
    ['a field all of them show', ['due_date'], ['calendar', 'document', 'app']],
    ['a new assignee', ['assignee_id'], ['calendar', 'document', 'app']],
    ['an event that names no field', undefined, ['calendar', 'document', 'app']],
  ];
  for (const [what, fields, expected] of cases) {
    const before = await reads();
    await page.evaluate((changed: string[] | undefined) => (window as any).__deftDeliver('task:updated', { id: 't1', project_id: 'p1', changed_fields: changed }), fields);
    await page.waitForTimeout(1900);
    const after = await reads();
    assert.deepEqual(Object.keys(after).filter((name) => after[name]! > before[name]!), expected, what);
  }
  assert.deepEqual(errors, []);
});

test('the projects to choose from in a view of tasks in a document are read again, once, after a lost connection', async (t) => {
  const { page, errors } = await mount(t);
  await page.getByRole('button', { name: 'Edit view' }).click();
  const project = page.getByRole('button', { name: /^Project/ }).or(page.getByRole('combobox', { name: /^Project/ })).first();
  await project.click();
  await page.getByRole('menuitemradio', { name: 'Harbor Lit Fest' }).waitFor();
  await page.keyboard.press('Escape');
  const reads = () => page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => call.path === '/api/projects').length);
  const before = await reads();
  await page.evaluate(() => {
    (window as any).__projectName = 'Harbor Book Fair';
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    (window as any).__projectsAgain();
  });
  await project.click();
  await page.getByRole('menuitemradio', { name: 'Harbor Book Fair' }).waitFor();
  assert.equal(await reads() - before, 1);
  assert.deepEqual(errors, []);
});
