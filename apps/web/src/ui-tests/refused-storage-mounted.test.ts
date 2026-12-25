import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { launch, openPage, pageScript, type Reply, type Sent } from './real-page';

// The pages on the way to signing in, in a browser that refuses storage: each goes on as usual, without an error.
let browser: any;
let script = '';
before(async () => {
  script = await pageScript(`import OAuthAuthorizePage from '@/app/oauth/authorize/page';
import { InviteAccept } from '@/app/invite/invite-accept';
import SignupPage from '@/app/signup/page';
import TwoStepSetupPage from '@/app/two-step-setup/page';
const PAGES = {
  '/oauth/authorize': <OAuthAuthorizePage />, '/invite': <InviteAccept token="invite-token" />,
  '/signup': <SignupPage />, '/two-step-setup': <TwoStepSetupPage />,
};`, '{PAGES[window.location.pathname]}');
  browser = await launch();
});
after(async () => { await browser?.close(); });

async function open(at: string, answer: (sent: Sent) => Reply = () => null) {
  const page = await openPage(browser, 'window.__errors = []; addEventListener("error", (event) => window.__errors.push(event.message));' + script, at, answer, {}, { refused: true });
  const went = async (address: string) => {
    await page.tab.waitForFunction((to: string) => (window as any).__went?.at(-1) === to, address);
    await page.tab.waitForTimeout(100);
    assert.equal(await page.tab.getByRole('alert').count(), 0);
  };
  const errors = () => page.tab.evaluate(() => (window as any).__errors);
  return { ...page, went, errors };
}
const setupDue: Reply = { body: { two_step: { status: 'enrolment_required', token: 'enrol', expires_at: '2027-01-01T00:00:00.000Z' } } };

test('connecting an outside app asks to sign in', async () => {
  const { went, errors } = await open('/oauth/authorize?client_id=local');
  await went('/login?from=oauth');
  assert.deepEqual(await errors(), []);
});

test('an accepted invitation goes on to two-step set-up', async () => {
  const { tab, went, errors } = await open('/invite', ({ path }) => {
    if (path === '/api/invites/preview') return { body: { org_name: 'Fair', email: 'new@example.test', inviter_name: 'Ada', role: 'admin', already_accepted: false } };
    return path === '/api/invites/accept' ? setupDue : null;
  });
  await tab.getByLabel('Choose a password').fill('a long password');
  await tab.locator('form button[type=submit]').click();
  await went('/two-step-setup');
  assert.deepEqual(await errors(), []);
});

test('a new workspace goes on to two-step set-up', async () => {
  const { tab, went, errors } = await open('/signup', ({ path }) => (path === '/api/auth/has-workspace' ? { body: { hasWorkspace: false } } : path === '/api/auth/signup' ? setupDue : null));
  await tab.getByLabel('Your name').fill('Ada');
  await tab.getByLabel('Email address').fill('ada@example.test');
  await tab.getByLabel('Password', { exact: true }).fill('a long password');
  await tab.getByLabel('Workspace name').fill('Fair');
  await tab.locator('form button[type=submit]').click();
  await went('/two-step-setup');
  assert.deepEqual(await errors(), []);
});

test('two-step set-up says how to get there', async () => {
  const { tab, errors } = await open('/two-step-setup');
  await tab.getByText('This page opens after you sign in.').waitFor();
  assert.deepEqual(await errors(), []);
});
