/**
 * CI only (a browser). Thread media repairs: clip parent/reply rendering,
 * live clip processing updates, thread clip recording (socket before/after
 * response, cancel, denied mic, switch while recording, deleted parent),
 * and thread image paste (synchronous preventDefault, mixed HTML+image capture,
 * text-only paste, partial batch upload errors).
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

let browser: any;
let js = '';
let css = '';

before(async () => {
  const result = await build({
    stdin: {
      contents: `
import { parseThreadClipMarker } from './src/components/thread-panel';
window.__parseThreadClipMarker = parseThreadClipMarker;
window.__clipUploads = [];
window.__clipFetchResolvers = [];
window.__streams = [];
const nativeGetUserMedia = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
if (nativeGetUserMedia) {
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    if (window.__failMic) throw new DOMException('refused', window.__failMic);
    const stream = await nativeGetUserMedia(constraints);
    window.__streams.push(stream);
    return stream;
  };
}
const nativeFetch = window.fetch.bind(window);
window.fetch = async (url, options) => {
  if (String(url).endsWith('/api/clips') && options?.body instanceof FormData) {
    const entries = Object.fromEntries(
      Array.from(options.body.entries()).map(([k, v]) => [k, v instanceof File ? { name: v.name, type: v.type, size: v.size } : String(v)]),
    );
    window.__clipUploads.push(entries);
    if (window.__holdClipPost) {
      return new Promise((resolve) => {
        window.__clipFetchResolvers.push((payload, status = 201) => {
          resolve(new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } }));
        });
      });
    }
    const next = window.__nextClipResponse ?? { id: 'clip-new', message_id: 'clip-msg-new', status: 'transcribing' };
    const status = window.__nextClipStatus ?? 201;
    return new Response(JSON.stringify(next), { status, headers: { 'content-type': 'application/json' } });
  }
  return nativeFetch(url, options);
};
import './test/mounted/defty-chat-harness';
`,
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
  js = result.outputFiles[0].text;
  css = `${await appStyles(['src/components', 'src/app/(app)/chat'])}\n#root{height:100dvh}`;
  browser = await chromium.launch({
    headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(() => browser?.close());

const SERVER_SCRIPT = `(() => {
  const at = (s) => new Date(Date.UTC(2026, 9, 22, 10, 0, s)).toISOString();
  const msg = (id, user, name, content, s, more = {}) => ({
    id, space_id: 's1', content, user_id: user, user_name: name, user_kind: 'human', user_avatar: null,
    is_deleted: false, is_pinned: false, edited_at: null, created_at: at(s), reactions: [], reply_count: 0,
    latest_reply_at: null, file_ids: [], files: [], metadata: {}, ...more,
  });
  const m1 = msg('m1', 'u-mira', 'Mira Okafor', '[[clip:clip-parent:ready]]', 0, {
    reply_count: 3,
    latest_reply_at: at(3),
    metadata: {
      clip_id: 'clip-parent',
      clip_status: 'ready',
      clip_summary: { tldr: 'Launch checklist recap', decisions: ['Ship Friday'], actions: [], blockers: [] },
      clip_duration_s: 18,
      clip_user_name: 'Mira Okafor',
      clip_has_transcript: true,
    },
  });
  const m2 = msg('m2', 'u-lee', 'Lee Moreau', '<p>Second thread root</p>', 4, { reply_count: 1, latest_reply_at: at(5) });
  window.__threadReplies = {
    m1: [
      msg('r-proc', 'u-priya', 'Priya Shah', '[[clip:clip-reply:uploading]]', 1, {
        parent_id: 'm1',
        metadata: { clip_id: 'clip-reply', clip_status: 'processing' },
      }),
      msg('r-mixed', 'u-lee', 'Lee Moreau', 'See [[clip:clip-spoof:ready]] here', 2, {
        parent_id: 'm1',
        metadata: { clip_id: 'clip-spoof', clip_status: 'ready' },
      }),
      msg('r-nometa', 'u-lee', 'Lee Moreau', '[[clip:clip-nometa:ready]]', 3, {
        parent_id: 'm1',
        metadata: {},
      }),
    ],
    m2: [
      msg('r-m2-1', 'u-lee', 'Lee Moreau', '<p>Reply in second thread</p>', 5, { parent_id: 'm2' }),
    ],
  };
  window.__parents = { m1, m2 };
  window.__uploadResponder = (name) => ({
    status: 201,
    body: { id: 'file-' + name, url: '/uploads/' + name, name, type: 'image/png', size: 128 },
  });
  window.__deftApiOverride = (method, path) => {
    if (method === 'GET' && path === '/api/messages/s1') return { body: { messages: [m1, m2] } };
    if (method === 'GET' && path === '/api/messages/m1/thread') {
      if (window.__failNextM1ThreadRead) {
        window.__failNextM1ThreadRead = false;
        return { status: 500, body: { error: 'Temporary thread read error' } };
      }
      return { body: { parent: window.__parents.m1, replies: window.__threadReplies.m1 } };
    }
    if (method === 'GET' && path === '/api/messages/m2/thread') return { body: { parent: window.__parents.m2, replies: window.__threadReplies.m2 } };
    if (method === 'POST' && path === '/api/upload') {
      const latest = (window.__deftUploads ?? []).at(-1);
      return window.__uploadResponder(latest?.name ?? 'image.png');
    }
    return undefined;
  };
})();`;

async function openThread(width = 1440, height = 900) {
  const context = await browser.newContext({
    reducedMotion: 'reduce',
    viewport: { width, height },
    permissions: ['microphone'],
  });
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto('http://127.0.0.1/chat?space=s1&thread=m1');
  await page.evaluate(SERVER_SCRIPT);
  await page.addScriptTag({ content: js });
  const thread = page.locator('div:has(> [data-room-header] h3:text-is("Thread"))');
  await thread.locator('[data-thread-reply="r-nometa"]').waitFor();
  return { page, thread, errors, close: () => context.close() };
}

test('unit: parseThreadClipMarker accepts whole server markers with safe ID and consistent metadata, and rejects mixed text or bad metadata', async () => {
  const { page, errors, close } = await openThread();
  try {
    const out = await page.evaluate(() => {
      const parse = (window as any).__parseThreadClipMarker;
      const summary = { tldr: 'Recap', decisions: ['Ship'], actions: ['Verify'], blockers: [] };
      return {
        processingMetaFirst: parse('[[clip:clip-1:uploading]]', { clip_id: 'clip-1', clip_status: 'processing' }, 'Mira'),
        readyFull: parse('[[clip:clip_2:ready]]', {
          clip_id: 'clip_2', clip_status: 'ready', clip_summary: summary, clip_duration_s: 18, clip_user_name: 'Mira Okafor', clip_has_transcript: true,
        }, 'Fallback'),
        idOnlyDefaultStatus: parse('[[clip:clip-3:ready]]', { clip_id: 'clip-3' }, 'Ana'),
        statusOnlyNoId: parse('[[clip:clip-3:ready]]', { clip_status: 'ready' }, 'Ana'),
        mixedPrefix: parse('Listen [[clip:clip-1:ready]]', { clip_id: 'clip-1', clip_status: 'ready' }, 'Mira'),
        mixedSuffix: parse('[[clip:clip-1:ready]] thanks', { clip_id: 'clip-1', clip_status: 'ready' }, 'Mira'),
        wrappedHtml: parse('<p>[[clip:clip-1:ready]]</p>', { clip_id: 'clip-1', clip_status: 'ready' }, 'Mira'),
        traversalId: parse('[[clip:../secret:ready]]', { clip_id: '../secret', clip_status: 'ready' }, 'Mira'),
        slashId: parse('[[clip:a/b:ready]]', { clip_id: 'a/b', clip_status: 'ready' }, 'Mira'),
        queryId: parse('[[clip:clip?x=1:ready]]', { clip_id: 'clip?x=1', clip_status: 'ready' }, 'Mira'),
        mismatchedMetaId: parse('[[clip:clip-1:ready]]', { clip_id: 'clip-other', clip_status: 'ready' }, 'Mira'),
        invalidMetaStatus: parse('[[clip:clip-1:ready]]', { clip_id: 'clip-1', clip_status: 'hacked' }, 'Mira'),
        invalidMarkerStatus: parse('[[clip:clip-1:bogus]]', { clip_id: 'clip-1', clip_status: 'ready' }, 'Mira'),
        missingMeta: parse('[[clip:clip-1:ready]]', undefined, 'Mira'),
        emptyMeta: parse('[[clip:clip-1:ready]]', {}, 'Mira'),
      };
    });

    assert.deepEqual(out.processingMetaFirst, {
      clipId: 'clip-1', status: 'processing', summary: undefined, duration: undefined, userName: 'Mira', hasTranscript: undefined,
    });
    assert.deepEqual(out.readyFull, {
      clipId: 'clip_2',
      status: 'ready',
      summary: { tldr: 'Recap', decisions: ['Ship'], actions: ['Verify'], blockers: [] },
      duration: 18,
      userName: 'Mira Okafor',
      hasTranscript: true,
    });
    assert.deepEqual(out.idOnlyDefaultStatus, {
      clipId: 'clip-3', status: 'ready', summary: undefined, duration: undefined, userName: 'Ana', hasTranscript: undefined,
    });
    for (const bad of ['statusOnlyNoId', 'mixedPrefix', 'mixedSuffix', 'wrappedHtml', 'traversalId', 'slashId', 'queryId', 'mismatchedMetaId', 'invalidMetaStatus', 'invalidMarkerStatus', 'missingMeta', 'emptyMeta']) {
      assert.equal(out[bad], null, `expected ${bad} to be rejected`);
    }
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('mounted: parent and reply clips render as ClipCard, update live on message:edited, keep mixed/untrusted markers as text, and do no mount uploads/audio fetches', async () => {
  const { page, thread, errors, close } = await openThread();
  try {
    // Parent clip renders with summary, duration, play, and transcript toggle.
    await thread.getByText('Launch checklist recap').waitFor();
    await thread.getByText('0:18', { exact: true }).waitFor();
    await thread.getByRole('button', { name: 'Play voice message' }).waitFor();
    await thread.getByRole('button', { name: /Transcript/ }).waitFor();

    // Processing reply renders as processing ClipCard.
    await thread.locator('[data-thread-reply="r-proc"]').getByText('Processing…').waitFor();

    // Mixed text/marker and missing-metadata markers stay ordinary text.
    await thread.locator('[data-thread-reply="r-mixed"]').getByText('See [[clip:clip-spoof:ready]] here').waitFor();
    await thread.locator('[data-thread-reply="r-nometa"]').getByText('[[clip:clip-nometa:ready]]').waitFor();

    // No spoofed clip reads, no audio downloads, and no file uploads happened on mount.
    const apiPaths: string[] = await page.evaluate(() => (window as any).__deftApiCalls.map((c: any) => `${c.method} ${c.path}`));
    assert.equal(apiPaths.some((p) => p.includes('/api/clips/clip-spoof') || p.includes('/api/clips/clip-nometa') || p.includes('/audio') || p.includes('/api/upload')), false, `unexpected mount calls: ${apiPaths.join(', ')}`);

    // Live worker edit transitions processing reply into ready ClipCard.
    await page.evaluate(() => (window as any).__deftDeliver('message:edited', {
      id: 'r-proc',
      space_id: 's1',
      content: '[[clip:clip-reply:ready]]',
      edited_at: null,
      metadata: {
        clip_id: 'clip-reply',
        clip_status: 'ready',
        clip_summary: { tldr: 'Audio reply summary', decisions: [], actions: [], blockers: [] },
        clip_duration_s: 7,
        clip_user_name: 'Priya Shah',
        clip_has_transcript: true,
      },
    }));
    await thread.locator('[data-thread-reply="r-proc"]').getByText('Audio reply summary').waitFor();
    await thread.locator('[data-thread-reply="r-proc"]').getByText('0:07', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('mounted: thread clip recording handles socket before and after response without posting a second reply', async () => {
  const { page, thread, errors, close } = await openThread();
  try {
    // Case A: socket message:new arrives BEFORE POST /api/clips resolves (no redundant reread).
    await page.evaluate(() => { (window as any).__holdClipPost = true; });
    await thread.getByTitle('Record audio clip').click();
    await thread.getByRole('button', { name: 'Send voice message' }).waitFor();
    await page.waitForFunction(() => {
      const b = document.querySelector('button[aria-label="Send voice message"]') as HTMLButtonElement | null;
      return Boolean(b && !b.disabled);
    });
    await thread.getByRole('button', { name: 'Send voice message' }).click();
    await page.waitForFunction(() => (window as any).__clipFetchResolvers.length === 1);

    const uploadA = await page.evaluate(() => (window as any).__clipUploads[0]);
    assert.equal(uploadA.space_id, 's1');
    assert.equal(uploadA.context_type, 'thread');
    assert.equal(uploadA.context_id, 'm1');
    assert.equal(uploadA.parent_id, 'm1');
    assert.ok(Number(uploadA.duration) >= 1);

    await page.evaluate(() => (window as any).__deftDeliver('message:new', {
      id: 'clip-msg-a',
      parent_id: 'm1',
      space_id: 's1',
      content: '[[clip:clip-a:uploading]]',
      user_id: 'u-priya',
      user_name: 'Priya Shah',
      user_kind: 'human',
      user_avatar: null,
      is_deleted: false,
      edited_at: null,
      created_at: '2026-10-22T10:01:00.000Z',
      reactions: [],
      file_ids: [],
      metadata: { clip_id: 'clip-a', clip_status: 'processing' },
    }));
    await thread.locator('[data-thread-reply="clip-msg-a"]').waitFor();
    const readsBeforeResolve = await page.evaluate(() =>
      (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path === '/api/messages/m1/thread').length);
    await page.evaluate(() => (window as any).__clipFetchResolvers[0]({ id: 'clip-a', message_id: 'clip-msg-a', status: 'transcribing' }));
    await thread.getByTitle('Record audio clip').waitFor();
    await page.waitForTimeout(100);
    const readsAfterResolve = await page.evaluate(() =>
      (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path === '/api/messages/m1/thread').length);
    assert.equal(readsAfterResolve, readsBeforeResolve, 'socket-first completion skips redundant reread');
    assert.equal(await thread.locator('[data-thread-reply="clip-msg-a"]').count(), 1);

    // Case B: POST /api/clips resolves BEFORE socket arrives -> scoped reread adds clip once, late socket does not duplicate.
    await page.evaluate(() => {
      (window as any).__holdClipPost = false;
      (window as any).__nextClipResponse = { id: 'clip-b', message_id: 'clip-msg-b', status: 'transcribing' };
      (window as any).__threadReplies.m1.push({
        id: 'clip-msg-b',
        parent_id: 'm1',
        space_id: 's1',
        content: '[[clip:clip-b:uploading]]',
        user_id: 'u-priya',
        user_name: 'Priya Shah',
        user_kind: 'human',
        user_avatar: null,
        is_deleted: false,
        edited_at: null,
        created_at: '2026-10-22T10:02:00.000Z',
        reactions: [],
        file_ids: [],
        metadata: { clip_id: 'clip-b', clip_status: 'processing' },
      });
    });
    await thread.getByTitle('Record audio clip').click();
    await thread.getByRole('button', { name: 'Send voice message' }).waitFor();
    await page.waitForFunction(() => {
      const b = document.querySelector('button[aria-label="Send voice message"]') as HTMLButtonElement | null;
      return Boolean(b && !b.disabled);
    });
    await thread.getByRole('button', { name: 'Send voice message' }).click();
    await thread.locator('[data-thread-reply="clip-msg-b"]').waitFor();
    await thread.getByTitle('Record audio clip').waitFor();

    // Late socket delivery of the same reply must never duplicate it.
    await page.evaluate(() => (window as any).__deftDeliver('message:new', {
      id: 'clip-msg-b',
      parent_id: 'm1',
      space_id: 's1',
      content: '[[clip:clip-b:uploading]]',
      user_id: 'u-priya',
      user_name: 'Priya Shah',
      user_kind: 'human',
      user_avatar: null,
      is_deleted: false,
      edited_at: null,
      created_at: '2026-10-22T10:02:00.000Z',
      reactions: [],
      file_ids: [],
      metadata: { clip_id: 'clip-b', clip_status: 'processing' },
    }));
    await page.waitForTimeout(80);
    assert.equal(await thread.locator('[data-thread-reply="clip-msg-b"]').count(), 1);
    const messagePosts = await page.evaluate(() =>
      (window as any).__deftApiCalls.filter((c: any) => c.method === 'POST' && c.path === '/api/messages/s1'));
    assert.deepEqual(messagePosts, [], 'clip recording never posts a second text reply');
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('mounted: cancel, denied mic, switch thread while recording, and deleted parent stop recording and restore draft, quote, and pending files', async () => {
  const { page, thread, errors, close } = await openThread();
  try {
    // Prepare draft text, quoted reply, and pending pasted image in thread m1.
    await thread.locator('[data-thread-reply="r-mixed"]').getByRole('button', { name: 'More message actions' }).click();
    await page.getByRole('menu', { name: 'More message actions' }).getByRole('menuitem', { name: 'Quote', exact: true }).click();
    await thread.getByRole('button', { name: 'Remove quote' }).waitFor();

    const composer = thread.locator('[aria-label="Reply..."]');
    await composer.click();
    await page.keyboard.type('Keep my draft');
    await composer.evaluate((el: HTMLElement) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'keep.png', { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await thread.getByText('keep.png').waitFor();

    // 1. Cancel recording restores draft, quote, and pending file.
    await thread.getByTitle('Record audio clip').click();
    await thread.getByRole('button', { name: 'Cancel recording' }).waitFor();
    assert.equal(await thread.getByRole('button', { name: 'Remove quote' }).count(), 0, 'quote hides while recording');
    await thread.getByRole('button', { name: 'Cancel recording' }).click();
    await thread.getByTitle('Record audio clip').waitFor();
    assert.equal((await composer.innerText()).trim(), 'Keep my draft');
    await thread.getByRole('button', { name: 'Remove quote' }).waitFor();
    await thread.getByText('keep.png').waitFor();

    // 2. Denied microphone shows dismissible alert and restores draft, quote, and pending file.
    await page.evaluate(() => { (window as any).__failMic = 'NotAllowedError'; });
    await thread.getByTitle('Record audio clip').click();
    await thread.getByRole('alert').getByText(/Microphone access denied/).waitFor();
    await thread.getByRole('button', { name: 'Dismiss' }).click();
    await thread.getByTitle('Record audio clip').waitFor();
    assert.equal((await composer.innerText()).trim(), 'Keep my draft');
    await thread.getByRole('button', { name: 'Remove quote' }).waitFor();
    await thread.getByText('keep.png').waitFor();
    await page.evaluate(() => { (window as any).__failMic = null; });

    // 3. Switching thread root while recording unmounts recorder, stops mic tracks, uploads nothing, and does not restart on return.
    await thread.getByTitle('Record audio clip').click();
    await thread.getByRole('button', { name: 'Cancel recording' }).waitFor();
    await page.waitForFunction(() => (window as any).__streams.some((s: MediaStream) => s.getTracks().some((t) => t.readyState === 'live')));
    const m2 = page.locator('[data-message-id="m2"]');
    await m2.hover();
    await m2.getByRole('button', { name: 'Reply', exact: true }).click();
    await thread.locator('[data-thread-reply="r-m2-1"]').waitFor();
    assert.equal(await thread.getByRole('button', { name: 'Cancel recording' }).count(), 0);
    await page.waitForFunction(() => (window as any).__streams.every((s: MediaStream) => s.getTracks().every((t) => t.readyState === 'ended')));
    assert.deepEqual(await page.evaluate(() => (window as any).__clipUploads), []);

    // Return to m1: composer is restored (not recording) with draft, quote, and pending file intact.
    const m1 = page.locator('[data-message-id="m1"]');
    await m1.hover();
    await m1.getByRole('button', { name: 'Reply', exact: true }).click();
    await thread.locator('[data-thread-reply="r-nometa"]').waitFor();
    await thread.getByTitle('Record audio clip').waitFor();
    assert.equal((await composer.innerText()).trim(), 'Keep my draft');
    await thread.getByRole('button', { name: 'Remove quote' }).waitFor();
    await thread.getByText('keep.png').waitFor();

    // 4. Live deletion of the parent message unmounts an active recorder and removes the mic trigger.
    await thread.getByTitle('Record audio clip').click();
    await thread.getByRole('button', { name: 'Cancel recording' }).waitFor();
    await page.evaluate(() => (window as any).__deftDeliver('message:deleted', { id: 'm1', space_id: 's1' }));
    await thread.getByRole('button', { name: 'Cancel recording' }).waitFor({ state: 'detached' });
    assert.equal(await thread.getByTitle('Record audio clip').count(), 0, 'deleted thread does not offer clip recording');
    await page.waitForFunction(() => (window as any).__streams.every((s: MediaStream) => s.getTracks().every((t) => t.readyState === 'ended')));
    assert.deepEqual(await page.evaluate(() => (window as any).__clipUploads), []);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('mounted: A -> B -> A late clip upload completion does not terminate a fresh recording in thread A', async () => {
  const { page, thread, errors, close } = await openThread();
  try {
    // 1. In thread A (m1), start recording #1 and send while POST /api/clips is held in flight.
    await page.evaluate(() => { (window as any).__holdClipPost = true; });
    await thread.getByTitle('Record audio clip').click();
    await thread.getByRole('button', { name: 'Send voice message' }).waitFor();
    await page.waitForFunction(() => {
      const b = document.querySelector('button[aria-label="Send voice message"]') as HTMLButtonElement | null;
      return Boolean(b && !b.disabled);
    });
    await thread.getByRole('button', { name: 'Send voice message' }).click();
    await page.waitForFunction(() => (window as any).__clipFetchResolvers.length === 1);

    // 2. Switch to thread B (m2) while upload #1 is still pending.
    const m2 = page.locator('[data-message-id="m2"]');
    await m2.hover();
    await m2.getByRole('button', { name: 'Reply', exact: true }).click();
    await thread.locator('[data-thread-reply="r-m2-1"]').waitFor();
    assert.equal(await thread.getByRole('button', { name: 'Cancel recording' }).count(), 0);

    // 3. Switch back to thread A (m1) and start a fresh recording #2.
    const m1 = page.locator('[data-message-id="m1"]');
    await m1.hover();
    await m1.getByRole('button', { name: 'Reply', exact: true }).click();
    await thread.locator('[data-thread-reply="r-nometa"]').waitFor();
    await thread.getByTitle('Record audio clip').click();
    await thread.getByRole('button', { name: 'Cancel recording' }).waitFor();
    await page.waitForFunction(() => {
      const b = document.querySelector('button[aria-label="Send voice message"]') as HTMLButtonElement | null;
      return Boolean(b && !b.disabled) && (window as any).__streams.some((s: MediaStream) => s.getTracks().some((t) => t.readyState === 'live'));
    });

    // 4. Upload #1 resolves late while recording #2 is active in thread A.
    await page.evaluate(() => {
      (window as any).__threadReplies.m1.push({
        id: 'clip-msg-late',
        parent_id: 'm1',
        space_id: 's1',
        content: '[[clip:clip-late:uploading]]',
        user_id: 'u-priya',
        user_name: 'Priya Shah',
        user_kind: 'human',
        user_avatar: null,
        is_deleted: false,
        edited_at: null,
        created_at: '2026-10-22T10:03:00.000Z',
        reactions: [],
        file_ids: [],
        metadata: { clip_id: 'clip-late', clip_status: 'processing' },
      });
      (window as any).__clipFetchResolvers[0]({ id: 'clip-late', message_id: 'clip-msg-late', status: 'transcribing' });
    });

    // Late upload completes its reread while fresh recording #2 remains active with its microphone live.
    await thread.locator('[data-thread-reply="clip-msg-late"]').waitFor();
    await page.waitForTimeout(100);
    assert.equal(await thread.getByRole('button', { name: 'Cancel recording' }).count(), 1, 'fresh recording stays active');
    assert.equal(await thread.getByTitle('Record audio clip').count(), 0, 'composer does not replace fresh recording');
    assert.equal(
      await page.evaluate(() => (window as any).__streams.some((s: MediaStream) => s.getTracks().some((t) => t.readyState === 'live'))),
      true,
      'fresh recording microphone remains live',
    );

    // Cancelling recording #2 stops its mic and restores the composer cleanly.
    await thread.getByRole('button', { name: 'Cancel recording' }).click();
    await thread.getByTitle('Record audio clip').waitFor();
    await page.waitForFunction(() => (window as any).__streams.every((s: MediaStream) => s.getTracks().every((t) => t.readyState === 'ended')));
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('mounted: failed post-clip reconciliation shows catch-up error and Retry recovers the clip reply', async () => {
  const { page, thread, errors, close } = await openThread();
  try {
    await page.evaluate(() => {
      (window as any).__nextClipResponse = { id: 'clip-retry', message_id: 'clip-msg-retry', status: 'transcribing' };
      (window as any).__failNextM1ThreadRead = true;
      (window as any).__threadReplies.m1.push({
        id: 'clip-msg-retry',
        parent_id: 'm1',
        space_id: 's1',
        content: '[[clip:clip-retry:uploading]]',
        user_id: 'u-priya',
        user_name: 'Priya Shah',
        user_kind: 'human',
        user_avatar: null,
        is_deleted: false,
        edited_at: null,
        created_at: '2026-10-22T10:04:00.000Z',
        reactions: [],
        file_ids: [],
        metadata: { clip_id: 'clip-retry', clip_status: 'processing' },
      });
    });

    await thread.getByTitle('Record audio clip').click();
    await thread.getByRole('button', { name: 'Send voice message' }).waitFor();
    await page.waitForFunction(() => {
      const b = document.querySelector('button[aria-label="Send voice message"]') as HTMLButtonElement | null;
      return Boolean(b && !b.disabled);
    });
    await thread.getByRole('button', { name: 'Send voice message' }).click();

    await thread.getByText('Could not load new replies.').waitFor();
    await thread.locator('[data-thread-reply="r-nometa"]').waitFor();
    assert.equal(await thread.locator('[data-thread-reply="clip-msg-retry"]').count(), 0);

    await thread.getByRole('button', { name: 'Retry', exact: true }).click();
    await thread.locator('[data-thread-reply="clip-msg-retry"]').waitFor();
    await thread.locator('[data-thread-reply="clip-msg-retry"]').getByText('Processing…').waitFor();
    assert.equal(await thread.getByText('Could not load new replies.').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('mounted: thread image paste prevents default synchronously, captures HTML+image without inserting HTML, keeps text paste, and handles partial 413 batch errors', async () => {
  const { page, thread, errors, close } = await openThread();
  try {
    const composer = thread.locator('[aria-label="Reply..."]');
    await composer.click();

    // 1. Mixed image + HTML clipboard: prevented synchronously, uploaded once, zero HTML inserted into ProseMirror.
    const mixedPrevented = await composer.evaluate((el: HTMLElement) => {
      const dt = new DataTransfer();
      dt.items.add('<p><strong>SHOULD NOT PASTE</strong><img src="https://evil.example/x.png"></p>', 'text/html');
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' }));
      const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(mixedPrevented, true, 'image paste calls preventDefault synchronously');
    await thread.getByText('shot.png').waitFor();
    await page.waitForTimeout(80);
    assert.equal((await composer.innerText()).trim(), '', 'clipboard HTML must not be inserted into the editor');
    assert.equal(await composer.locator('img').count(), 0, 'clipboard img tag must not be inserted');
    assert.deepEqual(await page.evaluate(() => (window as any).__deftUploads.map((u: any) => u.name)), ['shot.png']);

    // 2. Text-only paste still inserts text normally and fires no upload.
    await composer.evaluate((el: HTMLElement) => {
      const dt = new DataTransfer();
      dt.items.add('Plain pasted note', 'text/plain');
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await page.waitForFunction(() => document.querySelector('[aria-label="Reply..."]')?.textContent?.includes('Plain pasted note'));
    assert.equal(await page.evaluate(() => (window as any).__deftUploads.length), 1);

    // 3. Multi-image batch with partial 413 error keeps the succeeding file and shows the refusal error.
    await page.evaluate(() => {
      (window as any).__uploadResponder = (name: string) => name === 'huge.png'
        ? { status: 413, body: { error: 'File too large' } }
        : { status: 201, body: { id: 'file-' + name, url: '/uploads/' + name, name, type: 'image/png', size: 256 } };
    });
    await composer.evaluate((el: HTMLElement) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'ok.png', { type: 'image/png' }));
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'huge.png', { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await thread.getByText('ok.png').waitFor();
    await thread.getByText('huge.png: File too large').waitFor();
    assert.deepEqual(await page.evaluate(() => (window as any).__deftUploads.map((u: any) => u.name)), ['shot.png', 'ok.png', 'huge.png']);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('mounted: room and thread composers treat mixed text+HTML+image clipboards as text and keep HTML+image, Finder image, or pure image clipboards as uploads', { timeout: 30_000 }, async () => {
  const { page, thread, errors, close } = await openThread();
  try {
    const room = page.locator('div:has(> [data-room-header] [data-chat-header])');
    const surfaces = [
      {
        name: 'room',
        container: room,
        composerSelector: '[aria-label="Message #launch"]',
        composer: room.locator('[aria-label="Message #launch"]'),
        htmlImageFile: 'room-copied-img.png',
        pureImageFile: 'room-shot.png',
        finderImageFile: 'photo.png',
        sheetImageFile: 'room-cells.png',
        plainText: 'Region\tRevenue\nNorth\t420',
        htmlTable: '<table><tr><td>Region</td><td>Revenue</td></tr><tr><td>North</td><td>420</td></tr></table>',
        expectedWords: ['Region', 'Revenue', 'North', '420'],
      },
      {
        name: 'thread',
        container: thread,
        composerSelector: '[aria-label="Reply..."]',
        composer: thread.locator('[aria-label="Reply..."]'),
        htmlImageFile: 'thread-copied-img.png',
        pureImageFile: 'thread-shot.png',
        finderImageFile: 'photo.png',
        sheetImageFile: 'thread-cells.png',
        plainText: 'Quarter\tUnits\nQ4\t915',
        htmlTable: '<table><tr><td>Quarter</td><td>Units</td></tr><tr><td>Q4</td><td>915</td></tr></table>',
        expectedWords: ['Quarter', 'Units', 'Q4', '915'],
      },
    ];

    const uploadedNames = () => page.evaluate(() => {
      const uploads = (window as unknown as { __deftUploads?: Array<{ name?: string }> }).__deftUploads ?? [];
      return uploads.map((u) => u.name ?? '');
    });
    const expectedUploads: string[] = [];

    for (const surface of surfaces) {
      await surface.composer.waitFor({ timeout: 10_000 });
      await surface.composer.click();

      // b. text/html with <img> + image/png without text/plain: prevented synchronously, uploaded once, zero <img> or HTML inserted.
      const htmlImageResult = await surface.composer.evaluate((el: HTMLElement, fileName: string) => {
        const dt = new DataTransfer();
        dt.setData('text/html', '<p><strong>SHOULD NOT PASTE</strong><img src="https://evil.example/copy.png"></p>');
        dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], fileName, { type: 'image/png' }));
        let reachedEditor = false;
        const host = el.parentElement!;
        const onBeforeEditor = () => { reachedEditor = true; };
        host.addEventListener('paste', onBeforeEditor, { capture: true });
        try {
          const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
          el.dispatchEvent(event);
          return { defaultPrevented: event.defaultPrevented, reachedEditor };
        } finally {
          host.removeEventListener('paste', onBeforeEditor, { capture: true });
        }
      }, surface.htmlImageFile);
      assert.equal(htmlImageResult.defaultPrevented, true, `${surface.name}: HTML+image paste calls preventDefault synchronously`);
      assert.equal(htmlImageResult.reachedEditor, false, `${surface.name}: HTML+image paste is captured before ProseMirror`);
      await surface.container.getByText(surface.htmlImageFile).waitFor({ timeout: 10_000 });
      expectedUploads.push(surface.htmlImageFile);
      assert.deepEqual(await uploadedNames(), expectedUploads, `${surface.name}: HTML+image paste uploads once`);
      assert.equal((await surface.composer.innerText()).trim(), '', `${surface.name}: HTML+image paste inserts no HTML text`);
      assert.equal(await surface.composer.locator('img').count(), 0, `${surface.name}: HTML+image paste inserts no <img>`);

      // c. Pure image/png: prevented synchronously, uploaded once.
      const pureImageResult = await surface.composer.evaluate((el: HTMLElement, fileName: string) => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], fileName, { type: 'image/png' }));
        let reachedEditor = false;
        const host = el.parentElement!;
        const onBeforeEditor = () => { reachedEditor = true; };
        host.addEventListener('paste', onBeforeEditor, { capture: true });
        try {
          const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
          el.dispatchEvent(event);
          return { defaultPrevented: event.defaultPrevented, reachedEditor };
        } finally {
          host.removeEventListener('paste', onBeforeEditor, { capture: true });
        }
      }, surface.pureImageFile);
      assert.equal(pureImageResult.defaultPrevented, true, `${surface.name}: pure image paste calls preventDefault synchronously`);
      assert.equal(pureImageResult.reachedEditor, false, `${surface.name}: pure image paste is captured before ProseMirror`);
      await surface.container.getByText(surface.pureImageFile).waitFor({ timeout: 10_000 });
      expectedUploads.push(surface.pureImageFile);
      assert.deepEqual(await uploadedNames(), expectedUploads, `${surface.name}: pure image paste uploads once`);
      assert.equal((await surface.composer.innerText()).trim(), '', `${surface.name}: pure image paste inserts no text`);

      // d. Finder-style image file copy (text/plain filename + image/png, no text/html):
      //    prevented synchronously, captured before ProseMirror, uploaded once, zero 'photo.png' text inserted.
      const finderImageResult = await surface.composer.evaluate((el: HTMLElement, fileName: string) => {
        const dt = new DataTransfer();
        dt.setData('text/plain', fileName);
        dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], fileName, { type: 'image/png' }));
        let reachedEditor = false;
        const host = el.parentElement!;
        const onBeforeEditor = () => { reachedEditor = true; };
        host.addEventListener('paste', onBeforeEditor, { capture: true });
        try {
          const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
          el.dispatchEvent(event);
          return { defaultPrevented: event.defaultPrevented, reachedEditor };
        } finally {
          host.removeEventListener('paste', onBeforeEditor, { capture: true });
        }
      }, surface.finderImageFile);
      assert.equal(finderImageResult.defaultPrevented, true, `${surface.name}: Finder-style image paste calls preventDefault synchronously`);
      assert.equal(finderImageResult.reachedEditor, false, `${surface.name}: Finder-style image paste is captured before ProseMirror`);
      await surface.container.getByText(surface.finderImageFile).waitFor({ timeout: 10_000 });
      expectedUploads.push(surface.finderImageFile);
      assert.deepEqual(await uploadedNames(), expectedUploads, `${surface.name}: Finder-style image paste uploads once`);
      const finderComposerText = (await surface.composer.innerText()).trim();
      assert.equal(finderComposerText.includes(surface.finderImageFile), false, `${surface.name}: Finder-style image paste inserts zero '${surface.finderImageFile}' text`);
      assert.equal(finderComposerText, '', `${surface.name}: Finder-style image paste inserts no text`);

      // a. text/plain + text/html + image/png (spreadsheet-like clipboard):
      //    neither onPasteCapture nor handlePaste prevents default or uploads; pasted words appear in the composer.
      await surface.composer.click();
      const handlerPrevented = await surface.composer.evaluate((el: HTMLElement, payload: { plain: string; html: string; fileName: string }) => {
        const dt = new DataTransfer();
        dt.setData('text/plain', payload.plain);
        dt.setData('text/html', payload.html);
        dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], payload.fileName, { type: 'image/png' }));
        const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        // Dispatch on the editor host (inside RichComposer's onPasteCapture/onPaste wrapper, outside ProseMirror)
        // so event.defaultPrevented reflects only RichComposer + SpaceChat/ThreadPanel handlers.
        el.parentElement!.dispatchEvent(event);
        return event.defaultPrevented;
      }, { plain: surface.plainText, html: surface.htmlTable, fileName: surface.sheetImageFile });
      assert.equal(handlerPrevented, false, `${surface.name}: mixed text+HTML+image paste leaves defaultPrevented false in composer/chat paste handlers`);
      assert.deepEqual(await uploadedNames(), expectedUploads, `${surface.name}: mixed text+HTML+image paste triggers zero uploads on handler path`);

      const sheetPasteResult = await surface.composer.evaluate((el: HTMLElement, payload: { plain: string; html: string; fileName: string }) => {
        const dt = new DataTransfer();
        dt.setData('text/plain', payload.plain);
        dt.setData('text/html', payload.html);
        dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], payload.fileName, { type: 'image/png' }));
        let reachedEditor = false;
        let preventedBeforeEditor: boolean | null = null;
        const host = el.parentElement!;
        const onBeforeEditor = (ev: Event) => {
          reachedEditor = true;
          preventedBeforeEditor = ev.defaultPrevented;
        };
        host.addEventListener('paste', onBeforeEditor, { capture: true });
        try {
          const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
          el.dispatchEvent(event);
          return { reachedEditor, preventedBeforeEditor };
        } finally {
          host.removeEventListener('paste', onBeforeEditor, { capture: true });
        }
      }, { plain: surface.plainText, html: surface.htmlTable, fileName: surface.sheetImageFile });
      assert.equal(sheetPasteResult.reachedEditor, true, `${surface.name}: mixed text+HTML+image paste reaches ProseMirror`);
      assert.equal(sheetPasteResult.preventedBeforeEditor, false, `${surface.name}: onPasteCapture leaves defaultPrevented false before ProseMirror`);

      await page.waitForFunction(
        ({ selector, words }: { selector: string; words: string[] }) => {
          const text = document.querySelector(selector)?.textContent ?? '';
          return words.every((word) => text.includes(word));
        },
        { selector: surface.composerSelector, words: surface.expectedWords },
        { timeout: 10_000 },
      );
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      assert.deepEqual(await uploadedNames(), expectedUploads, `${surface.name}: mixed text+HTML+image paste triggers zero uploads`);
      assert.equal(await surface.container.getByText(surface.sheetImageFile).count(), 0, `${surface.name}: spreadsheet image is not attached`);
      assert.equal(await surface.composer.locator('img').count(), 0, `${surface.name}: spreadsheet paste inserts no <img>`);
    }

    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});
