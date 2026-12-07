// One variant, short timeout, every console line: node debug.mjs <variant> <file>
import { createRequire } from 'node:module';
import { startServer } from './common.mjs';

const require = createRequire(process.env.PLAYWRIGHT_FROM);
const { chromium } = require('playwright');
const [variant = 'modern-wasm', file = 'text-standard.pdf'] = process.argv.slice(2);
const { server, hits, origin } = await startServer(process.env.SPIKE_ROOT, process.env.SPIKE_PKG);
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  page.on('console', (m) => console.log(`console.${m.type()} [${m.location().url?.slice(0, 40)}]: ${m.text().slice(0, 300)}`));
  page.on('pageerror', (e) => console.log(`pageerror: ${e.message}`));
  page.on('requestfailed', (r) => console.log(`requestfailed: ${r.url().slice(0, 80)} ${r.failure()?.errorText}`));
  await page.goto(`${origin}/parent.html?variant=${variant}&files=${encodeURIComponent(JSON.stringify([{ name: file }]))}`);
  try { await page.waitForFunction(() => window.__spikeResult, null, { timeout: 40_000 }); } catch { console.log('no result in 30 s'); }
  console.log('status:', await page.locator('#status').innerText());
  const result = await page.evaluate(() => window.__spikeResult ?? null);
  console.log(JSON.stringify(result, null, 1)?.slice(0, 3000));
  console.log('hits', hits);
} finally {
  await browser.close();
  server.close();
}
