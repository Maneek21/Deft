export const title = 'Spreadsheets: typing together, dates, filters, sorting, menus and CSV files';
export const hosted = false;

// FIX172_SET=before takes the same pictures of an older commit: what is right now is not checked there.
const before = process.env.FIX172_SET === 'before';
const named = (name) => `${before ? 'before' : 'after'} ${name}`;

const SERVICES = 'Service,Monthly cost,Next bill\nBeacon,2400,2026-03-01\nAlder,,2026-04-15\nHarbor,310,2026-02-20\nMaple,95,\nCedar,1250,2026-01-31\n';
// Only decimal commas, and no heading.
const AMOUNTS = '30,00;2,50\n10,00;5,00\n20,00;-7,25\n';
const BILLS = 'Dienst;Betrag;Stadt\nBeacon;2.400,00;Köln\nHarbor;310,50;Graz\nMaple;95,25;Bern\n';

/** A zone whose date is another one than in UTC at any hour of the day the story runs in. */
const zoneAway = () => (new Date().getUTCHours() < 11 ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati');
const sheets = {};

export async function setup({ api, db }) {
  const drive = (await api('owner', 'GET', '/api/drives')).drives.find((entry) => entry.kind === 'open');
  await db('UPDATE orgs SET timezone = $1 WHERE slug <> $2', [zoneAway(), 'northgate-press']);
  for (const [key, title] of [['services', 'Services'], ['together', 'Stand numbers'], ['bills', 'Bills'], ['dates', 'Today'], ['amounts', 'Amounts']]) {
    const made = await api('owner', 'POST', '/api/documents/import-csv', { drive_id: drive.id, title, csv: key === 'services' ? SERVICES : 'Notes,More,Third\n,,\n', has_header: true });
    sheets[key] = made.document.id;
  }
}

export async function run({ open, photo, video, step, check, api, until, sleep }) {
  const right = (what, fn) => (before ? undefined : check(what, fn));
  const cell = (page, name) => page.locator(`[data-cell="${Number(name.slice(1)) - 1}:${name.charCodeAt(0) - 65}"]`);
  const show = async (page, key) => { await page.goto(`/d/${sheets[key]}`); await cell(page, 'A1').waitFor(); };
  const stored = async (key) => {
    const { sheet } = await api('owner', 'GET', `/api/documents/${sheets[key]}/sheet`);
    return sheet.snapshot.rows.map((row) => sheet.snapshot.cols.map((col) => sheet.computed.values[`${row}:${col}`]?.d ?? ''));
  };
  const shown = (page) => page.locator('[role="row"]:has([data-cell])').evaluateAll((rows) => rows
    .map((row) => ({ top: row.getBoundingClientRect().top, cells: [...row.querySelectorAll('[data-cell]')].map((one) => one.innerText.trim()), number: row.querySelector('button').innerText.trim() }))
    .sort((a, b) => a.top - b.top).filter((row) => row.cells.some(Boolean)));
  const names = async (page) => (await shown(page)).map((row) => row.cells[0]);
  const menuOf = async (page, column) => { await page.getByRole('button', { name: new RegExp(`^Column ${column} .*menu$`) }).click(); };
  const filter = async (page, column, how, value) => {
    await menuOf(page, column);
    await page.getByLabel('Filter condition').selectOption({ label: how });
    await page.getByPlaceholder('Value…').fill(value);
    await page.getByRole('button', { name: 'Apply filter' }).click();
  };
  const reset = (page) => page.getByRole('button', { name: /^Reset view/ }).click();

  await video(named('two people write the same cell'), ['member', 'member2'], async (priya, tomas) => {
    const both = [priya, tomas];
    for (const page of both) await show(page, 'together');
    const texts = [];
    for (let round = 1; round <= 5; round += 1) {
      const words = [`A-000${round}`, `C-000${round}`];
      await step(priya, `Round ${round}: Priya types ${words[0]} and Tomas ${words[1]} in A1, together`);
      await Promise.all(both.map((page) => cell(page, 'A1').click()));
      await sleep(100);
      await Promise.all(both.map(async (page, n) => { await page.keyboard.type(words[n], { delay: 60 }); await page.keyboard.press('Enter'); }));
      await check('Both screens end on one whole text', () => until(async () => {
        const seen = await Promise.all(both.map((page) => cell(page, 'A1').innerText()));
        return seen[0].trim() === seen[1].trim() && (before || words.includes(seen[0].trim())) && texts.push(seen[0].trim());
      }, 'the same text on both screens'));
    }
    await step(tomas, 'The saved value is the one both screens show');
    await check('The server has the same text', async () => (await stored('together'))[0][0] === texts.at(-1));
  });

  const page = await open('owner');
  await show(page, 'together');
  await photo(page, named('one whole text after two people typed'));

  // Dates in the workspace's zone.
  await show(page, 'dates');
  await cell(page, 'A1').click();
  for (const text of ['Today', '=TEXT(TODAY(),"YYYY-MM-DD")', '=TEXT(TODAY()+7,"YYYY-MM-DD")']) { await page.keyboard.type(text); await page.keyboard.press('Tab'); }
  const date = (days) => new Date(Date.now() + days * 86_400_000).toLocaleDateString('en-CA', { timeZone: zoneAway() });
  await right('TODAY() is the date in the workspace, and so is a week later', () => until(async () => {
    const [first] = await shown(page);
    return first.cells[1] === date(0) && first.cells[2] === date(7);
  }, 'the dates'));
  await right('The server gives the same dates', () => until(async () => (await stored('dates'))[0].slice(1, 3).join() === [date(0), date(7)].join(), 'the dates on the server'));
  await photo(page, named('today in the time zone of the workspace'));

  // Filters.
  await show(page, 'services');
  await filter(page, 'B', 'Less than', '1000');
  await right('Less than 1000 shows the two services that cost less, and no empty cell', async () => (await names(page)).join() === 'Harbor,Maple');
  await photo(page, named('less than leaves empty cells out'));
  await reset(page);
  await menuOf(page, 'B');
  await page.getByRole('dialog', { name: /^Column .* options$/ }).locator('select').first().selectOption('currency');
  await page.keyboard.press('Escape');
  if (before) await page.getByRole('button', { name: 'Close column menu' }).click();
  await filter(page, 'B', 'Equals', '2400');
  await right('Equals 2400 finds the cell that shows $2,400.00', async () => {
    const rows = await shown(page);
    return rows.length === 1 && rows[0].cells[1] === '$2,400.00';
  });
  await photo(page, named('equals finds a number by its value'));
  await reset(page);
  await filter(page, 'B', 'Greater than', '');
  await right('Greater than without a value leaves every row in view', async () => (await names(page)).join() === 'Beacon,Alder,Harbor,Maple,Cedar');
  await reset(page);
  await cell(page, 'B4').click();
  await page.keyboard.type('-$95');
  await page.keyboard.press('Enter');
  await right('-$95 typed in a cell is an amount', () => until(async () => (await shown(page))[3].cells[1] === '-$95.00', 'the amount'));
  await filter(page, 'B', 'Less than', '-$50');
  await right('Less than -$50 finds it', async () => (await names(page)).join() === 'Maple');
  await photo(page, named('an amount below zero in a cell and in a filter'));
  await reset(page);

  // Sorting.
  const sort = async (one) => { await menuOf(one, 'A'); await one.getByRole('button', { name: 'Z → A', exact: true }).click(); };
  await sort(page);
  await right('Z to A starts with Maple, and Beacon has its place', async () => (await names(page)).join() === 'Maple,Harbor,Cedar,Beacon,Alder');
  await cell(page, 'A3').click();
  await right('The bar names the cell by the number of its row', async () => {
    const third = (await shown(page))[2];
    return third.number === '5' && await page.getByLabel('Selected cell').innerText() === 'A5';
  });
  await photo(page, named('sorted with every row in its place and its own address'));
  await reset(page);

  // The keyboard after a menu.
  await page.getByRole('button', { name: 'Row 4 actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete row 4' }).click();
  await until(async () => !(await names(page)).includes('Maple'), 'the row is gone');
  await sleep(200);
  await page.keyboard.press('Control+z');
  await sleep(300);
  await right('Ctrl+Z brings the deleted row back without a press on a cell', () => until(async () => (await names(page)).includes('Maple'), 'the row is back'));
  await photo(page, named('a deleted row is back after Ctrl+Z'));

  // The column menu, on every kind of screen.
  const near = async (one, arrow) => {
    const [from, box] = [await arrow.boundingBox(), await one.getByRole('dialog', { name: /^Column .* options$/ }).boundingBox()];
    return Math.abs(box.x - from.x) < 3 && box.y - (from.y + from.height) < 20;
  };
  await menuOf(page, 'A');
  await right('The menu opens at the arrow of column A', () => near(page, page.getByRole('button', { name: /^Column A .*menu$/ })));
  await photo(page, named('the column menu at its arrow'));
  await page.keyboard.press('Escape');
  await right('Escape closes it', () => page.getByRole('dialog', { name: /^Column .* options$/ }).waitFor({ state: 'detached' }));

  const dark = await open('member', { theme: 'dark' });
  await show(dark, 'services');
  await menuOf(dark, 'B');
  await photo(dark, named('the column menu at its arrow'));
  await dark.keyboard.press('Escape');
  if (before) await dark.getByRole('button', { name: 'Close column menu' }).click();
  await sort(dark);
  await photo(dark, named('sorted with every row in its place and its own address'));

  // A file with semicolons, chosen in the page.
  await show(page, 'bills');
  await page.locator('input[type="file"][accept*=".csv"]').setInputFiles({ name: 'rechnungen.csv', mimeType: 'text/csv', buffer: Buffer.from(BILLS) });
  await page.getByRole('button', { name: 'Replace sheet' }).click();
  await page.getByText(/Dienst/).first().waitFor();
  await right('Each value has its own column, and 310,50 is a number', async () => {
    const { sheet } = await api('owner', 'GET', `/api/documents/${sheets.bills}/sheet`);
    const { rows, cols, cells } = sheet.snapshot;
    return rows.map((row) => cols.map((col) => cells[`${row}:${col}`]).join('|')).join() === 'Beacon|2400|Köln,Harbor|310.5|Graz,Maple|95.25|Bern';
  });
  await photo(page, named('a CSV file with semicolons in its columns'));

  // A file with decimal commas only, whose first row is no heading.
  await show(page, 'amounts');
  await page.locator('input[type="file"][accept*=".csv"]').setInputFiles({ name: 'amounts.csv', mimeType: 'text/csv', buffer: Buffer.from(AMOUNTS) });
  await page.getByLabel('Use the first row as column names').uncheck();
  await page.getByRole('button', { name: 'Replace sheet' }).click();
  await right('Its two columns are read, with their decimals', () => until(async () => (await shown(page)).map((row) => row.cells.slice(0, 2).join('|')).join() === '30|2.5,10|5,20|-7.25', 'the amounts'));
  await menuOf(page, 'A');
  await page.getByRole('button', { name: 'A → Z', exact: true }).click();
  await right('A sort moves its first row too', async () => (await names(page)).join() === '10,20,30');
  await photo(page, named('a file with decimal commas sorted with its first row'));

  // The menu of the document.
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Copy link' }).waitFor();
  await right('The menu of a spreadsheet has no Save as template', async () => await page.getByRole('menuitem', { name: 'Save as template' }).count() === 0);
  await photo(page, named('the menu of a spreadsheet'));

  const phone = await open('member2', { phone: true });
  await show(phone, 'services');
  await cell(phone, 'A2').tap();
  await phone.getByRole('button', { name: 'Column menu' }).tap();
  await phone.getByRole('dialog', { name: /^Column .* options$/ }).waitFor();
  await right('The menu is whole on the phone', async () => {
    const box = await phone.getByRole('dialog', { name: /^Column .* options$/ }).boundingBox();
    return box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844;
  });
  await photo(phone, named('the column menu'));
  await phone.getByRole('button', { name: 'Z → A', exact: true }).tap();
  await right('The phone sorts the first row too', async () => (await names(phone))[0] === 'Maple');
  await photo(phone, named('sorted with every row in its place'));
}
