// A picture from another site in a Knowledge page that Defty writes, and in the standup on Home, is a link. The AI and
// the site with the pictures are stand-ins in this file, on this machine.
import { createServer } from 'node:http';

const HERE = 'http://localhost:4014';
const PICTURE_SITE = 'https://pictures.example';

export const title = 'Pictures from other sites in Knowledge and in the standup';
export const hosted = false;

const ASK = 'Write a Knowledge page about how we hang the lights';
const PAGE = 'How we hang the lights';
const LIGHTS = { url: `${PICTURE_SITE}/rows-of-lights.svg`, alt: 'Rows of lights between two posts', words: '[Image] Rows of lights between two posts' };
const BANNER = { url: `${PICTURE_SITE}/banner.svg`, alt: 'The green banner' };
const OWN_PAGE = 'The banner of the fair';

/** Every request the site with the pictures got. */
const asked = [];
const drawing = (colour) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400"><rect width="800" height="400" fill="${colour}"/>${[90, 160, 230].map((y) => `<path d="M60 ${y}Q400 ${y + 110} 740 ${y}" fill="none" stroke="#cbd5e1" stroke-width="3"/>
  ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<circle cx="${60 + n * 68}" cy="${y + 220 * (n / 10) * (1 - n / 10) + 10}" r="10" fill="#fde047"/>`).join('')}`).join('')}</svg>`;

function think({ messages }) {
  const last = messages.filter((message) => message.role === 'user').map((message) => String(message.content)).at(-1) ?? '';
  if (!last.includes(ASK)) return { role: 'assistant', content: 'Good morning.' };
  if (messages.at(-1)?.role === 'tool') return { role: 'assistant', content: 'The page is ready for you to approve.' };
  return { role: 'assistant', content: '', tool_calls: [{ function: { name: 'wiki_write', arguments: {
    title: PAGE, type: 'procedure', summary: 'Two posts, three rows, loosely.',
    content: `Put up two posts and hang the lights loosely between them, one row below the other.\n\n![${LIGHTS.alt}](${LIGHTS.url})\n\nKeep the plug under a roof.`,
  } } }] };
}

function start() {
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      asked.push(`${request.method} ${request.url}`);
      response.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
      return response.end(drawing(request.url === '/banner.svg' ? '#166534' : '#1e293b'));
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const known = request.url === '/api/chat';
    response.writeHead(known ? 200 : 404, { 'content-type': 'application/json' });
    return response.end(JSON.stringify(known ? { message: think(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } : {}));
  });
  server.unref();
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(4014, 'localhost', resolve); });
}

/** Sends what this person's browser asks the site with the pictures to the stand-in; Deft shows only pictures over https. */
const withSite = async (page) => {
  await page.context().route(`${PICTURE_SITE}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/favicon.ico') return route.fulfill({ status: 204 });
    const answer = await fetch(HERE + pathname);
    return route.fulfill({ status: answer.status, contentType: answer.headers.get('content-type'), body: await answer.text() });
  });
  return page;
};

/** A screen of the site with the pictures: every request it got. */
const showSite = (page) => page.setContent(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Picture site</title>
  <style>body{margin:0;font:18px/1.5 system-ui,'Liberation Sans',sans-serif;background:#f3f4f6;color:#111827}header{padding:20px 24px;background:#fff;border-bottom:1px solid #d1d5db;font-weight:600;font-size:22px}small{display:block;color:#4b5563;font-weight:400;font-size:16px}main{padding:24px;font-size:22px}
  article{margin-bottom:16px;padding:20px;background:#fff;border:1px solid #d1d5db;border-radius:8px}</style>
  <header>What the site with the pictures was asked<small>Stand-in for another site on this machine</small></header>
  <main>${asked.map((line) => `<article>${line}</article>`).join('') || 'Nothing yet'}</main></html>`);

let chat;
let ownSlug;

export async function setup({ api, company }) {
  await start();
  await api('owner', 'PUT', '/api/org/ai-config', { ollama_url: HERE, ai_models: { reason: { provider: 'ollama', model: 'made-up-model', baseUrl: HERE } } });
  const deftyId = (await api('owner', 'GET', '/api/auth/me')).org.defty_user_id;
  chat = `/chat?space=${(await api('member', 'POST', '/api/spaces', { name: 'Defty', type: 'dm', user_ids: [deftyId] })).id}`;
  ownSlug = (await api('member', 'POST', '/api/wiki', { title: OWN_PAGE, type: 'resource', content: `This is the banner we chose.\n\n![${BANNER.alt}](${BANNER.url})` })).slug;
  await api('admin', 'POST', '/api/tasks', { project_id: company.project, title: `Hang the lights ![${LIGHTS.alt}](${LIGHTS.url})`, status: 'in_progress', priority: 'p1', assignee_id: company.people.admin.id });
  await api('owner', 'POST', '/api/dashboard/standup');
}

export async function run({ open, photo, video, step, check, seen, api, until, sleep }) {
  const link = (page) => page.getByRole('link', { name: LIGHTS.words }).filter({ visible: true }).last();
  const written = async () => (await api('member', 'GET', '/api/wiki?limit=100')).pages.find((page) => page.title === PAGE);
  const press = async (page, how) => {
    const [opened] = await Promise.all([page.waitForEvent('popup'), how()]);
    await opened.waitForLoadState();
    const address = opened.url();
    await opened.close();
    return address;
  };
  const nothingAsked = async (page) => { await sleep(1_000); return await page.locator(`img[src="${LIGHTS.url}"]`).count() === 0 && asked.length === 0; };

  await video('Defty writes a page, and its picture is a link', ['member', { person: 'visitor', name: 'The site with the pictures (stand-in)' }], async (priya, site) => {
    await withSite(priya);
    await priya.goto(chat);
    await priya.locator('.deft-composer-editor').last().waitFor();
    await showSite(site);

    await step(priya, 'Priya, on the left, asks Defty for a Knowledge page');
    await priya.locator('.deft-composer-editor').last().click();
    await priya.keyboard.type(ASK, { delay: 45 });
    await priya.keyboard.press('Enter');
    const card = priya.locator('[data-approval-card]').last();
    await check('A card asks her first', () => card.getByRole('button', { name: 'Review' }).waitFor());

    await step(priya, 'She reads what Defty wants to save');
    await card.getByRole('button', { name: 'Review' }).click();
    await check('The whole text shows', () => card.getByText('Keep the plug under a roof.').waitFor());

    await step(priya, 'She saves the page');
    await card.getByRole('button', { name: 'Save page' }).click();
    await check('The page is there', () => until(async () => Boolean(await written()), 'the page is written'));

    await step(priya, 'She opens it. Where Defty put a picture from another site there is a link');
    await priya.goto(`/knowledge?slug=${(await written()).slug}`);
    await check('The link has the words of the picture', () => link(priya).waitFor());
    await showSite(site);
    await check('On the right: the other site was not asked for anything', () => nothingAsked(priya));

    await step(priya, 'She presses the link, and only now the other site is asked');
    await link(priya).click();
    await priya.waitForURL(LIGHTS.url);
    await showSite(site);
    await check('It was asked once, for the picture', () => asked.length === 1 && asked[0].endsWith('/rows-of-lights.svg'));

    await step(priya, 'A picture she put on a page herself still shows');
    await priya.goto(`/knowledge?slug=${ownSlug}`);
    await check('The picture is on the page', () => until(() => priya.getByRole('img', { name: BANNER.alt }).evaluate((image) => image.complete && image.naturalWidth > 0), 'the picture is loaded'));

    await step(priya, 'On Home, the standup shows a link too');
    await priya.goto('/dashboard');
    await priya.getByRole('button', { name: 'Standup' }).first().click();
    await check('The link is in the standup', () => link(priya).waitFor());
    await showSite(site);
    await check('The site got no other request for it', () => asked.filter((line) => line.endsWith('/rows-of-lights.svg')).length === 1);
  });

  const { slug } = await written();
  await check('The page is stored with a link', async () => (await api('member', 'GET', `/api/wiki/${slug}`)).content.includes(`[\\[Image\\] ${LIGHTS.alt}](${LIGHTS.url})`));

  for (const screen of [{}, { theme: 'dark' }, { phone: true }, { phone: true, theme: 'dark' }]) {
    const look = [screen.phone ? 'phone' : 'desktop', screen.theme ?? 'light'].join(', ');
    const dark = screen.phone && screen.theme ? ', dark' : '';
    asked.length = 0;
    const page = await withSite(await open('member', screen));
    await page.goto(`/knowledge?slug=${slug}`);
    await link(page).waitFor();
    await photo(page, `The page Defty wrote${dark}`);
    await check(`Nothing was asked from the other site before the press (Knowledge, ${look})`, () => nothingAsked(page));
    await link(page).focus();
    await page.keyboard.press('Enter');
    await check(`The press opens the picture (Knowledge, ${look})`, async () => { await page.waitForURL(LIGHTS.url); return asked.length === 1; });
    asked.length = 0;
    await page.goto('/dashboard');
    await page.getByRole('button', { name: 'Standup' }).first().click();
    await link(page).waitFor();
    await photo(page, `The standup on Home${dark}`);
    await check(`Nothing was asked from the other site before the press (Home, ${look})`, () => nothingAsked(page));
    await link(page).focus();
    await check(`The press opens the picture (Home, ${look})`, async () => await press(page, () => page.keyboard.press('Enter')) === LIGHTS.url && asked.length === 1);
    await page.goto(`/knowledge?slug=${ownSlug}`);
    await until(() => page.getByRole('img', { name: BANNER.alt }).evaluate((image) => image.complete && image.naturalWidth > 0), 'the picture is loaded');
    await photo(page, `A picture a person put on a page${dark}`);
  }
}
