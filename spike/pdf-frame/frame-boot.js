// Runs inside the opaque sandboxed srcdoc frame, appended to pdf.js in the same
// hashed inline module (build.mjs turns pdf.js's `export {…}` into `pdfjsLib`).
// It never fetches: the parent answers every request over a MessageChannel.
const BITMAPS = __BITMAPS__;
const R = { variant: __VARIANT__, mode: __MODE__, bitmaps: BITMAPS, csp: [], errors: [], warnings: [], workerLog: [], probes: {}, files: {}, worker: null };
document.addEventListener('securitypolicyviolation', (e) => {
  R.csp.push(`${e.effectiveDirective} | ${String(e.blockedURI || '').slice(0, 80)} | ${String(e.sourceFile || '').slice(0, 40)}:${e.lineNumber || 0}`);
});
self.addEventListener('error', (e) => R.errors.push(`error: ${e.message}`));
self.addEventListener('unhandledrejection', (e) => R.errors.push(`rejection: ${String(e.reason?.message ?? e.reason)}`));
for (const level of ['log', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    const line = args.map((a) => (typeof a === 'string' ? a : a?.message ?? String(a))).join(' ');
    if (/warning|error|fail|unable|refused|violat/i.test(line)) R.warnings.push(`${level}: ${line.slice(0, 240)}`);
    original(...args);
  };
}

async function probes(parentOrigin) {
  const p = { origin: self.origin, isSecureContext: self.isSecureContext };
  try { void localStorage.length; p.localStorage = 'available'; } catch { p.localStorage = 'blocked'; }
  try {
    const before = document.cookie;
    document.cookie = 'spike_probe=1; SameSite=Lax';
    const after = document.cookie;
    p.cookie = after.includes('spike_probe') ? 'stored' : before === '' ? 'empty, not stored' : 'readable';
  } catch { p.cookie = 'blocked'; }
  try { void parent.document.title; p.parentDom = 'available'; } catch { p.parentDom = 'blocked'; }
  try { await fetch(`${parentOrigin}/probe/fetch`); p.fetch = 'allowed'; } catch { p.fetch = 'blocked'; }
  try { p.eval = eval('"allowed"'); } catch { p.eval = 'blocked'; }
  try { p.newFunction = new Function('return "allowed"')(); } catch { p.newFunction = 'blocked'; }
  try { const w = window.open(`${parentOrigin}/probe/popup`); p.popup = w ? 'opened' : 'blocked'; } catch { p.popup = 'blocked'; }
  try { const img = new Image(); img.src = `${parentOrigin}/probe/img`; p.img = 'attempted'; } catch { p.img = 'blocked'; }
  try { top.location.href = `${parentOrigin}/probe/top-navigation`; p.topNavigation = 'attempted'; } catch { p.topNavigation = 'blocked'; }
  try { const f = document.createElement('form'); f.action = `${parentOrigin}/probe/form`; f.method = 'post'; document.body.append(f); f.submit(); p.form = 'attempted'; } catch { p.form = 'blocked'; }
  try { const ws = new WebSocket(parentOrigin.replace(/^http/, 'ws') + '/probe/ws'); p.websocket = 'attempted'; ws.close(); } catch { p.websocket = 'blocked'; }
  try { p.wasmCompile = (await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))) ? 'allowed' : 'blocked'; } catch { p.wasmCompile = 'blocked'; }
  try { await createImageBitmap(new ImageData(4, 4)); p.createImageBitmap = 'ok'; } catch (e) { p.createImageBitmap = `failed: ${e?.name} ${e?.message}`; }
  return p;
}

const withTimeout = (promise, ms, what) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms))]);

function stats(ctx, w, h, rect) {
  const region = rect ? ctx.getImageData(rect[0], rect[1], rect[2], rect[3]) : ctx.getImageData(0, 0, w, h);
  const d = region.data;
  let nonWhite = 0; let dark = 0; let sum = 0;
  for (let i = 0; i < d.length; i += 4) {
    const l = (d[i] + d[i + 1] + d[i + 2]) / 3;
    sum += l;
    if (l < 245) nonWhite += 1;
    if (l < 96) dark += 1;
  }
  const n = d.length / 4;
  return { nonWhite: +(nonWhite / n).toFixed(4), dark: +(dark / n).toFixed(4), mean: +(sum / n).toFixed(1) };
}

async function renderOne(file, ask, Factory) {
  const out = { ok: false };
  const missingBefore = R.warnings.filter((w) => /Dependent image isn't ready|Unable to decode image/.test(w)).length;
  const t0 = performance.now();
  let doc = null;
  try {
    const data = await ask({ type: 'pdf', name: file.name });
    out.bytes = data.byteLength;
    const task = pdfjsLib.getDocument({
      data: new Uint8Array(data),
      enableXfa: false, useWorkerFetch: false, disableRange: true, disableStream: true, disableAutoFetch: true,
      useSystemFonts: false, disableFontFace: false, useWasm: true, BinaryDataFactory: Factory,
      ...(BITMAPS ? {} : { isOffscreenCanvasSupported: false, isImageDecoderSupported: false }),
      cMapUrl: 'deft-asset:cMapUrl/', cMapPacked: true, standardFontDataUrl: 'deft-asset:standardFontDataUrl/', wasmUrl: 'deft-asset:wasmUrl/',
      maxImageSize: 24_000_000, canvasMaxAreaInBytes: 64 * 1024 * 1024, pdfBug: false, disableWorkerRendering: true,
    });
    console.info("[boot] getDocument started");
    doc = await withTimeout(task.promise, 60_000, 'getDocument');
    console.info("[boot] document open");
    out.openMs = Math.round(performance.now() - t0);
    out.pages = doc.numPages;
    const page = await doc.getPage(1);
    const viewport = page.getViewport({ scale: 1 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width); canvas.height = Math.floor(viewport.height);
    document.body.append(canvas);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    await withTimeout(page.render({ canvasContext: ctx, viewport, annotationMode: pdfjsLib.AnnotationMode.DISABLE }).promise, 60_000, 'render');
    out.firstPageMs = Math.round(performance.now() - t0);
    out.page = stats(ctx, canvas.width, canvas.height);
    if (file.rect) out.region = stats(ctx, canvas.width, canvas.height, file.rect);
    const content = await page.getTextContent();
    out.text = content.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    const layer = document.createElement('div');
    layer.className = 'textLayer';
    document.body.append(layer);
    await new pdfjsLib.TextLayer({ textContentSource: content, container: layer, viewport }).render();
    out.textSpans = layer.querySelectorAll('span').length;
    out.loadedFonts = [...document.fonts].filter((f) => f.status === 'loaded').length;
    out.links = document.querySelectorAll('a[href]').length;
    out.annotationsOnPage = (await page.getAnnotations()).length;
    canvas.remove(); layer.remove();
    out.ok = true;
  } catch (e) {
    out.error = String(e?.message ?? e).slice(0, 300);
  } finally {
    out.totalMs = Math.round(performance.now() - t0);
    out.imagesMissing = R.warnings.filter((w) => /Dependent image isn't ready|Unable to decode image/.test(w)).length > missingBefore;
    try { await doc?.destroy(); } catch {}
  }
  return out;
}

async function start(port, parentOrigin) {
  const pending = new Map();
  let seq = 0;
  const ask = (msg) => new Promise((resolve, reject) => {
    seq += 1;
    pending.set(seq, { resolve, reject });
    port.postMessage({ ...msg, id: seq });
  });
  port.onmessage = (ev) => {
    const m = ev.data;
    const p = m && pending.get(m.reply);
    if (!p) return;
    pending.delete(m.reply);
    if (m.error) p.reject(new Error(m.error)); else p.resolve(m.value);
  };
  R.probes = await probes(parentOrigin);
  console.info("[boot] probes done");
  const config = await ask({ type: 'config' });
  console.info("[boot] config");
  if (R.mode === 'inframe') {
    R.worker = globalThis.pdfjsWorker ? 'in-frame (globalThis.pdfjsWorker)' : 'missing';
  } else {
    try {
      const code = await ask({ type: 'asset', kind: 'worker', filename: 'pdf.worker.mjs' });
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      const worker = new Worker(url, { type: __WORKER_TYPE__ });
      worker.addEventListener('error', (e) => R.errors.push(`worker error: ${e.message || 'load failed'}`));
      // The classic worker build forwards its console here (pdf.js ignores messages without its targetName).
      worker.addEventListener('message', (e) => { if (e.data?.spikeWorkerLog && R.workerLog.length < 60) R.workerLog.push(`${e.data.spikeWorkerLog}: ${e.data.text}`); });
      pdfjsLib.GlobalWorkerOptions.workerPort = worker;
      console.info('[boot] worker set');
      R.worker = `blob ${__WORKER_TYPE__} worker`;
    } catch (e) {
      R.worker = `failed: ${e.message}`;
    }
  }
  class PortBinaryDataFactory {
    async fetch({ kind, filename }) {
      const bytes = await ask({ type: 'asset', kind, filename });
      return new Uint8Array(bytes);
    }
  }
  for (const file of config.files) {
    R.files[file.name] = await renderOne(file, ask, PortBinaryDataFactory);
    port.postMessage({ type: 'progress', name: file.name });
  }
  R.version = pdfjsLib.version;
  port.postMessage({ type: 'done', result: R });
}

let started = false;
window.addEventListener('message', (ev) => {
  if (started || ev.source !== window.parent || ev.data?.type !== 'deft-pdf-init' || !ev.ports?.[0]) return;
  started = true;
  start(ev.ports[0], ev.data.parentOrigin).catch((e) => ev.ports[0].postMessage({ type: 'done', result: { ...R, fatal: String(e?.message ?? e) } }));
});
window.parent.postMessage({ type: 'deft-pdf-frame-ready' }, '*');
