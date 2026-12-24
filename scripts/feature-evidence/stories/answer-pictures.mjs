// A picture from another site in what Defty writes is a link to it. The AI provider and the two other sites are stand-ins
// in this file, on this machine. The app allows pictures over https only, so the browser hands every request for the two
// sites to this file, which answers it and writes it down. The story shows when that happens.
import { createServer } from 'node:http';

const HERE = 'http://localhost:4014';

export const title = 'A picture from another site in an answer of Defty is a link';
export const hosted = false;

/** The site whose picture Defty names, and the one a person took a picture from. */
const PICTURE_SITE = 'pictures.example';
const PERSONS_SITE = 'photos.example';
const PICTURE = { url: `https://${PICTURE_SITE}/rows-of-lights.svg`, alt: 'Rows of string lights between two wooden posts, seen from the entrance of the fair in the evening', words: '[Image] Rows of string lights' };
const OWN = { url: `https://${PERSONS_SITE}/entrance.svg`, alt: 'The entrance last year' };
const asked = { [PICTURE_SITE]: [], [PERSONS_SITE]: [] };
const asksForPicture = asked[PICTURE_SITE];
const DRAWING = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 800 500"><rect width="800" height="500" fill="#1e293b"/><rect y="420" width="800" height="80" fill="#365314"/>
  <g fill="#92400e"><rect x="80" y="90" width="20" height="350"/><rect x="700" y="90" width="20" height="350"/></g>${[110, 180, 250].map((y) => `<path d="M90 ${y}Q400 ${y + 110} 710 ${y}" fill="none" stroke="#94a3b8" stroke-width="3"/>
  ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<circle cx="${90 + n * 62}" cy="${y + 220 * (n / 10) * (1 - n / 10) + 10}" r="10" fill="#fde047"/>`).join('')}`).join('')}</svg>`;

const ROWS = 'How do we hang the lights in rows?';
const STANDUP = `## Done\n- The hall is booked\n- The lights hang in rows <img src="${PICTURE.url}" alt="${PICTURE.alt}">\n\n## Next\n- Print the posters`;

/** The AI: it answers the one question with a picture from another site. */
const think = ({ messages }) => ({ role: 'assistant', content: messages.some((message) => String(message.content).includes(ROWS))
  ? `Put up two posts and hang the lights loosely between them, one row below the other.\n\n![${PICTURE.alt}](${PICTURE.url})` : 'Good morning.' });

/** Answers for the two sites on every page and tab of this screen. */
async function withSites(page) {
  await page.context().route((url) => url.hostname in asked, (route) => {
    const request = route.request();
    const { hostname, pathname } = new URL(request.url());
    if (pathname === '/favicon.ico') return route.fulfill({ status: 204 });
    asked[hostname].push(`${request.method()} ${pathname}`);
    return route.fulfill({ contentType: 'image/svg+xml', headers: { 'cache-control': 'no-store' }, body: DRAWING });
  });
  return page;
}

function start() {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const known = request.url === '/api/chat';
    response.writeHead(known ? 200 : 404, { 'content-type': 'application/json' });
    return response.end(JSON.stringify(known ? { message: think(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } : {}));
  });
  server.unref();
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(4014, 'localhost', resolve); });
}

/** A screen of the site with the picture: every request it got. */
async function showPictureSite(page) {
  await page.setContent(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Picture site</title>
    <style>body{margin:0;font:18px/1.5 system-ui,'Liberation Sans',sans-serif;background:#f3f4f6;color:#111827}header{padding:20px 24px;background:#fff;border-bottom:1px solid #d1d5db;font-weight:600;font-size:22px}small{display:block;color:#4b5563;font-weight:400;font-size:16px}main{padding:24px;font-size:22px}
    article{margin-bottom:16px;padding:20px;background:#fff;border:1px solid #d1d5db;border-radius:8px}</style>
    <header>What the site with the picture was asked<small>Stand-in for another site on this machine</small></header>
    <main>${asksForPicture.map((line) => `<article>${line}</article>`).join('') || 'Nothing yet'}</main></html>`);
}

let deftyId;
let chat;

export async function setup({ api, db }) {
  await start();
  await api('owner', 'PUT', '/api/org/ai-config', { ollama_url: HERE, ai_models: { reason: { provider: 'ollama', model: 'made-up-model', baseUrl: HERE } } });
  const { org } = await api('owner', 'GET', '/api/auth/me');
  deftyId = org.defty_user_id;
  chat = `/chat?space=${(await api('member', 'POST', '/api/spaces', { name: 'Defty', type: 'dm', user_ids: [deftyId] })).id}`;
  await api('owner', 'POST', '/api/wiki', { title: 'How we hang the lights in rows', type: 'procedure', content: 'Two posts stand at the entrance. The lights hang in rows between them.' });
  // The standup is written to the database; every other answer in this story comes from Defty itself.
  await db(`INSERT INTO standups (id, org_id, date, generated_by, summary, raw_data) VALUES (gen_random_uuid()::text, $1, now() at time zone 'utc', 'system', $2, $3)`,
    [org.id, STANDUP, JSON.stringify({ audience: 'workspace_members', generator: 'agent', model: 'made-up-model' })]);
}

export async function run({ open, photo, video, step, check, seen, api, company, until, sleep }) {
  const link = (page) => page.getByRole('link', { name: PICTURE.words }).filter({ visible: true }).last();
  const leadsToPicture = (page) => async () => await link(page).getAttribute('href') === PICTURE.url && await link(page).getAttribute('target') === '_blank'
    && await link(page).getAttribute('rel') === 'noopener noreferrer' && await page.locator(`img[src="${PICTURE.url}"]`).count() === 0;
  const press = async (page, how) => {
    const [opened] = await Promise.all([page.waitForEvent('popup'), how()]);
    await opened.waitForLoadState();
    const address = opened.url();
    await opened.close();
    return address;
  };
  const openThread = async (page) => {
    await page.goto(`/chat?space=${company.spaces.launch}`);
    await page.getByText('1 thread reply').last().click();
    await link(page).waitFor();
    // A thread is read once more about a second after it opens.
    await sleep(1_500);
  };
  const askKnowledge = async (page, delay) => {
    await page.goto('/knowledge?view=pages');
    const box = page.getByRole('textbox', { name: 'Ask what the workspace knows' });
    await box.click();
    await box.pressSequentially(ROWS, { delay });
    await page.keyboard.press('Enter');
    await link(page).waitFor();
  };
  const openStandup = async (page) => {
    await page.getByRole('button', { name: /standup/i }).first().click();
    await seen(page, 'The hall is booked');
  };

  await video('A picture from another site is a link wherever Defty answers', ['member', { person: 'visitor', name: 'The site with the picture (stand-in)' }], async (priya, site) => {
    await withSites(priya);
    await priya.goto(chat);
    await priya.locator('.deft-composer-editor').last().waitFor();
    await showPictureSite(site);

    await step(priya, 'Priya, on the left, asks Defty how to hang the lights');
    await priya.locator('.deft-composer-editor').last().click();
    await priya.keyboard.type(ROWS, { delay: 45 });
    await priya.keyboard.press('Enter');
    await check('Defty answers', () => seen(priya, 'Put up two posts'));

    await step(priya, 'The picture in the answer is a link. She points at it, and the other site is not asked');
    await link(priya).hover();
    await sleep(1_000);
    await showPictureSite(site);
    await check('The link leads to the picture and opens in a new tab', leadsToPicture(priya));
    await check('The other site got no request', () => asksForPicture.length === 0);

    await step(priya, 'She presses it. The picture opens in a new tab, and now the other site is asked');
    const address = await press(priya, () => link(priya).click());
    await showPictureSite(site);
    await check('The new tab shows the picture', () => address === PICTURE.url);
    await check('The other site got one request', () => asksForPicture.length === 1);

    await step(priya, 'She forwards the answer to the room design');
    const answer = priya.locator('[data-message-id]').filter({ has: priya.getByRole('link', { name: PICTURE.words }) }).last();
    await answer.hover();
    await answer.getByRole('button', { name: 'More message actions' }).click();
    await priya.getByRole('menuitem', { name: 'Forward' }).click();
    await priya.getByRole('dialog').getByRole('button', { name: 'design' }).click();
    await check('The answer is forwarded', () => seen(priya, 'Forwarded to #design'));

    await step(priya, 'In that room the forwarded answer has the same link');
    await priya.goto(`/chat?space=${company.spaces.design}`);
    await priya.locator('.message-content blockquote').getByRole('link', { name: PICTURE.words }).waitFor();
    await check('The link leads to the picture and opens in a new tab', leadsToPicture(priya));
    await check('It says where the answer comes from', () => seen(priya, /Forwarded from .* by Defty/));

    await step(priya, 'She asks the same in Knowledge, and gets the link there too');
    await askKnowledge(priya, 30);
    await check('The link leads to the picture and opens in a new tab', leadsToPicture(priya));

    await step(priya, 'The standup on Home has it as well');
    await priya.goto('/dashboard');
    await openStandup(priya);
    await check('The link leads to the picture and opens in a new tab', leadsToPicture(priya));

    await step(priya, 'On the right: the other site was asked once, when she pressed the link');
    await link(priya).hover();
    await sleep(1_000);
    await showPictureSite(site);
    await check('Still only the one request', () => asksForPicture.length === 1);
  });

  // In a room Defty answers in a thread, and a person's own message shows its picture.
  await api('member', 'POST', `/api/messages/${company.spaces.launch}`, { content: `<p>This is how it looked: <img src="${OWN.url}" alt="${OWN.alt}"></p>` });
  await api('member', 'POST', `/api/messages/${company.spaces.launch}`, { content: `<@${deftyId}|Defty> ${ROWS}` });

  const places = {
    'in the chat': async (page) => { await page.goto(chat); await link(page).waitFor(); },
    'in a thread': async (page) => {
      await page.goto(`/chat?space=${company.spaces.launch}`);
      await page.getByText('1 thread reply').last().waitFor({ timeout: 30_000 });
      await openThread(page);
    },
    'in a forwarded answer': async (page) => { await page.goto(`/chat?space=${company.spaces.design}`); await link(page).waitFor(); },
    'under Ask in Knowledge': (page) => askKnowledge(page, 0),
    'in the standup': async (page) => { await page.goto('/dashboard'); await openStandup(page); await link(page).waitFor(); },
  };
  for (const [screen, only] of [[{}, Object.keys(places)], [{ theme: 'dark' }, ['in the chat', 'in the standup']], [{ phone: true }, ['in a thread', 'in a forwarded answer']]]) {
    const look = screen.phone ? 'phone' : screen.theme ?? 'light';
    for (const place of only) {
      asksForPicture.length = 0;
      const page = await withSites(await open('member', screen));
      await places[place](page);
      await link(page).scrollIntoViewIfNeeded();
      await photo(page, `The link ${place}`);
      await link(page).focus();
      await sleep(500);
      await check(`The link leads to the picture (${place}, ${look})`, leadsToPicture(page));
      await check(`The other site is asked nothing before the press (${place}, ${look})`, () => asksForPicture.length === 0);
      const address = await press(page, () => page.keyboard.press('Enter'));
      await check(`The press opens the picture, and the other site is asked once (${place}, ${look})`, () => address === PICTURE.url && asksForPicture.length === 1);
    }
  }

  const page = await withSites(await open('member2'));
  await page.goto(`/chat?space=${company.spaces.launch}`);
  const own = page.locator(`.message-content img[src="${OWN.url}"]`);
  await own.waitFor();
  await own.scrollIntoViewIfNeeded();
  await check('A picture in a person’s own message shows', () => until(() => own.evaluate((image) => image.complete && image.naturalWidth > 0), 'the picture is loaded'));
  await check('It comes from the site the person took it from', () => asked[PERSONS_SITE].length > 0);
  await photo(page, 'A picture in a person’s own message');
}
