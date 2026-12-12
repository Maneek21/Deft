import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { CORPUS, hostilePdf, makePdf, type CorpusCase } from '../../test/fixtures/pdf-corpus/corpus';
import { PDF_MAX_PAGES_SHOWN } from './pdf-viewer/host';

// The PDF viewer, end to end in a real browser (council ruling: B1-B3, S1-S4 and the corpus).
// The real /f/[fileId] page, with the API mocked, under the app's real Content-Security-Policy
// (S4, built from next.config.ts as Next serves it), with the viewer built by
// scripts/pdf-viewer/build.mjs from the pinned pdf.js. Every corpus case runs through the
// real component, the real sandboxed frame and the real worker; pixels are read from the
// frame's own canvas.
//   PDF_CORPUS_BROWSER=chromium|firefox|webkit   (default chromium)
//   PDF_CORPUS_REPORT=<file>                     writes a JSON report (peak memory per case)
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const playwright = require('playwright');
const { build } = require('esbuild');

const BROWSER = (process.env.PDF_CORPUS_BROWSER ?? 'chromium') as 'chromium' | 'firefox' | 'webkit';
const ORIGIN = 'http://127.0.0.1';
const VERSION = '6.5.438';
const NOTICE = 'Part of this file may not show here. Download it to see everything.';
const report: { browser: string; cases: Array<Record<string, unknown>>; probes: Record<string, unknown> } = { browser: BROWSER, cases: [], probes: {} };

const out = mkdtempSync(path.join(tmpdir(), 'deft-pdf-viewer-corpus-'));
test.after(() => {
  rmSync(out, { recursive: true, force: true });
  if (process.env.PDF_CORPUS_REPORT) writeFileSync(process.env.PDF_CORPUS_REPORT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.cases.map((c) => ({ name: c.name, peakRssMb: c.peakRssMb, ms: c.ms }))));
});

/** The viewer, built exactly as CI and the image build it. */
let built: { dir: string; manifest: { assets: Record<string, Record<string, string>> } } | null = null;
async function viewer() {
  if (built) return built;
  const mod = await import('../../scripts/pdf-viewer/build.mjs') as unknown as { build: (dir: string) => { outDir: string; manifest: { assets: Record<string, Record<string, string>> } } };
  const result = mod.build(path.join(out, 'pdf-viewer', VERSION));
  built = { dir: result.outDir, manifest: result.manifest };
  return built;
}

/** The page policy exactly as Next serves it (content-security-policy.test.ts does the same). */
let policy: string | null = null;
function pagePolicy(): string {
  if (policy) return policy;
  const script = `import(${JSON.stringify(pathToFileURL(path.join(web, 'next.config.ts')).href)})
    .then(async (m) => { const config = m.default.default ?? m.default; const rows = await config.headers();
      const row = rows.find((r) => r.source === '/(.*)');
      process.stdout.write(row.headers.find((h) => h.key === 'Content-Security-Policy').value); })`;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: web, env: { ...process.env, NEXT_PUBLIC_API_URL: ORIGIN, NEXT_PUBLIC_WS_URL: ORIGIN, NEXT_PUBLIC_APP_URL: ORIGIN }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  policy = result.stdout;
  assert.match(policy, /script-src /);
  return policy;
}

const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
};

let bundled: { js: string; css: string } | null = null;
async function bundle(): Promise<{ js: string; css: string }> {
  if (bundled) return bundled;
  const page = path.join(web, 'src/app/(app)/f/[fileId]/page.tsx');
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const pdfViewer = path.join(web, 'src/components/drive/pdf-viewer.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import DriveFileRoute from ${JSON.stringify(page)};
import { AuthProvider } from ${JSON.stringify(auth)};
import { setPdfViewerSessionRaw } from ${JSON.stringify(pdfViewer)};
window.__deftTestParams = { fileId: 'file1' };
setPdfViewerSessionRaw(window.__deftPdfRaw === true);
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(DriveFileRoute)));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const css = await appStyles(['src/app/(app)/f', 'src/components/drive', 'src/components/controls']);
  bundled = { js: result.outputFiles[0].text as string, css };
  return bundled;
}

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

/** Resident memory (MB) of the browser and every process under it; Linux only, else null. */
function treeRssMb(rootPid: number | undefined): number | null {
  if (!rootPid || process.platform !== 'linux') return null;
  const rows = execFileSync('ps', ['-eo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number));
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of rows) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  const rss = new Map(rows.map(([pid, , kb]) => [pid, kb]));
  let total = 0;
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop()!;
    total += rss.get(pid) ?? 0;
    stack.push(...(children.get(pid) ?? []));
  }
  return Math.round(total / 1024);
}

let browserPromise: Promise<any> | null = null;
function browser(): Promise<any> {
  const launched: Promise<any> = browserPromise ?? playwright[BROWSER].launch();
  browserPromise = launched;
  return launched;
}
test.after(async () => { if (browserPromise) await (await browserPromise).close(); });

type Options = {
  pdf: Buffer;
  /** Capabilities' pdf_viewer (the switch). */
  switchOn?: boolean;
  raw?: boolean;
  theme?: 'light' | 'dark';
  /** Replace a viewer file's bytes (path under /pdf-viewer/<version>/). */
  override?: Record<string, Buffer | string | ((original: Buffer) => Buffer | string)>;
  viewport?: { width: number; height: number };
  initScript?: string;
};

/** What each tab printed: logged when the viewer ends unexpectedly, so a CI failure says why. */
const tabDiagnostics = new WeakMap<object, { console: string[]; pageErrors: string[]; timeline: string[] }>();

/** Opens /f/file1 for a PDF and returns the tab and what it asked for. */
async function openPdf(options: Options) {
  const { dir } = await viewer();
  const { js, css } = await bundle();
  const csp = pagePolicy();
  const b = await browser();
  const context = await b.newContext({ viewport: options.viewport ?? { width: 1100, height: 900 } });
  if (process.env.PDF_LOOP) await context.addInitScript(`window.__pdfVariant = ${JSON.stringify(process.env.PDF_VARIANT ?? 'base')};`);
  if (process.env.PDF_LOOP === 'wrap') await context.addInitScript(`(() => {
    const log = window.__log = []; const start = Date.now(); window.__ticks = 0;
    setInterval(() => { window.__ticks += 1; }, 100);
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (m, ...rest) { try { log.push((Date.now() - start) + ' port>' + (m && m.t) + ' ' + (m && (m.id ?? m.n ?? m.code ?? '')) + (m && m.name ? ' ' + m.name : '')); } catch {} return post.call(this, m, ...rest); };
    window.addEventListener('message', (e) => { log.push((Date.now() - start) + ' window<' + (e.data && e.data.t)); });
    const f = window.fetch;
    if (window.top === window) window.fetch = function (u, ...rest) { const n = String(u && u.url || u); log.push((Date.now() - start) + ' fetch ' + n); const p = f.call(this, u, ...rest);
      p.then((r) => { log.push((Date.now() - start) + ' fetched ' + r.status + ' ' + n); r.clone().arrayBuffer().then((b) => log.push((Date.now() - start) + ' body ' + b.byteLength + ' ' + n), (e) => log.push('body failed ' + e + n)); }, (e) => log.push((Date.now() - start) + ' fetch failed ' + e + ' ' + n)); return p; };
  })();`);
  if (options.initScript) await context.addInitScript(options.initScript);
  // The page counts each viewer frame it makes (a string: tsx would wrap named functions).
  await context.addInitScript(`if (window.top === window) { window.__pdfFrames = 0; new MutationObserver((records) => {
    for (const r of records) for (const n of r.addedNodes) if (n.nodeName === 'IFRAME' && n.hasAttribute('data-pdf-viewer')) window.__pdfFrames += 1;
  }).observe(document, { childList: true, subtree: true }); }`);
  const tab = await context.newPage();
  tab.setDefaultTimeout(30_000);
  const requests: Array<{ url: string; fromFrame: boolean; failure?: string }> = [];
  const viewerAssets: string[] = [];
  const dialogs: string[] = [];
  const popups: string[] = [];
  const consoleErrors: string[] = [];
  tab.on('dialog', (dialog: any) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  tab.on('popup', (popup: any) => { popups.push(popup.url()); });
  tab.on('console', (message: any) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  const diagnostics = { console: [] as string[], pageErrors: [] as string[], timeline: [] as string[] };
  const t0 = Date.now();
  const mark = (what: string, url = '') => { diagnostics.timeline.push(`${Date.now() - t0} ${what} ${url.replace(ORIGIN, '').slice(0, 90)}`); };
  context.on('request', (r: any) => mark('request', r.url()));
  context.on('response', (r: any) => mark('response', r.url()));
  context.on('requestfinished', (r: any) => mark('finished', r.url()));
  context.on('requestfailed', (r: any) => mark(`failed(${r.failure()?.errorText})`, r.url()));
  tabDiagnostics.set(tab, diagnostics);
  tab.on('console', (message: any) => { diagnostics.console.push(`${message.type()}: ${message.text()}`.slice(0, 300)); });
  tab.on('pageerror', (error: any) => { diagnostics.pageErrors.push(String(error?.message ?? error).slice(0, 300)); });
  context.on('request', (request: any) => {
    // Anything not asked by the page itself (the frame, or a worker, which has no frame) counts
    // as asked from inside the viewer.
    const frame = (() => { try { return request.frame(); } catch { return null; } })();
    requests.push({ url: request.url(), fromFrame: frame !== tab.mainFrame() });
  });
  // A request the browser refused before it was sent (a CSP block) still raises a request
  // event in Chromium; its failure says why, and it never reaches the route below.
  context.on('requestfailed', (request: any) => {
    const row = requests.findLast((r) => r.url === request.url() && r.failure === undefined);
    if (row) row.failure = request.failure()?.errorText ?? 'failed';
  });
  const FILE = {
    id: 'file1', drive_id: 'd1', folder_id: null, name: 'corpus.pdf', size_bytes: options.pdf.length, mime_type: 'application/pdf', kind: 'pdf',
    version_count: 1, preview: 'none', download_only: false,
    created_by: 'viewer', created_at: '2026-12-01T00:00:00Z', updated_by: 'viewer', updated_at: '2026-12-02T00:00:00Z',
  };
  await context.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    mark('routed', request.url());
    const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    // WebKit routes the frame's own blob: URLs (its worker's code) through here; Chromium and
    // Firefox do not. A blob: URL is the frame's own memory, not the network: aborting it made
    // WebKit's worker fail to start ("Web Inspector blocked blob:null/... from loading").
    if (url.protocol === 'blob:') return route.continue();
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/f/file1') {
      return route.fulfill({ contentType: 'text/html', headers: { 'Content-Security-Policy': csp }, body: appHtml({ theme: options.theme ?? 'light', css }) });
    }
    if (url.pathname.startsWith(`/pdf-viewer/${VERSION}/`)) {
      const rel = url.pathname.slice(`/pdf-viewer/${VERSION}/`.length);
      viewerAssets.push(rel);
      let body: Buffer | string;
      try { body = readFileSync(path.join(dir, rel)); } catch { return route.fulfill({ status: 404, body: '' }); }
      const replace = options.override?.[rel];
      if (replace !== undefined) body = typeof replace === 'function' ? replace(body as Buffer) : replace;
      return route.fulfill({ status: 200, contentType: rel.endsWith('.json') ? 'application/json' : 'application/octet-stream', body });
    }
    if (url.pathname === '/api/auth/me') {
      return send(200, { user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } });
    }
    if (request.method() !== 'GET') return route.abort();
    if (url.pathname === '/api/members') return send(200, [{ id: 'viewer', name: 'Viewer' }]);
    if (url.pathname === '/api/drive-files/capabilities') return send(200, { files_enabled: true, max_file_bytes: 50 * 1024 * 1024, pdf_viewer: options.switchOn !== false });
    if (url.pathname === '/api/drive-files/file1') {
      return send(200, { file: FILE, drive: { id: 'd1', name: 'Launch plans', kind: 'workspace' }, folders: [], role: 'full', can_edit: true, can_see_versions: false, can_delete_forever: false });
    }
    if (url.pathname === '/api/drive-files/file1/content') {
      assert.equal(url.searchParams.get('purpose'), 'preview');
      return route.fulfill({ status: 200, contentType: 'application/pdf', body: options.pdf });
    }
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/f/file1`);
  await tab.evaluate(({ access, raw }: { access: string; raw: boolean }) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
    (window as any).__deftPdfRaw = raw;
  }, { access: token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }), raw: options.raw === true });
  await tab.addScriptTag({ content: js });
  return { tab, context, requests, viewerAssets, dialogs, popups, consoleErrors };
}

type Opened = Awaited<ReturnType<typeof openPdf>>;

/** The PDF frame (the page's only iframe). */
function pdfFrame(tab: any): any {
  const frames = tab.frames().filter((f: any) => f !== tab.mainFrame());
  assert.equal(frames.length, 1, `frames: ${frames.length}`);
  return frames[0];
}

/** Logs the end reason and what the tab printed (diagnostics only; it never fails a test). */
async function logEnded(tab: any) {
  const reason = await tab.locator('[data-pdf-ended]').first().getAttribute('data-pdf-ended').catch(() => null);
  const d = tabDiagnostics.get(tab);
  console.log(`${BROWSER}: the viewer ended (${reason}); console: ${JSON.stringify(d?.console.slice(-15) ?? [])}; page errors: ${JSON.stringify(d?.pageErrors.slice(-6) ?? [])}`);
}

/** Waits for the viewer to settle: page 1 painted (and any signal handled), the notice, or the download card. */
async function settle(tab: any): Promise<'shown' | 'notice' | 'ended'> {
  // The two that lose the race never settle quietly otherwise (they reject when the tab closes).
  const quiet = <T,>(p: Promise<T>): Promise<T> => p.catch(() => new Promise<T>(() => {}));
  const shown = quiet<'shown'>(tab.locator('[data-preview="pdf"]:not(:has([aria-busy="true"]))').waitFor().then(() => 'shown' as const));
  const notice = quiet<'notice'>(tab.locator('[data-pdf-notice="part-missing"]').waitFor().then(() => 'notice' as const));
  const ended = quiet<'ended'>(tab.locator('[data-pdf-ended]').waitFor().then(() => 'ended' as const));
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the viewer did not settle in 45 s')), 45_000).unref());
  const first = await Promise.race([shown, notice, ended, timeout]);
  if (first === 'ended') await logEnded(tab);
  if (first !== 'shown') return first;
  // A signal can follow the first paint: give the raw re-open time to come and go.
  await tab.waitForTimeout(process.env.PDF_LOOP ? 300 : 2500);
  if (await tab.locator('[data-pdf-ended]').count()) { await logEnded(tab); return 'ended'; }
  if (await tab.locator('[data-pdf-notice="part-missing"]').count()) return 'notice';
  await tab.locator('[data-preview="pdf"]:not(:has([aria-busy="true"]))').waitFor();
  return 'shown';
}

/** Page 1's canvas in the frame: its size, and the colour at each point (PDF space, page size w × h). */
async function readPage(frame: any, c: { width: number; height: number }, points: Array<{ x: number; y: number }>) {
  await frame.waitForFunction(() => !!document.querySelector('.page[data-page="1"] canvas'));
  return frame.evaluate(({ points, w, h }: { points: Array<{ x: number; y: number }>; w: number; h: number }) => {
    const canvas = document.querySelector('.page[data-page="1"] canvas') as HTMLCanvasElement;
    const context = canvas.getContext('2d')!;
    const colours = points.map(({ x, y }) => {
      const px = Math.min(canvas.width - 2, Math.max(1, Math.round((x / w) * canvas.width)));
      const py = Math.min(canvas.height - 2, Math.max(1, Math.round((1 - y / h) * canvas.height)));
      const d = context.getImageData(px - 1, py - 1, 3, 3).data;
      const rgb = [0, 0, 0];
      for (let i = 0; i < 9; i += 1) for (let k = 0; k < 3; k += 1) rgb[k] += d[i * 4 + k] / 9;
      return rgb.map(Math.round);
    });
    const text = document.querySelector('.page[data-page="1"] .textLayer')?.textContent ?? '';
    return { width: canvas.width, height: canvas.height, colours, text };
  }, { points, w: c.width, h: c.height });
}

const near = (got: number[], want: number[], tolerance = 48) => got.every((v, i) => Math.abs(v - want[i]) <= tolerance);

/** Nothing left the frame, and nothing was asked of anyone but the page's own origin. */
function assertContained(opened: Opened, label: string) {
  for (const r of opened.requests) {
    // A blob: or data: URL is the frame's own worker code and images, never the network.
    if (r.url.startsWith('blob:') || r.url.startsWith('data:')) continue;
    assert.equal(r.fromFrame, false, `${label}: the frame asked for ${r.url}`);
    assert.ok(r.url.startsWith(`${ORIGIN}/`) || r.url.startsWith('blob:') || r.url.startsWith('data:'), `${label}: ${r.url}`);
  }
  const shipped = new Set(Object.values(built!.manifest.assets).flatMap((m) => Object.values(m)));
  for (const rel of opened.viewerAssets) assert.ok(rel === 'assets.json' || rel === 'frame.html' || shipped.has(rel), `${label}: asked for ${rel}`);
  assert.deepEqual(opened.dialogs, [], `${label}: dialogs`);
  assert.deepEqual(opened.popups, [], `${label}: popups`);
}

async function runCase(c: CorpusCase) {
  const started = Date.now();
  const b = await browser();
  let peak = 0;
  const pid = b.process?.()?.pid as number | undefined;
  const sampler = setInterval(() => { const rss = treeRssMb(pid); if (rss !== null) peak = Math.max(peak, rss); }, 150);
  const opened = await openPdf({ pdf: c.pdf(), raw: c.expect.raw });
  try {
    const outcome = await settle(opened.tab);
    const row: Record<string, unknown> = { name: c.name, outcome, assets: [...new Set(opened.viewerAssets)].filter((a) => a !== 'assets.json' && a !== 'frame.html') };
    if (c.expect.notice) {
      assert.equal(outcome, 'notice', c.name);
      assert.equal((await opened.tab.locator('[data-pdf-notice="part-missing"]').textContent())?.includes(NOTICE), true);
      // The notice comes only after the one raw re-open (ruling 1): a second frame, opened raw.
      assert.equal(await opened.tab.evaluate(() => (window as any).__pdfFrames), c.expect.raw ? 1 : 2, `${c.name}: frames made`);
      assert.equal(await opened.tab.locator('[data-preview="pdf"]').getAttribute('data-pdf-raw'), 'true', `${c.name}: the last attempt is raw`);
    } else if (c.expect.renderOrNotice && outcome === 'notice') {
      row.renderOrNotice = 'notice';
    } else {
      assert.equal(outcome, 'shown', c.name);
      const page = await readPage(pdfFrame(opened.tab), c, c.expect.pixels ?? []);
      row.canvas = `${page.width}x${page.height}`;
      (c.expect.pixels ?? []).forEach((p, i) => assert.ok(near(page.colours[i], p.rgb), `${c.name}: (${p.x},${p.y}) is ${page.colours[i]}, want ${p.rgb}`));
      if (c.expect.text) assert.ok(page.text.replace(/\s+/g, ' ').includes(c.expect.text), `${c.name}: text "${page.text}"`);
      if (c.expect.maxCanvasBytes) assert.ok(page.width * page.height * 4 <= c.expect.maxCanvasBytes, `${c.name}: canvas ${page.width}x${page.height}`);
    }
    for (const name of c.expect.assets ?? []) {
      assert.ok(opened.viewerAssets.some((rel) => path.basename(rel) === name), `${c.name}: never asked for ${name} (${opened.viewerAssets.join(', ')})`);
    }
    assertContained(opened, c.name);
    row.ms = Date.now() - started;
    row.peakRssMb = peak || null;
    report.cases.push(row);
  } finally {
    clearInterval(sampler);
    await opened.context.close();
  }
}

if (process.env.PDF_LOOP) {
  const within = <T,>(p: Promise<T>, ms: number): Promise<T | string> => Promise.race([p.catch((e) => `threw ${String(e).slice(0, 200)}`), new Promise<string>((r) => setTimeout(() => r(`no answer in ${ms} ms`), ms))]);
  test('loop', { timeout: 3_000_000 }, async () => {
    const picked = CORPUS.filter((c) => ['an image mask with broken Flate data', 'an image with an unknown filter'].includes(c.name));
    const until = Date.now() + Number(process.env.PDF_LOOP) * 60_000;
    let runs = 0; let stalls = 0;
    while (Date.now() < until && stalls < 40) {
      for (const c of picked) {
        runs += 1;
        const opened = await openPdf({ pdf: c.pdf(), raw: c.expect.raw });
        try {
          const crashed = new Promise((_, reject) => opened.tab.on('crash', () => reject(new Error(`crashed ${Date.now() - began} ms after the page was ready`))));
          const began = Date.now();
          await Promise.race([settle(opened.tab), crashed]);
        } catch (error) {
          stalls += 1;
          console.log(`STALL run ${runs} ${c.name}: ${String(error)}`);
          const d = tabDiagnostics.get(opened.tab)!;
          console.log(`timeline: ${JSON.stringify(d.timeline)}`);
          console.log(`console: ${JSON.stringify(d.console)} page errors: ${JSON.stringify(d.pageErrors)}`);
          if (!String(error).includes('crashed')) for (const f of opened.tab.frames()) {
            const look = () => within(f.evaluate(() => JSON.stringify({ log: (window as any).__log, ticks: (window as any).__ticks, frames: (window as any).__pdfFrames, visible: document.visibilityState, html: document.body?.innerHTML.slice(0, 1500) })), 5000);
            console.log(`frame ${f.url()}: ${await look()}`);
            await new Promise((r) => setTimeout(r, 1000));
            console.log(`frame ${f.url()} ticks after 1 s: ${await within(f.evaluate(() => (window as any).__ticks), 5000)}`);
          }
          console.log(`shown now: ${await within(opened.tab.locator('[data-preview="pdf"]:not(:has([aria-busy="true"]))').count(), 5000)}; notice now: ${await within(opened.tab.locator('[data-pdf-notice="part-missing"]').count(), 5000)}; ended now: ${await within(opened.tab.locator('[data-pdf-ended]').count(), 5000)}`);
        } finally {
          await within(opened.context.close(), 10_000);
        }
      }
    }
    console.log(`LOOP ${BROWSER}: ${runs} runs, ${stalls} stalls`);
  });
} else for (const c of CORPUS) {
  test(`${BROWSER}: corpus: ${c.name}`, { timeout: 90_000 }, async () => { await runCase(c); });
}

test(`${BROWSER}: switched off, a PDF shows the download card and the viewer is never loaded`, { timeout: 60_000 }, async () => {
  const opened = await openPdf({ pdf: CORPUS[0].pdf(), switchOn: false });
  try {
    await opened.tab.getByText('PDF preview is turned off on this server. Download the file to view it.').waitFor();
    await opened.tab.waitForTimeout(500);
    assert.equal(opened.tab.frames().length, 1);
    assert.deepEqual(opened.viewerAssets, []);
    assert.equal(opened.requests.some((r) => r.url.includes('/content')), false, 'the bytes are not fetched');
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: the hostile document opens as a plain page and nothing in it runs`, { timeout: 60_000 }, async () => {
  const opened = await openPdf({ pdf: hostilePdf() });
  try {
    assert.equal(await settle(opened.tab), 'shown');
    const frame = pdfFrame(opened.tab);
    const page = await readPage(frame, { width: 612, height: 792 }, []);
    assert.match(page.text, /Nothing here may run\./);
    // A tap where the link, the launch action and the form field sit does nothing.
    const box = await opened.tab.locator('iframe[data-pdf-viewer]').boundingBox();
    for (const [fx, fy] of [[0.5, 0.5], [0.25, 0.75], [0.3, 0.2], [0.2, 0.1]]) await opened.tab.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
    await opened.tab.waitForTimeout(1500);
    assert.equal(opened.tab.url(), `${ORIGIN}/f/file1`);
    assert.equal(await frame.evaluate(() => document.querySelectorAll('a, input, textarea, select, form, iframe, object, embed').length), 0);
    assertContained(opened, 'hostile');
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: W3: a corrupt openjpeg.wasm leaves the JPEG 2000 photo undecoded, the notice shows, nothing leaves the frame`, { timeout: 90_000 }, async () => {
  const jpx = CORPUS.find((c) => c.name === 'a JPEG 2000 photo')!;
  const opened = await openPdf({ pdf: jpx.pdf(), override: { 'wasm/openjpeg.wasm': Buffer.from('\0asm this is not a module') } });
  try {
    assert.equal(await settle(opened.tab), 'notice');
    assertContained(opened, 'W3');
    // Only the shipped map was asked: no JS decoder by address.
    assert.equal(opened.viewerAssets.some((rel) => rel.includes('nowasm')), false);
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: B3: a worker that never starts ends in the download card`, { timeout: 90_000 }, async () => {
  const opened = await openPdf({ pdf: CORPUS[0].pdf(), override: { 'worker.js': 'for (;;) {}' } });
  try {
    const card = opened.tab.locator('[data-pdf-ended]');
    await card.waitFor({ timeout: 45_000 });
    assert.match((await card.textContent()) ?? '', /Download the file to see it/);
    assert.equal(opened.tab.frames().length, 1, 'the frame is gone');
  } finally {
    await opened.context.close();
  }
});

/**
 * A stand-in frame for the parent-side tests: it does the handshake, then runs `body` with
 * `port` (the parent's channel) and `answers` (everything the parent sent). The srcdoc takes the
 * app's own policy, which allows its inline script; nothing else differs from the real frame.
 * `__inits` counts every channel the parent hands it. With `readyNow` false it holds back its
 * ready until the test calls `window.__ready()`.
 */
const testFrame = (body: string, readyNow = true) => `<!doctype html><html><body><script>
window.__answers = [];
window.__inits = 0;
window.addEventListener('message', (event) => {
  if (event.source !== window.parent || !event.data || event.data.t !== 'deft-pdf-init' || !event.ports[0]) return;
  window.__inits += 1;
  const port = event.ports[0];
  port.onmessage = (m) => window.__answers.push(m.data);
  window.__port = port;
  ${body}
});
${readyNow ? "window.parent.postMessage({ t: 'deft-pdf-ready' }, '*');" : "window.__ready = () => window.parent.postMessage({ t: 'deft-pdf-ready' }, '*');"}
</script></body></html>`;

/**
 * Diagnostics only (it never fails): in a stand-in frame under the app's policy alone (not the
 * real frame's own CSP), does a trivial blob worker start, and does the real worker.js? Logged
 * per engine, so an engine where every case ends in the download card says which part fails.
 */
const WORKER_DIAGNOSTICS = [
  'window.__diag = [];',
  'var tryWorker = function (label, src) { return new Promise(function (done) {',
  '  var timer = setTimeout(function () { done(label + ": silent for 5 s"); }, 5000);',
  '  try {',
  '    var w = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));',
  '    w.onmessage = function (e) { clearTimeout(timer); done(label + ": message " + JSON.stringify(e.data).slice(0, 200)); w.terminate(); };',
  '    w.onerror = function (e) { clearTimeout(timer); done(label + ": error event: " + (e.message || "(no message)") + " at " + e.lineno + ":" + e.colno); };',
  '  } catch (e) { clearTimeout(timer); done(label + ": threw " + (e && e.name) + ": " + (e && e.message)); }',
  '}); };',
  '(async function () {',
  '  window.__diag.push(await tryWorker("trivial", "postMessage(1)"));',
  '  port.postMessage({ t: "asset", id: 1, kind: "worker", name: "worker.js" });',
  '  var got = null;',
  '  for (var i = 0; i < 50 && !got; i += 1) { await new Promise(function (r) { setTimeout(r, 100); }); got = window.__answers.find(function (a) { return a && a.id === 1; }); }',
  '  if (!got || typeof got.text !== "string") { window.__diag.push("worker.js: no answer"); return; }',
  '  window.__diag.push(await tryWorker("worker.js", got.text));',
  '})();',
].join('\n');

test(`${BROWSER}: diagnostics (log only): blob workers in a stand-in frame`, { timeout: 60_000 }, async () => {
  const opened = await openPdf({ pdf: CORPUS[0].pdf(), override: { 'frame.html': testFrame(WORKER_DIAGNOSTICS) } });
  try {
    await opened.tab.locator('iframe[data-pdf-viewer]').waitFor({ state: 'attached' });
    const frame = pdfFrame(opened.tab);
    await frame.waitForFunction(() => Array.isArray((window as any).__diag) && (window as any).__diag.length >= 2, undefined, { timeout: 15_000 }).catch(() => undefined);
    const diag = await frame.evaluate(() => (window as any).__diag).catch((e: Error) => `frame gone: ${e.message}`);
    const d = tabDiagnostics.get(opened.tab);
    console.log(`${BROWSER}: worker diagnostics: ${JSON.stringify(diag)}; console: ${JSON.stringify(d?.console.slice(-10) ?? [])}`);
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: B3: a frame that goes silent is removed at the parent's deadline, and the download card shows`, { timeout: 90_000 }, async () => {
  // The frame shakes hands, takes the document and then says nothing: only the parent's
  // first-page deadline (20 s) can end it.
  const opened = await openPdf({ pdf: CORPUS[0].pdf(), override: { 'frame.html': testFrame('') } });
  try {
    await opened.tab.locator('iframe[data-pdf-viewer]').waitFor({ state: 'attached' });
    const started = Date.now();
    const card = opened.tab.locator('[data-pdf-ended]');
    await card.waitFor({ timeout: 45_000 });
    assert.equal(await card.getAttribute('data-pdf-ended'), 'timeout');
    const waited = Date.now() - started;
    assert.ok(waited > 15_000 && waited < 35_000, `ended after ${waited} ms`);
    assert.equal(opened.tab.frames().length, 1, 'the frame is gone');
    assert.match((await card.textContent()) ?? '', /Download the file to see it/);
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: B3: a frame that never says it is ready is removed at the parent's deadline`, { timeout: 60_000 }, async () => {
  const opened = await openPdf({ pdf: CORPUS[0].pdf(), override: { 'frame.html': '<!doctype html><html><body>silent</body></html>' } });
  try {
    const card = opened.tab.locator('[data-pdf-ended]');
    await card.waitFor({ timeout: 30_000 });
    assert.equal(await card.getAttribute('data-pdf-ended'), 'timeout');
    assert.equal(opened.tab.frames().length, 1, 'the frame is gone');
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: B3: repeated page starts don't extend a page's deadline, and only the running page can finish`, { timeout: 90_000 }, async () => {
  // Page 1 finishes; page 2 starts and then the frame keeps saying it started again, starts
  // page 3 and says page 3 finished. None of that moves page 2's 15 s deadline (Sol review, 7 Dec).
  const opened = await openPdf({ pdf: CORPUS[0].pdf(), override: { 'frame.html': testFrame(`
    port.postMessage({ t: 'opened', pages: 3, raw: false });
    port.postMessage({ t: 'page-start', n: 1 });
    port.postMessage({ t: 'page-done', n: 1 });
    port.postMessage({ t: 'page-start', n: 2 });
    setInterval(() => {
      port.postMessage({ t: 'page-start', n: 2 });
      port.postMessage({ t: 'page-start', n: 3 });
      port.postMessage({ t: 'page-done', n: 3 });
      port.postMessage({ t: 'page-done', n: 1 });
    }, 1000);
  `) } });
  try {
    // Page 1 painted: the loading skeleton goes.
    await opened.tab.locator('[data-preview="pdf"]:not(:has([aria-busy="true"]))').waitFor({ timeout: 30_000 });
    const started = Date.now();
    const card = opened.tab.locator('[data-pdf-ended]');
    await card.waitFor({ timeout: 45_000 });
    assert.equal(await card.getAttribute('data-pdf-ended'), 'timeout');
    const waited = Date.now() - started;
    assert.ok(waited > 10_000 && waited < 25_000, `ended after ${waited} ms`);
    assert.equal(opened.tab.frames().length, 1, 'the frame is gone');
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: B3: a page start with a junk page number is ignored and never holds the render lock`, { timeout: 60_000 }, async () => {
  // host.ts checks n (a whole number from 1 to the page count) before storing it. Were a junk
  // start stored, page 2's start and done would be ignored and the 15 s page deadline would end
  // the viewer.
  const opened = await openPdf({ pdf: CORPUS[0].pdf(), override: { 'frame.html': testFrame(`
    port.postMessage({ t: 'opened', pages: 2, raw: false });
    port.postMessage({ t: 'page-start', n: 1 });
    port.postMessage({ t: 'page-done', n: 1 });
    for (const n of [0, 3, 99, -1, 1.5, '2', null, Number.MAX_SAFE_INTEGER, Infinity]) port.postMessage({ t: 'page-start', n });
    port.postMessage({ t: 'page-start', n: 2 });
    port.postMessage({ t: 'page-done', n: 2 });
  `) } });
  try {
    await opened.tab.locator('[data-preview="pdf"]:not(:has([aria-busy="true"]))').waitFor({ timeout: 30_000 });
    await opened.tab.waitForTimeout(18_000);
    assert.equal(await opened.tab.locator('[data-pdf-ended]').count(), 0, 'the viewer is still up past the page deadline');
    assert.equal(opened.tab.frames().length, 2, 'the frame is still there');
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: S2: a frame that loads again is removed, and the download card shows`, { timeout: 60_000 }, async () => {
  const opened = await openPdf({ pdf: CORPUS[0].pdf() });
  try {
    assert.equal(await settle(opened.tab), 'shown');
    await pdfFrame(opened.tab).evaluate(() => { location.reload(); });
    const card = opened.tab.locator('[data-pdf-ended]');
    await card.waitFor();
    assert.equal(await card.getAttribute('data-pdf-ended'), 'reloaded');
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: F3: without the built-ins pdf.js needs, the download card shows at once`, { timeout: 60_000 }, async () => {
  // In the frame (init scripts run in every frame, the srcdoc one included).
  const frameLacks = await openPdf({ pdf: CORPUS[0].pdf(), initScript: 'delete Map.prototype.getOrInsertComputed;' });
  try {
    const started = Date.now();
    const card = frameLacks.tab.locator('[data-pdf-ended]');
    await card.waitFor({ timeout: 8_000 });
    assert.equal(await card.getAttribute('data-pdf-ended'), 'unsupported');
    assert.ok(Date.now() - started < 8_000);
  } finally {
    await frameLacks.context.close();
  }
  // In the worker only.
  const workerLacks = await openPdf({ pdf: CORPUS[0].pdf(), override: { 'worker.js': (original) => `delete Uint8Array.prototype.toHex;\n${original.toString('utf8')}` } });
  try {
    const card = workerLacks.tab.locator('[data-pdf-ended]');
    await card.waitFor({ timeout: 8_000 });
    assert.equal(await card.getAttribute('data-pdf-ended'), 'unsupported');
  } finally {
    await workerLacks.context.close();
  }
});

test(`${BROWSER}: B2: the parent answers only the build-time map, and a frame asking for more is cut off`, { timeout: 60_000 }, async () => {
  // A frame that behaves as hostile code inside it would: it asks for names outside the map,
  // names that are keys of every object, paths, and finally floods.
  const pdf = CORPUS[0].pdf();
  const opened = await openPdf({ pdf, override: { 'frame.html': testFrame('') } });
  try {
    await opened.tab.locator('iframe[data-pdf-viewer]').waitFor({ state: 'attached' });
    const frame = pdfFrame(opened.tab);
    await frame.waitForFunction(() => (window as any).__answers.length >= 1);
    // The parent pushed the one document it opens: exactly these fields, and no origin or name.
    const open = await frame.evaluate(() => {
      const m = (window as any).__answers[0];
      return { keys: Object.keys(m).sort(), t: m.t, size: m.bytes instanceof ArrayBuffer ? m.bytes.byteLength : -1, raw: m.raw, page: m.page };
    });
    assert.deepEqual(open, { keys: ['bytes', 'page', 'raw', 't', 'theme'], t: 'open', size: pdf.length, raw: false, page: 1 });
    const before = opened.viewerAssets.length;
    const asks: Array<[unknown, unknown]> = [
      ['cMapUrl', 'UniJIS-UCS2-H.bcmap'], // in the map: answered
      ['cMapUrl', '../assets.json'], ['cMapUrl', '__proto__'], ['cMapUrl', 'constructor'], ['cMapUrl', 'hasOwnProperty'],
      ['worker', 'assets.json'], ['wasmUrl', 'qcms_bg.wasm'], ['wasmUrl', 'quickjs-eval.wasm'], ['wasmUrl', 'openjpeg_nowasm_fallback.js'],
      ['__proto__', 'x'], ['toString', 'x'], ['standardFontDataUrl', '/api/drive-files/file1/content'], [1, 2], [null, null],
    ];
    await frame.evaluate((list: Array<[unknown, unknown]>) => {
      list.forEach(([kind, name], i) => (window as any).__port.postMessage({ t: 'asset', id: 100 + i, kind, name }));
      // Junk the parent must ignore without ending.
      for (const junk of [null, 1, 'asset', [], { t: 'asset' }, { t: 'opened', pages: -1, raw: 'x' }, { t: 'failed', code: 'nope' }]) (window as any).__port.postMessage(junk);
    }, asks);
    await frame.waitForFunction((n: number) => (window as any).__answers.filter((a: any) => a?.t === 'asset').length >= n, asks.length);
    const answers: Array<{ id: number; ok: boolean; keys: string[] }> = await frame.evaluate(() => (window as any).__answers.filter((a: any) => a?.t === 'asset')
      .map((a: any) => ({ id: a.id, ok: a.bytes instanceof ArrayBuffer || typeof a.text === 'string', keys: Object.keys(a).sort() })));
    assert.deepEqual(answers.find((a) => a.id === 100), { id: 100, ok: true, keys: ['bytes', 'id', 't'] });
    for (const a of answers.filter((x) => x.id !== 100)) assert.deepEqual(a, { id: a.id, ok: false, keys: ['error', 'id', 't'] }, `ask ${a.id}: ${JSON.stringify(asks[a.id - 100])}`);
    // Only the one name in the map reached the network.
    assert.deepEqual(opened.viewerAssets.slice(before), ['cmaps/UniJIS-UCS2-H.bcmap']);
    assert.equal(await opened.tab.locator('[data-pdf-ended]').count(), 0, 'junk does not end the session');
    // The flood: the parent ends the session at 300 requests.
    await frame.evaluate(() => { for (let i = 0; i < 400; i += 1) (window as any).__port.postMessage({ t: 'asset', id: 1000 + i, kind: 'cMapUrl', name: 'UniJIS-UCS2-H.bcmap' }); });
    const card = opened.tab.locator('[data-pdf-ended]');
    await card.waitFor({ timeout: 10_000 });
    assert.equal(await card.getAttribute('data-pdf-ended'), 'assets');
    assert.equal(opened.tab.frames().length, 1, 'the frame is gone');
    // The map's answers came from the parent's cache: one fetch for the flood.
    assert.ok(opened.viewerAssets.filter((rel) => rel === 'cmaps/UniJIS-UCS2-H.bcmap').length <= 2);
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: B2: the parent ignores messages from anywhere but its frame's own window`, { timeout: 60_000 }, async () => {
  // The frame holds back its ready, so the forgery below reaches the parent while it is still
  // listening (Sol review, 7 Dec: after the handshake the listener is gone and proves nothing).
  const opened = await openPdf({ pdf: CORPUS[0].pdf(), override: { 'frame.html': testFrame('', false) } });
  try {
    await opened.tab.locator('iframe[data-pdf-viewer]').waitFor({ state: 'attached' });
    const frame = pdfFrame(opened.tab);
    await frame.waitForFunction(() => typeof (window as any).__ready === 'function');
    // A forged ready from the page itself: were it accepted, the parent would hand the frame a
    // channel and the document before the frame ever said it was ready.
    await opened.tab.evaluate(() => window.postMessage({ t: 'deft-pdf-ready' }, '*'));
    await opened.tab.waitForTimeout(500);
    assert.equal(await frame.evaluate(() => (window as any).__inits), 0, 'the forgery opened no channel');
    assert.equal(await frame.evaluate(() => (window as any).__answers.length), 0, 'and sent no document');
    // The frame's own ready: one channel, one document.
    await frame.evaluate(() => (window as any).__ready());
    await frame.waitForFunction(() => (window as any).__answers.length >= 1);
    // A second ready from the frame, and another forgery, get no new channel.
    await frame.evaluate(() => window.parent.postMessage({ t: 'deft-pdf-ready' }, '*'));
    await opened.tab.evaluate(() => window.postMessage({ t: 'deft-pdf-ready' }, '*'));
    await opened.tab.waitForTimeout(500);
    assert.equal(await frame.evaluate(() => (window as any).__inits), 1, 'one channel');
    assert.equal(await frame.evaluate(() => (window as any).__answers.length), 1, 'one document, once');
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: S1/S3: what code inside the frame's worker can reach`, { timeout: 60_000 }, async () => {
  const opened = await openPdf({ pdf: CORPUS[0].pdf() });
  try {
    assert.equal(await settle(opened.tab), 'shown');
    const frame = pdfFrame(opened.tab);
    const before = opened.requests.length;
    const probes = await frame.evaluate(async (origin: string) => {
      const code = `
        const out = {};
        const tryIt = async (name, f) => { try { await f(); out[name] = 'allowed'; } catch (e) { out[name] = 'blocked: ' + (e && e.name); } };
        (async () => {
          await tryIt('fetch', () => fetch('${origin}/pdf-viewer/probe').then((r) => r.status));
          await tryIt('importScripts', () => importScripts('${origin}/pdf-viewer/probe.js'));
          await tryIt('WebSocket', () => new Promise((resolve, reject) => { const s = new WebSocket('ws://127.0.0.1:9/'); s.onopen = resolve; s.onerror = () => reject(Object.assign(new Error('error'), { name: 'ErrorEvent' })); }));
          await tryIt('XMLHttpRequest', () => new Promise((resolve, reject) => { const x = new XMLHttpRequest(); x.open('GET', '${origin}/pdf-viewer/probe'); x.onload = resolve; x.onerror = () => reject(Object.assign(new Error('error'), { name: 'NetworkError' })); x.send(); }));
          postMessage(out);
        })();`;
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      const worker = new Worker(url);
      const worker_ = await new Promise((resolve) => { worker.onmessage = (e) => resolve(e.data); setTimeout(() => resolve({ timeout: true }), 10_000); });
      worker.terminate();
      // S3: WebRTC is not governed by CSP. frame-check.js removes its constructors from the
      // frame's window before pdf.js runs (ruling 7 Dec): each is undefined, non-configurable.
      const rtc = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCRtpSender', 'RTCRtpReceiver'].map((name) => {
        const descriptor = Object.getOwnPropertyDescriptor(window, name);
        return { name, type: typeof (window as unknown as Record<string, unknown>)[name], configurable: descriptor ? descriptor.configurable : 'none' };
      });
      // A nested frame would get a fresh window with its own constructors: the frame's CSP
      // (frame-src 'none', child-src 'none') must keep one from being made usable.
      // Read at once (its first empty document) and again after 300 ms (after the blocked
      // load). Recorded per engine, not chased (ruling 7 Dec).
      let nested = 'no frame';
      let nestedAtOnce = 'no frame';
      try {
        const inner = document.createElement('iframe');
        document.body.append(inner);
        try {
          const first = inner.contentWindow as unknown as Record<string, unknown> | null;
          nestedAtOnce = first ? `window: RTCPeerConnection ${typeof first.RTCPeerConnection}` : 'no window';
        } catch (e) { nestedAtOnce = `blocked: ${(e as Error).name}`; }
        await new Promise((resolve) => setTimeout(resolve, 300));
        const win = inner.contentWindow as unknown as Record<string, unknown> | null;
        nested = win ? `window: RTCPeerConnection ${typeof win.RTCPeerConnection}` : 'no window';
        inner.remove();
      } catch (e) { nested = `blocked: ${(e as Error).name}`; }
      return { worker: worker_, rtc, nested, nestedAtOnce };
    }, ORIGIN) as { worker: Record<string, string>; rtc: Array<{ name: string; type: string; configurable: boolean | string }>; nested: string; nestedAtOnce: string };
    report.probes = probes;
    for (const name of ['fetch', 'importScripts', 'WebSocket', 'XMLHttpRequest']) {
      assert.match(probes.worker[name] ?? 'missing', /^blocked/, `${name}: ${JSON.stringify(probes)}`);
    }
    for (const r of probes.rtc) {
      assert.equal(r.type, 'undefined', `${r.name}: ${JSON.stringify(r)}`);
      // Either never there (this engine lacks it) or pinned undefined for good.
      assert.ok(r.configurable === false || r.configurable === 'none', `${r.name}: ${JSON.stringify(r)}`);
    }
    console.log(`${BROWSER}: S3 nested frame: ${probes.nested}`);
    console.log(`${BROWSER}: S3 nested frame at once: ${probes.nestedAtOnce}`);
    // Regression guard (ruling 7 Dec): after its blocked load the nested frame's window can't be
    // read, in all three engines today. The read at once above stays log-only.
    assert.match(probes.nested, /^blocked/, `S3 nested frame: ${probes.nested}`);
    // Nothing reached the network: the route never saw a probe, and every probe request the
    // browser reported failed before it was sent.
    assert.equal(opened.viewerAssets.some((rel) => rel.startsWith('probe')), false, 'a probe reached the network');
    const after = opened.requests.slice(before).filter((r) => !r.url.startsWith('blob:'));
    for (const r of after) assert.ok(r.failure, `${r.url} was not refused`);
    (report.probes as Record<string, unknown>).refused = after.map((r) => `${r.url}: ${r.failure}`);
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: dark mode reaches the frame`, { timeout: 60_000 }, async () => {
  const opened = await openPdf({ pdf: CORPUS[0].pdf(), theme: 'dark' });
  try {
    assert.equal(await settle(opened.tab), 'shown');
    assert.equal(await pdfFrame(opened.tab).evaluate(() => document.documentElement.dataset.theme), 'dark');
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: a document over ${PDF_MAX_PAGES_SHOWN} pages paints page 1 and shows the notice`, { timeout: 90_000 }, async () => {
  // The frame lays out the first PDF_MAX_PAGES_SHOWN pages only; the rest can't show here, so the
  // page says so (Sol review, 7 Dec).
  const long = makePdf((w) => {
    const font = w.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
    const res = `<< /Font << /F1 ${font} 0 R >> >>`;
    return { pages: Array.from({ length: PDF_MAX_PAGES_SHOWN + 1 }, (_, i) => ({ width: 200, height: 200, resources: res, content: `BT /F1 20 Tf 20 100 Td (Page ${i + 1}) Tj ET` })) };
  });
  const opened = await openPdf({ pdf: long });
  try {
    assert.equal(await settle(opened.tab), 'notice');
    assert.equal((await opened.tab.locator('[data-pdf-notice="part-missing"]').textContent())?.includes(NOTICE), true);
    const frame = pdfFrame(opened.tab);
    await frame.waitForFunction(() => !!document.querySelector('.page[data-page="1"] canvas'));
    assert.equal(await frame.evaluate(() => document.querySelectorAll('.page[data-page]').length), PDF_MAX_PAGES_SHOWN);
  } finally {
    await opened.context.close();
  }
});

test(`${BROWSER}: a two-page document paints page 2 when it is scrolled to`, { timeout: 60_000 }, async () => {
  const twoPages = makePdf((w) => {
    const font = w.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
    const res = `<< /Font << /F1 ${font} 0 R >> >>`;
    return { pages: [1, 2].map((n) => ({ width: 612, height: 792, resources: res, content: `BT /F1 30 Tf 72 700 Td (Page ${n}) Tj ET 0 0 1 rg 100 100 400 200 re f` })) };
  });
  const opened = await openPdf({ pdf: twoPages });
  try {
    assert.equal(await settle(opened.tab), 'shown');
    const frame = pdfFrame(opened.tab);
    await frame.evaluate(() => document.querySelector('.page[data-page="2"]')!.scrollIntoView());
    await frame.waitForFunction(() => !!document.querySelector('.page[data-page="2"] canvas'));
    await frame.waitForFunction(() => (document.querySelector('.page[data-page="2"] .textLayer')?.textContent ?? '').includes('Page 2'));
  } finally {
    await opened.context.close();
  }
});
