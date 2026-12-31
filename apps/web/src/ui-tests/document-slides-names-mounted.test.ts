import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';
import { bundle, file, web } from './settled-note-mount';

const { chromium } = createRequire(path.join(web, 'package.json'))('playwright');

// People, tasks and pages named in a document, as its slides say them: by name to whoever may read it, as on the page.
const text = (value: string) => ({ type: 'text', text: value });
const mention = (kind: string, id: string) => ({ type: 'nativeMention', attrs: { kind, id } });
const DOCUMENT = { type: 'doc', content: [
  { type: 'heading', attrs: { level: 1 }, content: [text('Plan of '), mention('person', 'p-jonah')] },
  { type: 'paragraph', content: [text('Owner: '), mention('person', 'p-jonah')] },
  { type: 'paragraph', content: [text('Asks '), mention('person', 'p-hidden')] },
  { type: 'paragraph', content: [text('Next: '), mention('task', 't-doors')] },
  { type: 'heading', attrs: { level: 1 }, content: [text('Second day')] },
  { type: 'paragraph', content: [text('Owner: '), mention('person', 'p-ana')] },
] };

let browser: import('playwright').Browser;
let page: import('playwright').Page;
/** Held back until the test lets it go: the answer about whoever only the second slide names. */
let tellAna = () => {};
const anaTold = new Promise<void>((resolve) => { tellAna = resolve; });
const failures: string[] = [];
before(async () => {
  const code = await bundle(`
import { createRoot } from 'react-dom/client';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { DocumentPresentation } from ${file('src/components/documents/document-presentation.tsx')};
import { documentSlides } from ${file('src/lib/document-slides.ts')};
createRoot(document.getElementById('root')).render(<AuthContext.Provider value={useAuth()}>
  <DocumentPresentation slides={documentSlides('Launch', globalThis.__document)} startedAt={Date.now()} onClose={() => {}} />
</AuthContext.Provider>);`);
  const ref = (kind: 'person' | 'task', id: string) => ({ schema_version: kind === 'task' ? 'deft.resource_ref.v1' : 'deft.resource_ref.v2',
    provider: { kind: 'core', provider_instance_id: kind === 'task' ? 'tasks' : 'people' }, resource_type: kind, resource_id: id });
  const items = [
    { ref: ref('person', 'p-jonah'), state: 'available', label: 'Jonah Becker', group: 'People' },
    { ref: ref('person', 'p-ana'), state: 'available', label: 'Ana Rao', group: 'People' },
    { ref: ref('task', 't-doors'), state: 'available', label: 'Open the doors', group: 'Tasks', href: '/tasks?task=t-doors' },
    { ref: ref('person', 'p-hidden'), state: 'unavailable' },
  ];
  browser = await chromium.launch(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {});
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(8000);
  page.on('pageerror', (error) => failures.push(String(error)));
  await page.route('**/*', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/native-mentions/resolve' && route.request().postData()?.includes('p-ana')) await anaTold;
    if (pathname === '/d/doc1') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' });
    return pathname === '/api/native-mentions/resolve'
      ? route.fulfill({ json: { items }, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-credentials': 'true' } })
      : route.fulfill({ status: 404, json: {} });
  });
  await page.goto('http://127.0.0.1/d/doc1');
  await page.addScriptTag({ content: 'window.__name = (value) => value;' });
  await page.evaluate((document) => { Object.assign(window, { __document: document }); }, DOCUMENT);
  await page.addScriptTag({ content: code });
  await page.getByRole('region', { name: 'Slide 1 of 2' }).waitFor();
});
after(async () => { await browser?.close(); });

test('a slide names a person and a task as the page does, in its title too, and nothing the reader may not read', async () => {
  const slide = page.getByRole('region', { name: 'Slide 1 of 2' });
  await slide.getByText('@Open the doors').waitFor();
  assert.equal(await slide.getByRole('heading').innerText(), 'Plan of @Jonah Becker');
  assert.deepEqual(await slide.locator('p').allInnerTexts(), ['Owner: @Jonah Becker', 'Asks Unavailable reference', 'Next: @Open the doors']);
  assert.equal(await page.getByRole('status').textContent(), 'Slide 1 of 2: Plan of @Jonah Becker');
  assert.equal(await slide.getByRole('link').count() + await slide.getByRole('button').count(), 0, 'nothing to press');
  const words = await page.getByRole('dialog').textContent() ?? '';
  for (const id of ['p-jonah', 'p-hidden', 't-doors']) assert.equal(words.includes(id), false, `${id} is not a word on the slide`);
});

test('the next slide never shows the name of the one before', async () => {
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { __seen: seen });
    // Only what the second slide says: the clock below the slides changes the page every second.
    new MutationObserver(() => {
      const slide = document.querySelector('section[aria-label="Slide 2 of 2"]');
      if (slide) seen.push(slide.textContent ?? '');
    }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  await page.getByRole('button', { name: 'Next slide' }).click();
  const second = page.getByRole('region', { name: 'Slide 2 of 2' });
  await second.getByText('Owner: @\u2026').waitFor();
  tellAna();
  await second.getByText('Owner: @Ana Rao').waitFor();
  const seen = await page.evaluate(() => (window as unknown as { __seen: string[] }).__seen);
  assert.ok(seen.some((words) => words.includes('Ana Rao')), 'the second slide was watched');
  assert.equal(seen.filter((words) => words.includes('Jonah')).length, 0, seen.join(' | '));
  assert.deepEqual(failures, []);
});
