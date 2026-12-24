// The browser side: one context per opened screen, a watcher for errors and failed requests, and waiting for stillness.
import { execFileSync } from 'node:child_process';
import { API, WEB, plain, sleep } from './lib.mjs';

export const DESKTOP = { width: 1440, height: 960 };
export const PHONE = { width: 390, height: 844 };
export const VIDEO_DESKTOP = { width: 1280, height: 800 };
const SETTLE_LIMIT_MS = 15_000;
const LOADING = '[aria-busy="true"], .animate-spin, .skeleton';

/** The browser of this run: DEFT_EVIDENCE_BROWSER=chromium|firefox|webkit. */
export const ENGINE = process.env.DEFT_EVIDENCE_BROWSER || 'chromium';
if (!['chromium', 'firefox', 'webkit'].includes(ENGINE)) throw new Error('DEFT_EVIDENCE_BROWSER is chromium, firefox or webkit');
const CHROMIUM = ENGINE === 'chromium';

const firefoxOptions = (slowMo, dark) => ({
  slowMo,
  // Without a window Firefox finds no screen to share. With DEFT_EVIDENCE_HEADED it opens on the display of the machine, for example Xvfb.
  headless: !process.env.DEFT_EVIDENCE_HEADED,
  // An installed Firefox instead of the one Playwright brings.
  ...(process.env.DEFT_FIREFOX ? { channel: 'moz-firefox', executablePath: process.env.DEFT_FIREFOX } : {}),
  firefoxUserPrefs: {
    // A made-up camera, microphone and screen, and no question before them.
    'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true, 'media.getdisplaymedia.enabled': true,
    'media.getusermedia.insecure.enabled': true, 'media.autoplay.default': 0,
    // Two browsers on one machine find each other by address, not by a name on the local network.
    'media.peerconnection.ice.obfuscate_host_addresses': false, 'media.peerconnection.ice.loopback': true,
    // Photos need a page without motion; an installed Firefox does not take this from the context.
    'ui.prefersReducedMotion': slowMo ? 0 : 1,
    // The colours of the system; an installed Firefox does not take these from the context either.
    'ui.systemUsesDarkTheme': dark ? 1 : 0, 'layout.css.prefers-color-scheme.content-override': dark ? 0 : 1,
    // It asks no outside service.
    'services.settings.server': 'http://localhost:1/', 'network.captive-portal-service.enabled': false, 'network.connectivity-service.enabled': false, 'media.gmp-manager.updateEnabled': false,
  },
});

const darkOnes = new WeakMap();
/** A second Firefox like this one, on a system with dark colours. It closes with the first. */
const darkOne = (browser) => darkOnes.get(browser)();

export async function launch(engine, slowMo = 0) {
  if (ENGINE === 'firefox') {
    const browser = await engine.launch(firefoxOptions(slowMo, false));
    let dark;
    darkOnes.set(browser, () => { dark ??= engine.launch(firefoxOptions(slowMo, true)); return dark; });
    const close = browser.close.bind(browser);
    browser.close = async () => { await dark?.then((one) => one.close()).catch(() => {}); await close(); };
    return browser;
  }
  if (ENGINE === 'webkit') return engine.launch({ slowMo });
  return engine.launch({
    slowMo,
    executablePath: process.env.DEFT_CHROMIUM || undefined,
    args: ['--force-color-profile=srgb', '--disable-lcd-text', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', ...(process.env.DEFT_CHROMIUM ? ['--no-sandbox'] : [])],
  });
}

/** What each engine says of a request that the page itself gave up. */
const CANCELLED = { chromium: /^net::ERR_ABORTED$/, firefox: /^NS_BINDING_ABORTED$/, webkit: /^(cancelled|Load request cancelled)$/i };

/** What Playwright cannot do in an installed Firefox, done as a person does: a tap is a click, and a field is filled so that the page notices. */
function byHand(locator) {
  if (locator.typed) return;
  locator.typed = true;
  locator.tap = function tap(options) { return this.click(options); };
  const { fill } = locator;
  // Playwright sets the text in a way that React takes no note of there, so it is set through the browser's own property.
  locator.fill = async function put(text, options) {
    await this.waitFor({ state: 'visible', ...options });
    const isText = await this.evaluate((node) => node.matches('textarea, input:is(:not([type]), [type=text], [type=search], [type=url], [type=email], [type=password], [type=tel], [type=number])'));
    if (!isText) return fill.call(this, text, options);
    for (let n = 0; !await this.isEditable(); n += 1) { if (n > 100) throw new Error('The field cannot be changed'); await sleep(100); }
    await this.evaluate((node, value) => {
      node.focus();
      Object.getOwnPropertyDescriptor(node.constructor.prototype, 'value').set.call(node, value);
      node.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
    }, text);
  };
}

/** An installed Firefox under Playwright never closes the first file picker of a page, so no other opens. The later ones are caught as the page asks for them. */
function laterPickers(page) {
  const wait = page.waitForEvent.bind(page);
  let first = true;
  page.waitForEvent = async (event, options) => {
    if (event !== 'filechooser') return wait(event, options);
    if (first) { first = false; return wait(event, options); }
    await page.evaluate(() => {
      window.askedFor = null;
      if (window.catchesPickers) return;
      window.catchesPickers = true;
      const { click } = HTMLInputElement.prototype;
      HTMLInputElement.prototype.click = function caught() { if (this.type !== 'file') click.call(this); else if (!this.disabled) window.askedFor = this; };
      addEventListener('click', (action) => { if (action.isTrusted && action.target.type === 'file') { action.preventDefault(); window.askedFor = action.target; } });
    });
    const input = (await page.waitForFunction(() => window.askedFor)).asElement();
    return { setFiles: (files) => input.setInputFiles(files), element: () => input, isMultiple: () => input.evaluate((node) => node.multiple) };
  };
}

/** All pages save into one folder, where Firefox numbers a name it has seen: "Hours(1).csv". Gives back the name the page asked for. */
const saved = new WeakMap();
function ownName(browser, download) {
  const names = saved.get(browser) ?? new Set();
  saved.set(browser, names);
  const given = download.suggestedFilename();
  const asked = given.replace(/\(\d+\)(?=(\.[^.]*)?$)/, '');
  const name = names.has(asked) ? asked : given;
  names.add(name);
  download.suggestedFilename = () => name;
}

/** The text on the clipboard. Outside Chromium no page may read it unasked, so it is pasted into a field of an empty page. */
export async function copied(page) {
  if (CHROMIUM) return page.evaluate(() => navigator.clipboard.readText());
  return onDesk(page, async (desk) => { await desk.locator('textarea').focus(); await desk.keyboard.press('ControlOrMeta+v'); await sleep(300); return desk.locator('textarea').inputValue(); });
}

/** Puts a text on the clipboard, outside Chromium as a person does: select and copy. */
export async function copy(page, text) {
  if (CHROMIUM) return page.evaluate((value) => navigator.clipboard.writeText(value), text);
  return onDesk(page, async (desk) => { await desk.locator('textarea').fill(text); await desk.keyboard.press('ControlOrMeta+a'); await desk.keyboard.press('ControlOrMeta+c'); await sleep(300); });
}
async function onDesk(page, work) {
  const desk = await page.context().newPage();
  try { await desk.setContent('<textarea></textarea>'); return await work(desk); } finally { await desk.close(); await page.bringToFront(); }
}

/** Sends the requests of a page that match to another address on this machine. */
export const divert = (page, pattern, change) => page.route(pattern, async (route) => {
  const url = change(route.request().url());
  if (CHROMIUM) return route.continue({ url });
  // The others refuse a request that ends elsewhere, so it is asked beside the browser.
  return route.fulfill({ response: await route.fetch({ url }) });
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
  if (ENGINE === 'firefox' && theme === 'dark') browser = await darkOne(browser);
  const context = await browser.newContext({
    baseURL: WEB, viewport: size, locale: 'en-US', timezoneId: process.env.TZ, colorScheme: theme, reducedMotion: video ? 'no-preference' : 'reduce',
    ...(CHROMIUM ? { permissions: ['clipboard-read', 'clipboard-write'] } : {}),
    // Firefox has no phone mode: there a phone is a window of that size.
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
    if (ENGINE === 'firefox') byHand(Object.getPrototypeOf(page.locator('html')));
    if (ENGINE === 'firefox') laterPickers(page);
    if (ENGINE === 'firefox') page.on('download', (download) => ownName(browser, download));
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
      if (!CANCELLED[ENGINE].test(reason)) problem(`${reason} ${address(request)}`);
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

/**
 * Carries something with the mouse from one point of the page to another, for what the browser itself drags (a link, a file).
 * Playwright cannot let go of such a thing in an installed Firefox; there the mouse of the display does it, with xdotool.
 */
export async function carry(page, from, to, hold = 900) {
  if (ENGINE === 'firefox' && process.env.DEFT_FIREFOX && process.env.DEFT_EVIDENCE_HEADED) {
    await page.bringToFront();
    const [left, top] = await page.evaluate(() => [window.mozInnerScreenX, window.mozInnerScreenY]);
    const hand = (...words) => execFileSync('xdotool', words.map(String));
    const go = (x, y) => hand('mousemove', Math.round(left + x), Math.round(top + y));
    go(from.x, from.y); await sleep(200);
    hand('mousedown', 1); await sleep(100);
    for (let n = 1; n <= 20; n += 1) { go(from.x + (to.x - from.x) * n / 20, from.y + (to.y - from.y) * n / 20); await sleep(40); }
    await sleep(hold);
    hand('mouseup', 1);
    return sleep(200);
  }
  await page.mouse.move(from.x, from.y, { steps: 8 });
  await page.mouse.down();
  await page.mouse.move(from.x + 12, from.y - 8, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 20 });
  await sleep(hold);
  await page.mouse.up();
}
