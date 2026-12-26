import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The member count in a channel's header follows the members: adding or removing someone in the members panel
// changes it at once, and so does someone joining the channel from Browse spaces (space:member_joined).
// The real chat page with SpaceChat, bundled with the mounted chat boundaries of test/mounted (a fake api client
// answering what window.__deftApiOverride chooses, an in-memory socket the test delivers events on).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const MOUNTED = path.join(web, 'test/mounted');

async function bundleChat(): Promise<string> {
  const result = await build({
    stdin: { contents: `import ${JSON.stringify(path.join(MOUNTED, 'scoped-chat-harness.tsx'))};`, resolveDir: web, loader: 'ts' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(MOUNTED, 'next-navigation.tsx'),
      '@/lib/api': path.join(MOUNTED, 'deft-api.ts'),
      '@/lib/socket': path.join(MOUNTED, 'deft-socket.ts'),
      '@/lib/auth-context': path.join(MOUNTED, 'deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  return (result.outputFiles.find((file: any) => file.path.endsWith('.js')) ?? result.outputFiles[0]).text as string;
}

// The header's desktop actions (the member count among them) are `hidden md:flex`; this page has no md: rules, so it
// shows that row itself, and keeps the members panel's overlay on top.
const CHAT_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html, body, #root { height: 100%; margin: 0; }
.fixed { position: fixed; } .inset-0 { top: 0; right: 0; bottom: 0; left: 0; } .z-50 { z-index: 50; }
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.flex-shrink-0 { flex-shrink: 0; } .h-full { height: 100%; } .min-w-0 { min-width: 0; }
.overflow-y-auto { overflow-y: auto; } .hidden { display: none; } .relative { position: relative; }
[data-desktop-actions] { display: flex !important; }
[class~="z-[9999]"] { z-index: 9999; }
</style></head><body><div id="root"></div></body></html>`;

// The server's members of #launch (s1), changed by the panel's add and remove as the API would.
const MEMBERS_API = `(() => {
  window.__createdSpace = true;
  const person = (id, name) => ({ id, name, email: id + '@example.test', avatar_url: null, kind: 'human', role: 'member' });
  const everyone = [person('u-priya', 'Priya Shah'), person('u-rahul', 'Rahul Mehta'), person('u-sam', 'Sam Okafor'), person('u-lee', 'Lee Moreau')];
  window.__inSpace = ['u-priya', 'u-rahul'];
  window.__deftApiOverride = (method, path) => {
    if (method === 'GET' && path === '/api/spaces/s1/members') {
      // The answer is the server's list when the read arrives. A test can make the next read fail, or hold it.
      const body = everyone.filter((p) => window.__inSpace.includes(p.id));
      if (window.__failNextRead) { window.__failNextRead = false; return 'network-error'; }
      if (window.__holdNextRead) {
        window.__holdNextRead = false;
        return new Promise((resolve) => { window.__releaseRead = () => { window.__releaseRead = undefined; resolve({ body }); }; });
      }
      return { body };
    }
    if (method === 'GET' && path === '/api/members') return { body: everyone };
    if (method === 'GET' && path === '/api/agent-employees') return { body: [] };
    if (method === 'POST' && path === '/api/spaces/s1/members') {
      if (!window.__inSpace.includes('u-sam')) window.__inSpace.push('u-sam');
      return { status: 201, body: { success: true } };
    }
    const removed = method === 'DELETE' && path.match(/^\\/api\\/spaces\\/s1\\/members\\/(u-[a-z]+)$/);
    if (removed) {
      window.__inSpace = window.__inSpace.filter((id) => id !== removed[1]);
      return { body: { success: true } };
    }
    return undefined;
  };
})()`;

test('the header member count follows adds, removals and joins', async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 844 } });
    tab.setDefaultTimeout(8000);
    const errors: string[] = [];
    tab.on('pageerror', (error: Error) => errors.push(error.message));
    await tab.route('**/*', (route: any) => (route.request().url().startsWith('http://127.0.0.1/')
      ? route.fulfill({ contentType: 'text/html', body: CHAT_PAGE }) : route.abort()));
    await tab.goto('http://127.0.0.1/chat?space=s1');
    await tab.evaluate(MEMBERS_API);
    await tab.addScriptTag({ content: await bundleChat() });

    const count = tab.getByTitle('View members');
    const shows = async (n: number, why: string) => {
      try {
        await tab.waitForFunction((want: string) => document.querySelector('[title="View members"]')?.textContent?.trim() === want, String(n));
      } catch {
        assert.fail(`${why}: the header shows "${(await count.innerText()).trim()}", not ${n}`);
      }
    };
    await shows(2, 'on open');

    // Adding Sam in the members panel.
    await count.click();
    await tab.getByRole('button', { name: 'Add members' }).click();
    await tab.getByRole('button', { name: 'Add Sam Okafor' }).click();
    await tab.getByText('Sam Okafor', { exact: true }).waitFor();
    await shows(3, 'after adding Sam');

    // Removing Rahul.
    await tab.locator('div', { has: tab.getByText('Rahul Mehta', { exact: true }) })
      .filter({ has: tab.getByTitle('Remove member') }).last().getByTitle('Remove member').click();
    await tab.getByRole('button', { name: 'Remove', exact: true }).click();
    await shows(2, 'after removing Rahul');
    await tab.keyboard.press('Escape');
    await tab.getByRole('button', { name: 'Add members' }).waitFor({ state: 'detached' });
    await shows(2, 'after closing the panel');

    // Lee joins #launch from Browse spaces while the panel is closed.
    await tab.evaluate("window.__inSpace.push('u-lee'); window.__deftDeliver('space:member_joined', { space_id: 's1', user_id: 'u-lee' })");
    await shows(3, 'after Lee joined');

    // A join in another channel does not touch this count.
    const reads = () => tab.evaluate("window.__deftApiCalls.filter((c) => c.method === 'GET' && c.path === '/api/spaces/s1/members').length") as Promise<number>;
    const before = await reads();
    await tab.evaluate("window.__deftDeliver('space:member_joined', { space_id: 's-other', user_id: 'u-lee' })");
    await tab.waitForTimeout(300);
    assert.equal(await reads(), before, "no member read for another channel's join");
    await shows(3, 'after a join elsewhere');

    assert.deepEqual(errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});

async function openChat(browser: any) {
  const tab = await browser.newPage({ viewport: { width: 1280, height: 844 } });
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  await tab.route('**/*', (route: any) => (route.request().url().startsWith('http://127.0.0.1/')
    ? route.fulfill({ contentType: 'text/html', body: CHAT_PAGE }) : route.abort()));
  await tab.goto('http://127.0.0.1/chat?space=s1');
  await tab.evaluate(MEMBERS_API);
  await tab.addScriptTag({ content: await bundleChat() });
  const shows = async (n: number, why: string) => {
    try {
      await tab.waitForFunction((want: string) => document.querySelector('[title="View members"]')?.textContent?.trim() === want, String(n));
    } catch {
      assert.fail(`${why}: the header shows "${(await tab.getByTitle('View members').innerText()).trim()}", not ${n}`);
    }
  };
  return { tab, errors, shows };
}

test('an older count never replaces a newer one, and a failed read does not throw away a good one', async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const { tab, errors, shows } = await openChat(browser);
    await shows(2, 'on open');

    // Lee joins: the header's read is answered (3 members) but the answer is held back.
    await tab.evaluate("window.__inSpace.push('u-lee'); window.__holdNextRead = true; window.__deftDeliver('space:member_joined', { space_id: 's1', user_id: 'u-lee' })");
    await tab.waitForFunction(() => typeof (window as any).__releaseRead === 'function');
    // Meanwhile Rahul is removed in the panel: the header shows the server's 2.
    await tab.getByTitle('View members').click();
    await tab.getByText('Rahul Mehta', { exact: true }).waitFor();
    await tab.locator('div', { has: tab.getByText('Rahul Mehta', { exact: true }) })
      .filter({ has: tab.getByTitle('Remove member') }).last().getByTitle('Remove member').click();
    await tab.getByRole('button', { name: 'Remove', exact: true }).click();
    await shows(2, 'after removing Rahul');
    // The held answer from before the removal arrives last: it must not put back 3.
    await tab.evaluate('window.__releaseRead()');
    await tab.waitForTimeout(300);
    await shows(2, 'after the older answer arrived');
    await tab.keyboard.press('Escape');

    // Two joins back to back: the first read is held, the second fails. The first's good answer still counts.
    await tab.evaluate("window.__inSpace.push('u-sam'); window.__holdNextRead = true; window.__deftDeliver('space:member_joined', { space_id: 's1', user_id: 'u-sam' })");
    await tab.waitForFunction(() => typeof (window as any).__releaseRead === 'function');
    await tab.evaluate("window.__failNextRead = true; window.__deftDeliver('space:member_joined', { space_id: 's1', user_id: 'u-sam' })");
    await tab.waitForTimeout(300);
    await tab.evaluate('window.__releaseRead()');
    await shows(3, 'after a held good read and a failed newer read');

    assert.deepEqual(errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});

test('the message about a channel that was not renamed goes once it is', async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const { tab, errors, shows } = await openChat(browser);
    await shows(2, 'on open');
    await tab.evaluate("const before = window.__deftApiOverride; window.__refuses = true; window.__deftApiOverride = (method, path, full) => method === 'PATCH' && path === '/api/spaces/s1' ? (window.__refuses ? 'network-error' : { body: { success: true } }) : before(method, path, full)");
    const rename = async () => {
      await tab.getByTitle('Double-click to rename').first().dblclick();
      await tab.getByLabel('Channel name').fill('launches');
      await tab.getByLabel('Channel name').press('Enter');
    };
    const said = tab.getByText("Couldn't rename this channel. Try again.");
    await rename();
    await said.waitFor();
    await tab.getByLabel('Channel name').press('Enter');
    await tab.waitForTimeout(200);
    assert.equal(await said.count(), 1, 'said once');
    await tab.evaluate('window.__refuses = false');
    await tab.getByLabel('Channel name').press('Enter');
    await said.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
