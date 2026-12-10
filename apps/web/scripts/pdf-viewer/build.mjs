// Builds the PDF viewer's frame from the pinned pdf.js (pdfjs-dist, exactly PDFJS_VERSION):
//   node scripts/pdf-viewer/build.mjs [outDir]      (default: public/pdf-viewer/<version>)
// It writes:
//   frame.html   the frame's srcdoc: a meta CSP and one hashed inline module
//                (frame-check.js, then pdf.js, then frame-boot.js)
//   worker.js    pdf.js's worker as a classic script, after worker-prelude.js
//   assets.json  the exact asset map the parent answers from: kind → name → path, nothing else
//   wasm/, standard_fonts/, cmaps/   the files that map names
//   licenses/    pdf.js's and the WASM decoders' licences (not in the map)
// The build fails unless the inputs are the pinned bytes, each rewrite below happens exactly
// once on its unique context, and no import.meta, import(, eval(, Function( or importScripts
// is left in the worker or the frame's module (council ruling 2). Any pdf.js version bump
// re-pins these, needs a new review of the rewrites and must re-run the corpus test
// (src/lib/pdf-viewer-corpus.test.ts); no automatic dependency update may merge one.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PDFJS_VERSION = '6.5.438';
/** SHA-256 of the two inputs, from the pdfjs-dist 6.5.438 tarball. */
export const PINNED = {
  'build/pdf.min.mjs': '3a88402882cfa3e7e72c2c9b5149f52f0f88baf1c5b62aa11a41abdbc2072440',
  'build/pdf.worker.min.mjs': '1e64c8240e54735ec5913b37acd5134747799cb8c6bb3777c70adbc01232d2aa',
};
/**
 * The WASM files the worker asks for (useWasm): JBIG2 and CCITT, and JPEG 2000. Not shipped:
 * quickjs-eval.wasm (scripting, off) and qcms_bg.wasm, which pdf.js loads only with
 * useWorkerFetch (off here; it would be a synchronous XHR the frame's CSP blocks), so an
 * ICC-based image uses its Alternate colour space. The corpus checks nothing asks for it.
 */
export const WASM_FILES = ['jbig2.wasm', 'openjpeg.wasm'];
/** The licences of what is shipped (pdf.js: Apache-2.0; the WASM decoders: BSD), copied to licenses/. */
export const LICENSE_FILES = ['LICENSE', 'wasm/LICENSE_JBIG2', 'wasm/LICENSE_PDFJS_JBIG2', 'wasm/LICENSE_OPENJPEG', 'wasm/LICENSE_PDFJS_OPENJPEG'];

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(here, '../..');

/**
 * The rewrites (council ruling 2, guard sites approved 7 Dec). Each is anchored on a context
 * string that occurs exactly once in the pinned input, and the build fails unless it does.
 * Every one removes a way to load or evaluate code by address; none is reachable with the
 * viewer's settings.
 */
export const WORKER_REWRITES = [
  // W1, W2: the JBIG2 and OpenJPEG Emscripten glue read their own address (a SyntaxError in a
  // classic worker). It is only passed to `new URL(".", a)` in a try; WASM bytes come through
  // BinaryDataFactory.
  {
    name: 'W1 JBig2 glue import.meta.url',
    find: 'async function JBig2(e={}){var t=e,quit_=(e,t)=>{throw t},a=import.meta.url;',
    replace: 'async function JBig2(e={}){var t=e,quit_=(e,t)=>{throw t},a=self.location.href;',
    count: 1,
  },
  {
    name: 'W2 OpenJPEG glue import.meta.url',
    find: 'async function OpenJPEG(e={}){var t=e,a=import.meta.url;',
    replace: 'async function OpenJPEG(e={}){var t=e,a=self.location.href;',
    count: 1,
  },
  // W3: WasmImage's JS-decoder fallback loads a script by address when WASM fails. It rejects
  // instead; the image then reports "Unable to decode image" and the frame shows the notice.
  {
    name: 'W3 WasmImage JS fallback import(',
    find: 'const{default:t}=await(import(\n/*webpackIgnore: true*/\n/*@vite-ignore*/\n`${WasmImage.#R}${this._noWasmFilename}`))',
    replace: 'const{default:t}=await(Promise.reject(new Error("deft: no JS image decoder")))',
    count: 1,
  },
];
export const MAIN_REWRITES = [
  // M1: Node-only canvas factory (never chosen in a browser).
  {
    name: 'M1 NodeCanvasFactory import.meta.url',
    find: 'process.getBuiltinModule("module").createRequire(import.meta.url)("@napi-rs/canvas")',
    replace: 'process.getBuiltinModule("module").createRequire("about:invalid")("@napi-rs/canvas")',
    count: 1,
  },
  // M2: the cross-origin workerSrc wrapper's blob text (the viewer never sets workerSrc).
  {
    name: 'M2 cross-origin workerSrc wrapper',
    find: 'const e=`await import("${new URL(t,window.location).href}");`;',
    replace: 'const e=`throw 0;("${new URL(t,window.location).href}");`;',
    count: 1,
  },
  // M3: the fake-worker loader (the viewer always passes its own worker port).
  {
    name: 'M3 fake worker import(',
    find: 'return(await(import(\n/*webpackIgnore: true*/\n/*@vite-ignore*/\nthis.workerSrc))).WorkerMessageHandler',
    replace: 'return(await(Promise.reject(new Error("deft: no fake worker")))).WorkerMessageHandler',
    count: 1,
  },
];
/** Nothing that loads or evaluates code by address or string may be left (zero matches). */
export const FORBIDDEN = [
  { name: 'import.meta', pattern: /import\s*\.\s*meta/ },
  { name: 'import(', pattern: /\bimport\s*\(/ },
  { name: 'eval(', pattern: /\beval\s*\(/ },
  { name: 'Function(', pattern: /\bFunction\s*\(/ },
  { name: 'importScripts', pattern: /importScripts/ },
];

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const cspHash = (text) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

/** Applies each rewrite, failing unless it matched exactly `count` times. */
export function rewrite(code, rewrites, label) {
  let out = code;
  for (const r of rewrites) {
    const found = out.split(r.find).length - 1;
    if (found !== r.count) throw new Error(`${label}: "${r.name}" found ${found} times, pinned ${r.count}`);
    out = out.split(r.find).join(r.replace);
  }
  return out;
}

export function assertClean(code, label) {
  for (const f of FORBIDDEN) {
    const m = f.pattern.exec(code);
    if (m) throw new Error(`${label}: ${f.name} left at ${m.index}: ${code.slice(Math.max(0, m.index - 60), m.index + 60)}`);
  }
  return code;
}

/** Replaces the module's final `export{a as b,c}` with `<assignTo>={b:a,c:c};`. */
export function unexport(code, assignTo) {
  const at = code.lastIndexOf('export{');
  if (at < 0) throw new Error('no export statement');
  const close = code.indexOf('}', at);
  const pairs = code.slice(at + 'export{'.length, close).split(',').map((s) => s.trim()).filter(Boolean).map((entry) => {
    const [local, exported] = entry.split(/\s+as\s+/);
    return `${JSON.stringify(exported ?? local)}:${local}`;
  });
  const rest = code.slice(close + 1).replace(/^;?\s*(\/\/# sourceMappingURL=\S+)?\s*$/, '');
  if (rest.trim()) throw new Error(`unexpected code after export: ${rest.slice(0, 80)}`);
  if (/\bexport\s*[{*]|\bexport\s+(default|const|let|var|function|class)\b/.test(code.slice(0, at))) throw new Error('more than one export');
  return `${code.slice(0, at)}${assignTo}={${pairs.join(',')}};`;
}

const lf = (name, text) => {
  // An inline script's hash is over its LF text (HTML parsing normalises CRLF).
  const out = text.replace(/\r\n?/g, '\n');
  if (/<\/script/i.test(out)) throw new Error(`${name} contains </script`);
  return out;
};

export const FRAME_STYLE = [
  ':root{color-scheme:light;--deft-pdf-bg:#e8e8ea}',
  ':root[data-theme="dark"]{color-scheme:dark;--deft-pdf-bg:#1b1b1f}',
  'html,body{margin:0;background:var(--deft-pdf-bg)}',
  '#pages{display:flex;flex-direction:column;align-items:center;gap:8px;padding:8px 0}',
  '.page{position:relative;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);overflow:hidden}',
  '.page canvas{display:block}',
  '.textLayer{position:absolute;inset:0;overflow:clip;line-height:1;text-align:initial;transform-origin:0 0;z-index:0}',
  '.textLayer :is(span,br){color:transparent;position:absolute;white-space:pre;cursor:text;transform-origin:0% 0%}',
  '.textLayer ::selection{background:rgba(0,90,200,.3)}',
].join('');

/** The frame's own policy (its srcdoc also inherits the app's): hash-only scripts, no connections. */
export function frameCsp(scriptHash, styleHash) {
  return [
    "default-src 'none'",
    `script-src ${scriptHash} 'wasm-unsafe-eval'`,
    'worker-src blob:',
    "connect-src 'none'",
    'img-src blob: data:',
    'font-src data:',
    `style-src ${styleHash}`,
    "object-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

export function build(outDir = path.join(web, 'public', 'pdf-viewer', PDFJS_VERSION)) {
  const require = createRequire(path.join(web, 'package.json'));
  const pkg = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const version = JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8')).version;
  if (version !== PDFJS_VERSION) throw new Error(`pdfjs-dist is ${version}, pinned ${PDFJS_VERSION}`);
  const input = {};
  for (const [file, expected] of Object.entries(PINNED)) {
    const bytes = readFileSync(path.join(pkg, file));
    const actual = sha256(bytes);
    if (actual !== expected) throw new Error(`${file} is ${actual}, pinned ${expected}`);
    input[file] = bytes.toString('utf8');
  }

  const prelude = lf('worker-prelude.js', readFileSync(path.join(here, 'worker-prelude.js'), 'utf8'));
  const worker = assertClean(prelude + rewrite(unexport(input['build/pdf.worker.min.mjs'], 'globalThis.pdfjsWorker'), WORKER_REWRITES, 'worker'), 'worker');
  const check = lf('frame-check.js', readFileSync(path.join(here, 'frame-check.js'), 'utf8'));
  const boot = lf('frame-boot.js', readFileSync(path.join(here, 'frame-boot.js'), 'utf8'));
  const main = assertClean(lf('frame module', `${check}\n${rewrite(unexport(input['build/pdf.min.mjs'], 'const pdfjsLib'), MAIN_REWRITES, 'main')}\n${boot}`), 'frame module');
  const csp = frameCsp(cspHash(main), cspHash(FRAME_STYLE));
  const frame = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">`
    + `<meta name="referrer" content="no-referrer"><style>${FRAME_STYLE}</style></head><body><div id="pages"></div>`
    + `<script type="module">${main}</script></body></html>`;

  rmSync(outDir, { recursive: true, force: true });
  for (const dir of ['wasm', 'standard_fonts', 'cmaps', 'licenses']) mkdirSync(path.join(outDir, dir), { recursive: true });
  // Served beside the files they cover; never in the asset map, so the frame cannot ask for them.
  for (const file of LICENSE_FILES) copyFileSync(path.join(pkg, file), path.join(outDir, 'licenses', path.basename(file)));
  writeFileSync(path.join(outDir, 'frame.html'), frame);
  writeFileSync(path.join(outDir, 'worker.js'), worker);
  const assets = { worker: { 'worker.js': 'worker.js' }, wasmUrl: {}, standardFontDataUrl: {}, cMapUrl: {} };
  for (const name of WASM_FILES) {
    copyFileSync(path.join(pkg, 'wasm', name), path.join(outDir, 'wasm', name));
    assets.wasmUrl[name] = `wasm/${name}`;
  }
  for (const name of readdirSync(path.join(pkg, 'standard_fonts')).filter((n) => /\.(pfb|ttf)$/.test(n)).sort()) {
    copyFileSync(path.join(pkg, 'standard_fonts', name), path.join(outDir, 'standard_fonts', name));
    assets.standardFontDataUrl[name] = `standard_fonts/${name}`;
  }
  for (const name of readdirSync(path.join(pkg, 'cmaps')).filter((n) => n.endsWith('.bcmap')).sort()) {
    copyFileSync(path.join(pkg, 'cmaps', name), path.join(outDir, 'cmaps', name));
    assets.cMapUrl[name] = `cmaps/${name}`;
  }
  const manifest = { version: PDFJS_VERSION, frameSha256: sha256(frame), csp, assets };
  writeFileSync(path.join(outDir, 'assets.json'), JSON.stringify(manifest, null, 1));
  return { outDir, manifest, frameBytes: frame.length, workerBytes: worker.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = build(process.argv[2] ? path.resolve(process.argv[2]) : undefined);
  const count = (kind) => Object.keys(result.manifest.assets[kind]).length;
  console.log(`pdf-viewer ${PDFJS_VERSION}: frame ${(result.frameBytes / 1024).toFixed(0)} KB, worker ${(result.workerBytes / 1024).toFixed(0)} KB, `
    + `${count('wasmUrl')} wasm, ${count('standardFontDataUrl')} fonts, ${count('cMapUrl')} cMaps -> ${path.relative(process.cwd(), result.outDir)}`);
}
