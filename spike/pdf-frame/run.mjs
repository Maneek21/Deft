// PDF frame spike driver: node run.mjs
// Env: SPIKE_PKG (pdfjs-dist package dir), SPIKE_ROOT (this dir: frames/, corpus/, parent.html),
//      SPIKE_OUT (results dir), ENGINES (chromium,firefox,webkit), PLAYWRIGHT_FROM (a package.json
//      path to resolve playwright from), VARIANTS (optional filter), BIG (1 to run big.pdf).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { CORPUS, judge, startServer, treeRssMb } from './common.mjs';

const root = process.env.SPIKE_ROOT;
const pkg = process.env.SPIKE_PKG;
const outDir = process.env.SPIKE_OUT ?? path.join(root, 'results');
mkdirSync(outDir, { recursive: true });
const require = createRequire(process.env.PLAYWRIGHT_FROM ?? path.join(root, 'package.json'));
const playwright = require('playwright');
const engines = (process.env.ENGINES ?? 'chromium').split(',');
const variantNames = Object.keys(JSON.parse(readFileSync(path.join(root, 'frames', 'variants.json'), 'utf8')))
  .filter((v) => !process.env.VARIANTS || process.env.VARIANTS.split(',').includes(v));

const { server, hits, origin } = await startServer(root, pkg);

async function runVariant(browser, engine, variant, files, { phone = false, throttle = 0, sampleFrom = null } = {}) {
  const context = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, isMobile: engine !== 'firefox', hasTouch: true, deviceScaleFactor: 3 } : { viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const dialogs = []; const popups = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); });
  context.on('page', (p) => popups.push(p.url()));
  if (throttle && engine === 'chromium') { const cdp = await context.newCDPSession(page); await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle }); }
  const hitsBefore = hits.length;
  const startUrl = `${origin}/parent.html?variant=${variant}&files=${encodeURIComponent(JSON.stringify(files.map(({ name, rect }) => ({ name, rect }))))}`;
  let peak = 0; let baseline = 0; let sampling = false;
  if (sampleFrom) { baseline = treeRssMb(sampleFrom); peak = baseline; sampling = true; (async () => { while (sampling) { try { peak = Math.max(peak, treeRssMb(sampleFrom)); } catch {} await new Promise((r) => setTimeout(r, 300)); } })(); }
  await page.goto(startUrl);
  let result;
  try {
    await page.waitForFunction(() => window.__spikeResult, null, { timeout: 90_000 });
    result = await page.evaluate(() => window.__spikeResult);
  } catch (e) {
    result = { fatal: `timeout: ${String(e.message).split('\n')[0]}`, status: await page.locator('#status').innerText().catch(() => '?') };
  }
  sampling = false;
  const finalUrl = page.url();
  await context.close();
  return { ...result, dialogs, popups, parentNavigated: !finalUrl.startsWith(`${origin}/parent.html`), serverHits: hits.slice(hitsBefore), ...(sampleFrom ? { rssBaselineMb: baseline, rssPeakMb: peak } : {}) };
}

const report = { origin: 'spike', pdfjs: '6.5.438', when: new Date().toISOString(), platform: `${process.platform} ${process.arch}`, engines: {} };
for (const engine of engines) {
  const type = playwright[engine];
  let server2; let pid; let browser;
  const launch = async () => {
    server2 = await type.launchServer({ headless: true });
    pid = server2.process()?.pid;
    browser = await type.connect(server2.wsEndpoint());
  };
  await launch();
  const er = { version: browser.version(), variants: {} };
  for (const variant of variantNames) {
    // A variant that crashes the browser (the module worker did in Chromium) must not end the run.
    if (!browser.isConnected()) { await server2.close().catch(() => {}); await launch(); }
    let r;
    try { r = await runVariant(browser, engine, variant, CORPUS); } catch (e) { r = { fatal: `crashed: ${String(e.message).split('\n')[0]}` }; }
    // After any fatal result, start a fresh browser: isConnected() stayed true after a tab crash.
    if (r.fatal) { await browser.close().catch(() => {}); await server2.close().catch(() => {}); await launch(); }
    er.variants[variant] = { verdict: judge(variant, r), raw: r };
    const v = er.variants[variant].verdict;
    console.log(`[${engine}] ${variant}: worker=${r.worker ?? '-'} isolation ${Object.values(v.isolation).filter(Boolean).length}/${Object.keys(v.isolation).length}, corpus ${Object.entries(v.corpus).map(([k, ok]) => `${k.replace('.pdf', '')}:${ok ? 'ok' : v.noticed?.[k] ? 'FAIL(flagged)' : 'FAIL'}`).join(' ')}${r.fatal ? ` FATAL ${r.fatal}` : ''}`);
  }
  if (process.env.BIG === '1') {
    // Default pdf.js image path vs raw pixels (no OffscreenCanvas, no ImageDecoder), on the 50 MB
    // file and the image-heavy page; "rendered" means no missing-image signal and a non-blank page.
    er.timings = [];
    for (const file of ['big.pdf', 'photos.pdf']) {
      for (const config of ['modern-wasm', 'modern-wasm-nobitmap']) {
        for (const [label, opts] of [['desktop', {}], ['phone, CPU x4', { phone: true, throttle: 4 }]]) {
          let r;
          try { r = await runVariant(browser, engine, config, [{ name: file }], { ...opts, sampleFrom: pid }); } catch (e) { r = { fatal: String(e.message).split('\n')[0] }; }
          if (r.fatal) { await browser.close().catch(() => {}); await server2.close().catch(() => {}); await launch(); }
          const f = r.files?.[file];
          const row = { file, config: config === 'modern-wasm' ? 'default' : 'raw pixels', device: label, first_page_ms: f?.firstPageMs, open_ms: f?.openMs, rendered: Boolean(f?.ok && !f?.imagesMissing && f?.page?.mean < 250), page_mean: f?.page?.mean, images_missing: f?.imagesMissing, rss_peak_mb: r.rssPeakMb, error: f?.error ?? r.fatal };
          er.timings.push(row);
          console.log(`[${engine}] timing`, JSON.stringify(row));
        }
      }
    }
    const big = [{ name: 'big.pdf' }];
    for (const [label, opts] of [['desktop', {}], ['phone, CPU x4', { phone: true, throttle: 4 }]]) {
      if (!browser.isConnected()) { await server2.close().catch(() => {}); await launch(); }
      const r = await runVariant(browser, engine, (variantNames.includes('modern-wasm-nobitmap') ? 'modern-wasm-nobitmap' : variantNames.includes('modern-wasm') ? 'modern-wasm' : variantNames[0]), big, { ...opts, sampleFrom: pid });
      er[`big (${label})`] = { open_ms: r.files?.['big.pdf']?.openMs, first_page_ms: r.files?.['big.pdf']?.firstPageMs, pages: r.files?.['big.pdf']?.pages, ok: r.files?.['big.pdf']?.ok, page_mean: r.files?.['big.pdf']?.page?.mean, images_missing: r.files?.['big.pdf']?.imagesMissing, variant: r.variant, error: r.files?.['big.pdf']?.error ?? r.fatal, rss_baseline_mb: r.rssBaselineMb, rss_peak_mb: r.rssPeakMb };
      console.log(`[${engine}] big.pdf ${label}:`, JSON.stringify(er[`big (${label})`]));
    }
  }
  report.engines[engine] = er;
  await browser.close().catch(() => {});
  await server2.close().catch(() => {});
  writeFileSync(path.join(outDir, `spike-${engines.join('-')}.json`), JSON.stringify(report, null, 2));
}
server.close();
