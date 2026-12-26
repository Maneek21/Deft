// The browser side: one context per opened screen, a watcher for errors and failed requests, and waiting for stillness.
import { API, ENGINE, WEB, plain, sleep } from './lib.mjs';

export const DESKTOP = { width: 1440, height: 960 };
export const PHONE = { width: 390, height: 844 };
export const VIDEO_DESKTOP = { width: 1280, height: 800 };
const SETTLE_LIMIT_MS = 15_000;
// How each engine names a request that was cancelled.
const CANCELLED = /^(net::ERR_ABORTED|NS_BINDING_ABORTED|(Load request )?cancell?ed)$/i;
const LOADING = '[aria-busy="true"], .animate-spin, .skeleton';

// The other engines do not know Chromium's switches, its clipboard permissions, or a phone's screen in Firefox.
export const launch = (browser, slowMo = 0) => browser.launch(ENGINE !== 'chromium' ? { slowMo } : {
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
export async function openSeat(browser, { label, session = null, theme = 'light', phone = false, video = false, where }) {
  const size = phone ? PHONE : video ? VIDEO_DESKTOP : DESKTOP;
  const context = await browser.newContext({
    baseURL: WEB, viewport: size, locale: 'en-US', timezoneId: process.env.TZ, colorScheme: theme, reducedMotion: video ? 'no-preference' : 'reduce',
    ...(ENGINE === 'chromium' ? { permissions: ['clipboard-read', 'clipboard-write'] } : {}),
    ...(phone ? { hasTouch: true, ...(ENGINE === 'firefox' ? {} : { isMobile: true }) } : {}),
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
  const seat = { label, context, phone, theme, size, problems: [], busy: new Set() };
  const problem = (text) => seat.problems.push({ text: plain(text).slice(0, 300), where: where() });
  const address = (request) => `${request.method()} ${request.url().split(/[?#]/)[0].replace(API, '').replace(WEB, '')}`;
  context.on('page', (page) => {
    page.on('pageerror', (error) => problem(`page error: ${error.message}`));
    page.on('console', (message) => { if (message.type() === 'error') problem(`console: ${message.text()} ${message.location().url.split(/[?#]/)[0].replace(API, '')}`); });
    page.on('response', (response) => {
      const request = response.request();
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
      // A new page: the end of what the page before was still loading is not always told.
      for (const entry of seat.busy) if (entry !== request) seat.busy.delete(entry);
    });
    page.on('response', (response) => { if (response.status() >= 400) problem(`${response.status()} ${address(response.request())}`); });
    page.on('request', (request) => { if (!request.url().includes('/socket.io/')) seat.busy.add(request); });
    page.on('requestfinished', (request) => seat.busy.delete(request));
    page.on('requestfailed', (request) => {
      seat.busy.delete(request);
      const reason = request.failure()?.errorText ?? 'failed';
      // Leaving a page cancels what it was still loading; that is not a failure.
      if (!CANCELLED.test(reason)) problem(`${reason} ${address(request)}`);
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
  if (Date.now() >= end) throw new Error(`The page was still loading after 15 seconds: ${[...seat.busy].map((request) => `${request.method()} ${plain(request.url())}`).slice(0, 5).join(', ') || 'a loading sign shows'}`);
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
  const take = () => page.screenshot({ fullPage: true, animations: 'disabled', caret: 'hide' });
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
