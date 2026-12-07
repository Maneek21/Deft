// Real Safari (macOS) or Mobile Safari in the iOS Simulator: node run-report.mjs safari|ios
// The page posts its own result to /report; dialogs and popups can't be observed here, so
// isolation is judged from the frame's probes and from what reached the server.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CORPUS, judge, startServer } from './common.mjs';

const opener = process.argv[2];
const root = process.env.SPIKE_ROOT;
const pkg = process.env.SPIKE_PKG;
const outDir = process.env.SPIKE_OUT ?? path.join(root, 'results');
mkdirSync(outDir, { recursive: true });
const variantNames = Object.keys(JSON.parse(readFileSync(path.join(root, 'frames', 'variants.json'), 'utf8')))
  .filter((v) => !process.env.VARIANTS || process.env.VARIANTS.split(',').includes(v));
const { server, hits, reports, origin } = await startServer(root, pkg);

const open = (url) => {
  const r = opener === 'ios' ? spawnSync('xcrun', ['simctl', 'openurl', 'booted', url]) : spawnSync('open', ['-a', 'Safari', url]);
  if (r.status !== 0) throw new Error(`open failed: ${r.stderr}`);
};
/** Resident memory of every WebKit content process (Safari's or the simulator's), in MB. */
const webContentMb = () => Math.round(execFileSync('ps', ['-axo', 'rss=,command='], { encoding: 'utf8' }).split('\n')
  .filter((l) => /WebKit\.WebContent|com\.apple\.WebKit\.WebContent/.test(l))
  .reduce((sum, l) => sum + Number(l.trim().split(/\s+/)[0] || 0), 0) / 1024);

async function runOne(variant, files, tag, sample = false, waitMs = 120_000) {
  const before = hits.length;
  const url = `${origin}/parent.html?variant=${variant}&report=1&tag=${encodeURIComponent(tag)}&files=${encodeURIComponent(JSON.stringify(files.map(({ name, rect }) => ({ name, rect }))))}`;
  const baseline = sample ? webContentMb() : 0;
  let peak = baseline;
  open(url);
  const started = Date.now();
  let report;
  while (!(report = reports.find((r) => r.tag === tag)) && Date.now() - started < waitMs) {
    if (sample) { try { peak = Math.max(peak, webContentMb()); } catch {} }
    await new Promise((r) => setTimeout(r, 400));
  }
  const raw = report ?? { fatal: `no report within ${waitMs / 1000} s` };
  return { ...raw, dialogs: [], popups: [], parentNavigated: false, serverHits: hits.slice(before), ...(sample ? { rssBaselineMb: baseline, rssPeakMb: peak } : {}) };
}

const result = { engine: opener === 'ios' ? 'ios-simulator-safari' : 'safari', pdfjs: '6.5.438', when: new Date().toISOString(), note: 'dialogs and popups are not observable in report mode; isolation comes from probes and server hits', variants: {} };
for (const variant of variantNames) {
  const r = await runOne(variant, CORPUS, `${variant}-${Date.now()}`);
  result.userAgent ??= r.userAgent;
  result.variants[variant] = { verdict: judge(variant, r), raw: r };
  const v = result.variants[variant].verdict;
  console.log(`[${result.engine}] ${variant}: worker=${r.worker ?? '-'} isolation ${Object.values(v.isolation).filter(Boolean).length}/${Object.keys(v.isolation).length}, corpus ${Object.entries(v.corpus).map(([k, ok]) => `${k.replace('.pdf', '')}:${ok ? 'ok' : v.noticed?.[k] ? 'FAIL(flagged)' : 'FAIL'}`).join(' ')}${r.fatal ? ` FATAL ${r.fatal}` : ''}`);
}
if (process.env.BIG === '1') {
  result.timings = [];
  for (const file of ['big.pdf', 'photos.pdf']) {
    for (const config of ['modern-wasm', 'modern-wasm-nobitmap']) {
      if (opener === 'safari') { spawnSync('osascript', ['-e', 'quit app "Safari"']); await new Promise((r) => setTimeout(r, 3000)); }
      const r = await runOne(config, [{ name: file }], `t-${file}-${config}-${Date.now()}`, true, 300_000);
      const f = r.files?.[file];
      const row = { file, config: config === 'modern-wasm' ? 'default' : 'raw pixels', first_page_ms: f?.firstPageMs, open_ms: f?.openMs, rendered: Boolean(f?.ok && !f?.imagesMissing && f?.page?.mean < 250), page_mean: f?.page?.mean, images_missing: f?.imagesMissing, webcontent_rss_peak_mb: r.rssPeakMb, error: f?.error ?? r.fatal };
      result.timings.push(row);
      console.log(`[${result.engine}] timing`, JSON.stringify(row));
    }
  }
  const variant = (variantNames.includes('modern-wasm-nobitmap') ? 'modern-wasm-nobitmap' : variantNames.includes('modern-wasm') ? 'modern-wasm' : variantNames[0]);
  if (opener === 'safari') { spawnSync('osascript', ['-e', 'quit app "Safari"']); await new Promise((r) => setTimeout(r, 3000)); }
  const r = await runOne(variant, [{ name: 'big.pdf' }], `big-${Date.now()}`, true, 300_000);
  const f = r.files?.['big.pdf'];
  result.big = { variant, open_ms: f?.openMs, first_page_ms: f?.firstPageMs, pages: f?.pages, ok: f?.ok, page_mean: f?.page?.mean, images_missing: f?.imagesMissing, error: f?.error ?? r.fatal, webcontent_rss_baseline_mb: r.rssBaselineMb, webcontent_rss_peak_mb: r.rssPeakMb };
  console.log(`[${result.engine}] big.pdf:`, JSON.stringify(result.big));
}
writeFileSync(path.join(outDir, `spike-${result.engine}.json`), JSON.stringify(result, null, 2));
server.close();
