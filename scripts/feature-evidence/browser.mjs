// The browser side: one context per opened screen, a watcher for errors and failed requests, and waiting for stillness.
import { FRONT, nameOf } from './front.mjs';
import { API, ENGINE, WEB, plain, sleep } from './lib.mjs';
import { setSpeed } from './relay.mjs';

export const DESKTOP = { width: 1440, height: 960 };
export const PHONE = { width: 390, height: 844 };
export const VIDEO_DESKTOP = { width: 1280, height: 800 };
const SETTLE_LIMIT_MS = 15_000;
const LOADING = '[aria-busy="true"], .animate-spin, .skeleton';

// What a page may do without a question: only Chromium has both for the clipboard, Firefox has neither. WebKit is told
// here about its test camera and microphone; the other two are when they start.
const ALLOWED = { chromium: ['clipboard-read', 'clipboard-write'], webkit: ['clipboard-read', 'camera', 'microphone'], firefox: [] }[ENGINE];
// How each browser words a request that was cancelled.
const CANCELLED = { chromium: ['net::ERR_ABORTED'], webkit: ['Load request cancelled', 'cancelled'], firefox: ['NS_BINDING_ABORTED'] }[ENGINE];

export const launch = (playwright, slowMo = 0, address = '') => (ENGINE === 'chromium' ? launchChromium(playwright.chromium, slowMo, address) : playwright[ENGINE].launch({
  slowMo,
  // The browser's own test camera, without a question.
  ...(ENGINE === 'firefox' ? { firefoxUserPrefs: { 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true } } : {}),
}));
/** A story with an address of its own: this name and all under it are this machine, on the port of front.mjs. */
const named = (address) => (address ? ['--no-proxy-server', `--host-resolver-rules=${['', '*.'].map((under) => `MAP ${under}${nameOf(address)}:443 127.0.0.1:${FRONT}`).join(',')}`] : []);
const launchChromium = (chromium, slowMo, address) => chromium.launch({
  slowMo,
  executablePath: process.env.DEFT_CHROMIUM || undefined,
  args: ['--force-color-profile=srgb', '--disable-lcd-text', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', ...(process.env.DEFT_CHROMIUM ? ['--no-sandbox'] : []), ...named(address)],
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
  // In a frame the pointer is the frame's to show, and out of it no longer.
  addEventListener('pointerover', (event) => { if (event.target instanceof HTMLIFrameElement) dot?.remove(); }, { capture: true, passive: true });
  addEventListener('pointerout', (event) => { if (!event.relatedTarget && window !== window.top) dot?.remove(); }, { capture: true, passive: true });
  addEventListener('blur', () => { const left = dot; const at = left?.style.transform; setTimeout(() => { if (left?.style.transform === at && (window !== window.top || document.activeElement instanceof HTMLIFrameElement)) left?.remove(); }, window === window.top ? 900 : 0); });
  addEventListener('pointermove', (event) => place(event, false), { capture: true, passive: true });
  addEventListener('pointerdown', (event) => place(event, true), { capture: true, passive: true });
};

/** One person (or, without a session, a visitor) at one screen. `problems` fills while they work. */
export async function openSeat(browser, { label, session = null, theme = 'light', phone = false, video = false, where, web = WEB }) {
  const size = phone ? PHONE : video ? VIDEO_DESKTOP : DESKTOP;
  const context = await browser.newContext({
    baseURL: web, ...(web === WEB ? {} : { ignoreHTTPSErrors: true }), viewport: size, locale: 'en-US', timezoneId: process.env.TZ, colorScheme: theme, reducedMotion: video ? 'no-preference' : 'reduce',
    permissions: ALLOWED, ...(phone ? { ...(ENGINE === 'firefox' ? {} : { isMobile: true }), hasTouch: true } : {}),
  });
  context.setDefaultTimeout(15_000);
  await context.addInitScript(([access, refresh, look, deft]) => {
    // Only Deft's own pages: an app at another address never gets the sign-in.
    if (location.origin !== deft) return;
    // The notice that no AI provider is set is closed once, as a person would.
    sessionStorage.setItem('deft-ai-banner-dismissed', '1');
    if (localStorage.getItem('feature-evidence')) return;
    localStorage.setItem('feature-evidence', '1');
    localStorage.setItem('deft-theme', look);
    if (access) { localStorage.setItem('deft-access-token', access); localStorage.setItem('deft-refresh-token', refresh); }
  }, [session?.access, session?.refresh, theme, web]);
  if (video) await context.addInitScript(showPointer);
  if (ENGINE === 'webkit') await context.addInitScript(noteFileName);
  const seat = { label, context, phone, theme, size, problems: [], busy: new Set(), cancelled: new Set(), downloads: new Set(), arrived: new Map() };
  const problem = (text, excused) => seat.problems.push({ text: plain(text).slice(0, 300), where: where(), excused });
  const cameTo = (url, since) => seat.arrived.get(url.split(/[?#]/)[0]) >= since;
  const address = (request) => `${request.method()} ${request.url().split(/[?#]/)[0].replace(API, '').replace(web, '')}`;
  context.on('page', (page) => {
    page.on('load', () => seat.arrived.set(page.url().split(/[?#]/)[0], Date.now()));
    page.on('websocket', (socket) => socket.on('framereceived', () => { seat.live = Date.now(); }));
    page.on('download', (download) => seat.downloads.add(download.url()));
    page.on('pageerror', (error) => {
      // WebKit also writes this error for a request that was cancelled because its page was left. Only that one is excused:
      // it was told as cancelled, or the page it asked for came.
      const since = Date.now();
      const left = ENGINE === 'webkit' && /^\/(\S+) due to access control checks\.$/.exec(error.message)?.[1];
      problem(`page error: ${error.message}`, left ? () => [...seat.cancelled].some((url) => url.endsWith(`//${left}`)) || cameTo(`http://${left}`, since) : undefined);
    });
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      // Next.js writes this when such a request was cancelled by a page load to the same address.
      const next = ENGINE === 'webkit' && /^Failed to fetch RSC payload for (\S+)\. Falling back to browser navigation\. TypeError: Load failed$/.exec(message.text())?.[1];
      // WebKit calls it an error when a page closes a connection that is still being made. It is none when the next one works.
      const socket = ENGINE === 'webkit' && message.text().endsWith('WebSocket is closed before the connection is established.');
      const since = Date.now();
      problem(`console: ${message.text()} ${message.location().url.split(/[?#]/)[0].replace(API, '')}`, next ? () => cameTo(next, since) : socket ? () => seat.live >= since : undefined);
    });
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
      if (CANCELLED.includes(reason)) seat.cancelled.add(request.url());
      // WebKit's words for a page load that became a download, or that a second one to the same address took over. When
      // neither the file nor the page came, it is a failure.
      else { const since = Date.now(); problem(`${reason} ${address(request)}`, ENGINE === 'webkit' && reason === 'Frame load interrupted' ? () => seat.downloads.has(request.url()) || cameTo(request.url(), since) : undefined); }
    });
  });
  seat.page = await context.newPage();
  return seat;
}

/** Keeps the name under which the app has a file saved. */
const noteFileName = () => {
  const real = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function click() { if (this.download) window.evidenceFileName = this.download; return real.call(this); };
};
/** The name a file is saved under. WebKit on Linux writes "_" for a space; then the name the app gave tells which it was. */
export async function fileName(download) {
  const name = download.suggestedFilename();
  if (ENGINE !== 'webkit') return name;
  const given = await download.page().evaluate(() => window.evidenceFileName).catch(() => null);
  return given?.replaceAll(' ', '_') === name ? given : name;
}

/** What the person has just copied. Outside Chromium it is pasted into an empty field, as reading it may be refused. */
export async function copied(page) {
  if (ENGINE === 'chromium') return page.evaluate(() => navigator.clipboard.readText());
  return withField(page, async (field) => { await field.press('ControlOrMeta+v'); return field.inputValue(); });
}
/** Puts a text on the clipboard, as if it was copied somewhere else. */
export async function copy(page, text) {
  if (ENGINE === 'chromium') return page.evaluate((value) => navigator.clipboard.writeText(value), text);
  return withField(page, async (field) => { await field.fill(text); await field.press('ControlOrMeta+a'); await field.press('ControlOrMeta+c'); });
}
async function withField(page, use) {
  const other = await page.context().newPage();
  try {
    await other.setContent('<textarea></textarea>');
    await other.locator('textarea').focus();
    return await use(other.locator('textarea'));
  } finally { await other.close(); await page.bringToFront(); }
}

/** Makes answers come to this page this fast, in bytes a second, or as fast as they do without a number. */
export async function connection(page, speed = -1) {
  if (ENGINE === 'chromium') {
    page.wire ??= await page.context().newCDPSession(page);
    await page.wire.send('Network.enable');
    await page.wire.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: speed, uploadThroughput: -1 });
    return;
  }
  setSpeed(speed);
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
