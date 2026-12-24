// Web search for Defty. The search service (Tavily) and the AI provider are stand-ins in this file, on this machine:
// the app asks them as it asks the real ones, and the story shows what they were sent.
import { createServer } from 'node:http';

const HERE = 'http://localhost:4014';
const KEY = 'tvly-made-up-for-fernhill';

export const title = 'Defty looks something up on the web';
export const hosted = false;
export const standIns = { 'https://api.tavily.com': HERE };
// The wrong key is refused on purpose, and the browser writes that to its console.
export const expected = [/status of 400 .*\/api\/web-search\/key/, /^400 .*\/api\/web-search\/key/];

const PRICES = { title: 'String lights: rental prices compared', url: 'https://lights-guide.example/rental-prices', content: 'A weekend with 20 metres of string lights costs 40 to 60 euros at most shops.' };
const DEPOSIT = { title: 'Renting lights for an outdoor event', url: 'https://event-notes.example/lights', content: 'Most shops ask for a deposit of 50 euros. Book two weeks ahead.' };

/** Another site with a picture, also on this machine. An answer names it, and it writes down every request it gets. */
const PICTURE_SITE = 'pictures.localhost:4014';
const PICTURE = { url: `http://${PICTURE_SITE}/rows-of-lights.svg`, alt: 'Rows of string lights between two wooden posts, seen from the entrance of the fair in the evening', words: '[Image] Rows of string lights' };
const asksForPicture = [];
const DRAWING = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><rect width="800" height="500" fill="#1e293b"/><rect y="420" width="800" height="80" fill="#365314"/>
  <g fill="#92400e"><rect x="80" y="90" width="20" height="350"/><rect x="700" y="90" width="20" height="350"/></g>${[110, 180, 250].map((y) => `<path d="M90 ${y}Q400 ${y + 110} 710 ${y}" fill="none" stroke="#94a3b8" stroke-width="3"/>
  ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<circle cx="${90 + n * 62}" cy="${y + 220 * (n / 10) * (1 - n / 10) + 10}" r="10" fill="#fde047"/>`).join('')}`).join('')}</svg>`;

/** What the search service was sent, in order. */
const searches = [];
const COST = 'What does it cost to rent string lights for a weekend?';
const RAIN = 'Can string lights hang outside in the rain?';
const ROWS = 'How do we hang the lights in rows?';

/** The AI: searches when it is offered a search, and otherwise answers from what it knows. */
function think({ messages, tools = [] }) {
  const asked = messages.filter((message) => message.role === 'user').map((message) => String(message.content)).at(-1) ?? '';
  const offered = tools.some((tool) => tool.function?.name === 'web_search');
  const call = (name, args) => ({ role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] });
  const say = (content) => ({ role: 'assistant', content });
  const answered = messages.at(-1)?.role === 'tool';
  const newest = [COST, RAIN, ROWS, 'Make a task'].map((words) => [asked.lastIndexOf(words), words]).sort((a, b) => b[0] - a[0])[0];
  if (newest[0] < 0) return say('Good morning.');
  if (newest[1] === 'Make a task') {
    return answered ? say('The task is ready for you to approve.') : call('create_task', {
      title: 'Rent string lights for the fair', project_name: 'Autumn fair', priority: 'p2', description: `Plan 40 to 60 euros and a deposit of 50 euros. Prices: ${PRICES.url}`,
    });
  }
  if (newest[1] === COST) {
    // The model puts names of the workspace into its words. Deft takes them out before anything is sent.
    if (offered && !answered) return call('web_search', { query: 'Priya Anand Fernhill Studio string lights rental price weekend' });
    if (offered) return say(`Plan **40 to 60 euros** for a weekend, and a deposit of 50 euros.\n\n- [Rental prices compared](${PRICES.url}): 20 metres of lights\n- [Renting lights for an outdoor event](${DEPOSIT.url}): book two weeks ahead`);
    return say('I can’t look that up on the web here. From what I know, it depends on the length and the shop, so ask two shops for an offer.');
  }
  if (newest[1] === ROWS) return say(`Put up two posts and hang the lights loosely between them, one row below the other.\n\n![${PICTURE.alt}](${PICTURE.url})`);
  return offered && !answered ? call('web_search', { query: 'string lights outdoors rain' })
    : say('I answer this from what I know, without a web search: only lights marked **IP44** or higher may get wet. Keep the plug under a roof.');
}

function start() {
  const server = createServer(async (request, response) => {
    if (request.headers.host === PICTURE_SITE) {
      if (request.url === '/favicon.ico') { response.writeHead(204); return response.end(); }
      asksForPicture.push(`${request.method} ${request.url}`);
      response.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
      return response.end(DRAWING);
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const answer = (status, value) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
    if (request.url === '/search') {
      if (request.headers.authorization !== `Bearer ${KEY}`) return answer(401, { detail: 'Unauthorized' });
      searches.push(body);
      return answer(200, { results: [PRICES, DEPOSIT] });
    }
    if (request.url === '/api/chat') return answer(200, { message: think(body) });
    return answer(404, {});
  });
  server.unref();
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(4014, 'localhost', resolve); });
}

/** A screen of the search service: every request it got, as it got it. */
async function showService(page) {
  const text = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  await page.setContent(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Search service</title>
    <style>body{margin:0;font:18px/1.5 system-ui,'Liberation Sans',sans-serif;background:#f3f4f6;color:#111827}header{padding:20px 24px;background:#fff;border-bottom:1px solid #d1d5db;font-weight:600;font-size:22px}small{display:block;color:#4b5563;font-weight:400;font-size:16px}main{padding:24px}
    article{margin-bottom:16px;padding:20px;background:#fff;border:1px solid #d1d5db;border-radius:8px}b{font-size:26px;display:block}</style>
    <header>What the search service received<small>Stand-in for Tavily on this machine</small></header>
    <main>${searches.map(({ query }) => `<article>Search words<b>${text(query)}</b></article>`).join('') || 'Nothing yet'}</main></html>`);
}

/** A screen of the site with the picture: every request it got. */
async function showPictureSite(page) {
  await page.setContent(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Picture site</title>
    <style>body{margin:0;font:18px/1.5 system-ui,'Liberation Sans',sans-serif;background:#f3f4f6;color:#111827}header{padding:20px 24px;background:#fff;border-bottom:1px solid #d1d5db;font-weight:600;font-size:22px}small{display:block;color:#4b5563;font-weight:400;font-size:16px}main{padding:24px;font-size:22px}
    article{margin-bottom:16px;padding:20px;background:#fff;border:1px solid #d1d5db;border-radius:8px}</style>
    <header>What the site with the picture was asked<small>Stand-in for another site on this machine</small></header>
    <main>${asksForPicture.map((line) => `<article>${line}</article>`).join('') || 'Nothing yet'}</main></html>`);
}

const rooms = {};
let deftyId;

export async function setup({ api }) {
  await start();
  await api('owner', 'PUT', '/api/org/ai-config', { ollama_url: HERE, ai_models: { reason: { provider: 'ollama', model: 'made-up-model', baseUrl: HERE } } });
  deftyId = (await api('owner', 'GET', '/api/auth/me')).org.defty_user_id;
  for (const person of ['member', 'guest']) {
    const room = await api(person, 'POST', '/api/spaces', { name: 'Defty', type: 'dm', user_ids: [deftyId] });
    rooms[person] = `/chat?space=${room.id}`;
  }
}

export async function run({ open, photo, video, step, check, seen, api, company, until, sleep }) {
  const refused = (person, method, path, body) => () => api(person, method, path, body).then(() => false, (error) => error.status === 403);
  const setting = (page) => page.getByRole('switch', { name: 'Defty can search the web' });
  const openSetting = async (page) => {
    await page.goto('/settings/ai');
    const tab = page.getByRole('tab', { name: 'Web search' }).or(page.getByRole('button', { name: 'Web search' })).first();
    await tab.click();
    await seen(page, 'Defty sends the words it searches for to Tavily.');
  };
  const write = async (page, words) => {
    await page.locator('.deft-composer-editor').last().click();
    await page.keyboard.type(words, { delay: 45 });
  };
  const line = (page) => page.locator('[data-web-search]');
  const tasks = async () => { const answer = await api('member', 'GET', `/api/projects/${company.project}/tasks`); return (answer.tasks ?? answer).filter((task) => task.title === 'Rent string lights for the fair'); };

  const before = await open('admin');
  await openSetting(before);
  await check('Web search is off at first', async () => (await api('admin', 'GET', '/api/web-search')).enabled === false);
  await photo(before, 'The setting before there is a key');

  await video('Leo turns on web search', ['admin'], async (leo) => {
    await leo.goto('/settings/ai');
    await seen(leo, 'Providers');

    await step(leo, 'Leo is an admin. He opens Web search in the AI settings');
    await leo.getByRole('tab', { name: 'Web search' }).or(leo.getByRole('button', { name: 'Web search' })).first().click();
    await check('The page says what is sent, and to whom', () => seen(leo, 'Defty sends the words it searches for to Tavily.'));

    await step(leo, 'He reads who can use it and how often');
    await leo.getByText('and not for guests').hover();
    await check('Guests are left out, and there is a limit for a day', async () => { await seen(leo, /not for guests/); await seen(leo, /100 a day/); });

    await step(leo, 'He types a key with a mistake in it');
    await leo.getByLabel('Tavily API key').pressSequentially('tvly-wrong-key', { delay: 60 });
    await check('The button to save can be pressed', () => leo.getByRole('button', { name: 'Save and turn on' }).isEnabled());

    await step(leo, 'He saves it. Deft tries the key first and says that it does not work');
    await leo.getByRole('button', { name: 'Save and turn on' }).click();
    await check('Deft tried the key and did not save it', () => seen(leo, 'Tavily did not accept this key'));
    await photo(leo, 'A key that does not work');

    await step(leo, 'He types the right key');
    await leo.getByLabel('Tavily API key').fill('');
    await leo.getByLabel('Tavily API key').pressSequentially(KEY, { delay: 45 });
    await check('The key shows as dots', async () => await leo.getByLabel('Tavily API key').getAttribute('type') === 'password');

    await step(leo, 'He saves it, and web search is on');
    await leo.getByRole('button', { name: 'Save and turn on' }).click();
    await check('The key works and the switch is on', async () => { await seen(leo, 'The key works. Web search is on.'); await until(async () => await setting(leo).getAttribute('aria-checked') === 'true', 'the switch is on'); });

    await step(leo, 'He loads the page again: the key is saved, and nobody can read it');
    await openSetting(leo);
    await check('The page says that a key is saved', () => seen(leo, 'Tavily key saved.'));
    await check('The server never gives the key back', async () => !JSON.stringify(await api('admin', 'GET', '/api/web-search')).includes('tvly'));
  });

  await check('A member cannot read or change the setting', refused('member', 'PATCH', '/api/web-search', { enabled: false }));
  await check('A guest cannot read the setting', refused('guest', 'GET', '/api/web-search'));
  await check('A member of another workspace cannot change it', refused('outsider', 'DELETE', '/api/web-search/key'));
  // Only the key was tried until now.
  searches.length = 0;

  await video('Priya asks Defty, and turns the answer into a task', ['member', { person: 'visitor', name: 'The search service (stand-in)' }], async (priya, service) => {
    await priya.goto(rooms.member);
    await priya.locator('.deft-composer-editor').last().waitFor();
    await showService(service);

    await step(priya, 'Priya, on the left, asks Defty for a price');
    await write(priya, COST);
    await priya.keyboard.press('Enter');
    await check('Defty answers', () => seen(priya, '40 to 60 euros'));
    await showService(service);

    await step(priya, 'Under the answer she sees the words Defty searched for, and the pages');
    await check('The words are there', async () => (await line(priya).innerText()) === 'Searched the web for: “string lights rental price weekend”');
    await check('Both pages are links that open in a new tab', async () => {
      for (const page of [PRICES, DEPOSIT]) if (!await priya.locator(`[aria-label="Sources"] a[href="${page.url}"][target="_blank"]`).count()) throw new Error(page.title);
    });

    await step(service, 'On the right: only these words were sent. No name, no company, no message');
    await check('The search service got the words and nothing about who asked', () => searches.length === 1 && searches[0].query === 'string lights rental price weekend'
      && !/priya|fernhill|anand/i.test(JSON.stringify(searches)));

    await step(priya, 'Priya asks for a task from this');
    await write(priya, 'Make a task from this');
    await priya.keyboard.press('Enter');
    const card = priya.locator('[data-approval-card]').last();
    await check('A card asks her to review it', () => card.getByRole('button', { name: 'Review' }).waitFor());
    await check('Nothing is created yet', async () => (await tasks()).length === 0);

    await step(priya, 'It waits for her. She opens it to read all of it');
    await card.getByRole('button', { name: 'Review' }).click();
    await check('The whole task shows, with a button that creates it', () => card.getByRole('button', { name: 'Create task' }).waitFor());
    await check('It still waits', async () => (await tasks()).length === 0);
    await photo(priya, 'The task waits for approval');

    await step(priya, 'She creates the task');
    await card.getByRole('button', { name: 'Create task' }).click();
    await check('Now the task is there', () => until(async () => (await tasks()).length === 1, 'the task is created'));

    await step(priya, 'The task is on the board of the fair');
    await priya.goto(`/tasks?project=${company.project}`);
    await check('She sees it on the board', () => seen(priya, 'Rent string lights for the fair'));
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(rooms.member);
    await line(page).waitFor();
    await line(page).scrollIntoViewIfNeeded();
    await photo(page, 'The answer, its words and its sources');
    const admin = await open('admin', screen);
    await openSetting(admin);
    await seen(admin, 'Tavily key saved.');
    if (screen.phone) await admin.getByRole('button', { name: 'Delete key' }).scrollIntoViewIfNeeded();
    await photo(admin, 'The setting with a key');
  }

  // In a room with others: the asker sees the words and the pages, the others that the web was used.
  await api('member', 'POST', `/api/messages/${company.spaces.launch}`, { content: `<@${deftyId}|Defty> ${COST}` });
  for (const [person, name] of [['member', 'In a room: what the person who asked sees'], ['member2', 'In a room: what the others see']]) {
    const page = await open(person);
    await page.goto(`/chat?space=${company.spaces.launch}`);
    await page.getByText('1 thread reply').click();
    await line(page).last().waitFor({ timeout: 30_000 });
    await check(person === 'member' ? 'Priya sees the words' : 'Tomas sees that the web was used, not the words', async () => {
      const words = await line(page).last().innerText();
      return person === 'member' ? words.includes('string lights') : words === 'This answer used a web search.';
    });
    await check(`${person === 'member' ? 'Priya' : 'Tomas'} can open the pages that the answer names`, () => page.locator(`.message-content a[href="${PRICES.url}"]`).last().waitFor());
    await photo(page, name);
  }

  const sent = searches.length;
  const hana = await open('guest');
  await hana.goto(rooms.guest);
  await write(hana, COST);
  await hana.keyboard.press('Enter');
  await check('A guest gets an answer without a search', async () => { await seen(hana, 'From what I know'); return searches.length === sent && await line(hana).count() === 0; });
  await photo(hana, 'A guest asks the same and nothing is searched');

  await video('Leo turns it off, and the next answer comes without a search', ['admin', 'member'], async (leo, priya) => {
    await openSetting(leo);
    await setting(leo).waitFor();
    await priya.goto(rooms.member);
    await line(priya).waitFor();

    await step(leo, 'Leo, on the left, has the setting open. Priya, on the right, is in her chat with Defty');
    await check('Web search is on', async () => await setting(leo).getAttribute('aria-checked') === 'true');

    await step(leo, 'Leo turns web search off');
    await setting(leo).click();
    await check('It is off, and the key stays saved', async () => { await seen(leo, 'Web search is off.'); await seen(leo, 'Tavily key saved.'); });

    await step(priya, 'Priya asks the next question');
    await write(priya, RAIN);
    await priya.keyboard.press('Enter');
    await check('Defty answers from what it knows', () => seen(priya, 'IP44'));

    await step(priya, 'Under this answer there is no line about the web and no source');
    await check('Only the first answer has the line', async () => { await sleep(500); return await line(priya).count() === 1; });
    await check('Nothing was sent to the search service', () => searches.length === sent);

    await step(priya, 'Her first answer keeps its words and its pages');
    await line(priya).scrollIntoViewIfNeeded();
    await line(priya).hover();
    await check('The pages are still links', () => priya.locator(`[aria-label="Sources"] a[href="${PRICES.url}"]`).waitFor());

    await step(leo, 'Leo can turn it on again with the key that is saved');
    await setting(leo).click();
    await check('It is on again', () => seen(leo, 'Web search is on.'));

    await step(leo, 'And off once more: the switch counts at once');
    await setting(leo).click();
    await check('It stays off', async () => { await seen(leo, 'Web search is off.'); return (await api('admin', 'GET', '/api/web-search')).enabled === false; });
  });

  // Web search is off now: an ordinary answer with a picture from another site.
  const picture = (page) => page.locator('.message-content').getByRole('link', { name: PICTURE.words }).last();
  const press = async (page) => {
    const [opened] = await Promise.all([page.waitForEvent('popup'), page.keyboard.press('Enter')]);
    await opened.waitForLoadState();
    return opened;
  };
  const openThread = async (page) => {
    await page.getByText('1 thread reply').last().click();
    await page.locator('.message-content').getByRole('link', { name: PICTURE.words }).last().waitFor();
  };

  await video('A picture from another site is a link', ['member', { person: 'visitor', name: 'The site with the picture (stand-in)' }], async (priya, site) => {
    await priya.goto(rooms.member);
    await line(priya).waitFor();
    await showPictureSite(site);

    await step(priya, 'Priya, on the left, asks Defty how to hang the lights');
    await write(priya, ROWS);
    await priya.keyboard.press('Enter');
    await check('Defty answers', () => seen(priya, 'Put up two posts'));

    await step(priya, 'The answer has a picture from another site. She sees a link with its description');
    await check('The link leads to the picture and opens in a new tab', async () => await picture(priya).getAttribute('href') === PICTURE.url && await picture(priya).getAttribute('target') === '_blank');
    await check('No picture is in the answer', async () => await priya.locator(`img[src="${PICTURE.url}"]`).count() === 0);

    await step(priya, 'She points at the link. On the right: the other site was not asked for anything');
    await picture(priya).hover();
    await sleep(1_000);
    await showPictureSite(site);
    await check('The other site got no request', () => asksForPicture.length === 0);

    await step(priya, 'She presses it. The picture opens in a new tab, and only now the other site is asked');
    const [opened] = await Promise.all([priya.waitForEvent('popup'), picture(priya).click()]);
    await opened.waitForLoadState();
    await check('The new tab shows the picture', () => opened.url() === PICTURE.url);
    await opened.close();
    await showPictureSite(site);
    await check('The other site got one request', () => asksForPicture.length === 1);

    await step(priya, 'She asks the same in a room, where Defty answers in a thread');
    await api('member', 'POST', `/api/messages/${company.spaces.launch}`, { content: `<@${deftyId}|Defty> ${ROWS}` });
    await priya.goto(`/chat?space=${company.spaces.launch}`);
    await seen(priya, ROWS);
    await until(async () => await priya.getByText('1 thread reply').count() === 2, 'Defty has answered in the thread');
    await check('The room shows the question', () => seen(priya, ROWS));

    await step(priya, 'She opens the thread: the same link is there');
    await openThread(priya);
    await check('The link leads to the picture', async () => await picture(priya).getAttribute('href') === PICTURE.url);
    await check('Still only the one request from before', () => asksForPicture.length === 1);

    await step(priya, 'She presses this one too');
    const [again] = await Promise.all([priya.waitForEvent('popup'), picture(priya).click()]);
    await again.waitForLoadState();
    await again.close();
    await showPictureSite(site);
    await check('Now the other site got a second request', () => asksForPicture.length === 2);
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }, { phone: true, theme: 'dark' }]) {
    const look = [screen.phone && 'phone', screen.theme ?? 'light'].filter(Boolean).join(', ');
    for (const place of ['chat', 'thread']) {
      asksForPicture.length = 0;
      const page = await open('member', screen);
      await page.goto(place === 'chat' ? rooms.member : `/chat?space=${company.spaces.launch}`);
      if (place === 'thread') await openThread(page);
      await picture(page).waitFor();
      await picture(page).scrollIntoViewIfNeeded();
      await photo(page, `A picture from another site is a link, in ${place === 'chat' ? 'the chat' : 'the thread'}${screen.phone && screen.theme ? ', dark' : ''}`);
      // A thread draws its links once more about a second after it opens.
      await sleep(1_500);
      await picture(page).focus();
      if (place === 'chat' && !screen.phone) await photo(page, 'The link to the picture, reached with the keyboard');
      await check(`Nothing was asked from the other site before the press (${place}, ${look})`, () => asksForPicture.length === 0);
      const opened = await press(page);
      await check(`The press opens the picture (${place}, ${look})`, () => opened.url() === PICTURE.url && asksForPicture.length === 1);
      await opened.close();
    }
  }

  // The same answer in two more places: forwarded to another room, and asked for in Knowledge.
  await api('owner', 'POST', '/api/wiki', { title: 'How we hang the lights in rows', type: 'procedure', content: 'Two posts stand at the entrance. The lights hang in rows between them.' });
  const forwarded = (page) => page.locator('.message-content blockquote').getByRole('link', { name: PICTURE.words }).last();
  const inKnowledge = (page) => page.getByRole('link', { name: PICTURE.words });
  const askKnowledge = async (page, delay) => {
    await page.goto('/knowledge?view=pages');
    const box = page.getByRole('textbox', { name: 'Ask what the workspace knows' });
    await box.click();
    await box.pressSequentially(ROWS, { delay });
    await page.keyboard.press('Enter');
  };
  const leadsToPicture = (link) => async () => await link.getAttribute('href') === PICTURE.url && await link.getAttribute('target') === '_blank';
  asksForPicture.length = 0;

  await video('The link stays when the answer is forwarded, and Knowledge shows one too', ['member', { person: 'visitor', name: 'The site with the picture (stand-in)' }], async (priya, site) => {
    await priya.goto(rooms.member);
    await picture(priya).waitFor();
    await showPictureSite(site);

    await step(priya, 'Priya, on the left, forwards the answer with the picture');
    const answer = priya.locator('[data-message-id]').filter({ has: priya.getByRole('link', { name: PICTURE.words }) }).last();
    await answer.hover();
    await answer.getByRole('button', { name: 'More message actions' }).click();
    await priya.getByRole('menuitem', { name: 'Forward' }).click();
    await check('She can choose a room', () => seen(priya, 'Forward to...'));

    await step(priya, 'She chooses the room design');
    await priya.getByRole('dialog').getByRole('button', { name: 'design' }).click();
    await check('The answer is forwarded', () => seen(priya, 'Forwarded to #design'));

    await step(priya, 'In the room, the forwarded answer has the same link');
    await priya.goto(`/chat?space=${company.spaces.design}`);
    await forwarded(priya).waitFor();
    await check('The link leads to the picture and opens in a new tab', () => leadsToPicture(forwarded(priya))());
    await check('It says where the answer comes from', () => seen(priya, /Forwarded from .* by Defty/));

    await step(priya, 'She points at it. On the right: the other site was not asked for anything');
    await forwarded(priya).hover();
    await sleep(1_000);
    await showPictureSite(site);
    await check('No picture is in the room, and the other site got no request', async () => await priya.locator(`img[src="${PICTURE.url}"]`).count() === 0 && asksForPicture.length === 0);

    await step(priya, 'She presses it, and the picture opens in a new tab');
    const [opened] = await Promise.all([priya.waitForEvent('popup'), forwarded(priya).click()]);
    await opened.waitForLoadState();
    await opened.close();
    await showPictureSite(site);
    await check('The other site got one request', () => asksForPicture.length === 1);

    await step(priya, 'She asks the same in Knowledge');
    await askKnowledge(priya, 45);
    await check('The answer comes from the sources', () => seen(priya, 'Answered from sources'));

    await step(priya, 'This answer has the link too');
    await inKnowledge(priya).hover();
    await sleep(1_000);
    await showPictureSite(site);
    await check('The link leads to the picture and opens in a new tab', () => leadsToPicture(inKnowledge(priya))());
    await check('Still only the one request from before', () => asksForPicture.length === 1);
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }, { phone: true, theme: 'dark' }]) {
    const look = [screen.phone && 'phone', screen.theme ?? 'light'].filter(Boolean).join(', ');
    const page = await open('member', screen);
    for (const [place, name, link] of [['forwarded', 'A forwarded answer has the link', forwarded], ['Knowledge', 'An answer in Knowledge has the link', inKnowledge]]) {
      asksForPicture.length = 0;
      if (place === 'forwarded') await page.goto(`/chat?space=${company.spaces.design}`);
      else await askKnowledge(page, 0);
      await link(page).waitFor();
      await link(page).scrollIntoViewIfNeeded();
      await photo(page, `${name}${screen.phone && screen.theme ? ', dark' : ''}`);
      await link(page).focus();
      await check(`Nothing was asked from the other site before the press (${place}, ${look})`, async () => await page.locator(`img[src="${PICTURE.url}"]`).count() === 0 && asksForPicture.length === 0);
      const opened = await press(page);
      await check(`The press opens the picture (${place}, ${look})`, () => opened.url() === PICTURE.url && asksForPicture.length === 1);
      await opened.close();
    }
  }
}
