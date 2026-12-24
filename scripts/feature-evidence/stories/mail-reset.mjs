import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { request as https } from 'node:https';
import path from 'node:path';
import { API, HOSTING, WEB, option, twoStepCode } from '../lib.mjs';

export const title = 'Reset a password by email';
export const hosted = true;
// A link that was used is refused once on purpose.
// So is everything a read-only workspace is asked to change.
export const expected = [/^400 POST \/api\/auth\/reset-password$/, /status of 400 .*\/api\/auth\/reset-password$/, // Outside Chromium the read-only API is asked beside the browser, so the request keeps its address.
  /^503 POST (http:\/\/localhost:4012)?\/api\/auth\/(forgot|reset)-password$/, /status of 503 .*\/api\/auth\/(forgot|reset)-password$/];

// Every email that is not an invitation, oldest first. The fake hosting service lists invitations only, so the workspace's
// requests to it pass through here on their way.
const PASSING = 4015;
export const standIns = { [HOSTING]: `http://localhost:${PASSING}` };
const emails = [];
createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  if (request.url === '/v1/cells/mail') emails.push(JSON.parse(body.toString('utf8')));
  const { host: _host, connection: _connection, ...headers } = request.headers;
  // The certificate was made for this run on this machine.
  https(`${HOSTING}${request.url}`, { method: request.method, headers, rejectUnauthorized: false }, (answer) => {
    response.writeHead(answer.statusCode, { 'content-type': 'application/json' });
    answer.pipe(response);
  }).on('error', () => response.destroy()).end(body);
}).listen(PASSING, 'localhost').unref();

const hex = (token) => token.split('.').map((part) => Buffer.from(part, 'base64url').toString('hex')).join('.');
const NEW = 'made-up-people-only-3';

const READ_ONLY = 'This workspace is paused. It is read-only for now, so passwords cannot be changed. Try again later or ask an owner.';
const NO_ANSWER = 'Could not reach the server. Try again in a moment.';
const ADVICE = 'Your new password may already be saved. Try to sign in with it first.';
const STAY = /stay connected after a reset\. If somebody else may have known the old password, sign in and disconnect them in Settings, Personal AI connections\./;

/** The same API beside the running one, started read-only as an operator does. It writes nothing. Requests of `page` to change a password go there. */
const PAUSED_API = 'http://localhost:4012';
async function startReadOnly(until) {
  const server = process.env.FEATURE_EVIDENCE_POSTGRES ?? 'postgres://postgres:postgres@localhost:5432';
  const secret = () => randomBytes(32).toString('hex');
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: path.join(option('app'), 'apps/api'), stdio: 'ignore',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TZ: process.env.TZ, NODE_ENV: 'production', API_PORT: '4012', DATABASE_URL: `${server}/feature_evidence_test`, DEFT_TELEMETRY: 'off',
      NEXT_PUBLIC_APP_URL: WEB, NEXT_PUBLIC_API_URL: API, NEXT_PUBLIC_WS_URL: API, JWT_SECRET: secret(), JWT_REFRESH_SECRET: secret(), ENCRYPTION_KEY: secret(), DEFT_PAUSED_START: 'true' },
  });
  await until(() => fetch(`${PAUSED_API}/health`).then((answer) => answer.ok, () => false), 'the read-only API answers', 60_000);
  return child;
}

/** The server gets the new password and saves it, but its answer never reaches `page`. */
const RESET = /\/api\/auth\/reset-password$/;
const FIREFOX = process.env.DEFT_EVIDENCE_BROWSER === 'firefox';
const holdAnswer = (page) => (FIREFOX
  // An installed Firefox does not hand over what a request holds, so there the page itself drops the answer it got.
  ? page.addInitScript(() => {
    const real = window.fetch;
    window.dropAnswer = true;
    window.fetch = async (input, init) => {
      if (!window.dropAnswer || !/\/api\/auth\/reset-password$/.test(String(input?.url ?? input))) return real(input, init);
      await real(input, { ...init, signal: undefined });
      return new Promise((_, reject) => { if (init?.signal?.aborted) reject(init.signal.reason); init?.signal?.addEventListener('abort', () => reject(init.signal.reason)); });
    };
  })
  : page.route(RESET, async (route) => { await route.fetch(); }));
const letAnswer = (page) => (FIREFOX ? page.evaluate(() => { window.dropAnswer = false; }) : page.unroute(RESET));

export async function run(story) {
  const paused = await startReadOnly(story.until);
  try { await journeys(story); } finally { paused.kill('SIGTERM'); }
}

async function journeys({ open, visitor, api, photo, video, step, check, seen, mailApp, until, company, web, divert }) {
  const readOnly = (page) => divert(page, /\/api\/auth\/(forgot|reset)-password$/, (url) => url.replace(API, PAUSED_API));
  const { member: priya, member2: tomas, admin: leo, guest: hana } = company.people;
  const mailsTo = async (person, kind) => emails.filter((one) => one.to === person.email && one.kind === kind);
  const newest = (person, kind, count = 1) => until(async () => { const list = await mailsTo(person, kind); return list.length >= count && list.at(-1); }, 'the email is asked for');
  const link = (page, one) => `${web}/${page}#mail=${hex(one.token)}`;
  const confirmMail = (one) => ({ subject: 'Confirm your email address', link: link('confirm-email', one), button: 'Confirm my address' });
  const resetMail = (one) => ({ subject: 'Set a new password', link: link('reset-password', one), button: 'Set a new password' });
  // A phone that was on a page of Deft leaves it first, so that the link opens a page of its own.
  const showMail = async (page, one, words) => { await page.goto('about:blank'); await mailApp(page, one, words); };
  const signIn = async (page, person, password) => {
    await page.getByLabel('Email').pressSequentially(person.email, { delay: 30 });
    await page.getByLabel('Password', { exact: true }).pressSequentially(password, { delay: 30 });
    await page.getByRole('button', { name: 'Sign in' }).click();
  };
  const askForLink = async (page, person) => {
    await page.getByLabel('Email').pressSequentially(person.email, { delay: 40 });
    await page.getByRole('button', { name: 'Email me a link' }).click();
  };
  const setPassword = async (page, password) => {
    await page.getByLabel('New password').pressSequentially(password, { delay: 30 });
    await page.getByLabel('Confirm password').pressSequentially(password, { delay: 30 });
  };
  const ANSWER = 'If this address is confirmed in this workspace, an email is on its way.';

  await video('From confirming an address to signing in with a new password', [{ person: 'member', name: 'Priya at her computer' }, { person: 'visitor', phone: true, name: 'The phone of Priya' }], async (desk, phone) => {
    await desk.goto('/settings/profile');
    await seen(desk, 'Confirm your email');
    await mailApp(phone);

    await step(desk, 'Priya opens her profile and presses Confirm your email');
    await desk.getByRole('button', { name: 'Confirm your email' }).click();
    await check('The page says that the email was sent', () => seen(desk, 'Email sent. Open the link in it within 24 hours.'));

    await step(phone, 'The email arrives on her phone');
    let one = await newest(priya, 'confirm');
    await showMail(phone, one, confirmMail(one));
    await check('The email is for Priya', () => seen(phone, `To: ${priya.email}`));

    await step(phone, 'She opens the link in it');
    await phone.getByRole('link', { name: 'Confirm my address' }).tap();
    await check('Opening the link confirms nothing yet', async () => { await seen(phone, 'Press the button to confirm'); return (await api('member', 'GET', '/api/auth/me')).mail.confirmed === false; });

    await step(phone, 'She presses the one button on the page');
    await phone.getByRole('button', { name: 'Confirm my email' }).tap();
    await check('The phone says that the address is confirmed', () => seen(phone, 'Your email address is confirmed.'));

    await step(desk, 'Back at the computer, her profile says Confirmed');
    await desk.reload();
    await check('Profile shows Confirmed', () => desk.getByText('Confirmed', { exact: true }).waitFor());

    await step(desk, 'Priya signs out');
    await desk.getByRole('button', { name: 'More options' }).filter({ visible: true }).first().click();
    await desk.getByRole('menuitem', { name: 'Log out' }).click();
    await check('The sign-in page opens', () => seen(desk, 'Sign in to your workspace'));

    await step(desk, 'She has forgotten her password, so she presses Forgot password');
    await desk.getByRole('link', { name: /Forgot/ }).click();
    await check('The page offers an email', () => desk.getByRole('button', { name: 'Email me a link' }).waitFor());

    await step(desk, 'She enters her address and asks for a link');
    await askForLink(desk, priya);
    await check('The page says that an email is on its way if the address is confirmed', () => seen(desk, ANSWER));

    await step(phone, 'The second email arrives on her phone');
    one = await newest(priya, 'password_reset');
    await showMail(phone, one, resetMail(one));
    await check('The email is for Priya', () => seen(phone, `To: ${priya.email}`));

    await step(phone, 'She opens the link in it');
    await phone.getByRole('link', { name: 'Set a new password' }).tap();
    await check('The page asks for a new password', () => phone.getByLabel('New password').waitFor());

    await step(phone, 'She types a new password twice and saves it');
    await setPassword(phone, NEW);
    await phone.getByRole('button', { name: 'Reset password' }).tap();
    await check('The password is saved', () => seen(phone, 'Password has been reset successfully.'));
    await check('The page says that connected programs stay connected, and where to disconnect them', () => seen(phone, STAY));

    await step(desk, 'At the computer she signs in with the new password');
    await desk.getByRole('link', { name: 'Back to sign in' }).click();
    await signIn(desk, priya, NEW);
    await check('Priya is signed in', async () => { await desk.waitForURL('**/dashboard'); await seen(desk, 'Priya'); });

    await step(phone, 'The same link is opened again. It works only once');
    await showMail(phone, one, resetMail(one));
    await phone.getByRole('link', { name: 'Set a new password' }).tap();
    await setPassword(phone, 'made-up-people-only-4');
    await phone.getByRole('button', { name: 'Reset password' }).tap();
    await check('The used link is refused', () => phone.getByRole('alert').filter({ visible: true }).first().waitFor());
  });
  priya.password = NEW;

  // Leo confirms his address before the second video, as Priya did in the first.
  await api('admin', 'POST', '/api/auth/email/confirm-request');
  await api('admin', 'POST', '/api/auth/email/confirm', { token: (await newest(leo, 'confirm')).token });

  await video('An admin with two-step verification is still asked for the code', [{ person: 'visitor', name: 'Leo, an admin' }, { person: 'visitor', phone: true, name: 'The phone of Leo' }], async (desk, phone) => {
    await desk.goto('/login');
    await seen(desk, 'Sign in to your workspace');
    await mailApp(phone);

    await step(desk, 'Leo is an admin with a confirmed address. He presses Forgot password');
    await desk.getByRole('link', { name: /Forgot/ }).click();
    await check('The page offers an email', () => desk.getByRole('button', { name: 'Email me a link' }).waitFor());

    await step(desk, 'He asks for a link');
    await askForLink(desk, leo);
    await check('Leo reads the same answer as everybody', () => seen(desk, ANSWER));

    await step(phone, 'The email arrives on his phone');
    const one = await newest(leo, 'password_reset');
    await showMail(phone, one, resetMail(one));
    await check('The email is for Leo', () => seen(phone, `To: ${leo.email}`));

    await step(phone, 'He opens the link in it');
    await phone.getByRole('link', { name: 'Set a new password' }).tap();
    await check('The page asks for a new password', () => phone.getByLabel('New password').waitFor());

    await step(phone, 'He sets a new password');
    await setPassword(phone, NEW);
    await phone.getByRole('button', { name: 'Reset password' }).tap();
    await check('The password is saved', () => seen(phone, 'Password has been reset successfully.'));

    await step(desk, 'He signs in with it. Deft also asks for the code of his authenticator app');
    await desk.getByRole('link', { name: 'Back to sign in' }).click();
    await signIn(desk, leo, NEW);
    await check('The password alone is not enough', () => desk.getByLabel('Code from your authenticator app').waitFor());

    await step(desk, 'He enters the code and is signed in');
    await desk.getByLabel('Code from your authenticator app').pressSequentially(twoStepCode(leo.secret), { delay: 90 });
    await desk.getByRole('button', { name: 'Continue' }).click();
    await check('Leo is signed in', async () => { await desk.waitForURL('**/dashboard'); await seen(desk, 'Leo'); });
  });
  leo.password = NEW;

  // Who gets no email, and what the API refuses.
  const ask = (email) => api('guest', 'POST', '/api/auth/forgot-password', { email });
  const refused = (status, code) => (error) => error.status === status && error.code === code;
  await check('An address that is not confirmed, one of another workspace and an unknown one get the same answer, and no email', async () => {
    const before = emails.length;
    const answers = [];
    for (const email of [priya.email, hana.email, company.people.outsider.email, 'nobody@fernhill.example']) answers.push(JSON.stringify(await ask(email)));
    await newest(priya, 'password_reset', 2);
    await new Promise((done) => { setTimeout(done, 1_000); });
    return new Set(answers).size === 1 && emails.length === before + 1;
  });
  const [spent] = await mailsTo(priya, 'password_reset');
  await check('The API refuses the used link', () => api('guest', 'POST', '/api/auth/reset-password', { token: spent.token, password: NEW }).then(() => false, refused(400, 'INVALID_TOKEN')));
  await check('A link to confirm an address cannot set a password', async () => {
    await api('member2', 'POST', '/api/auth/email/confirm-request');
    const { token } = await newest(tomas, 'confirm');
    return api('guest', 'POST', '/api/auth/reset-password', { token, password: NEW }).then(() => false, refused(400, 'INVALID_TOKEN'));
  });

  const again = await newest(priya, 'password_reset', 2);
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const profile = await open('member2', screen);
    await profile.goto('/settings/profile');
    await seen(profile, 'Confirm your email');
    await photo(profile, 'Profile, the address is not confirmed');
    const done = await open('member', screen);
    await done.goto('/settings/profile');
    await done.getByText('Confirmed', { exact: true }).waitFor();
    await photo(done, 'Profile, the address is confirmed');
    const forgot = await visitor(screen);
    await forgot.goto('/forgot-password');
    await seen(forgot, 'Reset your password');
    await photo(forgot, 'Forgot password');
    const reset = await visitor(screen);
    await reset.goto(link('reset-password', again));
    await reset.getByLabel('New password').waitFor();
    await photo(reset, 'Set a new password');
  }

  // While the workspace is read-only.
  await video('Forgot password while the workspace is read-only', [{ person: 'visitor', name: 'Priya at her computer' }], async (desk) => {
    await readOnly(desk);
    await desk.goto('/login');
    await seen(desk, 'Sign in to your workspace');

    await step(desk, 'The workspace is read-only for now. Priya presses Forgot password');
    await desk.getByRole('link', { name: /Forgot/ }).click();
    await check('The page offers an email', () => desk.getByRole('button', { name: 'Email me a link' }).waitFor());

    await step(desk, 'She enters her address and asks for a link');
    await askForLink(desk, priya);
    await check('The page says that the workspace is read-only, and what to do', () => seen(desk, READ_ONLY));

    await step(desk, 'It names no reason, and the button can be pressed again later');
    await desk.locator('main').getByRole('alert').hover();
    await check('Nothing more is said to somebody who is not signed in', async () => !/payment|invoice|restore|DEFT_/i.test(await desk.locator('main').innerText()) && await desk.getByRole('button', { name: 'Email me a link' }).isEnabled());

    await step(desk, 'She also has the link of an earlier email and opens it');
    await desk.goto(link('reset-password', again));
    await check('The page asks for a new password', () => desk.getByLabel('New password').waitFor());

    await step(desk, 'She types a new password twice and presses Reset password');
    await setPassword(desk, 'made-up-people-only-5');
    await desk.getByRole('button', { name: 'Reset password' }).click();
    await check('This page says the same', () => seen(desk, READ_ONLY));

    await step(desk, 'Nothing was changed: she signs in with the password she has');
    await desk.goto('/login');
    await signIn(desk, priya, NEW);
    await check('Priya is signed in', () => desk.waitForURL('**/dashboard'));
  });

  // The answer to a new password does not come in time.
  const LATER = 'made-up-people-only-6';
  await video('A new password when the server does not answer in time', [{ person: 'visitor', name: 'Hana at her computer' }], async (desk) => {
    await holdAnswer(desk);
    await desk.goto((await api('owner', 'POST', `/api/members/${hana.id}/recovery-url`, {})).recovery_url);
    await desk.getByLabel('New password').waitFor();

    await step(desk, 'Hana opened the recovery link she was given and types a new password twice');
    await setPassword(desk, LATER);
    await check('Nothing is said yet', async () => await desk.locator('main').getByRole('alert').count() === 0 && await desk.getByText(ADVICE).count() === 0);

    await step(desk, 'She presses Reset password. The server saves it, but its answer does not come');
    await desk.getByRole('button', { name: 'Reset password' }).click();
    await check('The page waits', () => desk.getByRole('button', { name: 'Resetting...' }).waitFor());
    await check('After eight seconds it says that the server could not be reached', () => desk.getByText(NO_ANSWER).waitFor({ timeout: 12_000 }));

    await step(desk, 'It also says that the password may already be saved, and what to try first');
    await desk.getByText(ADVICE).hover();
    await check('The advice has a link to the sign-in page, and the form is still there', async () => {
      await desk.getByRole('link', { name: 'Go to sign in' }).waitFor();
      return desk.getByRole('button', { name: 'Reset password' }).isEnabled();
    });

    await step(desk, 'She presses Reset password again. The link was used, so this is refused');
    await letAnswer(desk);
    await desk.getByRole('button', { name: 'Reset password' }).click();
    await check('The refusal shows, and the advice stays beside it', async () => {
      await desk.locator('main').getByRole('alert').filter({ hasNotText: NO_ANSWER }).waitFor();
      return desk.getByText(ADVICE).isVisible();
    });

    await step(desk, 'She follows the advice and goes to the sign-in page');
    await desk.getByRole('link', { name: 'Go to sign in' }).click();
    await check('The sign-in page opens', () => seen(desk, 'Sign in to your workspace'));

    await step(desk, 'She signs in with the new password');
    await signIn(desk, hana, LATER);
    await check('Hana is signed in', async () => { await desk.waitForURL('**/dashboard'); await seen(desk, 'Hana'); });
  });
  hana.password = LATER;

  let n = 0;
  for (const screen of [{}, { theme: 'dark' }, { phone: true }, { phone: true, theme: 'dark' }]) {
    const late = await visitor(screen);
    await holdAnswer(late);
    await late.goto((await api('owner', 'POST', `/api/members/${hana.id}/recovery-url`, {})).recovery_url);
    await late.getByLabel('New password').waitFor();
    await setPassword(late, `made-up-people-only-2${n}`);
    await late.getByRole('button', { name: 'Reset password' }).click();
    await late.getByText(NO_ANSWER).waitFor({ timeout: 12_000 });
    await seen(late, ADVICE);
    await photo(late, 'Set new password: no answer in time, and the advice');
    await letAnswer(late);
    await late.getByRole('button', { name: 'Reset password' }).click();
    await late.locator('main').getByRole('alert').filter({ hasNotText: NO_ANSWER }).waitFor();
    await check('The advice stays beside a refusal', () => seen(late, ADVICE));
    await photo(late, 'Set new password: a later refusal, and the advice');
    const forgot = await visitor(screen);
    await readOnly(forgot);
    await forgot.goto('/forgot-password');
    await askForLink(forgot, priya);
    await seen(forgot, READ_ONLY);
    await photo(forgot, 'Forgot password in a read-only workspace');
    // A recovery link from an admin, for the page after a new password.
    const { recovery_url } = await api('owner', 'POST', `/api/members/${hana.id}/recovery-url`, {});
    const done = await visitor(screen);
    await readOnly(done);
    await done.goto(recovery_url);
    await done.getByLabel('New password').waitFor();
    await setPassword(done, `made-up-people-only-1${n += 1}`);
    await done.getByRole('button', { name: 'Reset password' }).click();
    await seen(done, READ_ONLY);
    await photo(done, 'Set new password in a read-only workspace');
    await done.unroute(/\/api\/auth\/(forgot|reset)-password$/);
    await done.getByRole('button', { name: 'Reset password' }).click();
    await check('With a recovery link from an admin too, the page says that connected programs stay connected', () => seen(done, STAY));
    await photo(done, 'After a new password: connected programs stay connected');
  }
}
