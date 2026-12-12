import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  PDF_VIEWER_VERSION, PdfViewerSession, READY_TIMEOUT_MS, defaultLoader,
  type PdfViewerEvent, type PdfViewerLoader,
} from './host';

const manifest = { version: PDF_VIEWER_VERSION, assets: { worker: {}, wasmUrl: {}, standardFontDataUrl: {}, cMapUrl: {} } };
const loader: PdfViewerLoader = {
  manifest: async () => manifest,
  frameHtml: async () => '<html></html>',
  asset: async () => { throw new Error('unexpected asset'); },
};

function fixture(t: TestContext, source: PdfViewerLoader) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: PdfViewerEvent[] = [];
  const frames: string[] = [];
  const window = new EventTarget();
  const document = {
    createElement: () => ({
      style: {}, setAttribute() {}, addEventListener() {}, remove() { frames.push('removed'); },
    }),
  };
  Object.assign(globalThis, { window, document });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
  });
  const container = { append() { frames.push('added'); } } as unknown as HTMLElement;
  const session = new PdfViewerSession(container, {
    title: 'preview.pdf', bytes: new ArrayBuffer(1), page: 1, raw: false, theme: 'light',
    onEvent: (event) => events.push(event),
  }, source);
  return { session, events, frames };
}

async function assertSettled(started: Promise<void>) {
  const pending = new Promise<boolean>((resolve) => setImmediate(() => resolve(false)));
  assert.equal(await Promise.race([started.then(() => true), pending]), true, 'startup stayed pending');
}

for (const field of ['manifest', 'frameHtml'] as const) {
  test(`a stalled ${field} ends startup once and a late result cannot add a frame`, async (t) => {
    const gate = Promise.withResolvers<void>();
    const { session, events, frames } = fixture(t, {
      ...loader,
      manifest: field === 'manifest' ? () => gate.promise.then(loader.manifest) : loader.manifest,
      frameHtml: field === 'frameHtml' ? () => gate.promise.then(loader.frameHtml) : loader.frameHtml,
    });
    const started = session.start();
    t.mock.timers.tick(READY_TIMEOUT_MS - 1);
    assert.deepEqual(events, []);
    t.mock.timers.tick(1);
    assert.deepEqual(events, [{ type: 'ended', reason: 'timeout' }]);
    await assertSettled(started);
    gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(frames, []);
    assert.equal(events.length, 1);
  });
}

test('loading the frame consumes the ready budget without restarting it', async (t) => {
  const { session, events, frames } = fixture(t, loader);
  const started = session.start();
  t.mock.timers.tick(READY_TIMEOUT_MS - 1);
  await assertSettled(started);
  assert.deepEqual(frames, ['added']);
  t.mock.timers.tick(1);
  assert.deepEqual(events, [{ type: 'ended', reason: 'timeout' }]);
  assert.deepEqual(frames, ['added', 'removed']);
});

test('destroy during setup settles silently, even if the loader never answers', async (t) => {
  const { session, events, frames } = fixture(t, { ...loader, manifest: () => new Promise(() => {}) });
  const started = session.start();
  session.destroy();
  t.mock.timers.tick(READY_TIMEOUT_MS);
  await assertSettled(started);
  assert.deepEqual(events, []);
  assert.deepEqual(frames, []);
});

test('a rejected setup reports setup once and clears the timer', async (t) => {
  const { session, events } = fixture(t, { ...loader, frameHtml: async () => { throw new Error('offline'); } });
  await session.start();
  t.mock.timers.tick(READY_TIMEOUT_MS);
  assert.deepEqual(events, [{ type: 'ended', reason: 'setup' }]);
});

test('a stalled shared frame fetch is aborted and a later preview can fetch it again', async (t) => {
  const { session, events } = fixture(t, defaultLoader);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('expired', 'TimeoutError')), ms);
    return controller.signal;
  });
  let requests = 0;
  let aborted = false;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('assets.json')) return Response.json(manifest);
    if (++requests > 1) return new Response('fresh');
    return new Promise<Response>((_, reject) => {
      init.signal?.addEventListener('abort', () => { aborted = true; reject(init.signal?.reason); });
    });
  });
  const started = session.start();
  t.mock.timers.tick(READY_TIMEOUT_MS);
  assert.equal(aborted, true);
  await assertSettled(started);
  assert.deepEqual(events, [{ type: 'ended', reason: 'timeout' }]);
  assert.equal(await defaultLoader.frameHtml(), 'fresh');
  assert.equal(requests, 2);
});
