import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';
import { api } from '@/lib/api';
import { clearSessionLocalData } from '@/lib/session-local-data';
import { isUnanswered, onSlowWrite, SLOW_WRITE_MESSAGE, SLOW_WRITE_MS, UNSENT_WRITE_MESSAGE, noteSentWrite, noteUnsentWrite, onUncaughtUnsentWrite, watchWrite } from '@/lib/unsent-write';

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

/** The availability settings in the real frame, with the server's answers for them. */
async function availability(t: any, fail: Record<string, unknown> = {}, clock = false) {
  const session = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  if (clock) await page.clock.install();
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => (route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort()));
  await page.goto(`${ORIGIN}/settings/profile`);
  await page.evaluate((data: any) => {
    (window as any).__deftTestData = data;
    (window as any).__deftTestUser = { timezone: 'Europe/Paris' };
  }, { spaces: SPACES, people: PEOPLE, fail });
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  await page.getByRole('tab', { name: 'Availability & notifications' }).click();
  const button = page.getByRole('main').getByRole('button', { name: 'Set DND' });
  const said = page.getByRole('region', { name: 'Messages' }).getByText(UNSENT_WRITE_MESSAGE);
  return { page, button, said, errors };
}

test('a button whose change never reached the server says so once, and says nothing when it did', async (t) => {
  const { page, button, said, errors } = await availability(t, { '/api/users/dnd': 'network-error' });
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

test('the message goes when the same change was saved later', async (t) => {
  const { page, button, said } = await availability(t, { '/api/users/dnd': 'network-error' });
  await button.click();
  await said.waitFor();
  await page.evaluate(() => { delete (window as any).__deftTestData.fail; });
  await button.click();
  await said.waitFor({ state: 'detached' });
});

test('a change without an answer for 20 seconds is said once, until the answer comes', async (t) => {
  const { page, button, said } = await availability(t, {}, true);
  await page.evaluate(() => {
    const w = window as any, plain = w.__deftApiOverride;
    w.__deftWatchesWrites = true;
    w.__deftApiOverride = (method: string, bare: string, full: string) => (method === 'PATCH' ? new Promise((resolve) => { (w.__answers ??= []).push(() => resolve(plain(method, bare, full))); }) : plain(method, bare, full));
  });
  const slow = page.getByRole('region', { name: 'Messages' }).getByText(SLOW_WRITE_MESSAGE);
  await button.click();
  await button.click();
  await page.clock.fastForward(SLOW_WRITE_MS - 1000);
  assert.equal(await slow.count(), 0);
  await page.clock.fastForward(1500);
  await slow.waitFor();
  assert.equal(await slow.count(), 1);
  // It stays while one of them waits.
  await page.clock.fastForward(30_000);
  await page.evaluate(() => (window as any).__answers.shift()());
  await page.clock.fastForward(100);
  assert.equal(await slow.count(), 1);
  await page.evaluate(() => { for (const answer of (window as any).__answers) answer(); });
  await slow.waitFor({ state: 'detached' });
  assert.equal(await said.count(), 0);
});

test('files, exports and answers of the agent may take their time', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const heard: boolean[] = [];
  t.after(onSlowWrite((waits) => { heard.push(waits); }));
  const ends: Array<() => void> = [];
  const request = () => new Promise<void>((resolve) => { ends.push(resolve); });
  const all = ['/api/ai/transform', '/api/wiki/ask', '/api/spaces/s1/recap', '/api/ics/subscriptions/i1/sync', '/api/task-imports/t1/undo', '/api/task-templates/preview',
    '/api/documents/d1/sheet/import-csv', '/api/agent/actions/a1/approve', '/api/mcp-connections'].map((path) => watchWrite(path, request()));
  t.mock.timers.tick(60_000);
  assert.deepEqual(heard, []);
  const change = watchWrite('/api/tasks/t1', request());
  t.mock.timers.tick(SLOW_WRITE_MS);
  assert.deepEqual(heard, [true]);
  for (const end of ends) end();
  await Promise.all([...all, change]);
  assert.deepEqual(heard, [true, false]);
});

test('"Clear" in the Inbox is a change like any other: without an answer for long, that is said', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const heard: boolean[] = [];
  t.after(onSlowWrite((waits) => { heard.push(waits); }));
  let end = () => {};
  const change = watchWrite('/api/attention/a1/resolve', new Promise<void>((resolve) => { end = resolve; }));
  t.mock.timers.tick(SLOW_WRITE_MS);
  assert.deepEqual(heard, [true]);
  end();
  await change;
  assert.deepEqual(heard, [true, false]);
});

test('a slow change of a session that ended is said to nobody, and does not hide one of the next', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const heard: boolean[] = [];
  t.after(onSlowWrite((waits) => { heard.push(waits); }));
  const ends: Array<() => void> = [];
  const write = () => watchWrite('/api/tasks/t1', new Promise<void>((resolve) => { ends.push(resolve); }));
  const slow = write();
  t.mock.timers.tick(SLOW_WRITE_MS - 1000);
  const quick = write();
  t.mock.timers.tick(1000);
  assert.deepEqual(heard, [true]);
  clearSessionLocalData();
  assert.deepEqual(heard, [true, false], 'the message goes with the session');
  t.mock.timers.tick(SLOW_WRITE_MS);
  assert.deepEqual(heard, [true, false], 'a clock of the earlier session says nothing');
  const next = write();
  t.mock.timers.tick(SLOW_WRITE_MS);
  assert.deepEqual(heard, [true, false, true]);
  for (const end of ends.slice(0, 2)) end();
  await Promise.all([slow, quick]);
  assert.deepEqual(heard, [true, false, true], 'the late answers end nothing of the next one');
  ends[2]!();
  await next;
  assert.deepEqual(heard, [true, false, true, false]);
});

test('502, 503 and 504 without words of Deft count as no answer; its own refusals do not', async (t) => {
  const before = globalThis.fetch;
  t.after(() => { globalThis.fetch = before; });
  const answer = (status: number, body: string) => { globalThis.fetch = (async () => new Response(body, { status })) as typeof fetch; };
  const page = new EventTarget();
  let told = 0;
  t.after(onUncaughtUnsentWrite(page as unknown as Window, () => { told += 1; }));
  for (const [status, body] of [[502, '<html>Bad gateway</html>'], [503, ''], [504, '{"status":"error","code":504,"message":"upstream"}']] as const) {
    answer(status, body);
    for (const write of [() => api.patch('/api/tasks/t1', {}), () => api.post('/api/spaces', {}), () => api.upload('/api/files', new File(['x'], 'x.txt'))]) {
      told = 0;
      const reason = await write().then(() => assert.fail('it does not answer'), (error: unknown) => error);
      assert.ok(reason instanceof TypeError);
      page.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason }));
      assert.equal(told, 1);
    }
    assert.equal((await api.fetch('/api/tasks/t1', { once: true })).status, status, 'a read answers as before');
  }
  for (const [status, body] of [[503, '{"error":"Busy","code":"BUSY"}'], [502, '{"error":{"code":"X"}}'], [503, '{"code":"PAUSED"}'], [500, ''], [429, '']] as const) {
    answer(status, body);
    assert.equal((await api.patch('/api/tasks/t1', {})).status, status);
  }
  assert.equal(await isUnanswered(new Response('', { status: 200 })), false);
});

test('it goes with the last of its changes, and one the person closed is done with', () => {
  const page = new EventTarget();
  const heard: string[] = [];
  let shown = false;
  const stop = onUncaughtUnsentWrite(page as unknown as Window, () => { shown = true; heard.push('said'); }, { shown: () => shown, over: () => { shown = false; heard.push('gone'); } });
  const lose = (path: string) => { const reason = new TypeError('Failed to fetch'); noteUnsentWrite('patch', reason, path); page.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason })); };
  lose('/api/a'); lose('/api/b');
  noteSentWrite('PATCH', '/api/c'); noteSentWrite('POST', '/api/a'); noteSentWrite('PATCH', '/api/b');
  assert.deepEqual(heard, ['said', 'said']);
  noteSentWrite('PATCH', '/api/a');
  assert.deepEqual(heard, ['said', 'said', 'gone']);
  lose('/api/a');
  shown = false;
  lose('/api/b');
  noteSentWrite('PATCH', '/api/b');
  assert.deepEqual(heard.slice(3), ['said', 'said', 'gone']);
  stop();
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
