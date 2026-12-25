import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { launch, openPage, pageScript } from './real-page';

// The real page of a file in a drive: its name is on the browser tab, for someone who can open it.
let browser: any;
let script = '';
before(async () => {
  script = await pageScript("import { DriveFilePage } from '@/components/drive/drive-file-page';", '<DriveFilePage fileId="file-1" />');
  browser = await launch();
});
after(async () => { await browser?.close(); });

test('the tab has the name of the file, follows a rename, and loses it with the access', async () => {
  const state = { name: 'Floor plan.pdf', open: true };
  const { tab } = await openPage(browser, script, '/f/file-1', ({ path }) => {
    if (path === '/api/drive-files/capabilities') return { body: { files_enabled: true, max_bytes: 1000 } };
    if (path !== '/api/drive-files/file-1') return null;
    return state.open ? {
      body: {
        file: { id: 'file-1', drive_id: 'drive-1', folder_id: null, name: state.name, mime_type: 'application/pdf', size_bytes: 10, created_by: 'ada', created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z', version_count: 1 },
        drive: { id: 'drive-1', name: 'Fair', kind: 'open' }, folders: [], role: 'view', can_edit: false, can_see_versions: false, can_delete_forever: false,
      },
    } : { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } };
  });
  const titled = (title: string) => tab.waitForFunction((name: string) => document.title === name, title);
  // The page is read again when the window is looked at again.
  const again = async () => { await tab.waitForTimeout(5100); await tab.evaluate(() => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); }); };
  await titled('Floor plan.pdf — Deft');
  state.name = 'Floor plan, final.pdf';
  await again();
  await titled('Floor plan, final.pdf — Deft');
  state.open = false;
  await again();
  await tab.getByText('This file isn’t available').waitFor();
  assert.equal(await tab.title(), 'Deft');
});
