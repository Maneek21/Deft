import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Hostile checks on the channel header's member count (desktop pill titled
// "View members" and the phone "More" menu's Members item). The production
// SpaceChat is bundled, every member read is held until the test answers it
// (in any order, with any status), and every value the header ever shows is
// recorded together with the channel name shown at that moment. A count that
// belongs to another space, a 0 while loading, or a stale answer is caught
// even if it is on screen for one frame.
const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

export async function bundle() {
  const result = await build({
    stdin: { contents: `import React, {useState, useEffect} from 'react';
      import {createRoot} from 'react-dom/client';
      import {SpaceChat} from './src/components/space-chat';
      import {ChatContext} from '@/lib/chat-context';
      const spaces = [
        {id: 's1', name: 'harbor', type: 'public', description: null, topic: null},
        {id: 's2', name: 'orchard', type: 'public', description: null, topic: null},
        {id: 's3', name: 'meadow', type: 'public', description: null, topic: null},
      ];
      const people = (n) => Array.from({length: n}, (_, i) => ({id: 'p' + i, name: 'Walker ' + i, kind: 'human'}));
      window.memberReads = [];
      window.__deftApiOverride = (method, bare) => {
        // The shared test api serves only s1's messages and pins; the others get empty lists.
        if (method === 'GET' && /^\\/api\\/messages\\/s[23]$/.test(bare)) return {body: {messages: []}};
        if (method === 'GET' && /^\\/api\\/spaces\\/s[23]\\/pins$/.test(bare)) return {body: []};
        const match = method === 'GET' && bare.match(/^\\/api\\/spaces\\/(s\\d)\\/members$/);
        if (!match) return undefined;
        return new Promise((resolve) => window.memberReads.push({space: match[1], settled: false,
          answer: (spec) => {
            if (spec.fail) return resolve('network-error');
            if (typeof spec.n === 'number') return resolve({body: people(spec.n)});
            return resolve({status: spec.status ?? 200, body: spec.body});
          }}));
      };
      // Answers the nth member read made for a space (-1: the latest one not yet answered).
      window.answer = (space, nth, spec) => {
        const reads = window.memberReads.filter((read) => read.space === space);
        const read = nth === -1 ? reads.filter((r) => !r.settled).at(-1) : reads[nth];
        if (!read || read.settled) throw new Error('no open member read ' + space + '#' + nth);
        read.settled = true;
        read.answer(spec);
      };
      function Harness() {
        const [spaceId, setSpaceId] = useState('s1');
        useEffect(() => { window.showSpace = setSpaceId; }, []);
        const space = spaces.find((s) => s.id === spaceId);
        const value = {spaces, activeSpaceId: spaceId, setActiveSpaceId: setSpaceId, syncActiveSpaceIdFromUrl: setSpaceId,
          presence: new Map(), threadMessage: null, setThreadMessage: () => {}, unreadCounts: new Map(), mentionCounts: new Map(),
          markSpaceRead: () => {}, refreshSpaces: () => {}, orgMembers: [], openDmWith: async () => false,
          startHuddle: async () => {}, joinHuddleBySpace: async () => {}, huddleSpaceId: null, huddleBusy: false,
          huddleError: null, clearHuddleError: () => {}, activeHuddles: new Map()};
        return <ChatContext.Provider value={value}>
          <SpaceChat spaceId={spaceId} spaceName={space.name} spaceType={space.type} />
        </ChatContext.Provider>;
      }
      localStorage.setItem('deft-access-token', 'mounted-test-token');
      createRoot(document.getElementById('root')).render(<Harness />);`, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  return result.outputFiles.find((file) => file.path.endsWith('.js'))?.text ?? result.outputFiles[0].text;
}

// TESTS: the compile-only harness excludes everything below this marker.
let browserPromise;
let jsPromise;
const getBrowser = () => (browserPromise ??= chromium.launch({ headless: true,
  ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) }));
const getJs = () => (jsPromise ??= bundle());
after(async () => { if (browserPromise) await (await browserPromise).close(); });

const SETTLE = 300;

async function open(width = 1280) {
  const [browser, js] = await Promise.all([getBrowser(), getJs()]);
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => route.request().url().startsWith('http://127.0.0.1/')
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>' })
    : route.abort());
  await page.goto('http://127.0.0.1/chat?space=s1');
  // Record the channel name with the pill's text and the phone menu's Members item, on every DOM change.
  await page.evaluate(() => {
    window.shown = [];
    const record = () => {
      const heading = document.querySelector('[data-chat-header] h2');
      const pill = document.querySelector('button[title="View members"]');
      const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => /^\s*Members/.test(el.textContent));
      const entry = { name: heading ? heading.textContent.trim() : null,
        pill: pill ? pill.textContent.trim() : null, menu: item ? item.textContent.trim() : null };
      const last = window.shown.at(-1);
      if (!last || last.name !== entry.name || last.pill !== entry.pill || last.menu !== entry.menu) window.shown.push(entry);
    };
    new MutationObserver(record).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  await page.addScriptTag({ content: js });
  await page.locator('button[title="View members"]').waitFor({ state: 'attached' });
  const h = {
    page, errors,
    reads: (space) => page.evaluate((s) => window.memberReads.filter((r) => r.space === s).length, space),
    waitReads: (space, count = 1) => page.waitForFunction(([s, c]) => window.memberReads.filter((r) => r.space === s).length >= c, [space, count]),
    answer: (space, nth, spec) => page.evaluate(([s, n, sp]) => window.answer(s, n, sp), [space, nth, spec]),
    show: (space) => page.evaluate((s) => window.showSpace(s), space),
    name: () => page.evaluate(() => document.querySelector('[data-chat-header] h2')?.textContent.trim()),
    pill: () => page.evaluate(() => document.querySelector('button[title="View members"]')?.textContent.trim()),
    waitPill: (text) => page.waitForFunction((t) => document.querySelector('button[title="View members"]')?.textContent.trim() === t, text),
    waitName: (name) => page.waitForFunction((n) => document.querySelector('[data-chat-header] h2')?.textContent.trim() === n, name),
    menu: () => page.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].find((el) => /^\s*Members/.test(el.textContent))?.textContent.trim() ?? null),
    waitMenu: (text) => page.waitForFunction((t) => [...document.querySelectorAll('[role="menuitem"]')].find((el) => /^\s*Members/.test(el.textContent))?.textContent.trim() === t, text),
    shown: () => page.evaluate(() => window.shown),
    settle: () => page.waitForTimeout(SETTLE),
  };
  return h;
}

// Every recorded pill value (and phone menu label) must be blank/"Members" or one of the shown space's allowed counts.
async function assertOnlyOwnCounts(h, allowed) {
  const shown = await h.shown();
  const bad = [];
  for (const entry of shown) {
    if (!entry.name || !(entry.name in allowed)) continue;
    const counts = allowed[entry.name];
    if (entry.pill !== null && entry.pill !== '' && !counts.includes(entry.pill)) bad.push(entry);
    if (entry.menu !== null && entry.menu !== 'Members' && !counts.map((c) => `Members (${c})`).includes(entry.menu)) bad.push(entry);
  }
  assert.deepEqual(bad, [], `a count not allowed for the shown space appeared; full record: ${JSON.stringify(shown)}`);
}

async function load(h, space, n) {
  await h.waitReads(space);
  await h.answer(space, -1, { n });
  await h.waitPill(String(n));
}

test('1. A asked, switch to B, A answers late, then B answers: A\'s count never shows for B', async () => {
  const h = await open();
  try {
    await h.waitReads('s1');
    await h.show('s2');
    await h.waitName('orchard');
    await h.waitReads('s2');
    await h.answer('s1', 0, { n: 5 });
    await h.settle();
    assert.equal(await h.pill(), '', 'orchard shows no number while its read is held, even after harbor answers late');
    await h.answer('s2', -1, { n: 2 });
    await h.waitPill('2');
    await h.settle();
    assert.equal(await h.pill(), '2');
    await assertOnlyOwnCounts(h, { harbor: [], orchard: ['2'] });
    assert.deepEqual(h.errors, []);
  } finally { await h.page.close(); }
});

test('2. B answers first, then A answers late: B keeps its own count', async () => {
  const h = await open();
  try {
    await h.waitReads('s1');
    await h.show('s2');
    await h.waitReads('s2');
    await h.answer('s2', -1, { n: 2 });
    await h.waitPill('2');
    await h.answer('s1', 0, { n: 5 });
    await h.settle();
    assert.equal(await h.pill(), '2', 'a late harbor answer must not replace orchard\'s count');
    await assertOnlyOwnCounts(h, { harbor: [], orchard: ['2'] });
    assert.deepEqual(h.errors, []);
  } finally { await h.page.close(); }
});

test('3. rapid A -> B -> A, newest A answer first, then the stale A and B answers: final count is the newest', async () => {
  const h = await open();
  try {
    await h.waitReads('s1');
    await h.show('s2');
    await h.waitReads('s2');
    await h.show('s1');
    await h.waitName('harbor');
    await h.settle();
    const s1Reads = await h.reads('s1');
    assert.ok(s1Reads >= 1);
    await h.settle();
    assert.equal(await h.pill(), '', 'back on harbor with nothing answered: no number');
    if (s1Reads >= 2) {
      await h.answer('s1', s1Reads - 1, { n: 8 });
      await h.waitPill('8');
      await h.answer('s2', 0, { n: 9 });
      await h.answer('s1', 0, { n: 7 });
      await h.settle();
      assert.equal(await h.pill(), '8', 'the stale first harbor answer (7) must not overwrite the newer one (8)');
      await assertOnlyOwnCounts(h, { harbor: ['8'], orchard: [] });
    } else {
      // Only one harbor read was ever made; it is harbor's own answer.
      await h.answer('s2', 0, { n: 9 });
      await h.settle();
      assert.equal(await h.pill(), '', 'orchard\'s late answer must not show on harbor');
      await h.answer('s1', 0, { n: 8 });
      await h.waitPill('8');
      await assertOnlyOwnCounts(h, { harbor: ['8'], orchard: [] });
    }
    assert.deepEqual(h.errors, []);
  } finally { await h.page.close(); }
});

test('4. rapid A -> B -> A, B answers late while on A, then A\'s answers in order', async () => {
  const h = await open();
  try {
    await h.waitReads('s1');
    await h.show('s2');
    await h.waitReads('s2');
    await h.show('s1');
    await h.waitName('harbor');
    await h.answer('s2', 0, { n: 9 });
    await h.settle();
    assert.equal(await h.pill(), '', 'orchard\'s late answer (9) must not show on harbor');
    const s1Reads = await h.reads('s1');
    await h.answer('s1', 0, { n: 7 });
    if (s1Reads >= 2) {
      await h.settle();
      await h.answer('s1', s1Reads - 1, { n: 8 });
      await h.waitPill('8');
      await h.settle();
      assert.equal(await h.pill(), '8');
      await assertOnlyOwnCounts(h, { harbor: ['7', '8'], orchard: [] });
    } else {
      await h.waitPill('7');
      await assertOnlyOwnCounts(h, { harbor: ['7'], orchard: [] });
    }
    assert.deepEqual(h.errors, []);
  } finally { await h.page.close(); }
});

test('5. back to an already-loaded space: only blank or its own count; the left space\'s late answer never shows', async () => {
  const h = await open();
  try {
    await load(h, 's1', 3);
    await h.show('s2');
    await h.waitName('orchard');
    await h.waitReads('s2');
    await h.settle();
    assert.equal(await h.pill(), '', 'orchard while loading: no number (not harbor\'s 3, not 0)');
    await h.show('s1');
    await h.waitName('harbor');
    await h.settle();
    assert.ok(['', '3'].includes(await h.pill()), `harbor again shows blank or 3, got ${await h.pill()}`);
    await h.answer('s2', 0, { n: 9 });
    await h.settle();
    assert.ok(['', '3'].includes(await h.pill()), `orchard\'s late 9 must not show on harbor, got ${await h.pill()}`);
    if (await h.reads('s1') >= 2) {
      await h.answer('s1', -1, { n: 4 });
      await h.waitPill('4');
    }
    await assertOnlyOwnCounts(h, { harbor: ['3', '4'], orchard: [] });
    assert.deepEqual(h.errors, []);
  } finally { await h.page.close(); }
});

test('6. A -> B -> C with all reads held, A and B answer while on C: C shows nothing until its own answer', async () => {
  const h = await open();
  try {
    await h.waitReads('s1');
    await h.show('s2');
    await h.waitReads('s2');
    await h.show('s3');
    await h.waitName('meadow');
    await h.waitReads('s3');
    await h.answer('s1', 0, { n: 5 });
    await h.answer('s2', 0, { n: 2 });
    await h.settle();
    assert.equal(await h.pill(), '', 'meadow shows no number from harbor or orchard');
    await h.answer('s3', -1, { n: 6 });
    await h.waitPill('6');
    await assertOnlyOwnCounts(h, { harbor: [], orchard: [], meadow: ['6'] });
    assert.deepEqual(h.errors, []);
  } finally { await h.page.close(); }
});

test('7. a non-ok (500) member read for the new space: no number, not the old count, not 0', async () => {
  const h = await open();
  try {
    await load(h, 's1', 3);
    await h.show('s2');
    await h.waitName('orchard');
    await h.waitReads('s2');
    await h.answer('s2', -1, { status: 500, body: { error: 'server fell over', code: 'INTERNAL' } });
    await h.settle();
    assert.equal(await h.pill(), '', 'a failed read leaves no number');
    await assertOnlyOwnCounts(h, { harbor: ['3'], orchard: [] });
  } finally { await h.page.close(); }
});

test('8. a 403 member read for the new space: no number', async () => {
  const h = await open();
  try {
    await load(h, 's1', 3);
    await h.show('s2');
    await h.waitReads('s2');
    await h.answer('s2', -1, { status: 403, body: { error: 'not a member', code: 'FORBIDDEN' } });
    await h.settle();
    assert.equal(await h.pill(), '', 'a forbidden read leaves no number');
    await assertOnlyOwnCounts(h, { harbor: ['3'], orchard: [] });
  } finally { await h.page.close(); }
});

test('9. a failing (network error) member read for the new space: no number, and no uncaught error', async () => {
  const h = await open();
  try {
    await load(h, 's1', 3);
    await h.show('s2');
    await h.waitReads('s2');
    await h.answer('s2', -1, { fail: true });
    await h.settle();
    assert.equal(await h.pill(), '', 'a failed fetch leaves no number');
    await assertOnlyOwnCounts(h, { harbor: ['3'], orchard: [] });
    assert.deepEqual(h.errors, [], 'a failed member read must not throw into the page');
  } finally { await h.page.close(); }
});

test('10. an empty member list is a real count: the pill shows 0', async () => {
  const h = await open();
  try {
    await load(h, 's1', 3);
    await h.show('s2');
    await h.waitReads('s2');
    await h.settle();
    assert.equal(await h.pill(), '');
    await h.answer('s2', -1, { n: 0 });
    await h.waitPill('0');
    await assertOnlyOwnCounts(h, { harbor: ['3'], orchard: ['0'] });
    assert.deepEqual(h.errors, []);
  } finally { await h.page.close(); }
});

test('11. an ok answer whose body is not a list: no stale count, no "undefined" or "NaN"', async () => {
  const h = await open();
  try {
    await load(h, 's1', 3);
    await h.show('s2');
    await h.waitReads('s2');
    await h.answer('s2', -1, { status: 200, body: { members: 'garbled' } });
    await h.settle();
    const text = await h.pill();
    assert.ok(['', '0'].includes(text), `a non-list body shows blank (or 0), got ${JSON.stringify(text)}`);
    await assertOnlyOwnCounts(h, { harbor: ['3'], orchard: ['0'] });
  } finally { await h.page.close(); }
});

test('12. phone (390 px) More menu: "Members" while loading, "Members (N)" after, never another space\'s count', async () => {
  const h = await open(390);
  try {
    const more = h.page.locator('button[aria-label="More channel actions"]');
    await h.waitReads('s1');
    await more.click();
    await h.page.waitForSelector('[role="menuitem"]');
    assert.equal(await h.menu(), 'Members', 'loading: the item reads "Members" with no count');
    await h.answer('s1', -1, { n: 3 });
    await h.waitMenu('Members (3)');
    await h.page.keyboard.press('Escape');
    await h.page.waitForFunction(() => !document.querySelector('[role="menuitem"]'));

    await h.show('s2');
    await h.waitName('orchard');
    await h.waitReads('s2');
    await more.click();
    await h.page.waitForSelector('[role="menuitem"]');
    await h.settle();
    assert.equal(await h.menu(), 'Members', 'orchard loading: "Members", not harbor\'s "Members (3)" and not "(0)"');
    await h.answer('s2', -1, { n: 0 });
    await h.waitMenu('Members (0)');
    await h.page.keyboard.press('Escape');
    await h.page.waitForFunction(() => !document.querySelector('[role="menuitem"]'));
    await assertOnlyOwnCounts(h, { harbor: ['3'], orchard: ['0'] });
    assert.deepEqual(h.errors, []);
  } finally { await h.page.close(); }
});

test('13. phone (390 px) with the menu left open across a switch and a late answer for the space left', async () => {
  const h = await open(390);
  try {
    const more = h.page.locator('button[aria-label="More channel actions"]');
    await h.waitReads('s1');
    await h.show('s2');
    await h.waitName('orchard');
    await h.waitReads('s2');
    await more.click();
    await h.page.waitForSelector('[role="menuitem"]');
    await h.answer('s1', 0, { n: 5 });
    await h.settle();
    assert.equal(await h.menu(), 'Members', 'harbor\'s late 5 must not show in orchard\'s menu');
    // Switch again while the menu is still open (if it stays open).
    await h.show('s3');
    await h.waitName('meadow');
    await h.waitReads('s3');
    await h.answer('s2', 0, { n: 2 });
    await h.settle();
    const label = await h.menu();
    assert.ok(label === null || label === 'Members', `meadow's menu shows no count from orchard, got ${label}`);
    await h.answer('s3', -1, { n: 4 });
    await h.waitPill('4');
    if (await h.menu() === null) {
      await more.click();
      await h.page.waitForSelector('[role="menuitem"]');
    }
    await h.waitMenu('Members (4)');
    await assertOnlyOwnCounts(h, { harbor: [], orchard: [], meadow: ['4'] });
    assert.deepEqual(h.errors, []);
  } finally { await h.page.close(); }
});

test('14. phone (390 px) failing member read: the menu reads "Members" with no count', async () => {
  const h = await open(390);
  try {
    const more = h.page.locator('button[aria-label="More channel actions"]');
    await load(h, 's1', 3);
    await h.show('s2');
    await h.waitName('orchard');
    await h.waitReads('s2');
    await h.answer('s2', -1, { status: 500, body: { error: 'nope', code: 'INTERNAL' } });
    await h.settle();
    await more.click();
    await h.page.waitForSelector('[role="menuitem"]');
    await h.settle();
    assert.equal(await h.menu(), 'Members');
    await assertOnlyOwnCounts(h, { harbor: ['3'], orchard: [] });
  } finally { await h.page.close(); }
});

test('15. ping-pong A <-> B five times with every read held, answers released newest-last in reverse: only own counts', async () => {
  const h = await open();
  try {
    await h.waitReads('s1');
    for (let i = 0; i < 5; i++) {
      await h.show('s2');
      await h.show('s1');
    }
    await h.show('s2');
    await h.waitName('orchard');
    await h.settle();
    // Answer every open read, oldest last, harbor with 11, orchard reads with 20+index, except the newest orchard read.
    const all = await h.page.evaluate(() => window.memberReads.map((r, i) => ({ space: r.space, i })));
    const orchardIdx = all.filter((r) => r.space === 's2').map((_, k) => k);
    const newestOrchard = orchardIdx.at(-1);
    for (let k = all.length - 1; k >= 0; k--) {
      const r = all[k];
      const nth = all.slice(0, k).filter((x) => x.space === r.space).length;
      if (r.space === 's2' && nth === newestOrchard) continue;
      await h.answer(r.space, nth, r.space === 's1' ? { n: 11 } : { n: 20 + nth });
    }
    await h.settle();
    const before = await h.pill();
    // Older orchard answers are orchard's own counts but stale; record what showed.
    const oldOrchard = orchardIdx.slice(0, -1).map((k) => String(20 + k));
    assert.ok(before === '' || oldOrchard.includes(before), `orchard shows blank or an orchard count, got ${before}`);
    if (newestOrchard !== undefined) {
      await h.answer('s2', newestOrchard, { n: 30 });
      await h.waitPill('30');
    }
    await h.settle();
    assert.equal(await h.pill(), '30', 'the newest orchard answer wins');
    await assertOnlyOwnCounts(h, { harbor: ['11'], orchard: [...oldOrchard, '30'] });
    assert.deepEqual(h.errors, []);
  } finally { await h.page.close(); }
});
