// Builds the srcdoc for each spike variant: node build.mjs <pdfjs package dir> <out dir>
// Hashes are computed here, at build time (no crypto.subtle needed on the page).
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [pkg, out] = process.argv.slice(2);
if (!pkg || !out) throw new Error('usage: node build.mjs <pdfjs package dir> <out dir>');
mkdirSync(out, { recursive: true });
const here = path.dirname(fileURLToPath(import.meta.url));
// HTML parsing turns CRLF into LF inside inline scripts, so hash the LF form.
const boot = readFileSync(path.join(here, 'frame-boot.js'), 'utf8').replace(/\r\n?/g, '\n');
const sha = (text) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

/** Replaces the module's final `export{a as b,c}` with `const <name>={b:a,c:c};`. */
function unexport(code, assignTo) {
  const at = code.lastIndexOf('export{') >= 0 ? code.lastIndexOf('export{') : code.lastIndexOf('export {');
  if (at < 0) throw new Error('no export statement');
  const close = code.indexOf('}', at);
  const body = code.slice(code.indexOf('{', at) + 1, close);
  const pairs = body.split(',').map((s) => s.trim()).filter(Boolean).map((entry) => {
    const [local, exported] = entry.split(/\s+as\s+/);
    return `${JSON.stringify(exported ?? local)}:${local}`;
  });
  const rest = code.slice(close + 1).replace(/^;?\s*(\/\/# sourceMappingURL=\S+)?\s*$/, '');
  if (rest.trim()) throw new Error(`unexpected code after export: ${rest.slice(0, 80)}`);
  return `${code.slice(0, at)}${assignTo}={${pairs.join(',')}};`;
}
const noScriptClose = (name, text) => {
  if (/<\/script/i.test(text)) throw new Error(`${name} contains </script`);
  if (text.includes('\r')) throw new Error(`${name} contains CR, which would break its hash`);
  return text;
};

const STYLE = '.textLayer{position:absolute;inset:0;overflow:clip;line-height:1;text-align:initial;transform-origin:0 0;z-index:0}'
  + '.textLayer :is(span,br){color:transparent;position:absolute;white-space:pre;cursor:text;transform-origin:0% 0%}'
  + 'body{margin:0;position:relative;background:#fff}canvas{display:block}';

const builds = { modern: 'build', legacy: 'legacy/build' };
const variants = [
  { name: 'modern-wasm', lib: 'modern', wasm: true, mode: 'worker', workerType: 'classic' },
  { name: 'modern-nowasm', lib: 'modern', wasm: false, mode: 'worker', workerType: 'classic' },
  { name: 'modern-inframe', lib: 'modern', wasm: true, mode: 'inframe', workerType: 'classic' },
  { name: 'legacy-wasm', lib: 'legacy', wasm: true, mode: 'worker', workerType: 'classic' },
  // Safari 27.2 (macOS runner): decoded images failed with UnknownError on their way to the page.
  // This variant keeps pdf.js off OffscreenCanvas and ImageDecoder, so images travel as raw pixels.
  { name: 'modern-wasm-nobitmap', lib: 'modern', wasm: true, mode: 'worker', workerType: 'classic', bitmaps: false },
  { name: 'modern-wasm-module', lib: 'modern', wasm: true, mode: 'worker', workerType: 'module' },
];
// Spike-only: the worker's console, errors and its own WebAssembly check go to the frame as
// { spikeWorkerLog }. pdf.js's message handler ignores messages without its targetName.
const WORKER_LOG_SHIM = `{
const post = (level, args) => { try { self.postMessage({ spikeWorkerLog: level, text: args.map((a) => (typeof a === 'string' ? a : a?.message ?? String(a))).join(' ').slice(0, 300) }); } catch {} };
for (const level of ['log', 'info', 'warn', 'error']) { const original = console[level].bind(console); console[level] = (...args) => { post(level, args); original(...args); }; }
self.addEventListener('error', (e) => post('uncaught', [e.message]));
self.addEventListener('unhandledrejection', (e) => post('rejection', [e.reason?.message ?? String(e.reason)]));
post('worker', ['typeof WebAssembly: ' + typeof WebAssembly + ', typeof OffscreenCanvas: ' + typeof OffscreenCanvas + ', typeof ImageDecoder: ' + typeof ImageDecoder]);
try { createImageBitmap(new ImageData(4, 4)).then(() => post('bitmap', ['worker createImageBitmap ok']), (e) => post('bitmap', ['worker createImageBitmap failed: ' + e.name + ' ' + e.message])); } catch (e) { post('bitmap', ['worker createImageBitmap threw: ' + e.message]); }
try { const c = new OffscreenCanvas(4, 4); c.getContext('2d').fillRect(0, 0, 4, 4); createImageBitmap(c).then(() => post('bitmap', ['worker OffscreenCanvas bitmap ok']), (e) => post('bitmap', ['worker OffscreenCanvas bitmap failed: ' + e.name + ' ' + e.message])); } catch (e) { post('bitmap', ['worker OffscreenCanvas threw: ' + e.message]); }
try { WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])).then(() => post('wasm', ['worker wasm compile allowed']), (e) => post('wasm', ['worker wasm compile blocked: ' + e.message])); } catch (e) { post('wasm', ['worker wasm compile threw: ' + e.message]); }
}
`;
const manifest = {};
// A classic worker: the worker module with its export turned into a global. pdf.worker starts
// listening on its own when it loads inside a worker.
for (const [lib, dir] of Object.entries(builds)) {
  // import.meta only appears in the Emscripten glue (JBIG2, OpenJPEG) to find its own address.
  const classic = unexport(readFileSync(path.join(pkg, dir, 'pdf.worker.min.mjs'), 'utf8'), 'globalThis.pdfjsWorker').replaceAll('import.meta.url', 'self.location.href');
  if (classic.includes('import.meta')) throw new Error(`${lib} worker still uses import.meta`);
  writeFileSync(path.join(out, `${lib}-worker-classic.js`), WORKER_LOG_SHIM + classic);
}
for (const v of variants) {
  const dir = path.join(pkg, builds[v.lib]);
  const lib = unexport(readFileSync(path.join(dir, 'pdf.min.mjs'), 'utf8'), 'const pdfjsLib');
  // The bootstrap gets its own block scope: minified pdf.js already uses short top-level names.
  const main = noScriptClose('main', `${lib}\n{\n${boot.replace('__VARIANT__', JSON.stringify(v.name)).replace('__MODE__', JSON.stringify(v.mode)).replaceAll('__WORKER_TYPE__', JSON.stringify(v.workerType)).replace('__BITMAPS__', JSON.stringify(v.bitmaps !== false))}\n}`);
  const scripts = [main];
  if (v.mode === 'inframe') {
    scripts.unshift(noScriptClose('worker', unexport(readFileSync(path.join(dir, 'pdf.worker.min.mjs'), 'utf8'), 'globalThis.pdfjsWorker')));
  }
  const csp = [
    "default-src 'none'",
    `script-src ${scripts.map(sha).join(' ')}${v.wasm ? " 'wasm-unsafe-eval'" : ''}`,
    'worker-src blob:',
    "connect-src 'none'",
    'img-src blob: data:',
    'font-src data:',
    `style-src ${sha(STYLE)}`,
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>${STYLE}</style>${scripts.map((s) => `<script type="module">${s}</script>`).join('')}`;
  writeFileSync(path.join(out, `${v.name}.html`), html);
  manifest[v.name] = { ...v, workerUrl: v.workerType === 'module' ? `/pkg/${builds[v.lib]}/pdf.worker.min.mjs` : `/frames/${v.lib}-worker-classic.js`, bytes: html.length, csp };
  console.log(v.name, `${(html.length / 1024).toFixed(0)} KB`);
}
writeFileSync(path.join(out, 'variants.json'), JSON.stringify(manifest, null, 2));
