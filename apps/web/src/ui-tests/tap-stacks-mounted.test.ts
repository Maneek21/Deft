import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44, tapFaults } from '../../test/mounted/tap-area';

// Controls stacked one above another (170). A slim control takes a tap 6 px above and below what it shows, and a later
// control is painted over an earlier one: so a stack needs 12 px between two slim controls, and 6 px under a 44 px one,
// or a tap near one works the other. Measured in the browser on the components that stack them.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const HARNESS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { AgentMessageBlocks } from './src/components/agent-message-blocks';
import { ModuleBoardMoveDialog } from './src/components/modules/module-board-move-dialog';
import { ModuleRecordFormDialog } from './src/components/modules/module-record-form';
import { AppDialog } from './src/components/overlay-primitives';
import { ExperienceRecordChanges } from './src/components/apps/experience-record-changes';
import { ExperienceCapabilityUpgradeSettings } from './src/components/apps/experience-capability-upgrade';
import { SheetColumnMenu } from './src/components/sheets/sheet-column-menu';
import { EmployeeTrustActions } from './src/app/(app)/settings/agent/employee-trust-actions';

const none = () => {};
const field = { key: 'stage', label: 'Stage', type: 'select', required: false, options: [{ value: 'a', label: 'Planned' }, { value: 'b', label: 'Booked' }] };
const collection = { key: 'venues', name: 'Venues', singularName: 'Venue', titleField: 'name', subtitleFields: [], fields: [{ key: 'name', label: 'Name', type: 'text', options: [] }, field] };
const record = { id: 'r1-venue', data: { name: 'Harbor Hall', stage: 'a' } };
const signal = new AbortController().signal;
const longCollection = { key: 'venues', name: 'Venues', singularName: 'Venue', titleField: 'f0', subtitleFields: [], views: [],
  fields: Array.from({ length: 16 }, (_, i) => ({ key: 'f' + i, label: 'Detail ' + i, type: 'text', required: true, options: [] })) };
const target = { target_key: 'calendar', scope: {}, profile: { label: 'Calendar' }, session: { state: 'connected', account: { label: 'ana@example.test' } }, runtime_ready: true };

const SCENES = {
  footer: () => <ModuleBoardMoveDialog record={record} field={field} collection={collection} manifestDigest="d" onMove={async () => {}} onClose={none} />,
  form: () => <ModuleRecordFormDialog open collection={longCollection} slug="venues" collections={[longCollection]} onClose={none} onSubmit={async () => {}} />,
  header: () => <AppDialog title="Compose" onClose={none} headerActions={<button type="button" className="deft-btn deft-btn-ghost">Preview</button>}>
    {longCollection.fields.map((one) => <input key={one.key} aria-label={one.label} className="deft-input mb-2 w-full" />)}</AppDialog>,
  changes: () => <div style={{ padding: 16 }}><ExperienceRecordChanges node={{ record_id: 'r1', store_key: 's1', record_changes: [{ operation_key: 'a', label: 'Replace heading' }, { operation_key: 'b', label: 'Insert sign-off' }] }}
    writer={() => null} ports={{}} signal={signal} current={() => true} disabled={false} onBusy={none} /></div>,
  connection: () => <div style={{ padding: 16 }}><ExperienceCapabilityUpgradeSettings target={target} client={{ upgradeReview: () => null, upgradePending: () => false }} disabled={false}
    onBusy={none} onContext={none} onNavigate={none} onConnect={none} onStatus={none} onDisconnect={none} ownerId="u1" orgId="o1" /></div>,
  sheet: () => <div style={{ width: 280, margin: 16 }}><SheetColumnMenu colId="c1" colIndex={0} meta={{ name: 'Amount', type: 'text' }} canEdit activeSort={null} activeFilter={null} onClose={none}
    onUpdateMeta={none} onSortView={none} onSortPermanent={none} onSetFilter={none} onClearFilter={none} onInsertLeft={none} onInsertRight={none} onDeleteCol={none} /></div>,
  trust: () => <div style={{ width: 320, margin: 16 }}><EmployeeTrustActions trustLevel="standard" canEdit busy={false} onUpgrade={none} onLower={none} /></div>,
  reply: () => <div style={{ padding: 16 }}><AgentMessageBlocks blocks={[{ type: 'tool_use', id: 't1', name: 'edit_document', input: { id: 'd1' } }]}
    document_edits={[{ action_id: 'a1', document_id: 'd1', landing: 'direct' }]} /></div>,
};
const Scene = SCENES[window.__scene];
createRoot(document.getElementById('root')).render(<main data-ready><Scene /></main>);`;

const PHONE = { width: 390, height: 844 };
const TABLET = { width: 820, height: 1024 };

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components', 'src/app/(app)/settings/agent/employee-trust-actions.tsx']);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent',
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://deft.test"' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: any, scene: string, size: { width: number; height: number }) {
  const context = await browser.newContext({ viewport: size, hasTouch: true, isMobile: true });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  // An address on the machine itself, so the page may make ids (crypto.randomUUID), as the app's can.
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto('http://127.0.0.1/');
  await page.evaluate((name: string) => { (window as any).__scene = name; }, scene);
  await page.addScriptTag({ content: js });
  await page.locator('[data-ready]').waitFor({ state: 'attached' }).catch((error: Error) => assert.fail(`${errors.join(' ')} ${error.message}`));
  assert.deepEqual(errors, []);
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true, 'the screen is a touch screen');
  return { page, errors };
}

/** Each control takes its 44 px whole, and no tap on one reaches another. */
async function apart(page: any, names: (string | RegExp)[], extra?: any) {
  const controls = names.map((name) => page.getByRole('button', { name, exact: typeof name === 'string' }));
  if (extra) controls.push(extra);
  for (const control of controls) await control.waitFor();
  // A dialog or a menu still coming in is scaled, and its rows measure closer than they end.
  await page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => null))));
  let all = controls[0];
  for (const control of controls.slice(1)) all = all.or(control);
  assert.equal(await all.count(), controls.length, 'each name finds one control');
  assert.deepEqual(await tapFaults(all), []);
  for (const [index, control] of controls.entries()) assert.ok(await takes44(control), `${names[index] ?? 'the summary'} takes a tap over 44 by 44`);
}

/**
 * A dialog's body scrolls between its title and its buttons, so a field can stand half in sight against either. Puts a
 * field across that edge and says what a tap takes: 1 px inside the body, and 5 px past the button on the body's side.
 */
async function atTheEdge(page: any, name: string, edge: 'top' | 'bottom') {
  const button = page.getByRole('button', { name, exact: true });
  await button.waitFor();
  await page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => null))));
  return button.evaluate((el: HTMLElement, side: string) => {
    const body = el.closest('[role="dialog"]')!.querySelector<HTMLElement>('.overflow-y-auto')!;
    // The bottom edge: the first field below the fold. The top edge: the third, scrolled up to it.
    body.scrollTop = 0;
    const fields = [...body.querySelectorAll('input')];
    const field = side === 'bottom' ? fields.find((one) => one.getBoundingClientRect().top > body.getBoundingClientRect().bottom)! : fields[2]!;
    body.scrollTop += field.getBoundingClientRect().top + field.getBoundingClientRect().height / 2 - body.getBoundingClientRect()[side as 'top' | 'bottom'];
    const port = body.getBoundingClientRect();
    const own = el.getBoundingClientRect();
    const x = own.left + own.width / 2;
    const at = field.getBoundingClientRect();
    return {
      crosses: at.top < port[side as 'top' | 'bottom'] - 4 && at.bottom > port[side as 'top' | 'bottom'] + 4,
      field: document.elementFromPoint(x, side === 'bottom' ? port.bottom - 1 : port.top + 1) === field,
      button: el.contains(document.elementFromPoint(x, side === 'bottom' ? own.top - 5 : own.bottom + 5)),
    };
  }, edge);
}

for (const [where, size] of [['a 390x844 phone', PHONE], ['an 820x1024 tablet', TABLET]] as const) {
  // The six dialog footers are one pattern: a column turned upside down, Save above Cancel.
  test(`on ${where} a dialog footer keeps Save and Cancel apart`, async (t) => {
    const { page, errors } = await open(t, 'footer', size);
    await apart(page, ['Cancel', 'Save change']);
    assert.deepEqual(errors, []);
  });

  // The footer's buttons are slim, and the body above them scrolls: their taps must stop where the body ends.
  test(`on ${where} a long form's field at the bottom edge takes its own tap, not the footer button's`, async (t) => {
    const { page, errors } = await open(t, 'form', size);
    for (const name of size === PHONE ? ['Create venue'] : ['Create venue', 'Cancel']) {
      assert.deepEqual(await atTheEdge(page, name, 'bottom'), { crosses: true, field: true, button: true }, name);
    }
    assert.deepEqual(errors, []);
  });

  test(`on ${where} a field at the top edge of a dialog takes its own tap, not the header button's`, async (t) => {
    const { page, errors } = await open(t, 'header', size);
    assert.deepEqual(await atTheEdge(page, 'Preview', 'top'), { crosses: true, field: true, button: true });
    assert.deepEqual(errors, []);
  });

  test(`on ${where} the saved content summary and the changes under it keep apart`, async (t) => {
    const { page, errors } = await open(t, 'changes', size);
    const summary = page.locator('summary');
    await summary.click();
    await apart(page, ['Replace heading', 'Insert sign-off'], summary);
    assert.deepEqual(errors, []);
  });

  test(`on ${where} "Disconnect account" stands clear of "Manage connection"`, async (t) => {
    const { page, errors } = await open(t, 'connection', size);
    const summary = page.locator('summary', { hasText: 'Manage connection' });
    await summary.click();
    await apart(page, ['Disconnect account'], summary);
    assert.deepEqual(errors, []);
  });

  test(`on ${where} the column menu's rows keep apart, "Delete column" among them`, async (t) => {
    const { page, errors } = await open(t, 'sheet', size);
    await apart(page, [/A → Z/, /Z → A/, 'Sort sheet A→Z', 'Sort sheet Z→A']);
    await apart(page, ['Insert left', 'Insert right', 'Delete column']);
    assert.deepEqual(errors, []);
  });

  test(`on ${where} raising and lowering an agent's trust keep apart`, async (t) => {
    const { page, errors } = await open(t, 'trust', size);
    await apart(page, ['Upgrade to autonomous', 'Conservative']);
    assert.deepEqual(errors, []);
  });

  test(`on ${where} "Undo edit" and the tool chip under it keep apart`, async (t) => {
    const { page, errors } = await open(t, 'reply', size);
    await apart(page, ['Undo edit', /Edit Document/i]);
    assert.deepEqual(errors, []);
  });
}
