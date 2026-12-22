import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml } from '../../test/mounted/app-styles';

// The badge's count and the approvals queue in a browser, over the real SWR cache: a server event shows long
// before the 15-second clock would have, and an idle connected tab reads each of them far less often than one
// whose connection is down (the old cadence). DEFT_SPEED_RECORD_DIR set: the browser is recorded.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';
const RECORD = process.env.DEFT_SPEED_RECORD_DIR;
const COUNT = '/api/attention';
const QUEUE = '/api/agent/actions/pending';

const ENTRY = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useInboxCount } from './src/hooks/use-inbox-count';
import { usePendingApprovals } from './src/hooks/use-pending-approvals';
import { useRoomApprovalsInvalidation } from './src/hooks/use-room-pending-approvals-refresh';
import { setActiveSessionCacheScope } from './src/lib/session-cache';
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
function Badge({ name }) {
  const { count } = useInboxCount();
  const { count: approvals } = usePendingApprovals();
  return <p data-badge>{name}: {count} unseen, {approvals} to approve</p>;
}
function App() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (window.__still) return;
    const started = Date.now();
    const tick = setInterval(() => setSeconds((Date.now() - started) / 1000), 100);
    return () => clearInterval(tick);
  }, []);
  useRoomApprovalsInvalidation('u-mounted');
  return (
    <main style={{ font: '28px sans-serif', padding: 32 }}>
      <p>Open for {seconds.toFixed(1)} s</p>
      <Badge name="Bell" />
      <Badge name="Side menu" />
    </main>
  );
}
createRoot(document.getElementById('root')).render(<App />);`;

let js = '';
let browser: any;
before(async () => {
  js = (await build({
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' }, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    stdin: { resolveDir: web, loader: 'tsx', contents: ENTRY },
    alias: {
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@': path.join(web, 'src'),
    },
  })).outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

/** The page over a stand-in API: `server` is what it answers with, `reads` how often each path was asked. */
async function open(t: any, options: { record?: boolean; fakeClock?: boolean } = {}) {
  const size = { width: 900, height: 360 };
  const context = await browser.newContext({ viewport: size, ...(options.record && RECORD ? { recordVideo: { dir: RECORD, size } } : {}) });
  // Closing the context writes the recording.
  t.after(() => context.close());
  if (options.fakeClock) {
    // The visible clock is for the recording; here it would only redraw thousands of times.
    await context.addInitScript(() => { (window as any).__still = true; });
    await context.clock.install();
  }
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (e: Error) => errors.push(e.message));
  const server = { unseen: 0, actions: [] as Array<{ id: string; action: string; params: object; status: string }> };
  const reads = { [COUNT]: 0, [QUEUE]: 0 } as Record<string, number>;
  await tab.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: js });
    if (!url.pathname.startsWith('/api/')) {
      return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css: '' }).replace('</body>', '<script src="/bundle.js"></script></body>') });
    }
    const json = (body: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname in reads) reads[url.pathname] += 1;
    if (url.pathname === COUNT) {
      return json({ items: [], counts: { needs_you: { count: server.unseen, unseen: server.unseen }, updates: { count: 0, unseen: 0 } } });
    }
    if (url.pathname === QUEUE) return json({ actions: server.actions });
    return json([]);
  });
  await tab.goto(`${ORIGIN}/home`);
  await tab.getByText('Bell: 0 unseen, 0 to approve').waitFor();
  return { tab, server, reads, errors };
}

const waiting = (id: string) => ({ id, action: 'create_task', params: {}, status: 'pending' });

test('a server event and a reconnect show on the badge long before the clock would have', async (t) => {
  const { tab, server, errors } = await open(t, { record: true });
  await tab.waitForTimeout(1500);

  server.unseen = 1;
  server.actions = [waiting('a1')];
  let started = Date.now();
  await tab.evaluate(() => (window as any).__deftDeliver('attention:new', { source_type: 'agent_action', source_id: 'a1' }));
  await tab.getByText('Bell: 1 unseen, 1 to approve').waitFor({ timeout: 5000 });
  await tab.getByText('Side menu: 1 unseen, 1 to approve').waitFor({ timeout: 5000 });
  assert.ok(Date.now() - started < 5000);
  await tab.waitForTimeout(1500);

  // Sent while the connection was down: no event arrives for these, only the server's room-join signal.
  await tab.evaluate(() => (window as any).__deftDeliver('disconnect'));
  server.unseen = 2;
  server.actions = [waiting('a1'), waiting('a2')];
  started = Date.now();
  await tab.evaluate(() => {
    (window as any).__deftDeliver('connect');
    (window as any).__deftDeliver('presence:init', {});
  });
  // The reads after a rejoin wait up to 3.4 seconds (use-inbox-count.ts).
  await tab.getByText('Bell: 2 unseen, 2 to approve').waitFor({ timeout: 7000 });
  assert.ok(Date.now() - started < 7000);
  await tab.waitForTimeout(1500);
  assert.deepEqual(errors, []);
});

test('an idle connected tab reads each key at least 80% less often than one whose connection is down', async (t) => {
  const { tab, reads, errors } = await open(t, { fakeClock: true });
  // One simulated step at a time, with a real pause for the read it starts to be answered.
  const idle = async (minutes: number) => {
    for (let step = 0; step < minutes * 12; step += 1) {
      await tab.clock.runFor(5000);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const during = async (minutes: number) => {
    const before = { ...reads };
    await idle(minutes);
    return { [COUNT]: reads[COUNT]! - before[COUNT]!, [QUEUE]: reads[QUEUE]! - before[QUEUE]! } as Record<string, number>;
  };
  // Let the reads made on opening pass.
  await idle(2);
  const connected = await during(15);
  await tab.evaluate(() => (window as any).__deftDeliver('disconnect'));
  await idle(2);
  const down = await during(15);
  for (const key of [COUNT, QUEUE]) {
    t.diagnostic(`${key}: ${down[key]} reads in 15 idle minutes with the connection down, ${connected[key]} connected`);
    assert.ok(connected[key]! > 0, 'the fallback still reads');
    assert.ok(down[key]! >= 45, 'with the connection down it reads about every 15 seconds');
    assert.ok(connected[key]! <= down[key]! * 0.2, `${key}: ${connected[key]} against ${down[key]}`);
  }
  assert.deepEqual(errors, []);
});
