import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml } from '../../test/mounted/app-styles';
import { frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';

// The connection is lost and comes back: the people and the projects are read once, whatever page is open.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { chromium } = createRequire(path.join(web, 'package.json'))('playwright');

let browser: any;
before(async () => {
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

// Only where they are shown are the projects read at all.
for (const [at, file, projects] of [['/inbox', '(app)/inbox/page.tsx', 0], ['/tasks', '(app)/tasks/page.tsx', 1]] as const) {
  test(`${at} reads the people and the projects no more than once after a lost connection`, async (t) => {
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(8000);
    await page.route('**/*', (route: any) => (route.request().url().startsWith(`${ORIGIN}/`)
      ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css: '' }) }) : route.abort()));
    await page.goto(`${ORIGIN}${at}`);
    await page.evaluate((data: any) => { (window as any).__deftTestData = data; }, { spaces: SPACES, people: PEOPLE });
    await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
    await page.addScriptTag({ content: await frameScript(file) });
    await page.locator('aside').first().waitFor({ state: 'attached' });
    await page.waitForTimeout(500);
    const reads = async () => {
      const paths: string[] = await page.evaluate(() => (window as any).__deftApiCalls.filter((one: any) => one.method === 'GET').map((one: any) => one.path));
      return { members: paths.filter((one) => one === '/api/members').length, projects: paths.filter((one) => one === '/api/projects').length };
    };
    const before = await reads();
    await page.evaluate(() => {
      const w = window as any;
      w.__deftDeliver('presence:init', []);
      w.__deftDeliver('disconnect', 'transport close');
      window.dispatchEvent(new Event('offline'));
    });
    await page.waitForTimeout(100);
    await page.evaluate(() => {
      const w = window as any;
      window.dispatchEvent(new Event('online'));
      w.__deftDeliver('connect');
      w.__deftDeliver('presence:init', []);
    });
    // Each window waits a short time of its own, up to three seconds.
    await page.waitForTimeout(3600);
    const now = await reads();
    assert.deepEqual({ members: now.members - before.members, projects: now.projects - before.projects }, { members: 1, projects });
  });
}
