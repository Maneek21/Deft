import { readFile } from 'node:fs/promises';
import { SUPPLIERS, appsOf, day, show } from '../apps.mjs';

export const title = 'A list for the next 30 days, in your order, as a file';
export const hosted = false;

// Name, days until it renews, cost per month. Added in this order, so the newest stands first in a list without an order.
const DATA = [
  ['Pinegate Studio Hire', 45, 640], ['Brightwell Print', 21, 180], ['Oakline Insurance', 0, 95], ['Coastline Couriers', -6, 75],
  ['Harbour Lights', 29, 310], ['Tidewater Signs', 30, 120], ['Marlow Catering', 12, 420], ['Fieldnote Fonts', null, 25],
  ['Quill Newsletter', 80, 60], ['Lantern Hosting', 4, 240],
];
const SOON = DATA.filter(([, days]) => days !== null && days >= 0 && days < 30);
const BY_COST = [...SOON].sort((a, b) => b[2] - a[2]).map(([name]) => name);
const BY_DATE = DATA.filter(([, days]) => days !== null).sort((a, b) => a[1] - b[1]).map(([name]) => name);
const LONG = 3500;
const ids = {};

export async function setup({ api }) {
  const apps = appsOf(api);
  await apps.install(SUPPLIERS);
  for (const [name, days, cost] of DATA) {
    ids[name] = await apps.add('admin', 'suppliers', 'suppliers', {
      name, status: 'in_use', monthly_cost: cost, contact_email: `hello@${name.split(' ')[0].toLowerCase()}.example`, ...(days === null ? {} : { renews_on: day(days) }),
    });
  }
}

/** The rows of a CSV file. A quoted cell may hold commas, quotes and line ends. */
function rowsOf(text) {
  const rows = [[]];
  for (const [, quoted, plain, end] of text.replace(/^\uFEFF/, '').matchAll(/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/g)) {
    rows.at(-1).push(quoted === undefined ? plain : quoted.replaceAll('""', '"'));
    if (end === '') break;
    if (end !== ',') rows.push([]);
  }
  return rows.filter((row) => row.some(Boolean));
}

/** A stand-in for the spreadsheet in which a person opens the file. */
const sheet = (page, name, rows) => {
  const text = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  return page.setContent(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Spreadsheet</title>
    <style>body{margin:0;font:15px/1.5 system-ui,'Liberation Sans',sans-serif;background:#f3f4f6;color:#111827}header{padding:16px 24px;background:#fff;border-bottom:1px solid #d1d5db;font-weight:600}small{color:#4b5563;font-weight:400}table{margin:24px;border-collapse:collapse;background:#fff}td,th{border:1px solid #d1d5db;padding:8px 14px;text-align:left}th{background:#e5e7eb}</style>
    <header>${text(name)}<br><small>Stand-in for a spreadsheet program</small></header>
    <table>${rows.map((row, n) => `<tr>${row.map((cell) => (n ? `<td>${text(cell)}</td>` : `<th>${text(cell)}</th>`)).join('')}</tr>`).join('')}</table></html>`);
};

export async function run({ open, photo, video, step, check, seen, sleep, expect, api, fileName }) {
  const apps = appsOf(api);
  const names = async (page) => (await page.locator('tbody tr td:first-child').filter({ visible: true }).allInnerTexts()).map((name) => name.trim());
  const list = async (page) => { await page.goto('/modules/suppliers/suppliers?view=all'); await seen(page, 'Lantern Hosting'); };
  const open30 = async (page, slow = 0) => {
    await page.getByRole('button', { name: /^Filter/ }).filter({ visible: true }).click();
    await sleep(slow);
    await page.getByRole('combobox', { name: 'Filter field' }).selectOption({ label: 'Renews on' });
    await sleep(slow);
    await page.getByRole('combobox', { name: 'Filter value' }).selectOption({ label: 'Next 30 days' });
  };
  const order = (page) => page.getByRole('combobox', { name: 'Sort records' }).filter({ visible: true });
  const costFirst = 'Cost per month · highest first';
  const exported = async (page) => {
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export this list', exact: true }).click()]);
    return { name: await fileName(download), rows: rowsOf(await readFile(await download.path(), 'utf8')) };
  };
  /** The names of a list of cards or lines, in the order in which they stand on the page. */
  const inOrder = async (page, all) => {
    const places = [];
    for (const name of all) {
      const [y] = await page.getByText(name, { exact: true }).filter({ visible: true }).evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top));
      if (y !== undefined) places.push([name, y]);
    }
    return places.sort((a, b) => a[1] - b[1]).map(([name]) => name);
  };

  await video('Nadia takes the next 30 days, orders them and has them as a file', ['owner'], async (nadia) => {
    await list(nadia);
    await step(nadia, 'Ten suppliers. Nadia wants to know what renews in the next 30 days');
    await check('All ten show', () => expect.poll(async () => (await names(nadia)).length).toBe(10));
    await sleep(LONG / 2);
    await step(nadia, 'She presses Filter and picks Renews on, Next 30 days');
    await open30(nadia, 1200);
    await check('The five that renew from today to the 29th day after it', () => expect.poll(async () => (await names(nadia)).sort()).toEqual(SOON.map(([name]) => name).sort()));
    await sleep(LONG);
    await step(nadia, 'The most expensive first');
    await order(nadia).selectOption({ label: costFirst });
    await check('They stand by cost', () => expect.poll(() => names(nadia)).toEqual(BY_COST));
    await sleep(LONG);
    await step(nadia, 'Under Tools & saved views she presses Export this list');
    await nadia.getByText('Tools & saved views').click();
    await sleep(1200);
    const file = await exported(nadia);
    await check('Deft says which file it made', () => seen(nadia, `List exported to suppliers-${day()}.csv`));
    await check('The file holds the rows on screen, in the same order, and no other', async () => {
      expect(file.name).toBe(`suppliers-${day()}.csv`);
      expect(file.rows[0]).toEqual(SUPPLIERS.collections[0].fields.map((one) => one.label));
      expect(file.rows.slice(1).map((row) => row[0])).toEqual(await names(nadia));
      expect(file.rows.slice(1).map((row) => [row[1], Number(row[3]), row[4]])).toEqual(BY_COST.map((name) => { const [, days, cost] = DATA.find((one) => one[0] === name); return ['In use', cost, day(days)]; }));
    });
    await sleep(LONG);
    await step(nadia, 'The file in a spreadsheet: the same five, in the same order');
    await sheet(nadia, file.name, file.rows);
    await check('The first row is the most expensive', () => seen(nadia, BY_COST[0]));
    await sleep(LONG);
  });

  await video('A timeline stands in date order', ['owner'], async (nadia) => {
    await list(nadia);
    await step(nadia, 'Without an order, the list shows what was added or changed last on top');
    await check('The last one added stands first', async () => (await names(nadia))[0] === 'Lantern Hosting');
    await sleep(LONG);
    await step(nadia, 'Nadia opens Renewals, the timeline');
    await nadia.getByRole('tab', { name: 'Renewals' }).click();
    await check('The earliest date stands first', () => expect.poll(() => inOrder(nadia, BY_DATE)).toEqual(BY_DATE));
    await sleep(LONG);
    await step(nadia, 'She changes a supplier in the middle: a new note for Harbour Lights');
    await nadia.getByText('Harbour Lights', { exact: true }).filter({ visible: true }).first().click();
    await nadia.getByRole('button', { name: 'Edit', exact: true }).click();
    await show(nadia.locator('#module-field-notes'));
    await nadia.locator('#module-field-notes').pressSequentially('Asked for a better price.', { delay: 50 });
    await nadia.getByRole('button', { name: 'Save changes', exact: true }).click();
    await check('It is saved', async () => { await seen(nadia, 'Changes saved.'); return (await apps.record('suppliers', ids['Harbour Lights'])).data.notes === 'Asked for a better price.'; });
    await sleep(LONG / 2);
    await step(nadia, 'Back on the timeline it still stands at its date, not on top');
    await nadia.getByRole('link', { name: 'Suppliers', exact: true }).last().click();
    await check('Still in date order', () => expect.poll(() => inOrder(nadia, BY_DATE)).toEqual(BY_DATE));
    await sleep(LONG);
    await step(nadia, 'What has no date is not forgotten. It waits at the end');
    const undated = nadia.getByText('1 without renews on');
    await show(undated);
    await undated.click();
    await check('The one without a date', () => seen(nadia, 'Fieldnote Fonts'));
    await show(nadia.getByText('Fieldnote Fonts', { exact: true }));
    await sleep(LONG);
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await list(page);
    await photo(page, 'The whole list');
    await open30(page);
    await order(page).selectOption({ label: costFirst });
    await check('Next 30 days, the most expensive first', () => expect.poll(() => inOrder(page, DATA.map(([name]) => name))).toEqual(BY_COST));
    await photo(page, 'The next 30 days, the most expensive first');
    await page.getByText('Tools & saved views').click();
    const file = await exported(page);
    await check('The file has the same rows in the same order', () => expect(file.rows.slice(1).map((row) => row[0])).toEqual(BY_COST));
    await photo(page, 'The list is exported');
    if (!screen.phone && !screen.theme) {
      const other = await open('owner');
      await sheet(other, file.name, file.rows);
      await photo(other, 'The exported file, in a stand-in for a spreadsheet');
    }
    await page.goto('/modules/suppliers/suppliers?view=renewals');
    await seen(page, 'Coastline Couriers');
    await check('The timeline stands in date order', () => expect.poll(() => inOrder(page, BY_DATE)).toEqual(BY_DATE));
    await photo(page, 'The timeline in date order');
  }
}
