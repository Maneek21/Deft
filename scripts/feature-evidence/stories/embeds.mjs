import { readFile } from 'node:fs/promises';

export const title = 'Figma, YouTube and Loom in a doc';
export const hosted = false;
// The pages and answers for people who may not open the doc.
export const expected = [/404 GET \/api\/documents\//, /status of 404/];

const FILM = 'dQw4w9WgXcQ';
const DESIGN = 'AbCdEfGhIjKlMnOpQrStUv';
const FILM_ADDRESS = `https://www.youtube.com/watch?v=${FILM}`;
const DESIGN_ADDRESS = `https://www.figma.com/design/${DESIGN}/Ticket-page`;
const SITES = { 'www.youtube-nocookie.com': 'YouTube', 'embed.figma.com': 'Figma', 'www.loom.com': 'Loom' };
const YOUTUBE_SEES = 'YouTube will see that you opened this, and the address of your workspace.';
const FIGMA_SEES = 'Figma will see that you opened this.';

const docs = {};
const text = (value) => ({ type: 'paragraph', content: value ? [{ type: 'text', text: value }] : [] });
const heading = (value) => ({ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: value }] });
const embed = (reference, name) => ({ type: 'image', attrs: { src: `deft-embed:${reference}`, alt: name } });

export async function setup({ api, company }) {
  const { drives } = await api('member', 'GET', '/api/drives');
  const drive_id = drives.find((drive) => drive.system_key === 'workspace').id;
  const make = async (name, content) => (await api('member', 'POST', '/api/documents', { drive_id, title: name, json: { type: 'doc', content } })).document.id;
  docs.plan = await make('Ticket page', [text('What we show at the meeting on Thursday.'), heading('The film'), text('')]);
  docs.ready = await make('Autumn fair, for everyone', [
    text('The film from last year, and the new ticket page.'),
    embed(`youtube/${FILM}`, 'Last year in two minutes'),
    { type: 'callout', attrs: { emoji: '💡' }, content: [text('The green version is the one we use.'), embed(`figma/design/${DESIGN}`, 'Ticket page')] },
    text('Questions go to Priya.'),
  ]);
  for (const key of ['other', 'otherPhone']) docs[key] = await make('Links for the team', [text('More to look at.'), text('')]);
  await api('member', 'POST', `/api/documents/${docs.ready}/shares`, { principal_type: 'user', principal_id: company.people.guest.id, role: 'view' });
}

/** What the page asks of other sites, each answered by a drawn stand-in in the browser: nothing leaves this machine. */
async function watch(page) {
  const asked = [];
  page.on('request', (request) => { if (!['localhost', '127.0.0.1'].includes(new URL(request.url()).hostname) && /^https?:/.test(request.url())) asked.push({ url: request.url(), referer: request.headers().referer ?? null }); });
  await page.context().route((url) => url.hostname in SITES, (route) => {
    const site = SITES[new URL(route.request().url()).hostname];
    const picture = site === 'Figma'
      ? '<div style="display:flex;gap:4%;width:70%;height:55%"><i style="flex:1;background:#0f766e;border-radius:8px"></i><i style="flex:2;background:#fff;border-radius:8px"></i><i style="flex:1;background:#99f6e4;border-radius:8px"></i></div>'
      : '<svg width="72" height="72" viewBox="0 0 72 72"><circle cx="36" cy="36" r="36" fill="#fff"/><path d="M28 21l25 15-25 15z" fill="#111827"/></svg>';
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="en"><title>${site}</title><body style="margin:0;height:100vh;display:flex;flex-direction:column;gap:16px;align-items:center;justify-content:center;background:${site === 'Figma' ? '#d1d5db' : '#111827'};color:${site === 'Figma' ? '#111827' : '#fff'};font:600 16px system-ui,sans-serif">${picture}Stand-in for ${site}</body></html>` });
  });
  return asked;
}
const hosts = (asked) => asked.map(({ url }) => new URL(url).hostname).join(', ');

export async function run({ open, photo, video, step, check, seen, api, until, web, company }) {
  const at = (id) => `/d/${id}`;
  const lines = (page) => page.locator('.deft-document-editor');
  const load = (page, name) => page.getByRole('button', { name: `Load ${name}` });
  const paste = async (page, address) => { await page.evaluate((value) => navigator.clipboard.writeText(value), address); await page.keyboard.press('ControlOrMeta+v'); };
  const none = (asked) => () => { if (asked.length) throw new Error(`Asked: ${hosts(asked)}`); };
  const emptyLine = (page) => lines(page).locator('p').last().click();

  await video('From a pasted address to a film a colleague plays', ['member', 'member2'], async (priya, tomas) => {
    const asked = [await watch(priya), await watch(tomas)];
    await priya.goto(at(docs.plan));
    await seen(priya, 'What we show at the meeting on Thursday.');
    await tomas.goto(`/chat?space=${company.spaces.general}`);
    await seen(tomas, 'I will bring the big screen.');

    await step(priya, 'Priya, on the left, pastes a YouTube address on an empty line');
    await emptyLine(priya);
    await paste(priya, FILM_ADDRESS);
    await check('It is a link, and Deft offers "Show as embed"', async () => {
      await priya.getByRole('button', { name: 'Show as embed' }).waitFor();
      await lines(priya).locator(`a[href*="${FILM}"]`).waitFor();
    });

    await step(priya, 'Priya takes "Show as embed"');
    await priya.getByRole('button', { name: 'Show as embed' }).click();
    await check('A card says what YouTube will see', () => seen(priya, YOUTUBE_SEES));

    await step(priya, 'For the Figma file Priya types /embed');
    await priya.keyboard.type('/embed', { delay: 90 });
    await check('The menu offers Embed', () => seen(priya, 'Figma, YouTube or Loom'));

    await step(priya, 'Priya gives the address and a name');
    await priya.keyboard.press('Enter');
    const form = priya.getByRole('dialog', { name: 'Embed' });
    await form.getByLabel('Figma, YouTube or Loom address').pressSequentially(DESIGN_ADDRESS, { delay: 15 });
    await form.getByLabel('Name (optional)').pressSequentially('New ticket page', { delay: 60 });
    await form.getByRole('button', { name: 'Add' }).click();
    await check('The second card has the name and its own sentence', async () => { await seen(priya, 'New ticket page'); await seen(priya, FIGMA_SEES); });
    await check('Nothing was asked of YouTube or Figma', none(asked[0]));

    await step(tomas, 'Tomas, on the right, opens the doc and sees two cards');
    await tomas.goto(at(docs.plan));
    await check('Both cards are there', async () => { await load(tomas, 'YouTube video').waitFor(); await load(tomas, 'New ticket page').waitFor(); });
    await check('The list of requests has no other site', none(asked[1]));

    await step(tomas, 'Tomas presses Load, and the film appears on this screen only');
    await load(tomas, 'YouTube video').click();
    await check('The frame shows', () => tomas.frameLocator('iframe').getByText('Stand-in for YouTube').waitFor());
    await check('Only now YouTube was asked, and it got the address of the workspace, not of the doc', () => {
      if (asked[1].length !== 1 || !asked[1][0].url.startsWith(`https://www.youtube-nocookie.com/embed/${FILM}`)) throw new Error(`Asked: ${hosts(asked[1])}`);
      if (asked[1][0].referer !== `${web}/`) throw new Error(`Got ${asked[1][0].referer}`);
    });
    await check('For Priya nothing was loaded', async () => { none(asked[0])(); return await priya.locator('iframe').count() === 0; });

    await step(tomas, 'Tomas closes it again. The doc is as before');
    await tomas.getByRole('button', { name: 'Close YouTube video' }).click();
    await check('The frame is gone and Load is back', async () => { await load(tomas, 'YouTube video').waitFor(); return await tomas.locator('iframe').count() === 0; });
  });

  await video('A guest reads the doc on a phone', [{ person: 'guest', phone: true }], async (hana) => {
    const asked = await watch(hana);
    await hana.goto('/drive/shared');
    await seen(hana, 'Autumn fair, for everyone');

    await step(hana, 'Hana, a guest who may only view, opens the shared doc');
    await hana.getByText('Autumn fair, for everyone').filter({ visible: true }).first().tap();
    await check('Hana sees both cards', async () => { await load(hana, 'Last year in two minutes').waitFor(); await load(hana, 'Ticket page').waitFor(); });

    await step(hana, 'Each card says what the other site will see');
    await check('One sentence for YouTube, one for Figma', async () => { await seen(hana, YOUTUBE_SEES); await seen(hana, FIGMA_SEES); });
    await check('Nothing was asked of them yet', none(asked));

    await step(hana, 'Hana can read and load, and change nothing');
    await check('Hana has no "Edit name"', async () => await hana.getByRole('button', { name: 'Edit name' }).count() === 0);
    await check('The API refuses a change from a guest who may only view', () => api('guest', 'PATCH', `/api/documents/${docs.ready}`, { title: 'Changed' }).then(() => false, (error) => error.status === 403));

    await step(hana, 'Hana presses Load for the Figma file');
    await load(hana, 'Ticket page').tap();
    await check('The file shows, and only Figma was asked, without any address', async () => {
      await hana.frameLocator('iframe').getByText('Stand-in for Figma').waitFor();
      if (hosts(asked) !== 'embed.figma.com' || asked[0].referer) throw new Error(`Asked: ${hosts(asked)}, with ${asked[0]?.referer}`);
    });

    await step(hana, 'Hana closes it');
    await hana.getByRole('button', { name: 'Close Ticket page' }).tap();
    await check('The frame is gone', async () => { await load(hana, 'Ticket page').waitFor(); return await hana.locator('iframe').count() === 0; });

    await step(hana, 'Hana loads the film');
    await load(hana, 'Last year in two minutes').tap();
    await check('The film shows', () => hana.frameLocator('iframe').getByText('Stand-in for YouTube').waitFor());

    await step(hana, 'Hana closes the film. A small link still leads to YouTube itself');
    await hana.getByRole('button', { name: 'Close Last year in two minutes' }).tap();
    await check('No frame is left', async () => { await load(hana, 'Last year in two minutes').waitFor(); return await hana.locator('iframe').count() === 0; });
    await check('The link is the plain address of the film', async () => await hana.getByRole('link', { name: 'Open in YouTube' }).getAttribute('href') === FILM_ADDRESS);

    await step(hana, 'Hana opens the page again. Nothing loads by itself');
    const before = asked.length;
    await hana.reload();
    await check('Both cards wait for Load again, and no other site was asked', async () => {
      await load(hana, 'Last year in two minutes').waitFor();
      await load(hana, 'Ticket page').waitFor();
      return await hana.locator('iframe').count() === 0 && asked.length === before;
    });
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }, { phone: true, theme: 'dark' }]) {
    const page = await open('member', screen);
    const asked = await watch(page);
    await page.goto(at(docs.ready));
    await load(page, 'Ticket page').waitFor();
    await photo(page, screen.phone && screen.theme ? 'A doc with two cards, dark' : 'A doc with two cards');
    await check('Opening the doc asks nothing of another site', none(asked));
    if (screen.phone && screen.theme) continue;
    await load(page, 'Last year in two minutes').click();
    await page.frameLocator('iframe').getByText('Stand-in for YouTube').waitFor();
    await photo(page, 'After Load');
  }

  for (const screen of [{}, { phone: true }]) {
    const page = await open('member', screen);
    await watch(page);
    await page.goto(at(screen.phone ? docs.otherPhone : docs.other));
    await seen(page, 'More to look at.');
    if (screen.phone) await lines(page).locator('p').last().tap(); else await emptyLine(page);
    // Away from the text, so that no note about the line covers it.
    await page.mouse.move(screen.phone ? 380 : 1300, 800);
    await paste(page, FILM_ADDRESS);
    await page.getByRole('button', { name: 'Show as embed' }).waitFor();
    await photo(page, 'The offer after pasting');
    if (screen.phone) continue;
    await page.keyboard.press('Escape');
    await page.keyboard.press('Enter');
    await page.keyboard.type('/embed');
    await seen(page, 'Figma, YouTube or Loom');
    await page.keyboard.press('Enter');
    await page.getByRole('dialog', { name: 'Embed' }).getByLabel('Figma, YouTube or Loom address').fill('https://maps.example.com/fernhill-hall');
    await page.keyboard.press('Enter');
    await check('Another address becomes a link, and a message says why', async () => {
      await seen(page, 'Only Figma, YouTube and Loom can be shown in a doc. The address was added as a link.');
      await lines(page).locator('a[href="https://maps.example.com/fernhill-hall"]').waitFor();
    });
    await photo(page, 'Another address stays a link');
  }

  const page = await open('member');
  await watch(page);
  await page.goto(at(docs.ready));
  await load(page, 'Ticket page').waitFor();
  await page.getByRole('button', { name: 'More actions' }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('menuitem', { name: 'Export as Markdown' }).click()]);
  const markdown = await readFile(await download.path(), 'utf8');
  await check('The Markdown file has two plain links and nothing of the cards', () => {
    if (!markdown.includes(FILM_ADDRESS) || !markdown.includes(`https://www.figma.com/design/${DESIGN}`) || /deft-embed|<iframe/.test(markdown)) throw new Error(markdown);
  });
  const shown = `${download.suggestedFilename()}\n\n${markdown}`.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  await page.setContent(`<!doctype html><html lang="en"><title>The file</title><body style="margin:48px;background:#fff;color:#111827"><pre style="font:18px/1.6 monospace;white-space:pre-wrap;overflow-wrap:anywhere">${shown}</pre></body></html>`);
  await photo(page, 'The exported Markdown file');

  await check('Someone in another workspace is refused by the API', () => api('outsider', 'GET', `/api/documents/${docs.ready}?content=1`).then(() => false, (error) => error.status === 404));
  await check('A guest is refused a doc that is not shared with them', () => api('guest', 'GET', `/api/documents/${docs.plan}?content=1`).then(() => false, (error) => error.status === 404));
  const other = await open('outsider');
  await other.goto(at(docs.ready));
  await until(async () => /(not found|can.t open|not available|no access|request access)/i.test(await other.locator('body').innerText()), 'the page says the doc cannot be opened');
  await check('Their page has no card', async () => await other.locator('[data-embed]').count() === 0);
  await photo(other, 'The same address for someone in another workspace');
}
