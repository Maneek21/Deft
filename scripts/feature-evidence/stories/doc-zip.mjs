import { crc32, deflateSync } from 'node:zlib';

export const title = 'Import a zip of documents';
export const hosted = false;
// The phone journey starts with a zip that is refused on purpose; the last pages are asked for by people who may not see them.
export const expected = [/^400 POST \/api\/documents\/import/, /^409 POST \/api\/documents\/import/, /^404 GET \/api\/drives\//,
  /Failed to load resource: the server responded with a status of (400|409).*\/api\/documents\/import/, /Failed to load resource: the server responded with a status of 404.*\/api\/drives\//];

// ---- The files people bring: a zip writer, a Word file and a picture, all made here.

/** A zip of `[name, bytes]`, stored without compression. */
function zip(files) {
  const parts = [];
  const list = [];
  let at = 0;
  for (const [name, data] of files) {
    const bytes = Buffer.from(data);
    const path = Buffer.from(name);
    const facts = Buffer.alloc(26);
    facts.writeUInt16LE(20, 0);
    facts.writeUInt16LE(0x800, 2);
    facts.writeUInt16LE(0x5a21, 8); // The first day of January 2025.
    facts.writeUInt32LE(crc32(bytes), 10);
    facts.writeUInt32LE(bytes.length, 14);
    facts.writeUInt32LE(bytes.length, 18);
    facts.writeUInt16LE(path.length, 22);
    const place = Buffer.alloc(14);
    place.writeUInt32LE(at, 10);
    parts.push(Buffer.from('PK\x03\x04'), facts, path, bytes);
    list.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), facts, place, path);
    at += 30 + path.length + bytes.length;
  }
  const directory = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** A picture of a market stall on a green field. */
function stallPicture(width = 640, height = 300) {
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x += 1) {
      const inside = x > 200 && x < 440;
      let colour = y > 225 ? [104, 159, 96] : [205, 228, 240];
      if ((x - 540) ** 2 + (y - 65) ** 2 < 34 ** 2) colour = [247, 202, 92];
      if (inside && y > 185 && y < 245) colour = [150, 104, 66];
      if (y > 100 && y < 245 && ((x > 206 && x < 214) || (x > 426 && x < 434))) colour = [92, 66, 48];
      if (y > 70 && y < 122 && x > 200 - (y - 70) / 2 && x < 440 + (y - 70) / 2) colour = Math.floor((x - 160) / 32) % 2 ? [15, 118, 110] : [250, 250, 245];
      row.set(colour, 1 + x * 3);
    }
    rows.push(row);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

const SCHEMAS = 'http://schemas.openxmlformats.org';
const DOCUMENT = `${SCHEMAS}/officeDocument/2006/relationships`;
/** A Word file: paragraphs, "# " before a heading; a picture after the first paragraph; a number of comments. */
function word(lines, { picture, comments = 0 } = {}) {
  const spaces = `xmlns:w="${SCHEMAS}/wordprocessingml/2006/main" xmlns:r="${DOCUMENT}" xmlns:wp="${SCHEMAS}/drawingml/2006/wordprocessingDrawing" xmlns:a="${SCHEMAS}/drawingml/2006/main" xmlns:pic="${SCHEMAS}/drawingml/2006/picture"`;
  const paragraph = (line) => `<w:p>${line.startsWith('# ') ? '<w:pPr><w:pStyle w:val="Heading2"/></w:pPr>' : ''}<w:r><w:t xml:space="preserve">${line.replace(/^# /, '')}</w:t></w:r></w:p>`;
  const drawing = `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="Picture" descr="Our stall at the fair"/><a:graphic><a:graphicData uri="${SCHEMAS}/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rId2"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  const body = lines.map((line, n) => paragraph(line) + (picture && n === 0 ? drawing : '')).join('');
  const relation = (id, kind, target) => `<Relationship Id="${id}" Type="${DOCUMENT}/${kind}" Target="${target}"/>`;
  return zip([
    ['[Content_Types].xml', `<Types xmlns="${SCHEMAS}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`],
    ['_rels/.rels', `<Relationships xmlns="${SCHEMAS}/package/2006/relationships">${relation('rId1', 'officeDocument', 'word/document.xml')}</Relationships>`],
    ['word/document.xml', `<w:document ${spaces}><w:body>${body}<w:sectPr/></w:body></w:document>`],
    ['word/styles.xml', `<w:styles ${spaces}><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style></w:styles>`],
    ['word/_rels/document.xml.rels', `<Relationships xmlns="${SCHEMAS}/package/2006/relationships">${relation('rId1', 'styles', 'styles.xml')}${picture ? relation('rId2', 'image', 'media/image1.png') : ''}</Relationships>`],
    ...(picture ? [['word/media/image1.png', picture]] : []),
    ...(comments ? [['word/comments.xml', `<w:comments ${spaces}>${Array.from({ length: comments }, (_, n) => `<w:comment w:id="${n}">${paragraph('Is this still right?')}</w:comment>`).join('')}</w:comments>`]] : []),
  ]);
}

const handbook = () => zip([
  ['People/Welcome.docx', word(['We are glad you are here. This page has what you need in your first week.', '# Your first day', 'Come at nine. Nadia shows you the studio and your desk.', '# Your first week', 'Read the pages in this folder and meet everyone for a coffee.'], { picture: stallPicture() })],
  ['People/Working hours.docx', word(['We work from nine to five. Between ten and three everyone can be reached.'])],
  ['People/Time off.docx', word(['Tell your lead two weeks before. Then put it in the calendar.'])],
  ['Autumn fair.docx', word(['The fair is on Saturday. All plans for it are in the pages under this one.', '# Who does what', 'Leo looks after the hall. Priya makes the posters.'])],
  ['Autumn fair/Stall plan.docx', word(['Our stall is beside the main door.', '# What we need', 'Two tables, four lamps and the green banner.'])],
  ['Autumn fair/Packing list.docx', word(['Posters, tape, scissors, the cash box and warm drinks.'])],
  ['Autumn fair/Old notes.docx', 'This is not a Word file any more.'],
  ['Autumn fair/Site map.pdf', '%PDF-1.7'],
  ['Budget.xlsx', 'A spreadsheet'],
]);
const nothingToRead = () => zip([['Budget.xlsx', 'A spreadsheet'], ['Prices.xlsx', 'A spreadsheet'], ['Site map.pdf', '%PDF-1.7'], ['Old notes.docx', 'This is not a Word file any more.']]);
const menus = () => zip([['Soup.docx', word(['Pumpkin soup with bread, for sixty people.'], { comments: 2 })], ['Drinks.docx', word(['Apple juice, coffee and tea.'])]]);
const file = (name, buffer) => ({ name, mimeType: 'application/zip', buffer });

// ---- The story.

let drive;
export async function setup({ api, company }) {
  drive = (await api('admin', 'POST', '/api/drives', { name: 'Studio handbook', kind: 'private' })).drive.id;
  for (const [person, role] of [['member', 'edit'], ['member2', 'edit']]) {
    await api('admin', 'POST', `/api/drives/${drive}/members`, { principal_type: 'user', principal_id: company.people[person].id, role });
  }
}

export async function run({ open, photo, video, step, check, seen, api, until }) {
  const home = `/drive/${drive}`;
  const form = (page) => page.getByRole('dialog', { name: 'Import documents' });
  const report = (page) => page.getByRole('dialog', { name: 'Import complete' });
  const ready = async (page) => { await page.goto(home); await page.getByRole('button', { name: 'Import documents' }).waitFor(); };
  const choose = async (page, chosen) => {
    const [picker] = await Promise.all([page.waitForEvent('filechooser'), form(page).getByRole('button', { name: /Choose a file to import|\.zip/ }).click()]);
    await picker.setFiles(chosen);
    await form(page).getByText(chosen.name).waitFor();
  };
  const start = (page) => form(page).getByRole('button', { name: 'Import', exact: true }).click();
  const documents = async (person) => (await api(person, 'GET', `/api/drives/${drive}/tree`)).documents;

  await video('A folder of Word files becomes documents in the drive', ['member'], async (priya) => {
    await ready(priya);

    await step(priya, 'Priya has a zip of the studio’s old Word files. In the drive, she chooses Import');
    await priya.getByRole('button', { name: 'Import documents' }).click();
    await check('The window to import opens', () => form(priya).waitFor());

    await step(priya, 'She picks the zip from her computer');
    await choose(priya, file('Handbook.zip', handbook()));
    await check('The window shows the name of the zip', () => form(priya).getByText(/^Handbook\.zip \(/).waitFor());

    await step(priya, 'She starts the import. Deft says that it is reading the files');
    await start(priya);
    await check('The window says that it is at work', () => form(priya).getByText(/Reading one file at a time/).waitFor());
    await check('The import ends', () => report(priya).waitFor({ timeout: 60_000 }));

    await step(priya, 'Six documents are in. Three files were skipped');
    await check('The numbers are right', () => report(priya).getByText('6 docs imported, 3 files skipped.').waitFor());

    await step(priya, 'Each skipped file is listed with its reason');
    const list = report(priya).getByRole('group', { name: 'Files and reasons' });
    await list.scrollIntoViewIfNeeded();
    for (const [name, reason] of [['Autumn fair/Old notes.docx', 'Damaged, or not what its name says'], ['Autumn fair/Site map.pdf', 'PDF file'], ['Budget.xlsx', 'Excel or other spreadsheet file']]) {
      await check(`${name}: ${reason}`, () => list.getByRole('listitem').filter({ hasText: name }).getByText(reason).waitFor());
    }

    await check('The drive behind the window has the new folder already', () => priya.locator('aside, nav, [role="treegrid"]').getByText('Handbook', { exact: true }).first().waitFor({ state: 'attached' }));

    await step(priya, 'She copies the list, to pass it on');
    await report(priya).getByRole('button', { name: 'Copy list' }).click();
    await check('The window says that the list is copied', () => report(priya).getByText('List copied.').waitFor());
    await check('The copied text has all three files', async () => {
      const text = await priya.evaluate(() => navigator.clipboard.readText());
      return ['Old notes.docx: Damaged', 'Site map.pdf: PDF file', 'Budget.xlsx: Excel'].every((line) => text.includes(line));
    });

    await step(priya, 'She opens Welcome. The text and the picture came along');
    await report(priya).getByRole('link', { name: 'Welcome' }).click();
    await check('The document has its text', () => seen(priya, /We are glad you are here/));
    await check('The picture shows', () => until(() => priya.evaluate(() => [...document.images].some((image) => image.naturalWidth === 640 && image.getBoundingClientRect().width > 100)), 'the picture is loaded'));

    await step(priya, 'Back in the drive, the new folder Handbook has the same folders as the zip');
    await priya.goto(home);
    const tree = priya.getByRole('treegrid');
    await check('The folder People and the page Autumn fair are in it', () => Promise.all(['Handbook', 'People', 'Autumn fair'].map((name) => tree.getByText(name, { exact: true }).waitFor())));

    await step(priya, 'Autumn fair kept its pages under it. She opens Stall plan');
    await tree.getByRole('button', { name: 'Expand Autumn fair' }).click();
    await tree.getByRole('link', { name: 'Stall plan' }).click();
    await check('The page has its text', () => seen(priya, /Our stall is beside the main door/));
    await check('It is under Autumn fair', async () => {
      const all = await documents('member');
      const id = (name) => all.find((entry) => entry.title === name);
      return id('Stall plan').parent_document_id === id('Autumn fair').id;
    });
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await ready(page);
    await photo(page, 'The drive with the new folder');
    await page.getByRole('button', { name: 'Import documents' }).click();
    await form(page).getByText('How to get a zip of your docs').click();
    await seen(page, 'Google Docs');
    await form(page).getByText('One zip can hold up to 200 docs', { exact: false }).scrollIntoViewIfNeeded();
    await photo(page, 'How to get a zip from Google Docs, Confluence and Notion');
    await form(page).getByText('How to get a zip of your docs').click();
    await choose(page, file('Prices.zip', nothingToRead()));
    await start(page);
    await check('The reason names the files', () => form(page).getByRole('alert').getByText(/Nothing was imported.*Budget\.xlsx.*Site map\.pdf|Nothing was imported.*Old notes\.docx/).waitFor());
    await form(page).getByRole('alert').scrollIntoViewIfNeeded();
    await photo(page, 'A zip in which nothing can be read');
    await choose(page, file('Handbook.zip', handbook()));
    await start(page);
    await check('The same zip is not imported twice without a question', () => form(page).getByRole('alert').getByText(/You already imported this zip/).waitFor());
    await form(page).getByRole('alert').scrollIntoViewIfNeeded();
    await photo(page, 'The same zip a second time');
  }

  await video('On a phone: the wrong zip, then the right one', [{ person: 'member2', phone: true }], async (tomas) => {
    await ready(tomas);

    await step(tomas, 'Tomas wants to bring in the menus. He taps Import');
    await tomas.getByRole('button', { name: 'Import documents' }).tap();
    await check('The window to import opens', () => form(tomas).waitFor());

    await step(tomas, 'He picks a zip and starts the import');
    await choose(tomas, file('Prices.zip', nothingToRead()));
    await start(tomas);
    await check('Deft says why nothing was imported', () => form(tomas).getByRole('alert').getByText(/Nothing was imported/).waitFor());

    await step(tomas, 'It was the wrong zip: Deft names what is in it and adds nothing');
    await form(tomas).getByRole('alert').scrollIntoViewIfNeeded();
    await check('The message names a spreadsheet, the PDF and the damaged file', async () => {
      const text = await form(tomas).getByRole('alert').innerText();
      return ['Budget.xlsx', 'Site map.pdf', 'Old notes.docx'].every((name) => text.includes(name));
    });
    await check('Nothing was added to the drive', async () => !(await documents('member2')).some((entry) => entry.title === 'Old notes'));

    await step(tomas, 'He looks up how to get a zip from Google Docs');
    await form(tomas).getByText('How to get a zip of your docs').tap();
    await form(tomas).getByText('One zip can hold up to 200 docs', { exact: false }).scrollIntoViewIfNeeded();
    await check('The help names Google Docs and Confluence', async () => { await seen(tomas, 'Google Docs'); await seen(tomas, 'Confluence'); });

    await step(tomas, 'He picks the zip with the menus and starts again');
    await choose(tomas, file('Menus.zip', menus()));
    await start(tomas);
    await check('Two documents are in, and nothing was skipped', () => report(tomas).getByText('2 docs imported.').waitFor());

    await step(tomas, 'Deft also says what it left out of a document: two comments in Soup');
    await report(tomas).getByRole('group', { name: 'Files and reasons' }).scrollIntoViewIfNeeded();
    await check('Soup is listed with its two comments', () => report(tomas).getByRole('listitem').filter({ hasText: 'Soup.docx' }).getByText('Left out: 2 comments').waitFor());

    await step(tomas, 'He opens the menu for the soup');
    await report(tomas).getByRole('link', { name: 'Soup' }).tap();
    await check('The document has its text', () => seen(tomas, /Pumpkin soup with bread/));
  });

  // The report again, as a second copy that is asked for.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await ready(page);
    await page.getByRole('button', { name: 'Import documents' }).click();
    await choose(page, file('Handbook.zip', handbook()));
    await start(page);
    await form(page).getByRole('button', { name: 'Import a second copy' }).click();
    await report(page).getByText('6 docs imported, 3 files skipped.').waitFor();
    await photo(page, 'The report after an import');
    await report(page).getByRole('link', { name: 'Welcome' }).click();
    await seen(page, /We are glad you are here/);
    await until(() => page.evaluate(() => [...document.images].some((image) => image.naturalWidth === 640)), 'the picture is loaded');
    await photo(page, 'A new document with its picture');
  }

  // People who must not have it.
  const importAs = (person) => api(person, 'POST', `/api/documents/import?filename=Handbook.zip&drive_id=${drive}`, {}).then(() => 'allowed', (error) => error.status);
  const before = (await documents('admin')).length;
  await check('A guest cannot import into this drive', async () => await importAs('guest') === 404);
  await check('Someone in another workspace cannot import into this drive', async () => await importAs('outsider') === 404);
  await check('Nothing was added by their tries', async () => (await documents('admin')).length === before);
  for (const [person, who] of [['guest', 'A guest'], ['outsider', 'Someone in another workspace']]) {
    const page = await open(person);
    await page.goto(home);
    await check(`${who} sees neither the documents nor the Import button`, async () => {
      await seen(page, 'You don\'t have access to this drive');
      return await page.getByText('Handbook').count() === 0 && await page.getByRole('button', { name: 'Import documents' }).count() === 0;
    });
    await photo(page, `The drive for ${who.toLowerCase()}`);
  }
}
