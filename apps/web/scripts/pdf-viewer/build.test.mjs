// The PDF viewer generator (build.mjs): the build guard of council ruling 2 and the exact
// asset map of B2. node --test apps/web/scripts/pdf-viewer/build.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FORBIDDEN, LICENSE_FILES, MAIN_REWRITES, PDFJS_VERSION, PINNED, WASM_FILES, WORKER_REWRITES, assertClean, build, frameCsp, rewrite, sha256, unexport,
} from './build.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(here, '../..');
const require = createRequire(path.join(web, 'package.json'));
const pkg = path.dirname(require.resolve('pdfjs-dist/package.json'));

const out = mkdtempSync(path.join(tmpdir(), 'deft-pdf-viewer-'));
test.after(() => rmSync(out, { recursive: true, force: true }));
const result = build(out);
const frame = readFileSync(path.join(out, 'frame.html'), 'utf8');
const worker = readFileSync(path.join(out, 'worker.js'), 'utf8');
const manifest = JSON.parse(readFileSync(path.join(out, 'assets.json'), 'utf8'));
const moduleText = frame.slice(frame.indexOf('<script type="module">') + '<script type="module">'.length, frame.lastIndexOf('</script>'));

test('pdfjs-dist is exactly the pinned version, in package.json and installed', () => {
  const webPkg = JSON.parse(readFileSync(path.join(web, 'package.json'), 'utf8'));
  assert.equal(webPkg.dependencies['pdfjs-dist'], PDFJS_VERSION, 'an exact version, no range');
  assert.equal(JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8')).version, PDFJS_VERSION);
  for (const [file, hash] of Object.entries(PINNED)) assert.equal(sha256(readFileSync(path.join(pkg, file))), hash, file);
});

test('the parent host asks for the same version the generator builds', () => {
  const host = readFileSync(path.join(web, 'src/lib/pdf-viewer/host.ts'), 'utf8');
  assert.match(host, new RegExp(`export const PDF_VIEWER_VERSION = '${PDFJS_VERSION.replaceAll('.', '\\.')}';`));
  // The host's page limit (past it, the notice shows) is the frame's layout limit.
  const frameLimit = /const MAX_PAGES_SHOWN = ([0-9_]+);/.exec(readFileSync(path.join(here, 'frame-boot.js'), 'utf8'))?.[1];
  const hostLimit = /export const PDF_MAX_PAGES_SHOWN = ([0-9_]+);/.exec(host)?.[1];
  assert.ok(frameLimit && hostLimit, 'both page limits are found');
  assert.equal(Number(hostLimit.replaceAll('_', '')), Number(frameLimit.replaceAll('_', '')));
});

test('each rewrite is anchored on a context found exactly once in the pinned input, and anything else fails the build', () => {
  const workerIn = unexport(readFileSync(path.join(pkg, 'build/pdf.worker.min.mjs'), 'utf8'), 'globalThis.pdfjsWorker');
  const mainIn = unexport(readFileSync(path.join(pkg, 'build/pdf.min.mjs'), 'utf8'), 'const pdfjsLib');
  assert.deepEqual(WORKER_REWRITES.map((r) => r.name.slice(0, 2)), ['W1', 'W2', 'W3']);
  assert.deepEqual(MAIN_REWRITES.map((r) => r.name.slice(0, 2)), ['M1', 'M2', 'M3']);
  for (const [rewrites, input] of [[WORKER_REWRITES, workerIn], [MAIN_REWRITES, mainIn]]) {
    for (const r of rewrites) {
      assert.equal(r.count, 1, r.name);
      assert.equal(input.split(r.find).length - 1, 1, r.name);
      // The replacement removes the site: it holds none of the forbidden patterns.
      for (const f of FORBIDDEN) assert.equal(f.pattern.test(r.replace), false, `${r.name}: ${f.name}`);
    }
  }
  // The pinned inputs hold exactly the sites the rewrites remove (the orchestrator's count, 7 Dec).
  const count = (code, re) => (code.match(new RegExp(re.source, 'g')) ?? []).length;
  assert.equal(count(workerIn, FORBIDDEN[0].pattern), 2);
  assert.equal(count(workerIn, FORBIDDEN[1].pattern), 1);
  assert.equal(count(mainIn, FORBIDDEN[0].pattern), 1);
  assert.equal(count(mainIn, FORBIDDEN[1].pattern), 2);
  for (const code of [workerIn, mainIn]) for (const f of FORBIDDEN.slice(2)) assert.equal(count(code, f.pattern), 0, f.name);
  // A context found twice, or not at all, is a build failure, not a silent pass.
  const w1 = WORKER_REWRITES[0].find;
  assert.throws(() => rewrite(`${workerIn}\n${w1}`, WORKER_REWRITES, 'worker'), /W1 .* found 2 times, pinned 1/);
  assert.throws(() => rewrite(workerIn.replace(w1, 'x'), WORKER_REWRITES, 'worker'), /W1 .* found 0 times, pinned 1/);
  assert.throws(() => rewrite(mainIn.replace(MAIN_REWRITES[0].find, 'x'), MAIN_REWRITES, 'main'), /M1 .* found 0 times, pinned 1/);
});

test('no import.meta, import(, eval(, Function( or importScripts is left in the worker or the frame module', () => {
  assert.deepEqual(FORBIDDEN.map((f) => f.name), ['import.meta', 'import(', 'eval(', 'Function(', 'importScripts']);
  for (const [label, code] of [['worker', worker], ['frame module', moduleText]]) {
    for (const f of FORBIDDEN) assert.equal(f.pattern.test(code), false, `${label}: ${f.name}`);
  }
  // The guard itself catches each one.
  for (const bad of ['x=import.meta.url', 'x=import . meta', 'import ("a")', 'import(\n"a")', 'eval ("1")', 'new Function("1")', 'Function ("1")', 'importScripts("a")', 'self.importScripts']) {
    assert.throws(() => assertClean(`a;${bad};b`, 'probe'), /left at/, bad);
  }
  // `new FunctionBasedShading` (pdf.js) is a word, not a call of Function.
  assert.doesNotThrow(() => assertClean('new FunctionBasedShading(a)', 'probe'));
});

test('the frame is one hashed inline module under a hash-only policy with no connections', () => {
  const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(frame)?.[1];
  assert.ok(csp);
  assert.equal(csp, manifest.csp);
  const scriptHash = `'sha256-${createHash('sha256').update(moduleText, 'utf8').digest('base64')}'`;
  const style = /<style>([^<]*)<\/style>/.exec(frame)?.[1] ?? '';
  const styleHash = `'sha256-${createHash('sha256').update(style, 'utf8').digest('base64')}'`;
  assert.equal(csp, frameCsp(scriptHash, styleHash));
  const directives = Object.fromEntries(csp.split('; ').map((d) => { const [k, ...v] = d.split(' '); return [k, v.join(' ')]; }));
  assert.equal(directives['default-src'], "'none'");
  assert.equal(directives['script-src'], `${scriptHash} 'wasm-unsafe-eval'`);
  assert.equal(directives['connect-src'], "'none'");
  assert.equal(directives['worker-src'], 'blob:');
  // S3: no nested frame may hand back what frame-check.js removes.
  assert.equal(directives['frame-src'], "'none'");
  assert.equal(directives['child-src'], "'none'");
  for (const value of Object.values(directives)) assert.doesNotMatch(value, /'unsafe-inline'|'unsafe-eval'|https?:|\*/);
  assert.equal((frame.match(/<script/g) ?? []).length, 1, 'one script');
  assert.match(frame, /<meta name="referrer" content="no-referrer">/);
  assert.equal(manifest.frameSha256, sha256(frame));
  assert.ok(result.frameBytes > 0 && result.workerBytes > 0);
});

test('the worker starts with the warning channel and image probe, before pdf.js', () => {
  const prelude = readFileSync(path.join(here, 'worker-prelude.js'), 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(worker.startsWith(prelude));
  assert.match(worker, /globalThis\.pdfjsWorker=\{/);
  // The worker says 'unsupported' before pdf.js runs where the built-ins pdf.js needs are missing.
  const unsupportedAt = prelude.indexOf("deftViewer: 'unsupported'");
  const probeAt = prelude.indexOf('new OffscreenCanvas');
  assert.ok(unsupportedAt >= 0 && probeAt >= 0, 'both markers are there');
  assert.ok(unsupportedAt < probeAt);
});

test('the frame module checks for the built-ins pdf.js needs before pdf.js runs', () => {
  const check = readFileSync(path.join(here, 'frame-check.js'), 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(moduleText.startsWith(check));
  for (const name of ['Map.prototype.getOrInsertComputed', 'Uint8Array.prototype.toHex']) {
    assert.ok(check.includes(name), name);
    assert.ok(readFileSync(path.join(here, 'worker-prelude.js'), 'utf8').includes(name), `worker: ${name}`);
  }
});

test('the asset map is exact: the worker, two WASM files, the standard fonts and the real cMap list', () => {
  assert.deepEqual(Object.keys(manifest).sort(), ['assets', 'csp', 'frameSha256', 'version']);
  assert.equal(manifest.version, PDFJS_VERSION);
  assert.deepEqual(Object.keys(manifest.assets).sort(), ['cMapUrl', 'standardFontDataUrl', 'wasmUrl', 'worker']);
  assert.deepEqual(manifest.assets.worker, { 'worker.js': 'worker.js' });
  assert.deepEqual(WASM_FILES, ['jbig2.wasm', 'openjpeg.wasm']);
  assert.deepEqual(manifest.assets.wasmUrl, Object.fromEntries(WASM_FILES.map((n) => [n, `wasm/${n}`])));
  // quickjs-eval.wasm (scripting) and qcms_bg.wasm (never asked: useWorkerFetch is off) are not shipped.
  assert.deepEqual(readdirSync(path.join(out, 'wasm')).sort(), WASM_FILES);
  const cmaps = readdirSync(path.join(pkg, 'cmaps')).filter((n) => n.endsWith('.bcmap')).sort();
  assert.deepEqual(Object.keys(manifest.assets.cMapUrl), cmaps);
  assert.ok(cmaps.length > 100);
  const fonts = readdirSync(path.join(pkg, 'standard_fonts')).filter((n) => /\.(pfb|ttf)$/.test(n)).sort();
  assert.deepEqual(Object.keys(manifest.assets.standardFontDataUrl), fonts);
  for (const [kind, map] of Object.entries(manifest.assets)) {
    for (const [name, rel] of Object.entries(map)) {
      assert.equal(path.basename(rel), name, `${kind}/${name}`);
      assert.deepEqual(readFileSync(path.join(out, rel)), kind === 'worker' ? Buffer.from(worker) : readFileSync(path.join(pkg, rel.startsWith('wasm/') ? 'wasm' : kind === 'cMapUrl' ? 'cmaps' : 'standard_fonts', name)));
    }
  }
});

test('the licences of what is shipped are shipped beside it, outside the asset map', () => {
  for (const file of LICENSE_FILES) {
    assert.deepEqual(readFileSync(path.join(out, 'licenses', path.basename(file))), readFileSync(path.join(pkg, file)), file);
  }
  for (const map of Object.values(manifest.assets)) for (const rel of Object.values(map)) assert.doesNotMatch(rel, /^licenses\//);
});

test('the built files stay out of git', () => {
  const ignore = readFileSync(path.resolve(web, '../../.gitignore'), 'utf8');
  assert.match(ignore, /^apps\/web\/public\/pdf-viewer\/$/m);
});
