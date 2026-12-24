export const title = 'Stay signed in when the connection drops';
export const hosted = false;

// Caused on purpose: an access token that has run out and a session that is ended.
export const expected = [
  /^401 (GET|POST|PATCH|PUT) \/api\//,
  /^console: Failed to load resource: the server responded with a status of 401/,
];

const composer = (page) => page.locator('.deft-composer-editor').last();
const stored = (page, key) => page.evaluate((name) => localStorage.getItem(name), key);
const signedIn = (page) => !new URL(page.url()).pathname.startsWith('/login');

export async function run({ open, photo, video, step, check, seen, until, api, company }) {
  const room = `/chat?space=${company.spaces.launch}`;
  const says = async (page, text) => (await composer(page).innerText()).trim() === text;
  const write = async (page, text) => { await composer(page).click(); await page.keyboard.type(text, { delay: 55 }); };

  /** The app leaves a refused answer unread, and the browser counts it as loading until it is read. Read it here. */
  const readRefusals = () => {
    const send = globalThis.fetch;
    globalThis.fetch = async (...request) => {
      // The sign-in page is about to open; what the page being left still asks for would never count as answered.
      if (!localStorage.getItem('deft-refresh-token') && !location.pathname.startsWith('/login')) return new Promise(() => {});
      const answer = await send(...request);
      if (answer.status !== 401) return answer;
      const text = await answer.text();
      // A refused renewal opens the sign-in page: what else is on its way comes in first.
      if (String(request[0]).endsWith('/api/auth/refresh')) await new Promise((resolve) => { setTimeout(resolve, 1_500); });
      return new Response(text, { status: 401, headers: answer.headers });
    };
  };
  const enter = async (page) => {
    await page.context().addInitScript(readRefusals);
    await page.goto(room);
    await seen(page, 'I can take photos from ten.');
  };

  /** The access token runs out, and the answer to the next renewal never reaches the browser. */
  const loseOneAnswer = async (page) => {
    await page.evaluate(() => {
      const send = window.fetch;
      window.fetch = async (...request) => {
        const answer = await send(...request);
        if (window.lostAnswer || !String(request[0]).endsWith('/api/auth/refresh')) return answer;
        window.lostAnswer = { status: answer.status, body: await answer.json() };
        throw new TypeError('Failed to fetch');
      };
      localStorage.setItem('deft-access-token', `${localStorage.getItem('deft-access-token').slice(0, -8)}AAAAAAAA`);
      window.dispatchEvent(new Event('focus'));
    });
    await page.waitForFunction(() => window.lostAnswer, null, { timeout: 40_000 });
    return page.evaluate(() => window.lostAnswer);
  };
  const renewedAgain = (page, lost) => until(async () => await stored(page, 'deft-refresh-token') === lost.body.refreshToken, 'the next try gets the same answer', 40_000);
  /** The server ends this browser's session, as when it is signed out from somewhere else. */
  const endSession = async (page) => {
    await api('owner', 'POST', '/api/auth/logout', { refreshToken: await stored(page, 'deft-refresh-token') });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForURL(/\/login/, { timeout: 40_000 });
    await page.waitForLoadState('networkidle');
  };
  const signIn = async (page, { email, password }, delay = 0) => {
    await page.locator('#login-email').click();
    await page.locator('#login-email').pressSequentially(email, { delay });
    await page.locator('#login-password').pressSequentially(password, { delay });
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL((url) => !url.pathname.startsWith('/login'));
    // The page that opens first loads to its end, so that nothing is cut off by going to the room.
    await page.waitForLoadState('networkidle');
  };

  await video('The answer to a renewal is lost', ['member', 'admin'], async (priya, leo) => {
    for (const page of [priya, leo]) await enter(page);
    const second = await priya.context().newPage();
    await second.goto(room);
    await seen(second, 'I can take photos from ten.');
    let lost;

    await step(priya, 'Priya, on the left, starts a message. She has a second window open too');
    await write(priya, 'The lamps arrive on');
    await check('Her words are in the box', () => says(priya, 'The lamps arrive on'));

    await step(priya, 'Deft renews her sign-in, but the connection drops before the answer arrives');
    await check('The server renewed it and the answer was lost', async () => { lost = await loseOneAnswer(priya); return lost.status === 200; });
    await check('She is not sent to the sign-in page', () => signedIn(priya));

    await step(priya, 'Deft asks again and gets the same answer. Nothing changes on her screen');
    await check('The next try gives the same renewed sign-in', () => renewedAgain(priya, lost));
    await check('Both windows are still in the room', () => signedIn(priya) && signedIn(second));
    await check('Her words are still in the box', () => says(priya, 'The lamps arrive on'));

    await step(priya, 'She finishes the message and sends it');
    await priya.keyboard.type(' Friday.', { delay: 60 });
    await priya.keyboard.press('Enter');
    await check('Leo, on the right, sees it', () => seen(leo, 'The lamps arrive on Friday.'));

    await step(leo, 'Leo answers');
    await write(leo, 'Great, I will be there.');
    await leo.keyboard.press('Enter');
    await check('Priya sees it in both windows', () => Promise.all([priya, second].map((page) => seen(page, 'Great, I will be there.'))));

    await step(priya, 'She writes from her second window, which is not shown here');
    await write(second, 'See you at nine.');
    await second.keyboard.press('Enter');
    await check('It shows on both screens', () => Promise.all([priya, leo].map((page) => seen(page, 'See you at nine.'))));

    await step(priya, 'After a reload she is still signed in');
    await priya.reload();
    await check('The room opens again', () => seen(priya, 'See you at nine.'));
    await check('No window was signed out', () => signedIn(priya) && signedIn(second));
  });

  const light = await open('member');
  await enter(light);
  await write(light, 'Can someone bring a ladder');
  const lost = await loseOneAnswer(light);
  await check('A lost answer: the next try gives the same renewed sign-in', () => renewedAgain(light, lost));
  await check('She is still in the room with her words in the box', async () => signedIn(light) && await says(light, 'Can someone bring a ladder'));
  await check('A notice about something that did not load goes away at the next look', () => until(async () => {
    await light.evaluate(() => window.dispatchEvent(new Event('focus')));
    return !await light.getByText('Could not load').filter({ visible: true }).count();
  }, 'no notice is left', 40_000));
  await photo(light, 'Still signed in after a lost answer, the message still in the box');

  const dark = await open('member2', { theme: 'dark' });
  await enter(dark);
  await write(dark, 'The screen needs two people');
  await endSession(dark);
  await signIn(dark, company.people.member2);
  await dark.goto(room);
  await seen(dark, 'I can take photos from ten.');
  await check('His session ended; signed in again, his words are back in the box', () => until(() => says(dark, 'The screen needs two people'), 'his words are back'));
  await photo(dark, 'Signed in again after the session ended, the message is back');

  const phone = await open('guest', { phone: true });
  await enter(phone);
  await write(phone, 'My camera is being repaired');
  await endSession(phone);
  await signIn(phone, company.people.admin);
  await phone.goto(room);
  await seen(phone, 'I can take photos from ten.');
  await check('Somebody else signs in on that phone: the box is empty', async () => !(await composer(phone).innerText()).includes('camera'));
  await check('Nothing of the message is left in the browser', () => phone.evaluate(() => ![...Object.values(sessionStorage), ...Object.values(localStorage)].some((value) => value.includes('camera'))));
  await photo(phone, 'Somebody else signs in on the same phone, the box is empty');
}
