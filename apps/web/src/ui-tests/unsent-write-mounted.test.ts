import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';
import { api } from '@/lib/api';
import { UNSENT_WRITE_MESSAGE, noteUnsentWrite, onUncaughtUnsentWrite } from '@/lib/unsent-write';

// A change that did not reach the server is said, on any screen, when the screen itself says nothing (lib/unsent-write.ts).
const web = fileURLToPath(new URL('../..', import.meta.url));
const { chromium } = createRequire(path.join(web, 'package.json'))('playwright');

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/app/(app)/layout.tsx', 'src/components', 'src/app/(app)/settings']);
  js = await frameScript('(app)/settings/profile/page.tsx');
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

test('a button whose change never reached the server says so once, and says nothing when it did', async (t) => {
  const session = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => (route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort()));
  await page.goto(`${ORIGIN}/settings/profile`);
  await page.evaluate((data: any) => {
    (window as any).__deftTestData = data;
    (window as any).__deftTestUser = { timezone: 'Europe/Paris' };
  }, { spaces: SPACES, people: PEOPLE, fail: { '/api/users/dnd': 'network-error' } });
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  await page.getByRole('tab', { name: 'Availability & notifications' }).click();
  const button = page.getByRole('main').getByRole('button', { name: 'Set DND' });
  const said = page.getByRole('region', { name: 'Messages' }).getByText(UNSENT_WRITE_MESSAGE);
  await button.click();
  await said.waitFor();
  await button.click();
  await page.waitForTimeout(150);
  assert.equal(await said.count(), 1, 'pressing again does not stack them');
  if (process.env.DEFT_TEST_SHOTS) await page.screenshot({ path: path.join(process.env.DEFT_TEST_SHOTS, 'unsent-write.png') });

  await page.getByRole('region', { name: 'Messages' }).getByRole('button', { name: /dismiss|close/i }).first().click();
  await said.waitFor({ state: 'detached' });
  await page.evaluate(() => { delete (window as any).__deftTestData.fail; });
  await button.click();
  await page.waitForTimeout(150);
  assert.equal(await said.count(), 0);
  assert.deepEqual(errors, ['Failed to fetch', 'Failed to fetch'], 'the notice does not hide the error itself, and there is no other');
});

test('only a change is noted, not a read, nor one the page called off', async () => {
  const page = new EventTarget();
  let told = 0;
  const stop = onUncaughtUnsentWrite(page as unknown as Window, () => { told += 1; });
  const uncaught = (reason: unknown) => page.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason }));
  const failed = () => new TypeError('Failed to fetch');
  for (const [method, error, times] of [
    ['PATCH', failed(), 1], ['post', failed(), 1], ['DELETE', new DOMException('signal timed out', 'TimeoutError'), 1],
    ['GET', failed(), 0], [undefined, failed(), 0], ['PUT', new DOMException('called off', 'AbortError'), 0],
  ] as const) {
    told = 0;
    noteUnsentWrite(method, error);
    uncaught(error);
    assert.equal(told, times, `${method} ${error.name}`);
  }
  told = 0;
  uncaught(failed());
  uncaught('a text');
  uncaught(undefined);
  stop();
  const late = failed();
  noteUnsentWrite('POST', late);
  uncaught(late);
  assert.equal(told, 0, 'other errors, and nothing after the end');
});

test('the client notes a write the server never answered, and not a read', async (t) => {
  const before = globalThis.fetch;
  globalThis.fetch = (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch;
  t.after(() => { globalThis.fetch = before; });
  const page = new EventTarget();
  let told = 0;
  t.after(onUncaughtUnsentWrite(page as unknown as Window, () => { told += 1; }));
  const failure = async (request: Promise<unknown>) => {
    told = 0;
    const reason = await request.then(() => assert.fail('it does not answer'), (error: unknown) => error);
    page.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason }));
    return told;
  };
  assert.equal(await failure(api.patch('/api/tasks/t1', { title: 'x' })), 1);
  assert.equal(await failure(api.fetch('/api/tasks/t1', { once: true })), 0);
});
