import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Blind hostile tests for the channel header's member count (the "View members" pill).
// The real chat page with SpaceChat, bundled with the mounted chat boundaries of test/mounted (a fake api client
// answering what window.__deftApiOverride chooses, which may hold an answer; an in-memory socket the test delivers
// events on). The harness here is the chat page harness with two channels, #launch (s1) and #design (s2), so the
// tests can switch channels while a member read is held. Nothing in test/mounted is changed.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const MOUNTED = path.join(web, 'test/mounted');

// The defty chat harness (test/mounted/defty-chat-harness.tsx + scoped-chat-harness.tsx) with a second channel.
const TWO_CHANNEL_HARNESS = [
  "import { createElement, useMemo, useState } from 'react';",
  "import { createRoot } from 'react-dom/client';",
  "import ChatPage from '@/app/(app)/chat/page';",
  "import { ChatContext } from '@/lib/chat-context';",
  "import { setActiveSessionCacheScope } from '@/lib/session-cache';",
  'const SPACES = [',
  "  { id: 's1', name: 'launch', type: 'channel', description: null, topic: null, is_default: true, can_rename: true, can_remove_members: true },",
  "  { id: 's2', name: 'design', type: 'channel', description: null, topic: null, is_default: false, can_rename: true, can_remove_members: true },",
  '];',
  'function Harness() {',
  '  const [threadMessage, setThreadMessage] = useState(null);',
  "  const [activeSpaceId, setActiveSpaceId] = useState('s1');",
  '  const value = useMemo(() => ({',
  '    spaces: SPACES, activeSpaceId, setActiveSpaceId, syncActiveSpaceIdFromUrl: setActiveSpaceId,',
  '    presence: new Map(), threadMessage, setThreadMessage, unreadCounts: new Map(), mentionCounts: new Map(),',
  '    markSpaceRead: () => {}, refreshSpaces: () => {}, orgMembers: [], openDmWith: async () => false,',
  '    startHuddle: async () => {}, joinHuddleBySpace: async () => {}, huddleSpaceId: null, huddleBusy: false,',
  '    huddleError: null, clearHuddleError: () => {}, activeHuddles: new Map(),',
  '  }), [activeSpaceId, threadMessage]);',
  '  return createElement(ChatContext.Provider, { value }, createElement(ChatPage));',
  '}',
  "setActiveSessionCacheScope('mounted-session');",
  "localStorage.setItem('deft-access-token', 'mounted-test-token');",
  "createRoot(document.getElementById('root')).render(createElement(Harness));",
].join('\n');

let bundled: Promise<string> | null = null;
function bundleChat(): Promise<string> {
  bundled ??= build({
    stdin: { contents: TWO_CHANNEL_HARNESS, resolveDir: web, loader: 'ts', sourcefile: 'two-channel-harness.ts' },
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
  }).then((result: any) => (result.outputFiles.find((file: any) => file.path.endsWith('.js')) ?? result.outputFiles[0]).text as string);
  return bundled!;
}

// No Tailwind here: the header's desktop pills sit in a "hidden md:flex" row, so that row is shown explicitly, and
// the members panel's z-[9999] overlay is kept on top.
const CHAT_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html, body, #root { height: 100%; margin: 0; }
.fixed { position: fixed; } .inset-0 { top: 0; right: 0; bottom: 0; left: 0; } .z-50 { z-index: 50; }
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.flex-shrink-0 { flex-shrink: 0; } .h-full { height: 100%; } .min-w-0 { min-width: 0; }
.overflow-y-auto { overflow-y: auto; } .hidden { display: none; } .relative { position: relative; }
[data-desktop-actions] { display: flex !important; }
[class~="z-[9999]"] { z-index: 9999; }
</style></head><body><div id="root"></div></body></html>`;

// The server. Members of #launch (s1) and #design (s2) live in window.__inSpace and change with the panel's add and
// remove as the API would. Each member read answers the server's list at the moment it arrives; a test can hold the
// next N reads of a space (window.__holdReads), shape the next read (window.__readShape), and make the next add or
// removal fail (window.__addFails, window.__removeFails).
const SERVER_API = `(() => {
  const person = (id, name) => ({ id, name, email: id + '@example.test', avatar_url: null, kind: 'human', role: 'member' });
  const everyone = [
    person('u-priya', 'Priya Shah'), person('u-rahul', 'Rahul Mehta'), person('u-sam', 'Sam Okafor'),
    person('u-lee', 'Lee Moreau'), person('u-ana', 'Ana Ruiz'), person('u-ben', 'Ben Cole'),
  ];
  window.__inSpace = { s1: ['u-priya', 'u-rahul'], s2: ['u-priya', 'u-rahul', 'u-sam', 'u-lee', 'u-ana'] };
  window.__holdReads = { s1: 0, s2: 0 };
  window.__held = [];
  window.__readShape = {};
  window.__addFails = null;
  window.__removeFails = null;
  window.__pins = { s1: [], s2: [] };
  window.__deftApiOverride = (method, path) => {
    const parts = path.split('/');
    const isSpace = parts[1] === 'api' && parts[2] === 'spaces' && (parts[3] === 's1' || parts[3] === 's2');
    const space = isSpace ? parts[3] : null;
    if (method === 'GET' && isSpace && parts[4] === 'members' && parts.length === 5) {
      const body = everyone.filter((p) => window.__inSpace[space].includes(p.id));
      const shape = window.__readShape[space];
      if (shape) {
        delete window.__readShape[space];
        if (shape === 'network') return 'network-error';
        if (shape === 'server-error') return { status: 500, body: { error: 'Internal error', code: 'INTERNAL' } };
        if (shape === 'object') return { body: { members: body } };
        if (shape === 'null') return { body: null };
      }
      if (window.__holdReads[space] > 0) {
        window.__holdReads[space] -= 1;
        return new Promise((resolve) => { window.__held.push({ space, release: () => resolve({ body }) }); });
      }
      return { body };
    }
    if (method === 'GET' && isSpace && parts[4] === 'pins' && parts.length === 5) return { body: window.__pins[space] };
    if (method === 'GET' && path === '/api/messages/s2') return { body: { messages: [] } };
    if (method === 'GET' && path === '/api/members') return { body: everyone };
    if (method === 'GET' && path === '/api/agent-employees') return { body: [] };
    if (method === 'POST' && isSpace && parts[4] === 'members' && parts.length === 5) {
      const fails = window.__addFails;
      window.__addFails = null;
      if (fails === 'network') return 'network-error';
      if (fails === 'forbidden') return { status: 403, body: { error: 'Only admins can add people to #launch', code: 'FORBIDDEN' } };
      if (!window.__inSpace[space].includes('u-sam')) window.__inSpace[space].push('u-sam');
      return { status: 201, body: { success: true } };
    }
    if (method === 'DELETE' && isSpace && parts[4] === 'members' && parts.length === 6) {
      const fails = window.__removeFails;
      window.__removeFails = null;
      if (fails === 'network') return 'network-error';
      if (fails === 'server') return { status: 500, body: { error: 'Internal error', code: 'INTERNAL' } };
      window.__inSpace[space] = window.__inSpace[space].filter((id) => id !== parts[5]);
      return { body: { success: true } };
    }
    return undefined;
  };
})()`;

// Every text the header pill shows, in order (a MutationObserver on the whole page).
const WATCH_HEADER = `(() => {
  window.__headerTexts = [];
  let last;
  const look = () => {
    const el = document.querySelector('[title="View members"]');
    const text = el ? (el.textContent || '').trim() : null;
    if (text !== last) { last = text; window.__headerTexts.push(text); }
  };
  new MutationObserver(look).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
})()`;

const PILL_TEXT = "(() => { const el = document.querySelector('[title=\"View members\"]'); return el ? (el.textContent || '').trim() : null; })()";

async function openChat(browser: any, before = '') {
  const tab = await browser.newPage({ viewport: { width: 1280, height: 844 } });
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  await tab.route('**/*', (route: any) => (route.request().url().startsWith('http://127.0.0.1/')
    ? route.fulfill({ contentType: 'text/html', body: CHAT_PAGE }) : route.abort()));
  await tab.goto('http://127.0.0.1/chat?space=s1');
  await tab.evaluate(SERVER_API);
  await tab.evaluate(WATCH_HEADER);
  if (before) await tab.evaluate(before);
  await tab.addScriptTag({ content: await bundleChat() });

  const pill = () => tab.evaluate(PILL_TEXT) as Promise<string | null>;
  const shows = async (text: string, why: string) => {
    try {
      await tab.waitForFunction((want: string) => document.querySelector('[title="View members"]')?.textContent?.trim() === want, text);
    } catch {
      assert.fail(`${why}: the header shows ${JSON.stringify(await pill())}, not ${JSON.stringify(text)}`);
    }
  };
  const stays = async (text: string, why: string) => {
    await tab.waitForTimeout(400);
    assert.equal(await pill(), text, why);
  };
  const reads = (space: string) => tab.evaluate(
    `window.__deftApiCalls.filter((c) => c.method === 'GET' && c.path === '/api/spaces/${space}/members').length`,
  ) as Promise<number>;
  const pinReads = (space: string) => tab.evaluate(
    `window.__deftApiCalls.filter((c) => c.method === 'GET' && c.path === '/api/spaces/${space}/pins').length`,
  ) as Promise<number>;
  const waitHeld = (n: number) => tab.waitForFunction((want: number) => (window as any).__held.length === want, n);
  const release = (index: number) => tab.evaluate(`window.__held[${index}].release()`);
  const deliver = (payloadJs: string) => tab.evaluate(`window.__deftDeliver('space:member_joined', ${payloadJs})`);
  const goTo = async (space: string) => { await tab.evaluate(`window.__deftRouter.push('/chat?space=${space}')`); };
  const headerTexts = () => tab.evaluate('window.__headerTexts.slice()') as Promise<Array<string | null>>;
  const openPanel = async () => {
    await tab.getByTitle('View members').click();
    await tab.getByRole('heading', { name: 'Members', exact: true }).waitFor();
    await panel().getByText('Rahul Mehta', { exact: true }).waitFor();
  };
  const removeRahul = async () => {
    await tab.getByRole('button', { name: 'Remove Rahul Mehta', exact: true }).click();
    await tab.getByRole('button', { name: 'Remove', exact: true }).click();
  };
  const panel = () => tab.locator('div.fixed', { has: tab.getByRole('heading', { name: 'Members', exact: true }) }).last();
  return { tab, errors, pill, shows, stays, reads, pinReads, waitHeld, release, deliver, goTo, headerTexts, openPanel, removeRahul, panel };
}

function launch() {
  return chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
}

test('blind: a held #launch read released after switching to #design never shows on #design', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser, 'window.__holdReads.s1 = 1;');
    await c.waitHeld(1);
    await c.goTo('s2');
    await c.shows('5', 'on #design');
    await c.release(0);
    await c.stays('5', 'the held #launch answer (2) must not show on #design');
    const texts = await c.headerTexts();
    assert.ok(!texts.includes('2'), `#launch's count must never show while #design is open: ${JSON.stringify(texts)}`);
    assert.deepEqual(c.errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});

test('blind: #launch -> #design -> #launch, the first visit\'s held read never replaces the second visit\'s count', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser, 'window.__holdReads.s1 = 1;');
    await c.waitHeld(1); // answers 2 (Priya, Rahul)
    await c.tab.evaluate("window.__inSpace.s1.push('u-lee')");
    await c.goTo('s2');
    await c.shows('5', 'on #design');
    await c.goTo('s1');
    await c.shows('3', 'back on #launch, the server has 3');
    await c.release(0);
    await c.stays('3', 'the first visit\'s older answer (2) must not replace 3');
    assert.ok(!(await c.headerTexts()).includes('2'), 'the stale count 2 never shows');
    assert.deepEqual(c.errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});

test('blind: joins follow the channel on screen, before and after a switch', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser);
    await c.shows('2', 'on open');

    // A join for #design while #launch is open reads nothing for #design and leaves #launch alone.
    const designBefore = await c.reads('s2');
    await c.deliver("{ space_id: 's2', user_id: 'u-ben' }");
    await c.stays('2', 'a join elsewhere leaves the count');
    assert.equal(await c.reads('s2'), designBefore, 'no #design read for a #design join while #launch is open');

    // A #launch join whose read is held, then a switch to #design, then the read arrives.
    await c.tab.evaluate("window.__inSpace.s1.push('u-lee'); window.__holdReads.s1 = 1");
    await c.deliver("{ space_id: 's1', user_id: 'u-lee' }");
    await c.waitHeld(1);
    await c.goTo('s2');
    await c.shows('5', 'on #design');
    await c.release(0);
    await c.stays('5', 'a #launch join\'s answer must not show on #design');

    // Joins to #launch after the switch: no #launch read, no change on #design.
    const launchBefore = await c.reads('s1');
    await c.tab.evaluate("window.__inSpace.s1.push('u-ana')");
    await c.deliver("{ space_id: 's1', user_id: 'u-ana' }");
    await c.stays('5', 'a #launch join after the switch leaves #design\'s count');
    assert.equal(await c.reads('s1'), launchBefore, 'no #launch read for a #launch join after switching away');

    // A join to #design does read again.
    await c.tab.evaluate("window.__inSpace.s2.push('u-ben')");
    await c.deliver("{ space_id: 's2', user_id: 'u-ben' }");
    await c.shows('6', 'after Ben joined #design');

    // Back on #launch: the server's 4 (Priya, Rahul, Lee, Ana).
    await c.goTo('s1');
    await c.shows('4', 'back on #launch');
    const texts = await c.headerTexts();
    const firstFive = texts.indexOf('5');
    const onDesign = texts.slice(firstFive, texts.lastIndexOf('6') + 1).filter((t) => t !== '');
    assert.ok(onDesign.every((t) => t === '5' || t === '6'), `only #design counts while #design is open: ${JSON.stringify(texts)}`);
    assert.deepEqual(c.errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});

test('blind: the header read held on open, released after a join\'s read, never puts back the older count', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser, 'window.__holdReads.s1 = 1;');
    await c.waitHeld(1); // answers 2
    await c.tab.evaluate("window.__inSpace.s1.push('u-lee')");
    await c.deliver("{ space_id: 's1', user_id: 'u-lee' }");
    await c.shows('3', 'after Lee joined');
    await c.release(0);
    await c.stays('3', 'the open read\'s older answer must not replace 3');
    assert.ok(!(await c.headerTexts()).includes('2'), 'the older count 2 never shows');
    assert.deepEqual(c.errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});

test('blind: the header read held on open, released after an add in the panel, never puts back the older count', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser, 'window.__holdReads.s1 = 1;');
    await c.waitHeld(1); // answers 2
    await c.openPanel();
    await c.tab.getByRole('button', { name: 'Add members' }).click();
    await c.tab.getByRole('button', { name: 'Add Sam Okafor' }).click();
    await c.shows('3', 'after adding Sam');
    assert.equal(await c.tab.getByRole('heading', { name: 'Members', exact: true }).count(), 1, 'the panel stays open after the add');
    await c.release(0);
    await c.stays('3', 'the open read\'s older answer must not replace 3');
    assert.deepEqual(c.errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});

test('blind: two joins back to back, the first read held: the newer count stays', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser);
    await c.shows('2', 'on open');
    await c.tab.evaluate("window.__inSpace.s1.push('u-lee'); window.__holdReads.s1 = 1");
    await c.deliver("{ space_id: 's1', user_id: 'u-lee' }");
    await c.waitHeld(1); // answers 3
    await c.tab.evaluate("window.__inSpace.s1.push('u-sam')");
    await c.deliver("{ space_id: 's1', user_id: 'u-sam' }");
    await c.shows('4', 'after the second join');
    await c.release(0);
    await c.stays('4', 'the first join\'s older answer (3) must not replace 4');
    assert.deepEqual(c.errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});

test('blind: closing the panel while its reload and the header read are held, then a join, then the releases', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser);
    await c.shows('2', 'on open');
    await c.openPanel();
    await c.tab.evaluate('window.__holdReads.s1 = 2');
    await c.removeRahul();
    await c.waitHeld(2); // the header's read and the panel's reload, both answering 1 (Priya)
    await c.tab.keyboard.press('Escape');
    await c.tab.getByRole('heading', { name: 'Members', exact: true }).waitFor({ state: 'detached' });
    // Lee and Ana join while both are held: the header reads again and shows the server's 3 (Priya, Lee, Ana).
    await c.tab.evaluate("window.__inSpace.s1.push('u-lee', 'u-ana')");
    await c.deliver("{ space_id: 's1', user_id: 'u-lee' }");
    await c.shows('3', 'after Lee and Ana joined');
    await c.release(1);
    await c.release(0);
    await c.stays('3', 'the held answers from before the joins (1) must not replace 3');
    assert.deepEqual(c.errors, [], 'the chat must not throw (a closed panel\'s reload lands)');
  } finally {
    await browser.close();
  }
});

test('blind: an add refused by the server leaves the count and shows its error', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser);
    await c.shows('2', 'on open');
    await c.openPanel();
    await c.tab.getByRole('button', { name: 'Add members' }).click();
    await c.tab.evaluate("window.__addFails = 'forbidden'");
    await c.tab.getByRole('button', { name: 'Add Sam Okafor' }).click();
    await c.panel().getByText('Only admins can add people to #launch').waitFor();
    await c.stays('2', 'a refused add leaves the count');
    assert.equal(await c.tab.getByRole('button', { name: 'Add Sam Okafor' }).count(), 1, 'Sam is still offered');
    assert.deepEqual(c.errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});

test('blind: an add lost to a network error leaves the count, shows an error and throws nothing', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser);
    await c.shows('2', 'on open');
    await c.openPanel();
    await c.tab.getByRole('button', { name: 'Add members' }).click();
    await c.tab.evaluate("window.__addFails = 'network'");
    await c.tab.getByRole('button', { name: 'Add Sam Okafor' }).click();
    await c.stays('2', 'a failed add leaves the count');
    const panelText = await c.panel().innerText();
    const errorShown = /could ?n[o'’]t|connection|failed|try again|went wrong|error/i.test(panelText);
    assert.deepEqual({ errorShown, pageErrors: c.errors }, { errorShown: true, pageErrors: [] },
      `a failed add (network error) still shows its error and throws nothing; the panel reads: ${JSON.stringify(panelText)}`);
  } finally {
    await browser.close();
  }
});

test('blind: a removal refused by the server leaves the count and the member', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser);
    await c.shows('2', 'on open');
    await c.openPanel();
    await c.tab.evaluate("window.__removeFails = 'server'");
    await c.removeRahul();
    await c.stays('2', 'a refused removal leaves the count');
    assert.equal(await c.panel().getByText('Rahul Mehta', { exact: true }).count(), 1, 'Rahul is still listed');
    assert.deepEqual(c.errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});

test('blind: a removal lost to a network error leaves the count and throws nothing', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser);
    await c.shows('2', 'on open');
    await c.openPanel();
    await c.tab.evaluate("window.__removeFails = 'network'");
    await c.removeRahul();
    await c.stays('2', 'a failed removal leaves the count');
    assert.deepEqual(c.errors, [], 'a removal lost to a network error must not throw (no page errors)');
  } finally {
    await browser.close();
  }
});

test('blind: malformed member_joined payloads throw nothing and a good join still counts', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser);
    await c.shows('2', 'on open');
    for (const payload of [
      'undefined', 'null', "'s1'", '42', '{}', "{ space_id: 's1' }", "{ space_id: 's1', user_id: 5 }",
      "{ user_id: 'u-lee' }", "{ space_id: ['s1'], user_id: 'u-lee' }", "{ space_id: 's1', user_id: null }",
    ]) {
      await c.deliver(payload);
    }
    await c.stays('2', 'malformed joins leave the count');
    await c.tab.evaluate("window.__inSpace.s1.push('u-lee')");
    await c.deliver("{ space_id: 's1', user_id: 'u-lee' }");
    await c.shows('3', 'a good join after malformed ones');
    assert.deepEqual(c.errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});

test('blind: member answers that are not arrays, or fail, throw nothing and a good answer restores the count', async () => {
  const browser = await launch();
  try {
    const c = await openChat(browser);
    await c.shows('2', 'on open');
    for (const shape of ['object', 'null']) {
      const before = await c.reads('s1');
      await c.tab.evaluate(`window.__readShape.s1 = '${shape}'`);
      await c.deliver("{ space_id: 's1', user_id: 'u-priya' }");
      await c.tab.waitForFunction((n: number) => (window as any).__deftApiCalls
        .filter((call: any) => call.method === 'GET' && call.path === '/api/spaces/s1/members').length > n, before);
      await c.tab.waitForTimeout(300);
    }
    const kept = await c.pill();
    for (const shape of ['server-error', 'network']) {
      await c.tab.evaluate(`window.__readShape.s1 = '${shape}'`);
      await c.deliver("{ space_id: 's1', user_id: 'u-priya' }");
      await c.stays(kept as string, `a ${shape} read leaves the count as it was`);
    }
    await c.tab.evaluate("window.__inSpace.s1.push('u-lee')");
    await c.deliver("{ space_id: 's1', user_id: 'u-lee' }");
    await c.shows('3', 'a good answer after bad ones');
    assert.deepEqual(c.errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});

test('blind: the pin count beside it behaves as before', async () => {
  const pin = (id: string) => ({ id, message_id: 'm2', content: 'Destination message from Priya', author_name: 'Priya Shah',
    created_at: '2026-10-22T10:10:00.000Z', pinned_at: '2026-10-22T11:00:00.000Z' });
  const browser = await launch();
  try {
    const c = await openChat(browser, `window.__pins.s1 = ${JSON.stringify([pin('p1'), pin('p2')])};`);
    const pins = () => c.tab.evaluate("(() => { const el = document.querySelector('[title$=\"pinned messages\"]'); return el ? (el.textContent || '').trim() : null; })()");
    await c.shows('2', 'on open');
    await c.tab.waitForFunction(() => document.querySelector('[title="2 pinned messages"]')?.textContent?.trim() === '2');

    const pinReadsBefore = await c.pinReads('s1');
    await c.openPanel();
    await c.tab.getByRole('button', { name: 'Add members' }).click();
    await c.tab.getByRole('button', { name: 'Add Sam Okafor' }).click();
    await c.shows('3', 'after adding Sam');
    await c.tab.keyboard.press('Escape');
    await c.tab.evaluate("window.__inSpace.s1.push('u-lee')");
    await c.deliver("{ space_id: 's1', user_id: 'u-lee' }");
    await c.shows('4', 'after Lee joined');
    await c.tab.waitForTimeout(300);
    assert.equal(await pins(), '2', 'the pin count is unchanged by member changes');
    assert.equal(await c.pinReads('s1'), pinReadsBefore, 'member changes do not read the pins again');

    await c.goTo('s2');
    await c.shows('5', 'on #design');
    await c.tab.waitForTimeout(300);
    assert.equal(await pins(), null, '#design has no pins: no pin pill');
    await c.goTo('s1');
    await c.tab.waitForFunction(() => document.querySelector('[title="2 pinned messages"]')?.textContent?.trim() === '2');
    assert.deepEqual(c.errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});
