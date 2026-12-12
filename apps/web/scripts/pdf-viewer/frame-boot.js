// The PDF viewer frame's bootstrap. build.mjs appends it, in its own block, to pdf.js (whose
// exports become `pdfjsLib`) in the frame's one hashed inline module. The frame is an opaque
// sandboxed srcdoc (`sandbox="allow-scripts"`) with connect-src 'none': it fetches nothing.
// The parent (src/lib/pdf-viewer/host.ts) pushes the one document it opens and answers each
// asset request from a fixed build-time map, over one MessageChannel per document.
//
// Frame → parent, on the port (the parent checks every field):
//   { t: 'asset', id, kind, name }        an asset pdf.js needs (worker code, WASM, font, cMap)
//   { t: 'opened', pages, raw }           the document opened; `raw`: images travel as raw pixels
//   { t: 'page-start', n } / { t: 'page-done', n }   a page render began / finished
//   { t: 'images-missing', page }         pdf.js reported something it could not paint (a counted warning)
//   { t: 'failed', code }                 'worker' | 'password' | 'open' | 'render' | 'unsupported'
//   ('unsupported' also comes from frame-check.js, before pdf.js runs)
// Parent → frame: { t: 'open', bytes, raw, theme, page } once; { t: 'asset', id, bytes | text | error }.
{
  const ASSET_TIMEOUT_MS = 15_000;
  const PROBE_TIMEOUT_MS = 8_000;
  // A 600 dpi A4 or Letter scan is about 35 MP: it renders on the default path. With raw
  // pixels each decoded image travels as RGBA, so one image stays at or under ~64 MB.
  const MAX_IMAGE_PIXELS_DEFAULT = 40_000_000;
  const MAX_IMAGE_PIXELS_RAW = 16_000_000;
  // No page canvas is ever larger than this, whatever the page's MediaBox says.
  const CANVAS_MAX_BYTES = 64 * 1024 * 1024;
  const MAX_CSS_PAGE_HEIGHT = 40_000;
  const MAX_PAGES_SHOWN = 2_000;
  const KEEP_RENDERED = 3;

  let port = null;
  let doc = null;
  let requestedRaw = false;
  let missingSent = false;
  let missingPending = false;
  let renderingPage = 0;
  let seq = 0;
  const pending = new Map();
  const pages = [];
  const visible = new Set();
  let rendering = false;

  const send = (message, transfer = []) => { try { port?.postMessage(message, transfer); } catch { /* closed */ } };
  const fail = (code) => send({ t: 'failed', code });
  function imagesMissing() {
    if (missingSent) return;
    // The parent removes the frame on a warning to reopen with raw pixels. Don't
    // tear down a live render in WebKit. Keep the parent's render deadline intact.
    if (rendering) { missingPending = true; return; }
    reportMissing();
  }
  function reportMissing() {
    missingPending = false;
    missingSent = true;
    send({ t: 'images-missing', page: renderingPage });
  }
  // pdf.js's main-thread signal for an image the worker never delivered.
  {
    const original = console.warn.bind(console);
    console.warn = (...args) => {
      if (typeof args[0] === 'string' && args[0].startsWith("Warning: Dependent image isn't ready yet")) imagesMissing();
      original(...args);
    };
  }

  function ask(kind, name) {
    return new Promise((resolve, reject) => {
      seq += 1;
      const id = seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('asset timed out')); }, ASSET_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      send({ t: 'asset', id, kind, name });
    });
  }

  class PortBinaryDataFactory {
    async fetch({ kind, filename }) {
      return new Uint8Array(await ask(String(kind), String(filename)));
    }
  }

  async function startWorker() {
    const code = await ask('worker', 'worker.js');
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    const worker = new Worker(url);
    const bitmaps = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { URL.revokeObjectURL(url); reject(new Error('worker did not start')); }, PROBE_TIMEOUT_MS);
      worker.addEventListener('message', (event) => {
        const data = event.data;
        if (!data || typeof data !== 'object' || data.deftViewer === undefined) return;
        if (data.deftViewer === 'probe') {
          clearTimeout(timer);
          // The worker is running: its code no longer needs an address.
          URL.revokeObjectURL(url);
          resolve(data.ok === true);
        } else if (data.deftViewer === 'unsupported') {
          clearTimeout(timer);
          URL.revokeObjectURL(url);
          reject(Object.assign(new Error('unsupported'), { code: 'unsupported' }));
        } else if (data.deftViewer === 'warn' && Number.isInteger(data.k)) {
          imagesMissing();
        }
      });
      worker.addEventListener('error', () => { clearTimeout(timer); URL.revokeObjectURL(url); reject(new Error('worker failed')); });
    });
    pdfjsLib.GlobalWorkerOptions.workerPort = worker;
    return bitmaps;
  }

  const shownWidth = () => Math.max(160, document.documentElement.clientWidth - 16);

  function placeholderSize(base) {
    const scale = shownWidth() / base.width;
    return { width: Math.round(base.width * scale), height: Math.min(MAX_CSS_PAGE_HEIGHT, Math.round(base.height * scale)) };
  }

  async function layout(startPage) {
    const container = document.getElementById('pages');
    const first = (await doc.getPage(1)).getViewport({ scale: 1 });
    const count = Math.min(doc.numPages, MAX_PAGES_SHOWN);
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const n = Number(entry.target.dataset.page);
        if (entry.isIntersecting) visible.add(n); else visible.delete(n);
      }
      void pump();
    }, { rootMargin: '100% 0px' });
    for (let n = 1; n <= count; n += 1) {
      const div = document.createElement('div');
      div.className = 'page';
      div.dataset.page = String(n);
      const size = placeholderSize(first);
      div.style.width = `${size.width}px`;
      div.style.height = `${size.height}px`;
      container.append(div);
      pages[n] = { div, base: null, rendered: false };
      observer.observe(div);
    }
    if (startPage > 1 && startPage <= count) pages[startPage].div.scrollIntoView();
  }

  async function renderPage(n) {
    const slot = pages[n];
    renderingPage = n;
    send({ t: 'page-start', n });
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    slot.base = base;
    const size = placeholderSize(base);
    const cssScale = size.width / base.width;
    let scale = cssScale * Math.min(window.devicePixelRatio || 1, 2);
    // B3: the canvas never exceeds CANVAS_MAX_BYTES, however large the MediaBox.
    const bytes = base.width * base.height * scale * scale * 4;
    if (!(bytes <= CANVAS_MAX_BYTES)) scale *= Math.sqrt(CANVAS_MAX_BYTES / bytes);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.min(32_767, Math.floor(viewport.width)));
    canvas.height = Math.max(1, Math.min(32_767, Math.floor(viewport.height)));
    canvas.style.width = `${size.width}px`;
    canvas.style.height = `${size.height}px`;
    slot.div.style.width = `${size.width}px`;
    slot.div.style.height = `${size.height}px`;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport, annotationMode: pdfjsLib.AnnotationMode.DISABLE }).promise;
    slot.div.replaceChildren(canvas);
    if (size.height < MAX_CSS_PAGE_HEIGHT) {
      const layer = document.createElement('div');
      layer.className = 'textLayer';
      slot.div.append(layer);
      await new pdfjsLib.TextLayer({ textContentSource: page.streamTextContent(), container: layer, viewport: page.getViewport({ scale: cssScale }) }).render();
    }
    slot.rendered = true;
    page.cleanup();
  }

  /** Renders the visible pages one at a time, nearest first, and lets go of far ones. */
  async function pump() {
    if (rendering || !doc || (missingSent && !requestedRaw)) return;
    rendering = true;
    try {
      for (;;) {
        const next = [...visible].sort((a, b) => a - b).find((n) => pages[n] && !pages[n].rendered);
        if (next === undefined) break;
        try {
          await renderPage(next);
        } finally {
          // Report before page-done or failed, even when the render rejected.
          if (missingPending) reportMissing();
        }
        send({ t: 'page-done', n: next });
        if (missingSent && !requestedRaw) return;
      }
      const near = [...visible];
      for (let n = 1; n < pages.length; n += 1) {
        const slot = pages[n];
        if (slot?.rendered && !near.some((v) => Math.abs(v - n) <= KEEP_RENDERED)) {
          for (const canvas of slot.div.querySelectorAll('canvas')) { canvas.width = 0; canvas.height = 0; }
          slot.div.replaceChildren();
          slot.rendered = false;
        }
      }
    } catch {
      fail('render');
    } finally {
      rendering = false;
    }
  }

  async function open(bytes, startPage) {
    let bitmaps;
    try {
      bitmaps = await startWorker();
    } catch (error) {
      fail(error?.code === 'unsupported' ? 'unsupported' : 'worker');
      return;
    }
    // Ruling 1: where the worker can't make an ImageBitmap from an OffscreenCanvas, images
    // travel as raw pixels from the start.
    const raw = requestedRaw || !bitmaps;
    const task = pdfjsLib.getDocument({
      data: new Uint8Array(bytes),
      enableXfa: false, useWorkerFetch: false, disableRange: true, disableStream: true, disableAutoFetch: true,
      useSystemFonts: false, disableFontFace: false, useWasm: true, BinaryDataFactory: PortBinaryDataFactory,
      ...(raw ? { isOffscreenCanvasSupported: false, isImageDecoderSupported: false } : {}),
      cMapUrl: 'deft-asset:cMapUrl/', cMapPacked: true, standardFontDataUrl: 'deft-asset:standardFontDataUrl/', wasmUrl: 'deft-asset:wasmUrl/',
      maxImageSize: raw ? MAX_IMAGE_PIXELS_RAW : MAX_IMAGE_PIXELS_DEFAULT, canvasMaxAreaInBytes: CANVAS_MAX_BYTES,
      stopAtErrors: false, pdfBug: false, disableWorkerRendering: true,
    });
    task.onPassword = () => { fail('password'); void task.destroy(); };
    try {
      doc = await task.promise;
    } catch {
      fail('open');
      return;
    }
    send({ t: 'opened', pages: doc.numPages, raw });
    try {
      await layout(startPage);
    } catch {
      fail('render');
      return;
    }
    let resizing = 0;
    window.addEventListener('resize', () => {
      clearTimeout(resizing);
      resizing = setTimeout(() => {
        for (let n = 1; n < pages.length; n += 1) {
          const slot = pages[n];
          if (!slot) continue;
          const size = placeholderSize(slot.base ?? { width: 612, height: 792 });
          slot.div.style.width = `${size.width}px`;
          slot.div.style.height = `${size.height}px`;
          slot.div.replaceChildren();
          slot.rendered = false;
        }
        void pump();
      }, 200);
    });
    void pump();
  }

  function onPortMessage(event) {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.t === 'asset' && Number.isInteger(message.id)) {
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      clearTimeout(waiting.timer);
      if (message.bytes instanceof ArrayBuffer) waiting.resolve(message.bytes);
      else if (typeof message.text === 'string') waiting.resolve(message.text);
      else waiting.reject(new Error('asset refused'));
      return;
    }
    if (message.t === 'open' && !doc && message.bytes instanceof ArrayBuffer) {
      requestedRaw = message.raw === true;
      document.documentElement.dataset.theme = message.theme === 'dark' ? 'dark' : 'light';
      void open(message.bytes, Number.isInteger(message.page) ? message.page : 1);
    }
  }

  window.addEventListener('message', (event) => {
    if (port || event.source !== window.parent || event.data?.t !== 'deft-pdf-init' || !event.ports?.[0]) return;
    port = event.ports[0];
    port.onmessage = onPortMessage;
  });
  window.parent.postMessage({ t: 'deft-pdf-ready' }, '*');
}
