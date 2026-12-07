import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const execFileAsync = promisify(execFile);

const fixturePath = process.env.DEFT_LINKS_FIXTURE_PATH;
const output = process.env.DEFT_LINKS_EVIDENCE_DIR;
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const webBase = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';

const MIN_VIDEO_SEC = 30;
const MAX_VIDEO_SEC = 120;
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const CAPTION_ID = '__deft_evidence_caption__';

if (!fixturePath || !output) {
  throw new Error('DEFT_LINKS_FIXTURE_PATH and DEFT_LINKS_EVIDENCE_DIR are required');
}

const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const summaryPath = path.join(output, 'summary.json');
const videosDir = path.join(output, 'videos');
await mkdir(videosDir, { recursive: true });

const checks = [];
const screenshots = [];
const videos = [];
const pageErrors = [];

async function recordCheck(id, description, fn) {
  try {
    const detail = await fn();
    checks.push({ id, description, pass: true, detail: detail ?? 'ok' });
    console.log(`PASS [${id}] ${description}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    checks.push({ id, description, pass: false, detail });
    console.error(`FAIL [${id}] ${description}: ${detail}`);
    throw err;
  }
}

async function setCaption(page, text) {
  await page.evaluate(
    ({ id, label }) => {
      let el = document.getElementById(id);
      if (!el) {
        el = document.createElement('div');
        el.id = id;
        Object.assign(el.style, {
          position: 'fixed',
          left: '50%',
          bottom: '16px',
          transform: 'translateX(-50%)',
          zIndex: '2147483647',
          background: 'rgba(15, 23, 42, 0.92)',
          color: '#f8fafc',
          padding: '8px 16px',
          borderRadius: '9999px',
          fontFamily: 'system-ui, -apple-system, sans-serif',
          fontSize: '14px',
          fontWeight: '600',
          letterSpacing: '0.01em',
          boxShadow: '0 6px 24px rgba(0, 0, 0, 0.35)',
          pointerEvents: 'none',
          maxWidth: '92vw',
          textAlign: 'center',
          lineHeight: '1.35',
          whiteSpace: 'normal',
        });
        document.body.appendChild(el);
      }
      el.textContent = label;
      el.style.display = 'block';
    },
    { id: CAPTION_ID, label: text },
  );
}

async function hold(page, ms = 1500) {
  await page.waitForTimeout(ms);
}

/** Takes a clean full-page screenshot with the video caption bar hidden and mouse parked. */
async function shot(page, name) {
  await page.mouse.move(0, 0).catch(() => {});
  await page.evaluate((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  }, CAPTION_ID).catch(() => {});
  const file = `${name}.png`;
  await page.screenshot({ path: path.join(output, file), fullPage: true });
  screenshots.push(file);
  await page.evaluate((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'block';
  }, CAPTION_ID).catch(() => {});
}

/** Takes a close-up screenshot of a locator (e.g., styled document links) with caption hidden and mouse parked. */
async function shotCloseup(page, locator, name) {
  await page.mouse.move(0, 0).catch(() => {});
  await page.evaluate((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  }, CAPTION_ID).catch(() => {});
  const file = `${name}.png`;
  await locator.screenshot({ path: path.join(output, file) });
  screenshots.push(file);
  await page.evaluate((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'block';
  }, CAPTION_ID).catch(() => {});
}

/** Asserts that a link inside the document body has a distinct colour from body text and an underline. */
async function assertLinkStyled(page, linkSelector, label) {
  const link = page.locator(linkSelector).first();
  await link.waitFor({ state: 'visible', timeout: 15_000 });
  const styles = await link.evaluate((el) => {
    const para = el.closest('p') ?? el.parentElement;
    const linkStyle = getComputedStyle(el);
    const bodyStyle = para ? getComputedStyle(para) : getComputedStyle(document.body);
    return {
      linkColor: linkStyle.color,
      bodyColor: bodyStyle.color,
      decoration: linkStyle.textDecorationLine || linkStyle.textDecoration,
      cursor: linkStyle.cursor,
    };
  });
  assert.notEqual(
    styles.linkColor,
    styles.bodyColor,
    `${label}: link color (${styles.linkColor}) must differ from body text color (${styles.bodyColor})`,
  );
  assert.match(
    styles.decoration,
    /underline/i,
    `${label}: link must be underlined (got ${styles.decoration})`,
  );
  return `${label}: link=${styles.linkColor} vs body=${styles.bodyColor}, decoration=${styles.decoration}`;
}

async function measureVideoDurationSec(videoPath) {
  const { stderr } = await execFileAsync('ffmpeg', ['-i', videoPath, '-f', 'null', '-']);
  const matches = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  assert.ok(matches.length > 0, `Could not determine duration for ${videoPath}`);
  const last = matches[matches.length - 1];
  return Number((Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])).toFixed(2));
}

async function saveVideo(page, name) {
  const video = page.video();
  await page.context().close();
  assert.ok(video, `Video recording missing for ${name}`);
  const rawPath = await video.path().catch(() => null);
  const target = path.join(videosDir, name);
  await video.saveAs(target);
  if (rawPath && path.resolve(rawPath) !== path.resolve(target)) {
    await unlink(rawPath).catch(() => {});
  }
  const info = await stat(target);
  const mb = Number((info.size / (1024 * 1024)).toFixed(2));
  const durationSec = await measureVideoDurationSec(target);
  videos.push({ name: `videos/${name}`, bytes: info.size, mb, duration_sec: durationSec });
  await recordCheck(`video-bounds-${name}`, `Video ${name} is watchable (${MIN_VIDEO_SEC}-${MAX_VIDEO_SEC}s) and under 10 MB`, async () => {
    assert.ok(info.size > 0 && info.size < MAX_VIDEO_BYTES, `Video ${name} must be > 0 B and < 10 MB (got ${mb} MB)`);
    assert.ok(
      durationSec >= MIN_VIDEO_SEC && durationSec <= MAX_VIDEO_SEC,
      `Video ${name} duration must be ${MIN_VIDEO_SEC}-${MAX_VIDEO_SEC}s (got ${durationSec}s)`,
    );
    return `${durationSec}s, ${mb} MB`;
  });
}

async function signIn(page, email, theme = 'light', caption = null) {
  await page.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((t) => {
    localStorage.setItem('deft-theme', t);
    document.documentElement.classList.toggle('dark', t === 'dark');
    document.documentElement.classList.toggle('light', t === 'light');
  }, theme);
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  if (caption) await setCaption(page, caption);
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert.ok(response.ok(), `Sign-in failed for ${email}: HTTP ${response.status()}`);
  await page.waitForFunction(() => Boolean(localStorage.getItem('deft-access-token')), null, { timeout: 15_000 });
  return page.evaluate(() => localStorage.getItem('deft-access-token'));
}

const browser = await chromium.launch({ headless: true, slowMo: 300 });

try {
  // 1. Desktop 1440x960 light theme happy path (continuous watchable video)
  const desktopCtx = await browser.newContext({
    viewport: { width: 1440, height: 960 },
    colorScheme: 'light',
    recordVideo: { dir: videosDir, size: { width: 1440, height: 960 } },
  });
  const page = await desktopCtx.newPage();
  page.on('pageerror', (e) => pageErrors.push(`desktop: ${e.message}`));
  await signIn(page, fixture.tessaEmail, 'light', '1. Tessa signs in');

  const editorUrl = `${webBase}/d/${fixture.editorDocId}`;
  await page.goto(editorUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('.ProseMirror[contenteditable="true"]').waitFor({ state: 'visible', timeout: 25_000 });
  await page.getByText('Link here:').waitFor({ state: 'visible', timeout: 20_000 });
  await setCaption(page, '1. Open API Guidelines editor');
  await hold(page, 1500);

  let createdSubpageId = '';
  await recordCheck('wiki-link-existing-and-subpage', 'Typing [[ links an existing document and creates + links a new sub-page inline', async () => {
    await setCaption(page, '2. Type [[ to link an existing document');
    const targetPara = page.locator('.ProseMirror p', { hasText: 'Link here:' }).first();
    await targetPara.click();
    await page.keyboard.press('End');
    await page.keyboard.type('[[Design', { delay: 50 });
    const listbox = page.getByRole('listbox', { name: 'Link a document or create a sub-page' });
    await listbox.waitFor({ state: 'visible', timeout: 15_000 });
    await listbox.getByRole('option', { name: /Design System Overview/ }).waitFor({ state: 'visible', timeout: 15_000 });
    await hold(page, 1500);
    await shot(page, '01-wiki-link-picker');
    await listbox.getByRole('option', { name: /Design System Overview/ }).first().click();
    await page.locator(`.ProseMirror a[href="/d/${fixture.targetDocId}"]`).waitFor({ state: 'visible', timeout: 15_000 });
    await hold(page, 1500);

    await setCaption(page, '3. Type [[ to create and link a new sub-page inline');
    await page.keyboard.type('and [[Release Subpage', { delay: 50 });
    await listbox.waitFor({ state: 'visible', timeout: 15_000 });
    const createOption = listbox.getByRole('option', { name: /Create sub-page .*Release Subpage/i });
    await createOption.waitFor({ state: 'visible', timeout: 15_000 });
    await hold(page, 1200);
    const [createRes] = await Promise.all([
      page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/documents'),
      createOption.click(),
    ]);
    assert.equal(createRes.status(), 201, `Sub-page POST failed with HTTP ${createRes.status()}`);
    const createdBody = await createRes.json();
    const childId = createdBody.document?.id;
    assert.ok(childId, 'Created sub-page must return an id');
    createdSubpageId = childId;
    assert.equal(createdBody.document?.parent_document_id, fixture.editorDocId, 'Sub-page must set parent_document_id');
    await page.locator(`.ProseMirror a[href="/d/${childId}"]`).waitFor({ state: 'visible', timeout: 15_000 });
    await hold(page, 1500);
    await shot(page, '02-wiki-link-and-subpage-inserted');
    return `linked ${fixture.targetDocId} and created sub-page ${childId}`;
  });

  await recordCheck('cmd-k-selection-vs-quick-find', 'Ctrl+K with text selected opens inline link popover (rejecting javascript: URLs) without opening Command Palette', async () => {
    await setCaption(page, '4. Select text + Ctrl+K opens inline link popover');
    const selectPara = page.locator('.ProseMirror p', { hasText: 'Select this phrase' }).first();
    await selectPara.click({ clickCount: 3 });
    await page.keyboard.press('Control+k');
    const linkDialog = page.getByRole('dialog', { name: 'Insert or edit link' });
    await linkDialog.waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await page.getByPlaceholder(/Search|Type \//i).count(), 0, 'Command Palette must NOT open when text is selected');
    await hold(page, 1500);
    await shot(page, '03-cmd-k-selection-link');

    await setCaption(page, '4b. Unsafe javascript: URL is rejected cleanly');
    const urlInput = linkDialog.getByRole('textbox', { name: 'Link URL' });
    await urlInput.fill('javascript:alert(1)');
    await linkDialog.getByRole('button', { name: 'Apply link' }).click();
    await linkDialog.getByRole('alert').waitFor({ state: 'visible' });
    await hold(page, 1500);
    await shot(page, '03b-error-invalid-link-url');

    await setCaption(page, '4c. Valid https:// link applied to selection');
    await urlInput.fill('https://cedar-studio.example/docs');
    await linkDialog.getByRole('button', { name: 'Apply link' }).click();
    await linkDialog.waitFor({ state: 'hidden' });
    await page.locator('.ProseMirror a[href="https://cedar-studio.example/docs"]').waitFor({ state: 'visible' });
    const internalStyle = await assertLinkStyled(page, `.ProseMirror a[href="/d/${fixture.targetDocId}"]`, 'live-light-internal');
    const externalStyle = await assertLinkStyled(page, '.ProseMirror a[href="https://cedar-studio.example/docs"]', 'live-light-external');
    await hold(page, 1500);
    await shotCloseup(page, page.locator('.ProseMirror').first(), '02b-link-closeup-light');
    return `inline link popover separated from Quick Find, rejects unsafe URLs; ${internalStyle}; ${externalStyle}`;
  });

  await recordCheck('heading-shortcut', 'Windows/Linux Ctrl+Shift+2 toggles Heading 2 in the document body', async () => {
    await setCaption(page, '5. Ctrl+Shift+2 toggles Heading 2');
    const headingPara = page.locator('.ProseMirror p', { hasText: 'Heading shortcut target line' }).first();
    await headingPara.click();
    await page.keyboard.press('Control+Shift+Digit2');
    await page.locator('.ProseMirror h2', { hasText: 'Heading shortcut target line' }).waitFor({ state: 'visible', timeout: 10_000 });
    await hold(page, 1500);
    await shot(page, '04-heading-shortcut');
    return 'Ctrl+Shift+2 converted paragraph to h2';
  });

  await recordCheck('at-mentions-stay-off', 'Typing @ in document body does NOT open native-mention picker while DEFT_NATIVE_MENTIONS_ENABLED=false', async () => {
    await setCaption(page, '6. Verify @ body mentions remain OFF');
    const heading = page.locator('.ProseMirror h2', { hasText: 'Heading shortcut target line' }).first();
    await heading.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('@Tessa', { delay: 50 });
    await hold(page, 1500);
    assert.equal(await page.getByRole('listbox', { name: /Mention/i }).count(), 0, 'Native mention picker must stay OFF');
    await shot(page, '09-at-mention-stays-off');
    return 'no native-mention picker opened';
  });

  await recordCheck('mentioned-in-pill-and-in-app-nav', 'Clicking [[ link navigates in-app and shows under-title "Mentioned in N places" pill opening Mentions panel', async () => {
    await setCaption(page, '7. Click [[ link to navigate in-app and open Mentioned-in pill');
    await page.locator(`.ProseMirror a[href="/d/${fixture.targetDocId}"]`).first().click();
    await page.waitForURL((url) => url.pathname === `/d/${fixture.targetDocId}`, { timeout: 20_000 });
    await page.getByText('Color and Typography Tokens').waitFor({ state: 'visible', timeout: 20_000 });

    const pill = page.getByRole('button', { name: /Mentioned in \d+ place/i });
    await pill.waitFor({ state: 'visible', timeout: 20_000 });
    const pillInsideHeader = await pill.evaluate((el) => Boolean(el.closest('header')));
    assert.equal(pillInsideHeader, false, 'Mentioned-in pill must sit under the title, outside header actions');
    const pillText = await pill.innerText();
    await setCaption(page, `7. Under-title pill (${pillText}) opens backlinks panel`);
    await hold(page, 1500);
    await pill.click();
    await page.getByRole('list', { name: 'Mentioned in' }).waitFor({ state: 'visible', timeout: 15_000 });
    await page.getByRole('list', { name: 'Mentioned in' }).getByText('Component Migration Notes').waitFor({ state: 'visible' });
    await page.getByRole('list', { name: 'Mentioned in' }).getByText('Confidential Q4 Goals').waitFor({ state: 'visible' });
    await hold(page, 1500);
    await shot(page, '05-mentioned-in-pill-and-panel');
    return `${pillText} (outside header, opens Mentions panel)`;
  });

  await recordCheck('doc-history-and-sidebar-shortcuts', 'Ctrl+[ / Ctrl+] navigate visited documents and Ctrl+\\ toggles the sidebar', async () => {
    await setCaption(page, '8. Ctrl+[ goes back to previous visited document');
    await page.keyboard.press('Control+[');
    await page.waitForURL((url) => url.pathname === `/d/${fixture.editorDocId}`, { timeout: 15_000 });
    await setCaption(page, '8. Ctrl+[ arrived at API Guidelines; pressing Ctrl+] forward');
    await hold(page, 1500);
    await page.keyboard.press('Control+]');
    await page.waitForURL((url) => url.pathname === `/d/${fixture.targetDocId}`, { timeout: 15_000 });
    await setCaption(page, '8. Ctrl+\\ toggles the sidebar');
    await hold(page, 1200);

    const collapsedBefore = await page.evaluate(() => localStorage.getItem('deft-sidebar-collapsed'));
    await page.keyboard.press('Control+\\');
    await hold(page, 1500);
    const collapsedAfter = await page.evaluate(() => localStorage.getItem('deft-sidebar-collapsed'));
    assert.notEqual(collapsedBefore, collapsedAfter, 'Ctrl+\\ must toggle sidebar collapsed state');
    await shot(page, '06-doc-history-and-sidebar-toggle');
    await page.keyboard.press('Control+\\');
    await hold(page, 1200);
    return `back/forward verified, sidebar toggled ${collapsedBefore} -> ${collapsedAfter}`;
  });

  await recordCheck('cmd-p-quick-find-and-print-fallback', 'Ctrl+P opens Quick Find with /Print fallback and Escape closes it', async () => {
    await setCaption(page, '9. Ctrl+P opens Quick Find (with /Print fallback)');
    await page.keyboard.press('Control+p');
    const paletteInput = page.locator('input[placeholder*="Search"], input[placeholder*="command"]').first();
    await paletteInput.waitFor({ state: 'visible', timeout: 10_000 });
    await paletteInput.fill('/Print');
    await page.getByText('Print / Save as PDF').first().waitFor({ state: 'visible', timeout: 10_000 });
    await hold(page, 1500);
    await shot(page, '07-cmd-p-quick-find');
    await page.keyboard.press('Escape');
    await paletteInput.waitFor({ state: 'hidden', timeout: 10_000 });
    return 'Ctrl+P opened Quick Find and listed /Print / Save as PDF fallback';
  });

  await recordCheck('shortcuts-cheat-sheet', 'Shift+? opens Keyboard Shortcuts cheat sheet outside editable fields', async () => {
    await setCaption(page, '10. Shift+? opens Keyboard Shortcuts cheat sheet');
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.keyboard.press('Shift+?');
    const dialog = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    await dialog.waitFor({ state: 'visible', timeout: 10_000 });
    await dialog.getByText('Link document or create sub-page').waitFor({ state: 'visible' });
    await dialog.getByText('Print / Save as PDF').waitFor({ state: 'visible' });
    await dialog.getByText('Toggle sidebar').waitFor({ state: 'visible' });
    await hold(page, 1800);
    await shot(page, '08-shortcuts-cheat-sheet');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    return 'Shift+? opened cheat sheet with all new shortcuts';
  });

  const storageState = await desktopCtx.storageState();
  await saveVideo(page, '01-links-desktop-happy-path.webm');

  // 2. Phone 390x844 (continuous watchable video covering in-app doc link + backlinks pill + bottom sheet + backlink jump)
  const phoneCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    colorScheme: 'light',
    storageState,
    recordVideo: { dir: videosDir, size: { width: 390, height: 844 } },
  });
  const phonePage = await phoneCtx.newPage();
  phonePage.on('pageerror', (e) => pageErrors.push(`phone: ${e.message}`));
  await recordCheck('phone-mentioned-in-pill', 'Phone 390x844 styles links, navigates in-app, shows Mentioned-in pill, and opens backlinks sheet with no overflow', async () => {
    await phonePage.goto(`${webBase}/d/${fixture.publicLinkingDocId}`, { waitUntil: 'domcontentloaded' });
    await phonePage.getByText('for button tokens.').waitFor({ state: 'visible', timeout: 20_000 });
    const phoneLinkStyle = await assertLinkStyled(phonePage, `.ProseMirror a[href="/d/${fixture.targetDocId}"]`, 'phone-internal');
    await assertLinkStyled(phonePage, '.ProseMirror a[href="https://cedar-studio.example/style-guide"]', 'phone-external');
    await setCaption(phonePage, '1. Phone: styled doc links');
    await hold(phonePage, 3500);
    await shotCloseup(phonePage, phonePage.locator('.ProseMirror p', { hasText: 'for button tokens.' }).first(), '10b-link-closeup-phone');

    await setCaption(phonePage, '2. Phone: tap link to open doc');
    const internalLink = phonePage.locator(`.ProseMirror a[href="/d/${fixture.targetDocId}"]`).first();
    await internalLink.waitFor({ state: 'visible', timeout: 15_000 });
    await hold(phonePage, 2500);
    await internalLink.tap();
    await phonePage.waitForURL((url) => url.pathname === `/d/${fixture.targetDocId}`, { timeout: 20_000 });
    await phonePage.getByText('Color and Typography Tokens').waitFor({ state: 'visible', timeout: 20_000 });

    const pill = phonePage.getByRole('button', { name: /Mentioned in \d+ place/i });
    await pill.waitFor({ state: 'visible', timeout: 20_000 });
    await setCaption(phonePage, '3. Phone: Mentioned-in pill');
    await hold(phonePage, 3500);

    await setCaption(phonePage, '4. Phone: backlinks sheet');
    await pill.tap();
    const list = phonePage.getByRole('list', { name: 'Mentioned in' });
    await list.waitFor({ state: 'visible', timeout: 15_000 });
    const overflow = await phonePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, `Phone overflow: ${overflow}px`);
    await hold(phonePage, 3500);
    await shot(phonePage, '10-phone-mentioned-in-pill');

    await setCaption(phonePage, '5. Phone: jump via backlink');
    await list.getByText('Confidential Q4 Goals').tap();
    await phonePage.waitForURL((url) => url.pathname === `/d/${fixture.privateLinkingDocId}`, { timeout: 20_000 });
    await phonePage.getByText('for private leadership planning.').waitFor({ state: 'visible', timeout: 20_000 });
    await hold(phonePage, 3500);

    await setCaption(phonePage, '6. Phone: return via link');
    await phonePage.locator(`.ProseMirror a[href="/d/${fixture.targetDocId}"]`).first().tap();
    await phonePage.waitForURL((url) => url.pathname === `/d/${fixture.targetDocId}`, { timeout: 20_000 });
    await phonePage.getByRole('button', { name: /Mentioned in \d+ place/i }).waitFor({ state: 'visible', timeout: 20_000 });
    await hold(phonePage, 3500);

    await setCaption(phonePage, '7. Phone: open new sub-page');
    await phonePage.goto(`${webBase}/d/${fixture.editorDocId}`, { waitUntil: 'domcontentloaded' });
    await phonePage.getByText('Link here:').waitFor({ state: 'visible', timeout: 20_000 });
    if (createdSubpageId) {
      const subLink = phonePage.locator(`.ProseMirror a[href="/d/${createdSubpageId}"]`).first();
      if (await subLink.isVisible({ timeout: 5_000 }).catch(() => false)) {
        await hold(phonePage, 2500);
        await subLink.tap();
        await phonePage.waitForURL((url) => url.pathname === `/d/${createdSubpageId}`, { timeout: 20_000 });
        await setCaption(phonePage, '8. Phone: Release Subpage');
        await hold(phonePage, 3500);
      } else {
        await hold(phonePage, 4000);
      }
    } else {
      await hold(phonePage, 4000);
    }
    return `overflow=${overflow}px; ${phoneLinkStyle}`;
  });
  await saveVideo(phonePage, '02-links-phone.webm');

  // 3. Dark mode 1440x960
  const darkCtx = await browser.newContext({
    viewport: { width: 1440, height: 960 },
    colorScheme: 'dark',
    storageState,
  });
  await darkCtx.addInitScript(() => {
    localStorage.setItem('deft-theme', 'dark');
  });
  const darkPage = await darkCtx.newPage();
  darkPage.on('pageerror', (e) => pageErrors.push(`dark: ${e.message}`));
  await recordCheck('dark-mode-pill-and-panel', 'Dark mode styles internal/external links and renders Mentioned-in pill and backlinks panel cleanly', async () => {
    await darkPage.goto(`${webBase}/d/${fixture.publicLinkingDocId}`, { waitUntil: 'domcontentloaded' });
    await darkPage.getByText('for button tokens.').waitFor({ state: 'visible', timeout: 20_000 });
    const darkInternal = await assertLinkStyled(darkPage, `.ProseMirror a[href="/d/${fixture.targetDocId}"]`, 'dark-internal');
    const darkExternal = await assertLinkStyled(darkPage, '.ProseMirror a[href="https://cedar-studio.example/style-guide"]', 'dark-external');
    await hold(darkPage, 800);
    await shotCloseup(darkPage, darkPage.locator('.ProseMirror p', { hasText: 'for button tokens.' }).first(), '11b-link-closeup-dark');

    await darkPage.goto(`${webBase}/d/${fixture.targetDocId}`, { waitUntil: 'domcontentloaded' });
    const pill = darkPage.getByRole('button', { name: /Mentioned in \d+ place/i });
    await pill.waitFor({ state: 'visible', timeout: 20_000 });
    await pill.click();
    await darkPage.getByRole('list', { name: 'Mentioned in' }).waitFor({ state: 'visible', timeout: 15_000 });
    await hold(darkPage, 1000);
    await shot(darkPage, '11-dark-mode-pill-and-panel');
    return `${darkInternal}; ${darkExternal}`;
  });
  await darkCtx.close();

  // 4. Access rules: Owen (cannot see Tessa's private linking doc) & Priya (view-only doc)
  const owenCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light' });
  const owenPage = await owenCtx.newPage();
  owenPage.on('pageerror', (e) => pageErrors.push(`owen: ${e.message}`));
  const owenToken = await signIn(owenPage, fixture.owenEmail, 'light');
  await recordCheck('access-backlink-isolation', 'Member without access to a private linking doc never sees its title or count in Mentioned-in', async () => {
    const res = await fetch(`${apiBase}/api/documents/${fixture.targetDocId}/mentioned-in`, {
      headers: { Authorization: `Bearer ${owenToken}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    const titles = (body.mentioned_in ?? []).map((x) => x.title);
    assert.ok(titles.includes('Component Migration Notes'), 'Owen should see public backlink');
    assert.equal(titles.includes('Confidential Q4 Goals'), false, 'Owen must NEVER see private backlink title');

    await owenPage.goto(`${webBase}/d/${fixture.targetDocId}`, { waitUntil: 'domcontentloaded' });
    const pill = owenPage.getByRole('button', { name: /Mentioned in \d+ place/i });
    await pill.waitFor({ state: 'visible', timeout: 20_000 });
    await pill.click();
    const list = owenPage.getByRole('list', { name: 'Mentioned in' });
    await list.waitFor({ state: 'visible', timeout: 15_000 });
    await list.getByText('Component Migration Notes').waitFor({ state: 'visible' });
    assert.equal(await owenPage.getByText('Confidential Q4 Goals').count(), 0);
    await shot(owenPage, '12-access-backlink-isolation');
    return `Owen sees ${titles.length} visible backlink(s), 0 private titles leaked`;
  });
  await owenCtx.close();

  const priyaCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light' });
  const priyaPage = await priyaCtx.newPage();
  priyaPage.on('pageerror', (e) => pageErrors.push(`priya: ${e.message}`));
  await signIn(priyaPage, fixture.priyaEmail, 'light');
  await recordCheck('access-readonly-viewer', 'View-only reader sees styled links in read-only view and cannot trigger [[ picker or link editing', async () => {
    await priyaPage.goto(`${webBase}/d/${fixture.readOnlyDocId}`, { waitUntil: 'domcontentloaded' });
    await priyaPage.getByText('Read-only specification text for Priya').waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await priyaPage.locator('[data-testid="document-toolbar"]').count(), 0);
    assert.equal(await priyaPage.getByRole('listbox', { name: 'Link a document or create a sub-page' }).count(), 0);
    const roInternal = await assertLinkStyled(priyaPage, `.ProseMirror a[href="/d/${fixture.targetDocId}"]`, 'readonly-internal');
    const roExternal = await assertLinkStyled(priyaPage, '.ProseMirror a[href="https://cedar-studio.example/rfc"]', 'readonly-external');
    await shot(priyaPage, '13-access-readonly-viewer');
    await shotCloseup(priyaPage, priyaPage.locator('.ProseMirror p', { hasText: 'Read-only specification text for Priya' }).first(), '13b-link-closeup-readonly');
    return `read-only links styled, no toolbar; ${roInternal}; ${roExternal}`;
  });
  await priyaCtx.close();

  // Guest in same workspace (shared on targetDocId only, NO open-drive or private-drive access)
  const samiraCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light' });
  const samiraPage = await samiraCtx.newPage();
  samiraPage.on('pageerror', (e) => pageErrors.push(`samira: ${e.message}`));
  const samiraToken = await signIn(samiraPage, fixture.samiraEmail, 'light');
  await recordCheck('access-guest-backlink-isolation', 'Guest with direct doc share sees zero open-drive or private-drive backlinks and is refused on unshared docs', async () => {
    const res = await fetch(`${apiBase}/api/documents/${fixture.targetDocId}/mentioned-in`, {
      headers: { Authorization: `Bearer ${samiraToken}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.mentioned_in ?? [], [], 'Guest must see 0 backlinks from unshared open/private drives');

    const privRes = await fetch(`${apiBase}/api/documents/${fixture.privateLinkingDocId}/mentioned-in`, {
      headers: { Authorization: `Bearer ${samiraToken}` },
    });
    assert.equal(privRes.status, 404, `Guest must get 404 on unshared private doc mentioned-in, got ${privRes.status}`);

    await samiraPage.goto(`${webBase}/d/${fixture.targetDocId}`, { waitUntil: 'domcontentloaded' });
    await samiraPage.getByText('Color and Typography Tokens').waitFor({ state: 'visible', timeout: 20_000 });
    await hold(samiraPage, 1000);
    assert.equal(await samiraPage.getByRole('button', { name: /Mentioned in \d+ place/i }).count(), 0, 'Guest must not see Mentioned-in pill for unshared linking docs');
    assert.equal(await samiraPage.getByText('Component Migration Notes').count(), 0);
    assert.equal(await samiraPage.getByText('Confidential Q4 Goals').count(), 0);
    await shot(samiraPage, '12b-access-guest-backlink-isolation');
    return 'guest saw 0 backlinks on shared doc and got 404 on unshared doc';
  });
  await samiraCtx.close();

  // Person from another workspace (Oak Labs)
  const felixCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light' });
  const felixPage = await felixCtx.newPage();
  felixPage.on('pageerror', (e) => pageErrors.push(`felix: ${e.message}`));
  const felixToken = await signIn(felixPage, fixture.felixEmail, 'light');
  await recordCheck('access-other-workspace-refused', 'Person from another workspace is refused on document UI and mentioned-in API', async () => {
    const res = await fetch(`${apiBase}/api/documents/${fixture.targetDocId}/mentioned-in`, {
      headers: { Authorization: `Bearer ${felixToken}` },
    });
    assert.equal(res.status, 404, `Cross-workspace mentioned-in must return 404, got ${res.status}`);

    await felixPage.goto(`${webBase}/d/${fixture.targetDocId}`, { waitUntil: 'domcontentloaded' });
    await felixPage.getByText(/don.?t have access to this document/i).waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await felixPage.getByText('Color and Typography Tokens').count(), 0);
    assert.equal(await felixPage.getByText('Confidential Q4 Goals').count(), 0);
    await shot(felixPage, '12c-access-other-workspace-refused');
    return 'other-workspace person refused on UI and got 404 on mentioned-in API';
  });
  await felixCtx.close();

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);
} finally {
  await browser.close();
  const failed = checks.filter((c) => !c.pass).length;
  await writeFile(
    summaryPath,
    JSON.stringify(
      {
        feature: 'links',
        all_passed: failed === 0 && pageErrors.length === 0,
        passed_count: checks.filter((c) => c.pass).length,
        failed_count: failed,
        checks,
        screenshots,
        videos,
        errors: pageErrors,
      },
      null,
      2,
    ),
  );
}
