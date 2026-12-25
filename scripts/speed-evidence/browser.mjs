// The browser side shared by the photos, the numbers and the videos: one context per person, a watcher for console
// errors and failed requests, checks that are listed instead of stopping the run, and photos that wait for stillness.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { API, Session, WEB, sleep } from './lib.mjs';

export const DESKTOP = { width: 1440, height: 900 };
export const PHONE = { width: 390, height: 844 };
const SETTLE_LIMIT_MS = 15_000;

export const launch = () => chromium.launch({
  executablePath: process.env.DEFT_CHROMIUM || undefined,
  args: [
    // The same page is always drawn the same way: whole tiles at a time, by one thread, without the graphics card.
    '--disable-partial-raster', '--disable-skia-runtime-opts', '--disable-checker-imaging', '--disable-gpu-rasterization', '--num-raster-threads=1', '--force-color-profile=srgb', '--disable-lcd-text',
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', ...(process.env.DEFT_CHROMIUM ? ['--no-sandbox'] : []),
  ],
});

export const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 70);
const noIds = (text) => String(text).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{17,}/gi, ':id');

/** Collects what one part of the pack found, and writes it as <out>/<part>.json. */
export class Report {
  constructor(out, part) {
    this.out = out;
    this.part = part;
    this.checks = [];
    this.photos = [];
    this.videos = [];
    this.pages = [];
    this.facts = [];
    mkdirSync(path.join(out, 'photos'), { recursive: true });
    mkdirSync(path.join(out, 'videos'), { recursive: true });
    mkdirSync(path.join(out, 'failures'), { recursive: true });
  }

  /** One named check. A failure is recorded, with a picture of the page, and the run goes on. */
  async check(name, run, page) {
    const entry = { name, pass: true };
    try {
      const detail = await run();
      if (typeof detail === 'string') entry.detail = detail;
    } catch (error) {
      entry.pass = false;
      entry.detail = noIds(error?.message ?? error).replace(/\u001b\[\d+m/g, '').split('\n').slice(0, 3).join(' ').slice(0, 400);
      if (page && !page.isClosed()) {
        entry.picture = `failures/${slug(name)}.png`;
        await page.screenshot({ path: path.join(this.out, entry.picture) }).catch(() => { delete entry.picture; });
      }
    }
    this.checks.push(entry);
    console.log(`${entry.pass ? 'PASS' : 'FAIL'} ${name}${entry.pass ? '' : ` (${entry.detail})`}`);
    return entry.pass;
  }

  /** Something read from the page that is neither right nor wrong here, but must be the same on both sides, unless the change is on purpose. */
  fact(name, value, { onPurpose = false } = {}) {
    this.facts.push({ name, value, onPurpose });
    console.log(`NOTE ${name}: ${value}`);
  }

  save() {
    const { checks, photos, videos, pages, facts } = this;
    writeFileSync(path.join(this.out, `${this.part}.json`), JSON.stringify({ checks, photos, videos, pages, facts }, null, 2));
    console.log(`${this.part}: ${checks.filter((entry) => entry.pass).length} of ${checks.length} checks passed`);
  }
}

export const readSeed = (out) => JSON.parse(readFileSync(path.join(out, 'seed.json'), 'utf8'));

/**
 * One person at one screen, signed in through the API unless `signedIn` is false.
 * `problems` fills with console errors and failed requests while the person works.
 */
export async function open(browser, person, { theme = 'light', phone = false, viewport, signedIn = true, session: given, video } = {}) {
  const size = viewport ?? (phone ? PHONE : DESKTOP);
  const context = await browser.newContext({
    baseURL: WEB, viewport: size, locale: 'en-US', timezoneId: process.env.TZ, colorScheme: theme, reducedMotion: video ? 'no-preference' : 'reduce',
    ...(phone ? { isMobile: true, hasTouch: true } : {}),
    ...(video ? { recordVideo: { dir: video, size } } : {}),
  });
  const session = signedIn ? given ?? await new Session({ ...person }).login() : null;
  await context.addInitScript(([access, refresh, value]) => {
    // The notice that no AI provider is set lies over the page's corner; it is closed once, as a person would.
    sessionStorage.setItem('deft-ai-banner-dismissed', '1');
    if (localStorage.getItem('speed-evidence')) return;
    localStorage.setItem('speed-evidence', '1');
    localStorage.setItem('deft-theme', value);
    if (access) { localStorage.setItem('deft-access-token', access); localStorage.setItem('deft-refresh-token', refresh); }
  }, [session?.access, session?.refresh, theme]);
  context.setDefaultTimeout(15_000);
  const problems = [];
  const busy = new Set();
  const watch = (page) => {
    page.on('pageerror', (error) => problems.push(`page error: ${noIds(error.message).slice(0, 200)}`));
    page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${noIds(message.text()).slice(0, 200)}`); });
    page.on('response', (response) => {
      if (response.status() >= 400) problems.push(`${response.status()} ${response.request().method()} ${noIds(response.url().split('?')[0].replace(API, '').replace(WEB, ''))}`);
    });
    page.on('request', (request) => { if (!request.url().includes('/socket.io/')) busy.add(request); });
    page.on('requestfinished', (request) => busy.delete(request));
    page.on('requestfailed', (request) => {
      busy.delete(request);
      const reason = request.failure()?.errorText ?? 'failed';
      // Leaving a page cancels what it was still loading; that is not a failure.
      if (reason !== 'net::ERR_ABORTED') problems.push(`${reason} ${request.method()} ${noIds(request.url().split('?')[0].replace(API, '').replace(WEB, ''))}`);
    });
  };
  const page = await context.newPage();
  watch(page);
  return { page, context, person, problems, busy, phone, theme };
}

/** Fails the check when anything went wrong since the last call, and starts a new list. */
export async function clean(report, seat, where) {
  const found = [...new Set(seat.problems.splice(0))];
  await report.check(`${where}: no console errors and no failed requests`, () => { if (found.length) throw new Error(found.slice(0, 6).join('; ')); });
}

/** Clock times, ages and random ids in the page, replaced by fixed text of one width. */
const maskMoving = () => {
  const rules = [
    [/\b\d{1,2}:\d{2}(:\d{2})?\s?(AM|PM|am|pm)?(?![\w:])/g, '0:00'],
    [/\b(just now|\d+\s?(s|m|h|min|mins|sec|hr|hrs|minutes?|hours?|seconds?)( ago)?|\d+\s?(d|days?) ago)(?![\w])/gi, '0m'],
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '00000000'],
  ];
  const walk = (root) => {
    const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const inside = node.parentElement?.closest('script, style, pre, [contenteditable="true"], [role="grid"]');
      if (inside) continue;
      let text = node.nodeValue;
      for (const [pattern, fixed] of rules) text = text.replace(pattern, fixed);
      if (text !== node.nodeValue) node.nodeValue = text;
    }
  };
  walk(document.body);
};

/** Waits until fonts and pictures are in and nothing has been loading for a moment. */
export async function settle(seat, quiet = 400) {
  const end = Date.now() + SETTLE_LIMIT_MS;
  let since = Date.now();
  while (Date.now() < end) {
    if (seat.busy.size) since = Date.now();
    if (Date.now() - since >= quiet) break;
    await sleep(50);
  }
  await seat.page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].filter((image) => !image.complete && image.loading !== 'lazy')
      .map((image) => new Promise((resolve) => { image.onload = resolve; image.onerror = resolve; })));
  });
}

/** Takes the photo once two in a row are the same, byte for byte. `onPurpose`: this place looks different after the change. */
export async function photo(report, seat, name, { onPurpose = false } = {}) {
  await settle(seat);
  const take = async () => {
    await seat.page.evaluate(maskMoving);
    // Draw the whole page anew: what was drawn piece by piece while it loaded can differ by a shade at the seams.
    await seat.page.evaluate(() => new Promise((resolve) => {
      document.documentElement.style.transform = 'translateZ(0)';
      requestAnimationFrame(() => { document.documentElement.style.transform = ''; requestAnimationFrame(() => resolve()); });
    }));
    return seat.page.screenshot({ animations: 'disabled', caret: 'hide' });
  };
  let last = await take();
  let still = false;
  for (let attempt = 0; attempt < 12 && !still; attempt += 1) {
    await sleep(200);
    const next = await take();
    still = next.equals(last);
    last = next;
  }
  const variant = seat.phone ? 'phone' : `desktop-${seat.theme}`;
  const file = `photos/${slug(name)}--${variant}.png`;
  writeFileSync(path.join(report.out, file), last);
  report.photos.push({ name, variant, file, onPurpose });
  if (!still) throw new Error('the page did not come to rest');
}

export const seen = (page, text) => page.getByText(text).filter({ visible: true }).first().waitFor({ state: 'visible' });
