import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright') as typeof import('playwright');
const { build } = require('esbuild') as typeof import('esbuild');

const FOX_UUID = '11111111-1111-4111-8111-111111111111';
const FOX_ITEM = {
  id: 'ce-fox',
  name: 'party_fox',
  image_url: `/api/files/emoji/${FOX_UUID}.png`,
  uploaded_by: 'u-priya',
};
const VALID_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

type ReactionCall = {
  method: string;
  url: string;
  emoji: string | null;
};

type OpenOptions = {
  width?: number;
  height?: number;
  room?: number;
  phone?: boolean;
  thread?: boolean;
  initialReactions?: Array<{ emoji: string; count: number; users: string[] }>;
  threadReplyReactions?: Array<{ emoji: string; count: number; users: string[] }>;
};

let browser: Browser | undefined;
let js = '';
let css = '';

before(async () => {
  const result = await build({
    stdin: {
      contents: `import { setActiveSessionCacheScope, setActiveSessionRole } from '@/lib/session-cache';
setActiveSessionCacheScope('mounted-session');
setActiveSessionRole('member');
import './test/mounted/defty-chat-harness';
import { createRoot } from 'react-dom/client';
import { Toasts } from './src/components/toast';
if (typeof window !== 'undefined') {
  const column = document.createElement('div');
  document.body.appendChild(column);
  createRoot(column).render(<Toasts />);
}`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    logLevel: 'silent',
    loader: { '.css': 'empty' },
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
  js = result.outputFiles[0]!.text;
  css = `${await appStyles(['src/components', 'src/app/(app)/chat'])}\n#root{height:100dvh}`;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE
      ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE }
      : {}),
  });
});

after(async () => {
  await browser?.close();
});

async function open(options: OpenOptions = {}) {
  const width = options.width ?? 1440;
  const height = options.height ?? 900;
  const room = options.room ?? width;
  const phone = options.phone ?? false;
  const thread = options.thread ?? false;
  const initialReactions = options.initialReactions ?? [];
  const threadReplyReactions = options.threadReplyReactions ?? [];

  const context = await browser!.newContext({
    reducedMotion: 'reduce',
    viewport: { width, height },
    ...(phone ? { hasTouch: true, isMobile: true } : {}),
  });
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => {
    errors.push(error.message);
  });

  await page.route('**/*', (route) => {
    return route.fulfill({
      contentType: 'text/html',
      body: appHtml({ theme: 'light', css: `${css}\n#root{width:${room}px}` }),
    });
  });

  await page.goto(`http://127.0.0.1/chat?space=s1${thread ? '&thread=m1' : ''}`);
  await page.evaluate(
    ([fox, pngBase64, roomReactions, replyReactions]) => {
      const w = window as unknown as Record<string, unknown>;
      const pngBytes = Uint8Array.from(atob(pngBase64), (ch) => ch.charCodeAt(0));
      const m1 = {
        id: 'm1',
        space_id: 's1',
        content: '<p>Ready for review</p>',
        user_id: 'u-mira',
        user_name: 'Mira Rao',
        user_kind: 'human',
        user_avatar: null,
        is_deleted: false,
        is_pinned: false,
        edited_at: null,
        created_at: '2026-10-22T10:00:00.000Z',
        reactions: roomReactions,
        reply_count: 1,
        latest_reply_at: '2026-10-22T10:01:00.000Z',
        file_ids: [],
      };
      const m2 = {
        id: 'm2',
        space_id: 's1',
        content: '<p>Ship it today</p>',
        user_id: 'u-rahul',
        user_name: 'Rahul Mehta',
        user_kind: 'human',
        user_avatar: null,
        is_deleted: false,
        is_pinned: false,
        edited_at: null,
        created_at: '2026-10-22T10:02:00.000Z',
        reactions: [],
        reply_count: 0,
        latest_reply_at: null,
        file_ids: [],
      };
      const r1 = {
        id: 'r1',
        space_id: 's1',
        parent_id: 'm1',
        content: '<p>Looks solid</p>',
        user_id: 'u-rahul',
        user_name: 'Rahul Mehta',
        user_kind: 'human',
        user_avatar: null,
        is_deleted: false,
        is_pinned: false,
        edited_at: null,
        created_at: '2026-10-22T10:01:00.000Z',
        reactions: replyReactions,
        reply_count: 0,
        latest_reply_at: null,
        file_ids: [],
      };

      const reactionCalls: ReactionCall[] = [];
      const pendingResolvers: Array<(reply: unknown) => void> = [];
      w.__reactionCalls = reactionCalls;
      w.__pendingResolvers = pendingResolvers;
      w.__reactionMode = 'immediate';

      w.__deftApiOverride = (method: string, url: string) => {
        if (method === 'GET' && url === '/api/messages/s1') {
          return { body: { messages: [m1, m2] } };
        }
        if (method === 'GET' && url === '/api/messages/m1/thread') {
          return { body: { parent: m1, replies: [r1] } };
        }
        if (method === 'GET' && url === '/api/messages/m2/thread') {
          return { body: { parent: m2, replies: [] } };
        }
        if (method === 'GET' && url === '/api/spaces/s1/pins') {
          return { body: [] };
        }
        if (method === 'GET' && url === '/api/spaces/s1/knowledge') {
          return { body: { entries: [] } };
        }
        if (method === 'GET' && url === '/api/emoji') {
          return { body: [fox] };
        }
        if (method === 'GET' && url === fox.image_url) {
          return new Response(pngBytes, {
            status: 200,
            headers: { 'content-type': 'image/png', 'cache-control': 'private, no-store' },
          });
        }
        if ((method === 'POST' || method === 'DELETE') && /^\/api\/messages\/[^/]+\/reactions/.test(url)) {
          const lastPost = w.__deftLastPost as { emoji?: string } | undefined;
          const parts = url.split('/reactions/');
          const emoji = method === 'POST'
            ? (lastPost?.emoji ?? null)
            : (parts[1] ? decodeURIComponent(parts[1]) : null);
          reactionCalls.push({ method, url, emoji });
          if (w.__reactionMode === 'hold') {
            return new Promise((resolve) => {
              pendingResolvers.push(resolve);
            });
          }
          if (w.__reactionMode === 'fail-500') {
            return { status: 500, body: { error: 'Server failed' } };
          }
          return { body: { success: true } };
        }
        return undefined;
      };
    },
    [FOX_ITEM, VALID_PNG_BASE64, initialReactions, threadReplyReactions] as const,
  );

  await page.addScriptTag({ content: js });
  await page.locator('[data-message-id="m2"]').getByText('Ship it today').waitFor();
  return { page, errors, close: () => context.close() };
}

async function focusedLabel(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el) {
      return '';
    }
    return el.getAttribute('aria-label') ?? el.getAttribute('title') ?? el.textContent?.trim() ?? '';
  });
}

async function reactionCalls(page: Page): Promise<ReactionCall[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __reactionCalls: ReactionCall[] };
    return [...w.__reactionCalls];
  });
}

async function pendingCount(page: Page): Promise<number> {
  return page.evaluate(() => {
    const w = window as unknown as { __pendingResolvers: unknown[] };
    return w.__pendingResolvers.length;
  });
}

async function resolveNextReaction(page: Page, reply: unknown = { body: { success: true } }): Promise<void> {
  await page.evaluate((nextReply) => {
    const w = window as unknown as { __pendingResolvers: Array<(value: unknown) => void> };
    const resolve = w.__pendingResolvers.shift();
    if (resolve) {
      resolve(nextReply);
    }
  }, reply);
}

test('desktop 1440x900: quick-reaction buttons sit immediately after React and before Reply, preserve keyboard order and Tab stop, mark pending in flight, and show existing error sentence on failure', async () => {
  const { page, errors, close } = await open({ width: 1440, height: 900 });
  try {
    const row = page.locator('[data-message-id="m1"]');
    await row.hover();
    const toolbar = row.getByRole('toolbar', { name: 'Message actions' });
    await toolbar.waitFor();

    const labels = await toolbar.evaluate((bar: HTMLElement) => {
      const buttons = [...bar.querySelectorAll<HTMLButtonElement>(':scope > button, :scope > div > button')];
      return buttons.map((btn) => btn.getAttribute('aria-label') ?? btn.getAttribute('title') ?? btn.textContent?.trim() ?? '');
    });
    assert.deepEqual(labels, [
      'React',
      'React with 👍',
      'React with ❤️',
      'React with 🎉',
      'Reply',
      'Pin',
      'Save for later',
      'Create task',
      'More message actions',
    ]);

    for (const emoji of ['👍', '❤️', '🎉']) {
      const btn = toolbar.getByRole('button', { name: `React with ${emoji}` });
      const box = await btn.boundingBox();
      if (!box) {
        throw new Error(`missing bounding box for ${emoji}`);
      }
      assert.equal(Math.round(box.width), 32, `${emoji} width`);
      assert.equal(Math.round(box.height), 32, `${emoji} height`);
      assert.equal(await btn.getAttribute('tabindex'), '-1');
    }

    // Single Tab stop on More message actions, ArrowRight walks React -> 👍 -> ❤️ -> 🎉 -> Reply, ArrowLeft reaches Create task.
    await row.getByRole('button', { name: 'More message actions' }).focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await focusedLabel(page), 'React');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focusedLabel(page), 'React with 👍');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focusedLabel(page), 'React with ❤️');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focusedLabel(page), 'React with 🎉');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focusedLabel(page), 'Reply');
    await page.keyboard.press('End');
    assert.equal(await focusedLabel(page), 'More message actions');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await focusedLabel(page), 'Create task');

    // Clicking 👍 marks only 👍 aria-disabled while in flight, blocks duplicate clicks/Enter, and preserves ArrowLeft/ArrowRight navigation.
    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__reactionMode = 'hold';
    });
    await row.hover();
    const thumbs = toolbar.getByRole('button', { name: 'React with 👍' });
    const heart = toolbar.getByRole('button', { name: 'React with ❤️' });
    await thumbs.click();
    await page.waitForFunction(() => ((window as unknown as { __pendingResolvers: unknown[] }).__pendingResolvers.length) === 1);
    assert.equal(await thumbs.getAttribute('aria-disabled'), 'true');
    assert.equal(await thumbs.evaluate((el: HTMLButtonElement) => el.disabled), false);
    assert.equal(await heart.getAttribute('aria-disabled'), null);

    // Repeated click and keyboard Enter while pending make 0 extra HTTP requests, and arrows move cleanly past the pending shortcut.
    await thumbs.click({ force: true });
    await thumbs.focus();
    await page.keyboard.press('Enter');
    assert.equal((await reactionCalls(page)).length, 1);
    assert.equal(await focusedLabel(page), 'React with 👍');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focusedLabel(page), 'React with ❤️');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await focusedLabel(page), 'React with 👍');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await focusedLabel(page), 'React');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focusedLabel(page), 'React with 👍');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focusedLabel(page), 'React with ❤️');

    // Resolve with 500 failure -> existing error sentence appears and aria-disabled clears.
    await resolveNextReaction(page, { status: 500, body: { error: 'Server failed' } });
    await page.getByText("Couldn't add your reaction. Try again.").waitFor();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-message-id="m1"] button[aria-label="React with 👍"]');
      return btn !== null && btn.getAttribute('aria-disabled') === null;
    });

    // Retry succeeds -> error toast clears, socket echoes 👍 1, clicking 👍 again sends DELETE.
    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__reactionMode = 'immediate';
    });
    await thumbs.click();
    await page.getByText("Couldn't add your reaction. Try again.").waitFor({ state: 'detached' });
    await page.evaluate(() => {
      const deliver = (window as unknown as { __deftDeliver: (event: string, payload: unknown) => void }).__deftDeliver;
      deliver('reaction:added', { message_id: 'm1', emoji: '👍', user_id: 'u-priya' });
    });
    const chip = row.locator('button.deft-chip', { hasText: '👍' });
    await chip.waitFor();
    assert.equal(await chip.getAttribute('aria-pressed'), 'true');
    assert.equal(await thumbs.getAttribute('aria-pressed'), 'true');

    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__reactionMode = 'hold';
    });
    await thumbs.click();
    await page.waitForFunction(() => ((window as unknown as { __pendingResolvers: unknown[] }).__pendingResolvers.length) === 1);
    assert.equal(await thumbs.getAttribute('aria-disabled'), 'true');
    assert.equal(await chip.getAttribute('aria-disabled'), 'true');
    assert.equal(await chip.evaluate((el: HTMLButtonElement) => el.disabled), false);
    await resolveNextReaction(page, { status: 500, body: { error: 'Server failed' } });
    await page.getByText("Couldn't remove your reaction. Try again.").waitFor();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-message-id="m1"] button[aria-label="React with 👍"]');
      const reactionChip = document.querySelector('[data-message-id="m1"] button.deft-chip');
      return btn !== null && btn.getAttribute('aria-disabled') === null && reactionChip !== null && reactionChip.getAttribute('aria-disabled') === null;
    });

    const calls = await reactionCalls(page);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map((c) => `${c.method} ${c.emoji}`), ['POST 👍', 'POST 👍', 'DELETE 👍']);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('phone 390x844, coarse touch tablet, and narrow desktop container (<340px) never mount hover shortcuts while picker supports built-in and custom emoji', async () => {
  // 1. Phone 390x844: no hover shortcuts, phone sheet React opens picker for built-in and custom emoji.
  {
    const { page, errors, close } = await open({ width: 390, height: 844, phone: true });
    try {
      const row = page.locator('[data-message-id="m1"]');
      assert.equal(await row.locator('button[aria-label^="React with "]').count(), 0);

      await row.getByRole('button', { name: 'Open message actions' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'React', exact: true }).click();
      const picker = page.getByRole('dialog', { name: 'Emoji' });
      await picker.waitFor();
      await picker.getByRole('button', { name: 'Workspace' }).click();
      const foxBtn = picker.locator('button[title=":party_fox:"]');
      await foxBtn.waitFor();
      await foxBtn.click();
      await picker.waitFor({ state: 'detached' });

      const calls = await reactionCalls(page);
      assert.deepEqual(calls.map((c) => `${c.method} ${c.emoji}`), ['POST custom:ce-fox']);

      await page.evaluate(() => {
        const deliver = (window as unknown as { __deftDeliver: (event: string, payload: unknown) => void }).__deftDeliver;
        deliver('reaction:added', { message_id: 'm1', emoji: 'custom:ce-fox', user_id: 'u-priya' });
      });
      await row.locator('button.deft-chip img[alt=":party_fox:"]').waitFor();

      // Add a built-in emoji via the phone Add reaction button as well.
      await row.getByRole('button', { name: 'Add reaction' }).click();
      await picker.waitFor();
      await picker.getByRole('button', { name: '😀', exact: true }).click();
      await picker.waitFor({ state: 'detached' });

      const allCalls = await reactionCalls(page);
      assert.deepEqual(allCalls.map((c) => `${c.method} ${c.emoji}`), ['POST custom:ce-fox', 'POST 😀']);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  }

  // 2. Coarse pointer tablet (1024px with touch): no hover shortcuts.
  {
    const { page, errors, close } = await open({ width: 1024, height: 844, phone: true });
    try {
      const row = page.locator('[data-message-id="m1"]');
      await row.getByRole('button', { name: 'More message actions' }).focus();
      await page.keyboard.press('ArrowLeft');
      await row.getByRole('toolbar', { name: 'Message actions' }).waitFor();
      assert.equal(await row.locator('button[aria-label^="React with "]').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  }

  // 3. Narrow desktop container (<340px usable width): no hover shortcuts until container widens >=340px.
  {
    const { page, errors, close } = await open({ width: 1440, height: 900, room: 350 });
    try {
      const row = page.locator('[data-message-id="m1"]');
      await row.hover();
      const toolbar = row.getByRole('toolbar', { name: 'Message actions' });
      await toolbar.waitFor();
      assert.equal(await toolbar.locator('button[aria-label^="React with "]').count(), 0);

      await page.evaluate(() => {
        const root = document.getElementById('root');
        if (root) {
          root.style.width = '500px';
        }
      });
      await toolbar.getByRole('button', { name: 'React with 👍' }).waitFor();
      assert.equal(await toolbar.locator('button[aria-label^="React with "]').count(), 3);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  }
});

test('thread panel: reply React menu and reaction chips (built-in and custom) mark only their own button aria-disabled while in flight and recover on success or error', async () => {
  const { page, errors, close } = await open({
    width: 1440,
    height: 900,
    thread: true,
    threadReplyReactions: [
      { emoji: '👍', count: 1, users: ['u-priya'] },
      { emoji: 'custom:ce-fox', count: 1, users: ['u-priya'] },
    ],
  });
  try {
    const threadHeading = page.getByRole('heading', { name: 'Thread' });
    await threadHeading.waitFor();
    const panel = page.locator('[data-side-panel]');
    const reply = panel.locator('[data-thread-reply="r1"]');
    await reply.waitFor();

    const thumbsChip = reply.locator('button.deft-chip', { hasText: '👍' });
    const foxChip = reply.locator('button.deft-chip').filter({ has: page.locator('img[alt=":party_fox:"]') });
    await thumbsChip.waitFor();
    await foxChip.waitFor();

    // Clicking custom emoji chip marks ONLY that chip aria-disabled while in flight (not natively disabled); 👍 chip stays interactive.
    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__reactionMode = 'hold';
    });
    await foxChip.click();
    await page.waitForFunction(() => ((window as unknown as { __pendingResolvers: unknown[] }).__pendingResolvers.length) === 1);
    assert.equal(await foxChip.getAttribute('aria-disabled'), 'true');
    assert.equal(await foxChip.evaluate((el: HTMLButtonElement) => el.disabled), false);
    assert.equal(await thumbsChip.getAttribute('aria-disabled'), null);
    assert.equal(await thumbsChip.evaluate((el: HTMLButtonElement) => el.disabled), false);

    // Double click while pending does not fire a second DELETE.
    await foxChip.click({ force: true });
    assert.equal(await pendingCount(page), 1);

    // Error response displays existing thread failure sentence and clears aria-disabled.
    await resolveNextReaction(page, { status: 500, body: { error: 'Server failed' } });
    await panel.getByRole('alert').getByText("Couldn't remove your reaction. Try again.").waitFor();
    await page.waitForFunction(() => {
      const chips = [...document.querySelectorAll<HTMLButtonElement>('[data-thread-reply="r1"] button.deft-chip')];
      return chips.every((chip) => chip.getAttribute('aria-disabled') === null && !chip.disabled);
    });

    // Retry custom chip succeeds and clears error alert.
    await foxChip.click();
    await page.waitForFunction(() => ((window as unknown as { __pendingResolvers: unknown[] }).__pendingResolvers.length) === 1);
    assert.equal(await foxChip.getAttribute('aria-disabled'), 'true');
    assert.equal(await foxChip.evaluate((el: HTMLButtonElement) => el.disabled), false);
    await resolveNextReaction(page, { body: { success: true } });
    await panel.getByRole('alert').waitFor({ state: 'detached' });
    await page.waitForFunction(() => {
      const chips = [...document.querySelectorAll<HTMLButtonElement>('[data-thread-reply="r1"] button.deft-chip')];
      return chips.every((chip) => chip.getAttribute('aria-disabled') === null && !chip.disabled);
    });

    // Reply More -> React picker still works for both custom toggle and built-in add (including add error alert).
    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__reactionMode = 'immediate';
    });
    await reply.locator('[data-reply-more]').click();
    await page.getByRole('menuitem', { name: 'React' }).click();
    const picker = page.getByRole('dialog', { name: 'Emoji' });
    await picker.waitFor();
    const partyBtn = picker.locator('button[title=":party_fox:"]');
    await picker.getByRole('button', { name: 'Workspace' }).click();
    await partyBtn.waitFor();
    await partyBtn.click();
    await picker.waitFor({ state: 'detached' });

    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__reactionMode = 'fail-500';
    });
    await reply.getByRole('button', { name: 'Add reaction' }).click();
    await picker.waitFor();
    await picker.getByRole('button', { name: '😀', exact: true }).click();
    await picker.waitFor({ state: 'detached' });
    await panel.getByRole('alert').getByText("Couldn't add your reaction. Try again.").waitFor();

    const calls = await reactionCalls(page);
    assert.deepEqual(calls.map((c) => `${c.method} ${c.url} ${c.emoji}`), [
      'DELETE /api/messages/r1/reactions/custom%3Ace-fox custom:ce-fox',
      'DELETE /api/messages/r1/reactions/custom%3Ace-fox custom:ce-fox',
      'DELETE /api/messages/r1/reactions/custom%3Ace-fox custom:ce-fox',
      'POST /api/messages/r1/reactions 😀',
    ]);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('thread panel: delayed failing reaction from an old thread does not show an error banner in a newly opened thread and still clears pending state', async () => {
  const { page, errors, close } = await open({
    width: 1440,
    height: 900,
    thread: true,
    threadReplyReactions: [{ emoji: '👍', count: 1, users: ['u-priya'] }],
  });
  try {
    const panel = page.locator('[data-side-panel]');
    const reply = panel.locator('[data-thread-reply="r1"]');
    await reply.waitFor();

    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__reactionMode = 'hold';
    });
    const oldChip = reply.locator('button.deft-chip', { hasText: '👍' });
    await oldChip.click();
    await page.waitForFunction(() => ((window as unknown as { __pendingResolvers: unknown[] }).__pendingResolvers.length) === 1);
    assert.equal(await oldChip.getAttribute('aria-disabled'), 'true');
    assert.equal(await oldChip.evaluate((el: HTMLButtonElement) => el.disabled), false);

    // Switch to another message's thread while the first thread's reaction request is still in flight.
    const m2Row = page.locator('[data-message-id="m2"]');
    await m2Row.hover();
    await m2Row.getByRole('button', { name: 'Reply', exact: true }).click();
    await panel.getByText('Ship it today').waitFor();
    await reply.waitFor({ state: 'detached' });

    // Old thread's request fails after switching -> no error banner in the newly opened thread.
    await resolveNextReaction(page, { status: 500, body: { error: 'Server failed' } });
    await page.evaluate(() => new Promise<void>((done) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          done();
        });
      });
    }));
    assert.equal(await panel.getByRole('alert').count(), 0);

    // Switching back to the first thread confirms pending state was cleared in finally (aria-disabled cleared).
    const m1Row = page.locator('[data-message-id="m1"]');
    await m1Row.hover();
    await m1Row.getByRole('button', { name: 'Reply', exact: true }).click();
    await reply.waitFor();
    const returnedChip = reply.locator('button.deft-chip', { hasText: '👍' });
    assert.equal(await returnedChip.getAttribute('aria-disabled'), null);
    assert.equal(await returnedChip.evaluate((el: HTMLButtonElement) => el.disabled), false);
    assert.equal(await panel.getByRole('alert').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('room and thread reaction chips keep keyboard focus while pending and ignore duplicate Enter presses', async () => {
  const { page, errors, close } = await open({
    width: 1440,
    height: 900,
    thread: true,
    initialReactions: [{ emoji: '👍', count: 1, users: ['u-mira'] }],
    threadReplyReactions: [{ emoji: '👍', count: 1, users: ['u-mira'] }],
  });
  try {
    await page.getByRole('heading', { name: 'Thread' }).waitFor();
    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__reactionMode = 'hold';
    });

    // Room (SpaceChat) reaction chip keeps focus on Enter while POST is in flight.
    const roomChip = page.locator('[data-message-id="m1"] button.deft-chip', { hasText: '👍' });
    await roomChip.waitFor();
    await roomChip.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => ((window as unknown as { __pendingResolvers: unknown[] }).__pendingResolvers.length) === 1);
    assert.equal(await roomChip.evaluate((el: HTMLButtonElement) => document.activeElement === el), true);
    assert.equal(await roomChip.getAttribute('aria-disabled'), 'true');
    assert.equal(await roomChip.evaluate((el: HTMLButtonElement) => el.disabled), false);

    // Second Enter while in flight sends nothing and keeps focus on the chip.
    await page.keyboard.press('Enter');
    const roomPostCount = (await reactionCalls(page)).filter((c) => c.method === 'POST' && c.url === '/api/messages/m1/reactions').length;
    assert.equal(roomPostCount, 1);
    assert.equal(await pendingCount(page), 1);
    assert.equal(await roomChip.evaluate((el: HTMLButtonElement) => document.activeElement === el), true);

    // Releasing the held POST clears aria-disabled cleanly while keeping focus on the chip.
    await resolveNextReaction(page, { body: { success: true } });
    await page.waitForFunction(() => {
      const chip = document.querySelector('[data-message-id="m1"] button.deft-chip');
      return chip !== null && chip.getAttribute('aria-disabled') === null;
    });
    assert.equal(await roomChip.getAttribute('aria-disabled'), null);
    assert.equal(await roomChip.evaluate((el: HTMLButtonElement) => el.disabled), false);
    assert.equal(await roomChip.evaluate((el: HTMLButtonElement) => document.activeElement === el), true);

    // Thread (ThreadPanel) reaction chip keeps focus on Enter while POST is in flight.
    const panel = page.locator('[data-side-panel]');
    const reply = panel.locator('[data-thread-reply="r1"]');
    const threadChip = reply.locator('button.deft-chip', { hasText: '👍' });
    await threadChip.waitFor();
    await threadChip.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => ((window as unknown as { __pendingResolvers: unknown[] }).__pendingResolvers.length) === 1);
    assert.equal(await threadChip.evaluate((el: HTMLButtonElement) => document.activeElement === el), true);
    assert.equal(await threadChip.getAttribute('aria-disabled'), 'true');
    assert.equal(await threadChip.evaluate((el: HTMLButtonElement) => el.disabled), false);

    // Second Enter while in flight sends nothing and keeps focus on the chip.
    await page.keyboard.press('Enter');
    const threadPostCount = (await reactionCalls(page)).filter((c) => c.method === 'POST' && c.url === '/api/messages/r1/reactions').length;
    assert.equal(threadPostCount, 1);
    assert.equal(await pendingCount(page), 1);
    assert.equal(await threadChip.evaluate((el: HTMLButtonElement) => document.activeElement === el), true);

    // Releasing the held POST clears aria-disabled cleanly while keeping focus on the chip.
    await resolveNextReaction(page, { body: { success: true } });
    await page.waitForFunction(() => {
      const chip = document.querySelector('[data-thread-reply="r1"] button.deft-chip');
      return chip !== null && chip.getAttribute('aria-disabled') === null;
    });
    assert.equal(await threadChip.getAttribute('aria-disabled'), null);
    assert.equal(await threadChip.evaluate((el: HTMLButtonElement) => el.disabled), false);
    assert.equal(await threadChip.evaluate((el: HTMLButtonElement) => document.activeElement === el), true);

    assert.deepEqual(
      (await reactionCalls(page)).map((c) => `${c.method} ${c.url} ${c.emoji}`),
      [
        'POST /api/messages/m1/reactions 👍',
        'POST /api/messages/r1/reactions 👍',
      ],
    );
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});
