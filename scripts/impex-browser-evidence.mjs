import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const execFileAsync = promisify(execFile);

const fixturePath = process.env.DEFT_IMPEX_FIXTURE_PATH;
const output = process.env.DEFT_IMPEX_EVIDENCE_DIR;
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const webBase = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const switchOffMode = process.argv.includes('--switch-off');
const sheetsOffMode = process.argv.includes('--sheets-off');

const MIN_VIDEO_SEC = 30;
const MAX_VIDEO_SEC = 120;
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const CAPTION_ID = '__deft_evidence_caption__';

if (!fixturePath || !output) {
  throw new Error('DEFT_IMPEX_FIXTURE_PATH and DEFT_IMPEX_EVIDENCE_DIR are required');
}

const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const summaryPath = path.join(output, 'summary.json');
const videosDir = path.join(output, 'videos');
await mkdir(videosDir, { recursive: true });

let existingSummary = { feature: 'impex', checks: [], screenshots: [], videos: [], errors: [] };
if (switchOffMode || sheetsOffMode) {
  try {
    existingSummary = JSON.parse(await readFile(summaryPath, 'utf8'));
  } catch {
    // Start fresh if summary.json is absent.
  }
}

const checks = existingSummary.checks;
const screenshots = existingSummary.screenshots;
const videos = existingSummary.videos;
const pageErrors = existingSummary.errors;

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

async function importViaDialog(page, driveUrl, filePath, expectedText, captionPrefix, shotName, dialogShotName = null) {
  await page.goto(driveUrl, { waitUntil: 'domcontentloaded' });
  const importBtn = page.getByRole('button', { name: 'Import documents' });
  await importBtn.waitFor({ state: 'visible', timeout: 20_000 });
  await setCaption(page, `${captionPrefix}: open Import dialog and choose file`);
  await importBtn.click();
  const dialog = page.getByRole('dialog', { name: 'Import documents' });
  await dialog.waitFor({ state: 'visible', timeout: 15_000 });
  if (dialogShotName) {
    await dialog.getByText(/up to 5 MB/i).waitFor({ state: 'visible' });
    await dialog.getByText(/up to 50 MB/i).waitFor({ state: 'visible' });
    await hold(page, 1500);
    await shot(page, dialogShotName);
  }
  await dialog.locator('input[type="file"][aria-label="Choose file to import"]').setInputFiles(filePath);
  const submit = dialog.getByRole('button', { name: 'Import', exact: true });
  await submit.waitFor({ state: 'visible' });
  await hold(page, 1200);
  await setCaption(page, `${captionPrefix}: importing and verifying report`);
  await submit.click();
  const doneDialog = page.getByRole('dialog', { name: 'Import complete' });
  await doneDialog.waitFor({ state: 'visible', timeout: 30_000 });
  await hold(page, 1500);
  await setCaption(page, `${captionPrefix}: open imported document`);
  const openBtn = doneDialog.getByRole('button', { name: 'Open document', exact: true });
  await openBtn.click();
  await page.waitForURL((url) => url.pathname.startsWith('/d/'), { timeout: 20_000 });
  await page.getByText(expectedText, { exact: false }).first().waitFor({ state: 'visible', timeout: 20_000 });
  await setCaption(page, `${captionPrefix}: verified imported document text`);
  await hold(page, 1500);
  if (shotName) await shot(page, shotName);
  return page.url();
}

const browser = await chromium.launch({ headless: true, slowMo: 300 });

try {
  if (switchOffMode) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(`switch-off: ${e.message}`));
    const token = await signIn(page, fixture.mayaEmail, 'light');

    await recordCheck('switch-off-capabilities', 'API capabilities reports import_export_enabled=false and export returns 404 FEATURE_DISABLED', async () => {
      const capRes = await fetch(`${apiBase}/api/documents/capabilities`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(capRes.status, 200);
      const cap = await capRes.json();
      assert.equal(cap.import_export_enabled, false);

      const expRes = await fetch(`${apiBase}/api/documents/${fixture.exportDocId}/export?format=markdown`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(expRes.status, 404);
      const body = await expRes.json();
      assert.equal(body.code, 'FEATURE_DISABLED');
      return 'capabilities=false, export=404 FEATURE_DISABLED';
    });

    await recordCheck('switch-off-ui', 'Switch OFF hides Import button on Drive and Export items in document ⋯ menu', async () => {
      await page.goto(`${webBase}/drive/${fixture.handbookDriveId}`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'New document' }).waitFor({ state: 'visible', timeout: 20_000 });
      await hold(page, 1000);
      assert.equal(await page.getByRole('button', { name: 'Import documents' }).count(), 0, 'Import button must be hidden');
      await shot(page, '14-switch-off-drive');

      await page.goto(`${webBase}/d/${fixture.exportDocId}`, { waitUntil: 'domcontentloaded' });
      await page.getByText('Release Readiness Checklist').first().waitFor({ state: 'visible', timeout: 20_000 });
      await page.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole('menuitem', { name: 'Copy link' }).waitFor({ state: 'visible' });
      assert.equal(await page.getByRole('menuitem', { name: 'Export as Markdown' }).count(), 0);
      assert.equal(await page.getByRole('menuitem', { name: 'Export as Word (.docx)' }).count(), 0);
      assert.equal(await page.getByRole('menuitem', { name: 'Print / Save as PDF' }).count(), 0);
      await shot(page, '15-switch-off-doc-menu');
      return 'Import button and Export menu items absent';
    });

    await ctx.close();
  } else if (sheetsOffMode) {
    const driveUrl = `${webBase}/drive/${fixture.handbookDriveId}`;
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(`sheets-off: ${e.message}`));
    const token = await signIn(page, fixture.mayaEmail, 'light');

    await recordCheck('sheets-off-capabilities', 'With DEFT_SHEETS_ENABLED=false, /capabilities reports sheets_enabled=false and import_export_enabled=true', async () => {
      const capRes = await fetch(`${apiBase}/api/documents/capabilities`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(capRes.status, 200);
      const cap = await capRes.json();
      assert.deepEqual(cap, { sheets_enabled: false, import_export_enabled: true });
      return 'sheets_enabled=false, import_export_enabled=true';
    });

    await recordCheck('sheets-off-import-works', 'With DEFT_SHEETS_ENABLED=false, Drive menu hides New spreadsheet, keeps Import, and importing a Markdown file succeeds', async () => {
      await page.goto(driveUrl, { waitUntil: 'domcontentloaded' });
      const importBtn = page.getByRole('button', { name: 'Import documents' });
      await importBtn.waitFor({ state: 'visible', timeout: 20_000 });
      await hold(page, 1000);
      assert.equal(await page.getByRole('button', { name: 'New spreadsheet' }).count(), 0, 'New spreadsheet button must be hidden when Sheets is off');
      await shot(page, '17a-sheets-off-drive-menu');

      const importedUrl = await importViaDialog(
        page,
        driveUrl,
        fixture.files.mdPath,
        'NORTHWIND_MD_IMPORT_OK',
        'Sheets OFF: Import Markdown (.md)',
        '17-sheets-off-import-works',
      );
      return `Sheets off: Import button visible, New spreadsheet absent, imported ${importedUrl}`;
    });

    await ctx.close();
  } else {
    const driveUrl = `${webBase}/drive/${fixture.handbookDriveId}`;

    // 1. Happy path desktop 1440x960 light theme (continuous watchable video)
    const desktopCtx = await browser.newContext({
      viewport: { width: 1440, height: 960 },
      colorScheme: 'light',
      acceptDownloads: true,
      recordVideo: { dir: videosDir, size: { width: 1440, height: 960 } },
    });
    const page = await desktopCtx.newPage();
    page.on('pageerror', (e) => pageErrors.push(`desktop: ${e.message}`));
    const mayaToken = await signIn(page, fixture.mayaEmail, 'light', '0. Maya signs in');
    assert.ok(mayaToken, 'Maya access token acquired');

    await recordCheck('drive-menu-both-buttons', 'New-document menu shows both Import and New spreadsheet when both capabilities are enabled', async () => {
      await page.goto(driveUrl, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Import documents' }).waitFor({ state: 'visible', timeout: 20_000 });
      await page.getByRole('button', { name: 'New spreadsheet' }).waitFor({ state: 'visible', timeout: 20_000 });
      await page.getByRole('button', { name: 'New document' }).waitFor({ state: 'visible', timeout: 20_000 });
      await setCaption(page, '0b. Drive menu shows both Import and New spreadsheet');
      await hold(page, 1500);
      await shot(page, '00-drive-menu-import-and-spreadsheet');
      return 'Import and New spreadsheet buttons both visible';
    });

    await recordCheck('import-markdown', 'Import synthetic Markdown fixture and assert imported text', async () => {
      return importViaDialog(
        page,
        driveUrl,
        fixture.files.mdPath,
        'NORTHWIND_MD_IMPORT_OK',
        '1. Import Markdown (.md)',
        '02-imported-markdown',
        '01-drive-import-dialog',
      );
    });

    await recordCheck('import-docx', 'Import synthetic Word (.docx) fixture and assert imported text', async () => {
      return importViaDialog(
        page,
        driveUrl,
        fixture.files.docxPath,
        'NORTHWIND_DOCX_IMPORT_OK',
        '2. Import Word (.docx)',
        '03-imported-docx',
      );
    });

    await recordCheck('import-notion-zip', 'Import synthetic Notion (.zip) bundle and assert imported text', async () => {
      return importViaDialog(
        page,
        driveUrl,
        fixture.files.notionZipPath,
        'NORTHWIND_NOTION_IMPORT_OK',
        '3. Import Notion export (.zip)',
        '04-imported-notion-zip',
      );
    });

    await recordCheck('import-html', 'Import synthetic HTML fixture and assert sanitized imported text', async () => {
      const url = await importViaDialog(
        page,
        driveUrl,
        fixture.files.htmlPath,
        'NORTHWIND_HTML_IMPORT_OK',
        '4. Import sanitized HTML (.html)',
        '05-imported-html',
      );
      const xssFlag = await page.evaluate(() => Boolean(window.__xss));
      assert.equal(xssFlag, false, 'Imported HTML script must not execute');
      return url;
    });

    await recordCheck('export-markdown', 'Export document as Markdown via ⋯ menu and verify filename, size, and body text', async () => {
      await page.goto(`${webBase}/d/${fixture.exportDocId}`, { waitUntil: 'domcontentloaded' });
      await page.getByText('Release Readiness Checklist').first().waitFor({ state: 'visible', timeout: 20_000 });
      await setCaption(page, '5. Export document as Markdown (.md)');
      await page.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole('menuitem', { name: 'Export as Markdown' }).waitFor({ state: 'visible' });
      await hold(page, 1500);
      await shot(page, '06-export-menu-desktop');
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 20_000 }),
        page.getByRole('menuitem', { name: 'Export as Markdown' }).click(),
      ]);
      const filename = download.suggestedFilename();
      assert.match(filename, /\.md$/i, `Expected .md filename, got ${filename}`);
      const saved = path.join(output, 'downloaded-export.md');
      await download.saveAs(saved);
      const md = await readFile(saved, 'utf8');
      assert.ok(md.length > 40, 'Downloaded Markdown must be non-empty');
      assert.match(md, /Release Readiness Checklist/);
      assert.match(md, /northwind-export-marker-707/);
      await setCaption(page, `5. Downloaded ${filename} (${md.length} B)`);
      await hold(page, 1500);
      return `${filename} (${md.length} bytes)`;
    });

    await recordCheck('export-docx', 'Export document as Word (.docx) via ⋯ menu and verify ZIP/XML contents', async () => {
      await setCaption(page, '6. Export document as Word (.docx)');
      await page.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole('menuitem', { name: 'Export as Word (.docx)' }).waitFor({ state: 'visible' });
      await hold(page, 1000);
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 20_000 }),
        page.getByRole('menuitem', { name: 'Export as Word (.docx)' }).click(),
      ]);
      const filename = download.suggestedFilename();
      assert.match(filename, /\.docx$/i, `Expected .docx filename, got ${filename}`);
      const saved = path.join(output, 'downloaded-export.docx');
      await download.saveAs(saved);
      const bytes = await readFile(saved);
      assert.ok(bytes.length > 500, `Expected valid .docx size, got ${bytes.length}`);
      assert.equal(bytes[0], 0x50, 'DOCX must start with ZIP signature P');
      assert.equal(bytes[1], 0x4b, 'DOCX must start with ZIP signature K');
      const { stdout: docXml } = await execFileAsync('python3', [
        '-c',
        'import zipfile,sys; print(zipfile.ZipFile(sys.argv[1]).read("word/document.xml").decode("utf-8"))',
        saved,
      ]);
      assert.match(docXml, /Release Readiness Checklist/);
      assert.match(docXml, /northwind-export-marker-707/);
      assert.doesNotMatch(docXml, />bash</, 'DOCX code block must not emit a stray language line');
      await setCaption(page, `6. Downloaded ${filename} (${bytes.length} B, OOXML verified)`);
      await hold(page, 1500);
      return `${filename} (${bytes.length} bytes)`;
    });

    await recordCheck('print-pdf-media', 'Print / Save as PDF stylesheet hides header/chrome and keeps document content', async () => {
      await setCaption(page, '7. Print / Save as PDF (@media print layout)');
      await page.emulateMedia({ media: 'print' });
      const headerHidden = await page.evaluate(() => {
        const hdr = document.querySelector('header[data-print-hide]');
        return hdr ? getComputedStyle(hdr).display === 'none' : false;
      });
      assert.equal(headerHidden, true, 'Document header must hide under @media print');
      await hold(page, 1500);
      await shot(page, '07-print-pdf-view');
      await page.emulateMedia({ media: 'screen' });
      return 'header hidden under @media print';
    });

    await recordCheck('error-bad-and-oversized-files', 'Import dialog refuses unsupported (.pdf), corrupt (.docx), and oversized (>5 MB .md) files', async () => {
      await page.goto(driveUrl, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Import documents' }).click();
      const dialog = page.getByRole('dialog', { name: 'Import documents' });
      await dialog.waitFor({ state: 'visible' });
      const fileInput = dialog.locator('input[type="file"][aria-label="Choose file to import"]');

      await setCaption(page, '8. Error states: unsupported .pdf rejected');
      await fileInput.setInputFiles(fixture.files.unsupportedPdfPath);
      await dialog.getByRole('alert').filter({ hasText: /Supported formats/i }).waitFor({ state: 'visible' });
      await hold(page, 1500);
      await shot(page, '12-error-unsupported-pdf');

      await setCaption(page, '8. Error states: corrupt .docx rejected by server');
      await fileInput.setInputFiles(fixture.files.corruptDocxPath);
      await dialog.getByRole('button', { name: 'Import', exact: true }).click();
      await dialog.getByRole('alert').waitFor({ state: 'visible', timeout: 20_000 });
      await hold(page, 1500);
      await shot(page, '13-error-corrupt-docx');

      await setCaption(page, '8. Error states: oversized >5 MB Markdown rejected');
      await fileInput.setInputFiles(fixture.files.oversizedMdPath);
      await dialog.getByRole('alert').filter({ hasText: /too large/i }).waitFor({ state: 'visible' });
      await hold(page, 1500);
      await shot(page, '13b-error-oversized-file');
      return 'unsupported .pdf, corrupt .docx, and oversized .md all cleanly refused';
    });

    const storageState = await desktopCtx.storageState();
    await saveVideo(page, '01-impex-desktop-happy-path.webm');

    // 1b. Spreadsheet page: no Word/PDF/Markdown export in ⋯ menu and export API refuses with 400 WRONG_DOCUMENT_KIND
    const sheetCtx = await browser.newContext({
      viewport: { width: 1440, height: 960 },
      colorScheme: 'light',
      storageState,
    });
    const sheetPage = await sheetCtx.newPage();
    sheetPage.on('pageerror', (e) => pageErrors.push(`sheet: ${e.message}`));
    await recordCheck('spreadsheet-no-doc-export', 'Spreadsheet page hides Word/PDF/Markdown export items and export API refuses spreadsheet with 400 WRONG_DOCUMENT_KIND', async () => {
      const createRes = await fetch(`${apiBase}/api/documents`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${mayaToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          drive_id: fixture.handbookDriveId,
          kind: 'spreadsheet',
          title: 'Northwind Q4 Budget',
        }),
      });
      assert.equal(createRes.status, 201, `Create spreadsheet failed: HTTP ${createRes.status}`);
      const { document: createdSheet } = await createRes.json();
      assert.equal(createdSheet.kind, 'spreadsheet');

      for (const fmt of ['markdown', 'docx']) {
        const expRes = await fetch(`${apiBase}/api/documents/${createdSheet.id}/export?format=${fmt}`, {
          headers: { Authorization: `Bearer ${mayaToken}` },
        });
        assert.equal(expRes.status, 400, `Expected 400 exporting spreadsheet as ${fmt}, got ${expRes.status}`);
        const errBody = await expRes.json();
        assert.equal(errBody.code, 'WRONG_DOCUMENT_KIND');
      }

      await sheetPage.goto(`${webBase}/d/${createdSheet.id}`, { waitUntil: 'domcontentloaded' });
      await sheetPage.locator('textarea[aria-label="Document title"]').waitFor({ state: 'visible', timeout: 20_000 });
      await sheetPage.getByRole('button', { name: 'More actions' }).click();
      await sheetPage.getByRole('menuitem', { name: 'Copy link' }).waitFor({ state: 'visible', timeout: 10_000 });
      assert.equal(await sheetPage.getByRole('menuitem', { name: 'Export as Markdown' }).count(), 0);
      assert.equal(await sheetPage.getByRole('menuitem', { name: 'Export as Word (.docx)' }).count(), 0);
      assert.equal(await sheetPage.getByRole('menuitem', { name: 'Print / Save as PDF' }).count(), 0);
      await hold(sheetPage, 1000);
      await shot(sheetPage, '16-spreadsheet-no-doc-export');
      return `sheet ${createdSheet.id}: API 400 WRONG_DOCUMENT_KIND (md+docx), menu hides doc export items`;
    });
    await sheetCtx.close();

    // 2. Phone 390x844 (continuous watchable video covering phone import + phone export)
    const phoneCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      colorScheme: 'light',
      acceptDownloads: true,
      storageState,
      recordVideo: { dir: videosDir, size: { width: 390, height: 844 } },
    });
    const phonePage = await phoneCtx.newPage();
    phonePage.on('pageerror', (e) => pageErrors.push(`phone: ${e.message}`));
    await recordCheck('phone-import-and-export', 'Phone 390x844 completes Import and Export with no horizontal overflow', async () => {
      await phonePage.goto(driveUrl, { waitUntil: 'domcontentloaded' });
      const importBtn = phonePage.getByRole('button', { name: 'Import documents' });
      await importBtn.waitFor({ state: 'visible', timeout: 20_000 });
      await setCaption(phonePage, '1. Phone: Import dialog');
      await hold(phonePage, 3000);
      await importBtn.tap();
      const dialog = phonePage.getByRole('dialog', { name: 'Import documents' });
      await dialog.waitFor({ state: 'visible' });
      const driveOverflow = await phonePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(driveOverflow <= 1, `Phone import dialog overflow: ${driveOverflow}px`);
      await hold(phonePage, 3000);
      await shot(phonePage, '08-phone-import-dialog');

      await setCaption(phonePage, '2. Phone: import Markdown');
      await dialog.locator('input[type="file"][aria-label="Choose file to import"]').setInputFiles(fixture.files.mdPath);
      await hold(phonePage, 2500);
      await dialog.getByRole('button', { name: 'Import', exact: true }).tap();
      const doneDialog = phonePage.getByRole('dialog', { name: 'Import complete' });
      await doneDialog.waitFor({ state: 'visible', timeout: 30_000 });
      await setCaption(phonePage, '3. Phone: open imported doc');
      await hold(phonePage, 3000);
      await doneDialog.getByRole('button', { name: 'Open document', exact: true }).tap();
      await phonePage.waitForURL((url) => url.pathname.startsWith('/d/'), { timeout: 20_000 });
      await phonePage.getByText('NORTHWIND_MD_IMPORT_OK', { exact: false }).first().waitFor({ state: 'visible', timeout: 20_000 });
      await setCaption(phonePage, '4. Phone: imported text OK');
      await hold(phonePage, 3500);

      await phonePage.goto(`${webBase}/d/${fixture.exportDocId}`, { waitUntil: 'domcontentloaded' });
      await phonePage.getByText('Release Readiness Checklist').first().waitFor({ state: 'visible', timeout: 20_000 });
      await setCaption(phonePage, '5. Phone: Export menu');
      await hold(phonePage, 2500);
      await phonePage.getByRole('button', { name: 'More actions' }).tap();
      await phonePage.getByRole('menuitem', { name: 'Export as Markdown' }).waitFor({ state: 'visible' });
      const docOverflow = await phonePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(docOverflow <= 1, `Phone export menu overflow: ${docOverflow}px`);
      await hold(phonePage, 3000);
      await shot(phonePage, '09-phone-export-menu');

      await setCaption(phonePage, '6. Phone: export Markdown');
      const [mdDownload] = await Promise.all([
        phonePage.waitForEvent('download', { timeout: 20_000 }),
        phonePage.getByRole('menuitem', { name: 'Export as Markdown' }).tap(),
      ]);
      assert.match(mdDownload.suggestedFilename(), /\.md$/i);
      await setCaption(phonePage, '6. Phone: .md downloaded');
      await hold(phonePage, 3000);

      await setCaption(phonePage, '7. Phone: export Word');
      await phonePage.getByRole('button', { name: 'More actions' }).tap();
      await phonePage.getByRole('menuitem', { name: 'Export as Word (.docx)' }).waitFor({ state: 'visible' });
      await hold(phonePage, 2000);
      const [docxDownload] = await Promise.all([
        phonePage.waitForEvent('download', { timeout: 20_000 }),
        phonePage.getByRole('menuitem', { name: 'Export as Word (.docx)' }).tap(),
      ]);
      assert.match(docxDownload.suggestedFilename(), /\.docx$/i);
      await setCaption(phonePage, '7. Phone: .docx downloaded');
      await hold(phonePage, 3500);
      return `overflow drive=${driveOverflow}px doc=${docOverflow}px`;
    });
    await saveVideo(phonePage, '02-impex-phone.webm');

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
    await recordCheck('dark-mode-export-menu', 'Dark mode renders Export menu cleanly on document page', async () => {
      await darkPage.goto(`${webBase}/d/${fixture.exportDocId}`, { waitUntil: 'domcontentloaded' });
      await darkPage.getByText('Release Readiness Checklist').waitFor({ state: 'visible', timeout: 20_000 });
      await darkPage.getByRole('button', { name: 'More actions' }).click();
      await darkPage.getByRole('menuitem', { name: 'Export as Word (.docx)' }).waitFor({ state: 'visible' });
      await hold(darkPage, 1000);
      await shot(darkPage, '10-dark-mode-export-menu');
      return 'dark mode verified';
    });
    await darkCtx.close();

    // 4. Access rules: Devon (no access to private drive/doc) + Nadia (view-only drive has no Import)
    const devonCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light' });
    const devonPage = await devonCtx.newPage();
    devonPage.on('pageerror', (e) => pageErrors.push(`devon: ${e.message}`));
    const devonToken = await signIn(devonPage, fixture.devonEmail, 'light');
    await recordCheck('access-unauthorized-refused', 'Member without access is refused on private document UI, export API, and import API', async () => {
      await devonPage.goto(`${webBase}/d/${fixture.privateDocId}`, { waitUntil: 'domcontentloaded' });
      await devonPage.getByText(/don.?t have access to this document/i).waitFor({ state: 'visible', timeout: 20_000 });
      assert.equal(await devonPage.getByText('Confidential vault roadmap').count(), 0);
      await shot(devonPage, '11-access-refused-private-doc');

      const expRes = await fetch(`${apiBase}/api/documents/${fixture.privateDocId}/export?format=markdown`, {
        headers: { Authorization: `Bearer ${devonToken}` },
      });
      assert.equal(expRes.status, 404, `Unauthorized export must be 404, got ${expRes.status}`);

      const impRes = await fetch(`${apiBase}/api/documents/import?drive_id=${encodeURIComponent(fixture.privateDriveId)}&filename=unauth.md`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${devonToken}`, 'Content-Type': 'application/octet-stream' },
        body: '# Nope',
      });
      assert.ok(impRes.status === 403 || impRes.status === 404, `Unauthorized import must be 403/404, got ${impRes.status}`);
      return `UI refused, export=${expRes.status}, import=${impRes.status}`;
    });
    await devonCtx.close();

    const nadiaCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light' });
    const nadiaPage = await nadiaCtx.newPage();
    nadiaPage.on('pageerror', (e) => pageErrors.push(`nadia: ${e.message}`));
    await signIn(nadiaPage, fixture.nadiaEmail, 'light');
    await recordCheck('access-viewer-no-import', 'View-only drive member sees no Import button on read-only drive', async () => {
      await nadiaPage.goto(`${webBase}/drive/${fixture.readOnlyDriveId}`, { waitUntil: 'domcontentloaded' });
      await nadiaPage.getByText('Travel Expense Policy').first().waitFor({ state: 'visible', timeout: 20_000 });
      assert.equal(await nadiaPage.getByRole('button', { name: 'Import documents' }).count(), 0);
      await shot(nadiaPage, '11b-access-viewer-readonly-drive');
      return 'Import control absent for view-only member';
    });
    await nadiaCtx.close();

    // Guest in same workspace & outsider in another workspace are both refused.
    const samiraCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light' });
    const samiraPage = await samiraCtx.newPage();
    samiraPage.on('pageerror', (e) => pageErrors.push(`samira: ${e.message}`));
    const samiraToken = await signIn(samiraPage, fixture.samiraEmail, 'light');
    await recordCheck('access-guest-refused', 'Workspace guest without drive grant is refused on private doc UI, export API, and import API', async () => {
      await samiraPage.goto(`${webBase}/d/${fixture.privateDocId}`, { waitUntil: 'domcontentloaded' });
      await samiraPage.getByText(/don.?t have access to this document/i).waitFor({ state: 'visible', timeout: 20_000 });
      await shot(samiraPage, '11c-access-guest-refused');
      const expRes = await fetch(`${apiBase}/api/documents/${fixture.privateDocId}/export?format=markdown`, {
        headers: { Authorization: `Bearer ${samiraToken}` },
      });
      assert.equal(expRes.status, 404, `Guest unauthorized export must be 404, got ${expRes.status}`);
      const impRes = await fetch(`${apiBase}/api/documents/import?drive_id=${encodeURIComponent(fixture.privateDriveId)}&filename=guest.md`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${samiraToken}`, 'Content-Type': 'application/octet-stream' },
        body: '# Guest attempt',
      });
      assert.ok(impRes.status === 403 || impRes.status === 404, `Guest unauthorized import must be 403/404, got ${impRes.status}`);
      return `guest UI refused, export=${expRes.status}, import=${impRes.status}`;
    });
    await samiraCtx.close();

    const felixCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light' });
    const felixPage = await felixCtx.newPage();
    felixPage.on('pageerror', (e) => pageErrors.push(`felix: ${e.message}`));
    const felixToken = await signIn(felixPage, fixture.felixEmail, 'light');
    await recordCheck('access-other-workspace-refused', 'Person from another workspace is refused on open-drive doc UI, export API, and import API', async () => {
      await felixPage.goto(`${webBase}/d/${fixture.exportDocId}`, { waitUntil: 'domcontentloaded' });
      await felixPage.getByText(/don.?t have access to this document/i).waitFor({ state: 'visible', timeout: 20_000 });
      assert.equal(await felixPage.getByText('Release Readiness Checklist').count(), 0);
      await shot(felixPage, '11d-access-other-workspace-refused');
      const expRes = await fetch(`${apiBase}/api/documents/${fixture.exportDocId}/export?format=markdown`, {
        headers: { Authorization: `Bearer ${felixToken}` },
      });
      assert.equal(expRes.status, 404, `Cross-workspace export must be 404, got ${expRes.status}`);
      const impRes = await fetch(`${apiBase}/api/documents/import?drive_id=${encodeURIComponent(fixture.handbookDriveId)}&filename=outsider.md`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${felixToken}`, 'Content-Type': 'application/octet-stream' },
        body: '# Outsider attempt',
      });
      assert.ok(impRes.status === 403 || impRes.status === 404, `Cross-workspace import must be 403/404, got ${impRes.status}`);
      return `other-workspace UI refused, export=${expRes.status}, import=${impRes.status}`;
    });
    await felixCtx.close();
  }

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);
} finally {
  await browser.close();
  const failed = checks.filter((c) => !c.pass).length;
  await writeFile(
    summaryPath,
    JSON.stringify(
      {
        feature: 'impex',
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
