// The browser side: one context per opened screen, a watcher for errors and failed requests, and waiting for stillness.
import { API, WEB, plain, sleep } from './lib.mjs';

export const DESKTOP = { width: 1440, height: 960 };
export const PHONE = { width: 390, height: 844 };
/** Phones by name, as Playwright knows them. An iPhone is drawn by WebKit when there is one (FEATURE_EVIDENCE_WEBKIT). */
export const DEVICES = {
  pixel: { size: { width: 412, height: 915 }, scale: 2.625, agent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36' },
  iphone: { size: { width: 390, height: 844 }, scale: 3, agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1' },
  small: { size: { width: 360, height: 740 }, scale: 3 },
};
export const VIDEO_DESKTOP = { width: 1280, height: 800 };
const SETTLE_LIMIT_MS = 15_000;
const LOADING = '[aria-busy="true"], .animate-spin, .skeleton';

/** WebKit takes none of Chromium's switches. `FEATURE_EVIDENCE_WEBKIT` is `true`, or where its program is. */
export const launchWebKit = (webkit) => {
  const wanted = process.env.FEATURE_EVIDENCE_WEBKIT;
  return wanted ? webkit.launch({ executablePath: wanted === 'true' ? undefined : wanted }) : null;
};

export const launch = (chromium, slowMo = 0) => chromium.launch({
  slowMo,
  executablePath: process.env.DEFT_CHROMIUM || undefined,
  args: ['--force-color-profile=srgb', '--disable-lcd-text', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', ...(process.env.DEFT_CHROMIUM ? ['--no-sandbox'] : [])],
});

/** Shows in a video where the mouse is and where it is pressed; a screen recording has no pointer of its own. */
const showPointer = () => {
  let dot;
  const place = (event, pressed) => {
    if (!event.isTrusted || !document.body) return;
    if (!dot?.isConnected) {
      dot = document.createElement('div');
      dot.setAttribute('aria-hidden', 'true');
      dot.style.cssText = 'position:fixed;left:0;top:0;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;z-index:2147483647;pointer-events:none;border:2px solid #fff;background:rgba(234,88,12,.6);box-shadow:0 0 0 1px rgba(0,0,0,.35);transition:box-shadow .5s ease-out';
      document.body.append(dot);
    }
    dot.style.transform = `translate(${event.clientX}px,${event.clientY}px)`;
    if (pressed) {
      dot.style.boxShadow = '0 0 0 16px rgba(234,88,12,.45)';
      setTimeout(() => { dot.style.boxShadow = '0 0 0 1px rgba(0,0,0,.35)'; }, 350);
      // A finger is lifted again; only a mouse stays where it is.
      if (event.pointerType === 'touch') setTimeout(() => { dot.remove(); }, 900);
    }
  };
  addEventListener('pointermove', (event) => place(event, false), { capture: true, passive: true });
  addEventListener('pointerdown', (event) => place(event, true), { capture: true, passive: true });
};

/** One person (or, without a session, a visitor) at one screen. `problems` fills while they work. */
export async function openSeat(browser, { label, session = null, theme = 'light', phone = false, device = null, video = false, where }) {
  if (device && !DEVICES[device]) throw new Error(`No such device: ${device}`);
  const webkit = browser.browserType().name() === 'webkit';
  const size = device ? DEVICES[device].size : phone ? PHONE : video ? VIDEO_DESKTOP : DESKTOP;
  const context = await browser.newContext({
    baseURL: WEB, viewport: size, locale: 'en-US', timezoneId: process.env.TZ, colorScheme: theme, reducedMotion: video ? 'no-preference' : 'reduce',
    // WebKit knows neither of these permissions.
    ...(webkit ? {} : { permissions: ['clipboard-read', 'clipboard-write'] }), ...(phone || device ? { isMobile: true, hasTouch: true } : {}),
    ...(device ? { deviceScaleFactor: DEVICES[device].scale, userAgent: DEVICES[device].agent } : {}),
  });
  context.setDefaultTimeout(15_000);
  await context.addInitScript(([access, refresh, look]) => {
    if (!location.origin.startsWith('http')) return;
    // The notice that no AI provider is set is closed once, as a person would.
    sessionStorage.setItem('deft-ai-banner-dismissed', '1');
    if (localStorage.getItem('feature-evidence')) return;
    localStorage.setItem('feature-evidence', '1');
    localStorage.setItem('deft-theme', look);
    if (access) { localStorage.setItem('deft-access-token', access); localStorage.setItem('deft-refresh-token', refresh); }
  }, [session?.access, session?.refresh, theme]);
  if (video) await context.addInitScript(showPointer);
  const seat = { label, context, phone: phone || !!device, device, theme, size, problems: [], busy: new Set() };
  const problem = (text) => seat.problems.push({ text: plain(text).slice(0, 300), where: where() });
  const address = (request) => `${request.method()} ${request.url().split(/[?#]/)[0].replace(API, '').replace(WEB, '')}`;
  context.on('page', (page) => {
    page.on('pageerror', (error) => problem(`page error: ${error.message}`));
    page.on('console', (message) => { if (message.type() === 'error') problem(`console: ${message.text()} ${message.location().url.split(/[?#]/)[0].replace(API, '')}`); });
    page.on('response', (response) => { if (response.status() >= 400) problem(`${response.status()} ${address(response.request())}`); });
    // A player keeps the request for a file in memory open while it plays.
    page.on('request', (request) => { if (!/\/socket\.io\/|^blob:/.test(request.url())) seat.busy.add(request); });
    page.on('response', (response) => {
      const request = response.request();
      // The end of a request is never told when its page was left, or when only the status of the answer is read.
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) { seat.busy.clear(); seat.busy.add(request); }
      setTimeout(() => seat.busy.delete(request), 2_000);
    });
    page.on('requestfinished', (request) => seat.busy.delete(request));
    page.on('requestfailed', (request) => {
      seat.busy.delete(request);
      const reason = request.failure()?.errorText ?? 'failed';
      // Leaving a page cancels what it was still loading; that is not a failure.
      if (reason !== 'net::ERR_ABORTED' && !/cancelled/i.test(reason)) problem(`${reason} ${address(request)}`);
    });
  });
  seat.page = await context.newPage();
  return seat;
}

/** Waits until nothing has been loading for a moment, no loading sign shows, and fonts and pictures are in. */
export async function settle(seat, quiet = 400) {
  const end = Date.now() + SETTLE_LIMIT_MS;
  let since = Date.now();
  while (Date.now() < end) {
    const loading = seat.busy.size > 0 || await seat.page.locator(LOADING).filter({ visible: true }).count().catch(() => 1) > 0;
    if (loading) since = Date.now();
    else if (Date.now() - since >= quiet) break;
    await sleep(50);
  }
  if (Date.now() >= end) throw new Error('The page was still loading after 15 seconds');
  await seat.page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].filter((image) => !image.complete && image.loading !== 'lazy')
      .map((image) => new Promise((resolve) => { image.onload = resolve; image.onerror = resolve; })));
  });
}

/** The page as a PNG, once two pictures in a row are the same, byte for byte. */
export async function stillPhoto(seat, { whole = false } = {}) {
  const { page, size } = seat;
  await settle(seat);
  if (whole) {
    // Deft scrolls inside the page, so the window grows until the longest of those lists fits.
    const extra = await page.evaluate(() => Math.max(0, ...[...document.querySelectorAll('*')].filter((node) => /auto|scroll/.test(getComputedStyle(node).overflowY)).map((node) => node.scrollHeight - node.clientHeight)));
    if (extra) { await page.setViewportSize({ width: size.width, height: Math.min(6_000, size.height + extra) }); await settle(seat); }
  }
  const take = () => page.screenshot({ fullPage: true, animations: 'disabled', caret: 'hide', scale: 'css' });
  let last = await take();
  let still = false;
  for (let attempt = 0; attempt < 15 && !still; attempt += 1) {
    await sleep(200);
    const next = await take();
    still = next.equals(last);
    last = next;
  }
  if (whole) await page.setViewportSize(size);
  if (!still) throw new Error('The page did not come to rest');
  return last;
}
