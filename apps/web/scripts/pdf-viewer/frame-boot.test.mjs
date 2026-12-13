import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const boot = readFileSync(new URL('./frame-boot.js', import.meta.url), 'utf8');

// Exercise the real frame message protocol with a controlled render and no browser or worker.
for (const { name, fails, raw } of [
  { name: 'a missing image waits for cleanup and stops the old frame before page two' },
  { name: 'a missing image still requests a raw reopen when rendering fails', fails: true },
  { name: 'a raw viewer reports the warning once and continues to page two', raw: true },
]) {
  test(name, async () => {
    const events = [];
    const started = Promise.withResolvers();
    const render = Promise.withResolvers();
    const page = {
      getViewport: () => ({ width: 100, height: 100 }),
      render() { started.resolve(); return { promise: render.promise }; },
      streamTextContent() {},
      cleanup() { events.push('cleanup'); },
    };
    const parent = { postMessage() {} };
    let handshake;
    let workerMessage;
    const port = {
      postMessage(message) {
        if (message.t === 'asset') {
          port.onmessage({ data: { ...message, text: '' } });
          return;
        }
        if (message.t === 'images-missing') assert.equal(message.page, 1);
        events.push(message.t);
      },
    };
    runInNewContext(boot, {
      ArrayBuffer, Blob, URL, setTimeout, clearTimeout, console: { warn() {} },
      window: { parent, addEventListener(type, cb) { if (type === 'message') handshake = cb; } },
      document: {
        documentElement: { dataset: {}, clientWidth: 600 },
        getElementById: () => ({ append() {} }),
        createElement: () => ({ style: {}, dataset: {}, append() {}, replaceChildren() {}, getContext() {} }),
      },
      Worker: class {
        addEventListener(type, cb) {
          if (type !== 'message') return;
          workerMessage = cb;
          cb({ data: { deftViewer: 'probe', ok: true } });
        }
      },
      IntersectionObserver: class {
        constructor(cb) { this.cb = cb; }
        observe(target) { this.cb([{ target, isIntersecting: true }]); }
      },
      pdfjsLib: {
        GlobalWorkerOptions: {}, AnnotationMode: { DISABLE: 0 }, TextLayer: class { render() {} },
        getDocument: () => ({ promise: Promise.resolve({ numPages: 2, getPage: async () => page }) }),
      },
    });
    handshake({ source: parent, ports: [port], data: { t: 'deft-pdf-init' } });
    port.onmessage({ data: { t: 'open', bytes: new ArrayBuffer(1), raw } });
    await started.promise;
    for (let k = 0; k < 2; k++) workerMessage({ data: { deftViewer: 'warn', k } });
    assert.deepEqual(events, ['opened', 'page-start']);
    if (fails) render.reject(new Error('bad image'));
    else render.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    const expected = fails
      ? ['opened', 'page-start', 'images-missing', 'failed']
      : ['opened', 'page-start', 'cleanup', 'images-missing', 'page-done'];
    if (raw) expected.push('page-start', 'cleanup', 'page-done');
    assert.deepEqual(events, expected);
  });
}
