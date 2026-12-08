import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');

// The status rules dialog of an App, mounted in Chromium with the real component, the real dialog shell and the
// real stylesheet: Tailwind's utilities and globals.css, including the rule that makes every select 16px under
// 768px so iOS doesn't zoom. Only the dialog's two data sources are stand-ins
// (test/mounted/status-rules-dialog-stubs.ts).
//
// What it holds the dialog to, at a desktop and a phone width, light and dark (components/control-sizes.ts):
// - every button, every select and the checkbox row is 36px tall;
// - buttons, field labels and the checkbox row have 12px text;
// - a select's text is 12px, or 16px at phone width, and neither size makes it taller or wider than its cell;
// - at phone width each select is on its own row, under its label;
// - a select tells the browser which scheme to draw its own parts in;
// - nothing overflows sideways.

/** Files whose class names Tailwind must see, relative to src/app/globals.css. The last one arrives with the fix. */
const SOURCES = [
  '../components/modules/module-status-rules-dialog.tsx',
  '../components/overlay-primitives.tsx',
  '../../test/mounted/status-rules-dialog-harness.tsx',
  '../components/control-sizes.ts',
].filter((file) => existsSync(path.join(web, 'src/app', file)));

async function assets() {
  const stubs = path.join(web, 'test/mounted/status-rules-dialog-stubs.ts');
  const result = await build({
    entryPoints: [path.join(web, 'test/mounted/status-rules-dialog-harness.tsx')],
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: { '@/lib/api': stubs, '@/lib/auth-context': stubs, '@': path.join(web, 'src') },
  });
  const source = (await readFile(path.join(web, 'src/app/globals.css'), 'utf8'))
    .replace('@import "tailwindcss";', `@import "tailwindcss" source(none);\n${SOURCES.map((file) => `@source "${file}";`).join('\n')}`);
  const css = await postcss([tailwind({ base: web })]).process(source, { from: path.join(web, 'src/app/globals.css') });
  return { js: result.outputFiles[0].text, css: css.css };
}

// Made-up people. Only the two full members can be assigned; the guest and the agent are left out by the dialog.
const MEMBERS = [
  { id: 'u1', name: 'Asha Verrell', email: 'asha@example.test', kind: 'human', role: 'admin', is_active: true },
  { id: 'u2', name: 'Tomas Lindqvist-Okafor', email: 'tomas@example.test', kind: 'human', role: 'member', is_active: true },
  { id: 'u3', name: 'Guest Reader', email: 'guest@example.test', kind: 'human', role: 'guest', is_active: true },
  { id: 'u4', name: 'Helper Agent', email: 'agent@example.test', kind: 'agent', role: 'member', is_active: true },
];
const rule = (id, extra) => ({ id, collection_key: 'releases', trigger_field_key: 'stage', is_enabled: true, only_if_empty: false, problem: null, ...extra });
/** The dialog's states, as stand-in answers (no server). */
const STATES = {
  'two rules, one turned off and needing attention': {
    members: MEMBERS,
    rules: [
      rule('r1', { to_value: 'in_review', action: 'assign_to', target_field_key: 'reviewer', assignee_user_id: 'u2', assignee_name: 'Tomas Lindqvist-Okafor' }),
      rule('r2', { to_value: 'shipped', action: 'set_date_today', target_field_key: 'shipped_on', only_if_empty: true, is_enabled: false, problem: 'The date field was removed from this record type.' }),
    ],
  },
  'no rules yet': { members: MEMBERS, rules: [] },
};
const SELECT_LABELS = ['When this field', 'becomes', 'do this', 'in this field', 'Person to assign'];

/** Everything the assertions need, measured in the page. */
function measure() {
  const dialog = document.querySelector('[role="dialog"]');
  const box = (node) => {
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return {
      label: (node.textContent || '').trim(),
      height: Math.round(rect.height * 10) / 10, width: rect.width, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right,
      font: style.fontSize, scheme: style.colorScheme,
    };
  };
  const scroller = dialog.querySelector('.overflow-y-auto');
  const checkbox = dialog.querySelector('input[type="checkbox"]');
  return {
    buttons: [...dialog.querySelectorAll('button')].map(box),
    selects: [...dialog.querySelectorAll('select')].map((node) => {
      const cell = node.closest('label');
      return { ...box(node), label: cell.firstChild.textContent.trim(), cell: box(cell) };
    }),
    checkRow: checkbox ? box(checkbox.closest('label')) : null,
    pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    dialogOverflow: Math.max(dialog.scrollWidth - dialog.clientWidth, scroller.scrollWidth - scroller.clientWidth),
  };
}

const HEIGHT = 36;
const near = (a, b, by = 1) => Math.abs(a - b) <= by;

test('Status rules dialog: every control is 36px with one text size per kind, selects keep their cell, no overflow', async (t) => {
  const { js, css } = await assets();
  const browser = await chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const [width, height] of [[1440, 960], [390, 844]]) {
      for (const theme of ['light', 'dark']) {
        for (const [stateName, state] of Object.entries(STATES)) {
          await t.test(`${width}x${height}, ${theme}, ${stateName}`, async () => {
            const page = await browser.newPage({ viewport: { width, height } });
            page.setDefaultTimeout(8000);
            const errors = [];
            page.on('pageerror', (error) => errors.push(error.message));
            try {
              await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body:
                `<!doctype html><html class="${theme}"><body style="margin:0"><div id="root"></div></body></html>` }));
              await page.goto('http://127.0.0.1/modules/releases');
              await page.evaluate((answers) => { window.__rules = answers; }, state);
              await page.addStyleTag({ content: css });
              await page.addScriptTag({ content: js });
              await page.getByRole('button', { name: 'Status rules', exact: true }).click();
              const dialog = page.getByRole('dialog');
              await dialog.getByRole('button', { name: 'Add rule', exact: true }).waitFor();
              const hasRules = state.rules.length > 0;
              if (hasRules) await dialog.getByRole('button', { name: 'Delete', exact: true }).first().waitFor();
              else await dialog.getByText('No rules yet.').waitFor();
              // The people have arrived when the last select offers them.
              await dialog.locator('select').last().locator('option', { hasText: 'Asha Verrell' }).waitFor({ state: 'attached' });
              await page.evaluate(() => document.fonts.ready);
              // For a person to look at: set DEFT_LAYOUT_SHOTS to a folder and each case leaves a screenshot there.
              if (process.env.DEFT_LAYOUT_SHOTS) await page.screenshot({ path: path.join(process.env.DEFT_LAYOUT_SHOTS, `status-rules-${width}-${theme}-${hasRules ? 'rules' : 'empty'}.png`) });
              const m = await page.evaluate(measure);
              const where = `${width}px ${theme}`;
              const phone = width < 768;

              // The controls of this state are all there, and only the people who can be assigned are offered.
              assert.deepEqual(m.buttons.map((button) => button.label), [...(hasRules ? ['Turn off', 'Delete', 'Turn on', 'Delete'] : []), 'Add rule', 'Close'], `${where}: the dialog's buttons`);
              assert.deepEqual(m.selects.map((select) => select.label), SELECT_LABELS, `${where}: the form's selects`);
              assert.ok(m.checkRow, `${where}: the checkbox row is there`);
              assert.equal(await dialog.locator('select').last().locator('option').count(), 3, `${where}: "Choose a person" and the two full members`);

              // One height for every control in the dialog.
              for (const control of [...m.buttons, ...m.selects, m.checkRow]) {
                assert.ok(near(control.height, HEIGHT, 0.5), `${where}: "${control.label}" is ${control.height}px tall, not ${HEIGHT}px`);
              }
              // One text size per kind.
              for (const control of [...m.buttons, m.checkRow]) {
                assert.equal(control.font, '12px', `${where}: "${control.label}" text is ${control.font}`);
              }
              for (const select of m.selects) {
                assert.equal(select.cell.font, '12px', `${where}: the label "${select.label}" is ${select.cell.font}`);
                // Under 768px globals.css makes a select 16px, so iOS doesn't zoom when it is focused.
                assert.equal(select.font, phone ? '16px' : '12px', `${where}: the "${select.label}" select text is ${select.font}`);
                // Either size leaves the select as wide as its cell, and under its label.
                assert.ok(near(select.width, select.cell.width), `${where}: the "${select.label}" select is ${select.width}px wide in a ${select.cell.width}px cell`);
                assert.ok(select.top >= select.cell.top + 12, `${where}: the "${select.label}" select sits under its label`);
                // The browser draws the select's own parts (the arrow, the open list) for the theme.
                assert.equal(select.scheme, theme, `${where}: the "${select.label}" select is drawn for the ${theme} theme`);
              }
              const [field, becomes, action, target, person] = m.selects;
              if (phone) {
                // Each select has a row of its own.
                for (let index = 1; index < m.selects.length; index += 1) {
                  assert.ok(m.selects[index].top >= m.selects[index - 1].bottom, `${where}: "${m.selects[index].label}" is on its own row`);
                }
              } else {
                // Two to a row, one width; the person takes a whole row.
                assert.ok(near(field.top, becomes.top) && near(action.top, target.top) && action.top >= field.bottom, `${where}: the first four selects sit two to a row`);
                assert.ok([becomes, action, target].every((select) => near(select.width, field.width)), `${where}: the first four selects are one width`);
                assert.ok(person.top >= action.bottom && near(person.left, field.left) && near(person.right, becomes.right), `${where}: "Person to assign" takes a whole row`);
              }
              // Nothing overflows sideways.
              assert.ok(m.pageOverflow <= 1, `${where}: the page overflows sideways by ${m.pageOverflow}px`);
              assert.ok(m.dialogOverflow <= 1, `${where}: the dialog overflows sideways by ${m.dialogOverflow}px`);
              assert.deepEqual(errors, []);
            } finally { await page.close(); }
          });
        }
      }
    }
  } finally { await browser.close(); }
});
