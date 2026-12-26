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
  /** Signs out as a person does, from the menu under their name. */
  const signOut = async (page) => {
    await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'More options' }).filter({ visible: true }).click();
    await page.getByText('Log out').filter({ visible: true }).click();
    await page.waitForURL(/\/login/, { timeout: 40_000 });
    await page.waitForLoadState('networkidle');
  };
  const nothingLeft = (page, word) => page.evaluate((text) => ![...Object.values(sessionStorage), ...Object.values(localStorage)].some((value) => value.includes(text)), word);
  const signIn = async (page, { email, password }, delay = 0) => {
    await page.locator('#login-email').click();
    await page.locator('#login-email').pressSequentially(email, { delay });
    await page.locator('#login-password').pressSequentially(password, { delay });
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL((url) => !url.pathname.startsWith('/login'));
    // The page that opens first loads to its end, so that nothing is cut off by going to the room.
    await page.waitForLoadState('networkidle');
  };

  await video('Two windows stay signed in when an answer is lost', ['member', { windowOf: 0, name: 'Priya, second window' }], async (one, two) => {
    const [first, second] = ['The lamps arrive on', 'Who has the ladder'];
    for (const page of [one, two]) await enter(page);
    const drafts = async (left, right) => await says(one, left) && await says(two, right);
    let lost;

    await step(one, 'Priya has two windows open. On the left she starts a message');
    await write(one, first);
    await check('Her words are in the box on the left', () => says(one, first));

    await step(two, 'On the right she starts another one');
    await write(two, second);
    await check('Each window has its own words', () => drafts(first, second));

    await step(one, 'Deft renews her sign-in, but the connection drops before the answer arrives');
    await check('The server renewed it and the answer was lost', async () => { lost = await loseOneAnswer(one); return lost.status === 200; });
    await check('Neither window is sent to the sign-in page', () => signedIn(one) && signedIn(two));

    await step(one, 'Deft asks again and gets the same answer. Both windows stay as they are');
    await check('The next try gives the same renewed sign-in', () => renewedAgain(one, lost));
    await check('Both windows are signed in with the renewed sign-in', async () => signedIn(one) && signedIn(two) && await stored(two, 'deft-refresh-token') === lost.body.refreshToken);
    await check('Both half-written messages are still there', () => drafts(first, second));

    await step(one, 'She finishes the message on the left and sends it');
    await composer(one).click();
    await one.keyboard.press('End');
    await one.keyboard.type(' Friday.', { delay: 60 });
    await one.keyboard.press('Enter');
    await check('It shows in both windows', () => Promise.all([one, two].map((page) => seen(page, `${first} Friday.`))));
    await check('The words on the right are still in the box', () => says(two, second));

    await step(two, 'Then the one on the right');
    await composer(two).click();
    await two.keyboard.press('End');
    await two.keyboard.type('?', { delay: 60 });
    await two.keyboard.press('Enter');
    await check('It shows in both windows too', () => Promise.all([one, two].map((page) => seen(page, `${second}?`))));

    await step(one, 'After a reload she is still signed in');
    await one.reload();
    await check('The room opens again', () => seen(one, `${second}?`));
    await check('No window was signed out', () => signedIn(one) && signedIn(two));
  });
  await check('The two messages arrived once each', async () => {
    const answer = JSON.stringify(await api('admin', 'GET', `/api/messages/${company.spaces.launch}`));
    return ['The lamps arrive on Friday.', 'Who has the ladder?'].every((text) => answer.split(`<p>${text}</p>`).length === 2);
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
  await phone.goto(room);
  await seen(phone, 'I can take photos from ten.');
  await write(phone, 'My camera is being repaired');
  await check('The words are kept on this phone', () => until(() => phone.evaluate(() => Object.values(sessionStorage).some((value) => value.includes('camera'))), 'the draft is kept'));
  await signOut(phone);
  await check('Right after the sign-out nothing of the message is left', () => nothingLeft(phone, 'camera'));
  await signIn(phone, company.people.admin);
  await phone.goto(room);
  await seen(phone, 'I can take photos from ten.');
  await check('The next person is signed in', async () => JSON.parse(atob((await stored(phone, 'deft-access-token')).split('.')[1].replaceAll('-', '+').replaceAll('_', '/'))).id === company.people.admin.id);
  await check('The box is empty', async () => !(await composer(phone).innerText()).trim());
  await check('Nothing of the message is left in the browser', () => nothingLeft(phone, 'camera'));
  await photo(phone, 'After a sign-out, the next person on the same phone has an empty box');
}
