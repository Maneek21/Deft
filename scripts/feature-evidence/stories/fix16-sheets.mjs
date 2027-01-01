export const title = 'Paste past the end of a sheet, and type any language on a cell';
export const hosted = false;

const LIST = 'Stall,Table,Notes\nTea,4,By the door\nBread,2,Needs power\nHoney,1,\nCandles,3,Next to the stage\n';
const made = {};

export async function setup({ api }) {
  const drive = async (name, role) => (await api('admin', 'POST', '/api/drives', { name, kind: 'open', default_role: role })).drive.id;
  const sheet = async (driveId, name, csv) => (await api('admin', 'POST', '/api/documents/import-csv', { drive_id: driveId, title: name, csv })).document.id;
  const shared = await drive('Fair plans', 'edit');
  const wide = `${Array.from({ length: 49 }, (_, n) => `Day ${n + 1}`).join(',')}\n${'x,'.repeat(48)}x\nTea,Bread,Honey${','.repeat(46)}\n`;
  made.stalls = await sheet(shared, 'Stalls', LIST);
  made.film = await sheet(shared, 'Stalls for the autumn fair', LIST);
  made.words = await sheet(shared, 'Welcome signs', LIST);
  made.typed = await sheet(shared, 'Banners', LIST);
  made.edited = await sheet(shared, 'Posters', LIST);
  made.days = await sheet(shared, 'Days', wide);
  made.closed = await sheet(await drive('For comments', 'comment'), 'Final list', LIST);
  for (const theme of ['light', 'dark']) {
    const id = await drive(`Set up, ${theme}`, 'edit');
    made[theme] = { drive: id, sheet: await sheet(id, 'Set up', LIST) };
  }
}

/** Keys as an input method sends them, with real composition events. */
async function inputMethod(page, pause = 0) {
  const cdp = await page.context().newCDPSession(page);
  const key = (name = 'Process') => cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: name, windowsVirtualKeyCode: 229 });
  return {
    async compose(...texts) {
      for (const text of texts) {
        await key();
        await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
        if (pause) await page.waitForTimeout(pause);
      }
    },
    async accept(text) { await key('Enter'); await cdp.send('Input.insertText', { text }); },
    emoji: (text) => cdp.send('Input.insertText', { text }),
  };
}

export async function run({ open, photo, video, step, check, until, api, expect }) {
  const cell = (page, name) => page.locator(`[data-cell="${Number(name.slice(1)) - 1}:${name.charCodeAt(0) - 65}"]`);
  const text = (page, name) => cell(page, name).innerText();
  const shows = (page, name, value) => until(async () => await text(page, name) === value, `${name} shows ${value}`);
  const chosen = (page) => page.locator('[data-sheet-selection-label]').textContent();
  const size = (page) => page.locator('[role="grid"]').evaluate((grid) => `${grid.getAttribute('aria-rowcount') - 1} x ${grid.getAttribute('aria-colcount')}`);
  const ready = async (page, id) => { await page.goto(`/d/${id}`); await cell(page, 'A1').waitFor(); await expect(page.locator('[data-sheet-formula-input]')).toBeVisible(); };
  const saved = async (id) => (await api('admin', 'GET', `/api/documents/${id}/sheet`)).sheet;
  const copy = async (page, from, to) => { await cell(page, from).click(); await cell(page, to).click({ modifiers: ['Shift'] }); await page.keyboard.press('Control+c'); };

  await video('A paste that needs more room, and a word in Japanese', ['member', 'member2'], async (priya, tomas) => {
    for (const page of [priya, tomas]) await ready(page, made.film);
    const ime = await inputMethod(priya, 350);

    await step(priya, 'Both look at the same sheet of 4 rows. Priya, on the left, copies two rows');
    await copy(priya, 'A1', 'C2');
    await check('Two rows are chosen', async () => await chosen(priya) === 'A1:C2');

    await step(priya, 'Priya pastes them on the last row. The sheet gets the row it needs');
    await cell(priya, 'A4').click();
    await priya.keyboard.press('Control+v');
    await check('Both rows are there on both screens', () => Promise.all([priya, tomas].map(async (page) => { await shows(page, 'A4', 'Tea'); await shows(page, 'A5', 'Bread'); })));
    await check('The sheet has 5 rows', async () => await size(tomas) === '5 x 3');

    await step(priya, 'One Ctrl+Z takes the whole paste back');
    await priya.keyboard.press('Control+z');
    await check('The old row is back and the new one is gone, on both screens', () => Promise.all([priya, tomas].map(async (page) => { await shows(page, 'A4', 'Candles'); await until(async () => await size(page) === '4 x 3', '4 rows'); })));

    await step(priya, 'Priya chooses a cell and types a Japanese word on it');
    await cell(priya, 'C3').click();
    await ime.compose('m', 'み', 'みt', 'みつ', '蜂蜜');
    await check('The cell shows the whole word', () => shows(priya, 'C3', '蜂蜜'));

    await step(priya, 'Enter accepts the word. The cell stays chosen');
    await ime.accept('蜂蜜');
    await check('The same cell is chosen', async () => await chosen(priya) === 'C3' && await text(priya, 'C3') === '蜂蜜');

    await step(priya, 'Enter again saves it, and Tomas sees it');
    await priya.keyboard.press('Enter');
    await check('Tomas, on the right, sees the word', () => shows(tomas, 'C3', '蜂蜜'));

    await step(priya, 'An emoji starts a cell too');
    await cell(priya, 'C2').click();
    await ime.emoji('🍞');
    await priya.waitForTimeout(600);
    await priya.keyboard.press('Enter');
    await check('Tomas sees the emoji', () => shows(tomas, 'C2', '🍞'));
  });

  const page = await open('member');
  await ready(page, made.stalls);
  await copy(page, 'A1', 'C3');
  await cell(page, 'B4').click();
  await page.keyboard.press('Control+v');
  await check('A paste of 3 rows and 3 columns on B4 adds 2 rows and 1 column', async () => {
    await shows(page, 'D4', 'By the door');
    await shows(page, 'B6', 'Honey');
    if (await size(page) !== '6 x 4') throw new Error(await size(page));
  });
  await check('It says what was added', () => page.getByText('Added 2 rows and 1 column.').waitFor());
  await photo(page, 'A paste past the end adds rows and a column');
  await check('Every cell reached the server', () => until(async () => {
    const { snapshot } = await saved(made.stalls);
    return snapshot.rows.length === 6 && snapshot.cols.length === 4 && Object.values(snapshot.cells).filter((value) => value === 'Tea').length === 2;
  }, 'the saved sheet has the new cells'));

  // A sheet of 49 columns: three more do not fit.
  const tooWide = 'Nothing was pasted: 1 column does not fit. A sheet has at most 50 columns. Copy fewer cells, or paste further left.';
  await ready(page, made.days);
  await cell(page, 'A2').click();
  await cell(page, 'C2').click({ modifiers: ['Shift'] });
  await page.keyboard.press('Control+x');
  await shows(page, 'A2', '');
  await cell(page, 'A1').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Control+v');
  await check('A paste that cannot fit says how much is too many, and the cut cells are back', async () => {
    await page.getByText(`${tooWide} The cut cells are back in their place.`).waitFor();
    if (await size(page) !== '2 x 49') throw new Error(await size(page));
    await page.keyboard.press('Home');
    await shows(page, 'A2', 'Tea');
    await shows(page, 'C2', 'Honey');
  });
  await photo(page, 'A paste that cannot fit changes nothing');
  await check('The cut is no step to undo any more', () => page.getByRole('button', { name: 'Undo' }).isDisabled());

  // The same in a sorted view, where neither the rows nor the columns fit.
  const both = 'Nothing was pasted: 1 row does not fit below the rows shown, and 1 column does not fit. Reset the view to see every row in its own order, then paste again.';
  await page.getByRole('button', { name: /^Column A .*menu$/ }).click();
  await page.getByRole('button', { name: 'A → Z', exact: true }).click();
  await copy(page, 'A1', 'C2');
  await cell(page, 'A2').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Control+v');
  await check('In a sorted view it tells the rows and the columns apart', () => page.getByText(both).waitFor());
  await photo(page, 'Neither the rows nor the columns fit in a sorted view');

  const phone = await open('member', { phone: true });
  await ready(phone, made.days);
  await phone.evaluate(() => navigator.clipboard.writeText(Array.from({ length: 51 }, (_, n) => `Plan ${n + 1}`).join('\t')));
  await cell(phone, 'A2').tap();
  await phone.getByRole('group', { name: 'Cell actions' }).getByRole('button', { name: 'Paste' }).tap();
  await check('The Paste button says the same on a phone and changes nothing', async () => {
    await phone.getByText(tooWide).waitFor();
    await shows(phone, 'A2', 'Tea');
  });
  await check('A tap on a cell opens no keyboard: the cell takes no text on a phone', async () => await phone.locator('[contenteditable]:not([contenteditable="false"])[data-cell]').count() === 0);
  await photo(phone, 'A paste that cannot fit, on a phone');

  for (const theme of ['light', 'dark']) {
    const screen = await open('member', { theme });
    await ready(screen, made.words);
    const ime = await inputMethod(screen);
    await cell(screen, 'C3').click();
    await ime.compose('ㅎ', '하', '한');
    await ime.emoji('한');
    await ime.compose('ㄱ', '그', '글');
    await check(`Korean typed on a chosen cell is whole while it is composed, ${theme}`, async () => {
      await shows(screen, 'C3', '한글');
      if (await screen.locator('[data-sheet-formula-input]').inputValue() !== '한글') throw new Error('The formula bar shows something else');
    });
    await ime.accept('글');
    await check(`The word is still being typed in the same cell, ${theme}`, async () => { await shows(screen, 'C3', '한글'); return await chosen(screen) === 'C3'; });
    await photo(screen, 'Korean typed on a chosen cell');
    await screen.getByLabel('Formula bar').click();
    await check(`The formula bar goes on with the same word, and nothing is saved yet, ${theme}`, async () => {
      if (await screen.locator('[data-sheet-formula-input]').inputValue() !== '한글') throw new Error('The formula bar shows something else');
      return !Object.values((await saved(made.words)).snapshot.cells).includes('한글');
    });
    await photo(screen, 'The word goes on in the formula bar');
    await screen.getByRole('button', { name: 'Cancel edit' }).click();
    await check(`Cancel leaves the cell as it was, ${theme}`, () => shows(screen, 'C3', ''));
    await ime.compose('한');
    await screen.getByRole('button', { name: 'Cancel edit' }).click();
    await check(`Cancel also works while the word is being composed, ${theme}`, () => shows(screen, 'C3', ''));

    // Somebody else makes the column a pick-list while a word is typed in it.
    const [one, two] = await Promise.all(['member', 'member2'].map((person) => open(person, { theme })));
    const column = theme === 'light' ? 'B' : 'C';
    const before = theme === 'light' ? '1' : '';
    const makePickList = async (id, type) => {
      for (const each of [one, two]) await ready(each, id);
      await cell(one, `${column}3`).click();
      await type();
      await two.getByRole('button', { name: new RegExp(`^Column ${column} .*menu$`) }).click();
      await two.getByLabel('Format').selectOption('select');
      await two.getByPlaceholder('Add option…').fill('Ready');
      await two.getByPlaceholder('Add option…').press('Enter');
    };
    const quoted = async (words) => {
      await one.getByText(`This column is a pick-list now, so your text was not saved: “${words}”`).waitFor();
      await shows(one, `${column}3`, before);
      if (await one.getByText('so your text was not saved').count() !== 1) throw new Error('More than one message');
      return await one.getByLabel('Pick-list value').count() === 0;
    };
    await makePickList(made.typed, async () => (await inputMethod(one)).compose('ㅎ', '하', '한'));
    await check(`The cell says that the text was not saved, and is not stuck, ${theme}`, () => quoted('한'));
    await photo(one, 'The column became a pick-list while a word was typed');

    // The same with the cell open in its input, and in the formula bar.
    const inBar = theme === 'dark';
    await makePickList(made.edited, async () => {
      if (inBar) await one.getByLabel('Formula bar').click(); else await one.keyboard.press('F2');
      await one.keyboard.type(' of 5');
    });
    await check(`Text typed ${inBar ? 'in the formula bar' : 'in the open cell'} is quoted in the same message, ${theme}`, () => quoted(`${before} of 5`));
    await photo(one, `The column became a pick-list while ${inBar ? 'the formula bar was used' : 'its cell was open'}`);

    // The right to edit goes while a word is typed.
    const typist = await open('member', { theme });
    await ready(typist, made[theme].sheet);
    await cell(typist, 'C2').click();
    await (await inputMethod(typist)).compose('ㅎ', '하', '한');
    await shows(typist, 'C2', '한');
    await api('admin', 'PATCH', `/api/drives/${made[theme].drive}`, { default_role: 'view' });
    await check(`Someone who may no longer edit sees the saved cell, and their word in the message, ${theme}`, async () => {
      await typist.getByText('You can no longer edit this sheet, so your text was not saved: “한”').waitFor();
      await shows(typist, 'C2', 'Needs power');
      await until(async () => await typist.locator('[data-sheet-formula-input]').getAttribute('placeholder') === 'Read-only', 'the formula bar is read-only');
      return !Object.values((await saved(made[theme].sheet)).snapshot.cells).includes('한');
    });
    await check(`The message is still there when the page has connected again, ${theme}`, async () => {
      await typist.getByText('Reconnecting…').waitFor({ state: 'hidden' });
      await typist.getByText('Connecting…').waitFor({ state: 'hidden' });
      await typist.getByText('so your text was not saved: “한”').waitFor();
    });
    await photo(typist, 'The right to edit went while a word was typed');
  }

  const reader = await open('member2');
  await ready(reader, made.closed);
  await copy(reader, 'A1', 'B2');
  await cell(reader, 'A4').click();
  await reader.keyboard.press('Control+v');
  await check('Someone who may only comment is told that nothing was pasted', async () => {
    await reader.getByText('Nothing was pasted: you cannot edit this sheet.').waitFor();
    if (await text(reader, 'A4') !== 'Candles' || await size(reader) !== '4 x 3') throw new Error('The sheet changed');
  });
}
