import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { launch, openPage, pageScript } from './real-page';

// A sign-in that is right, in a browser that does not let the page store it: the reason is said in Deft's own words.
let browser: any;
let script = '';
before(async () => {
  script = await pageScript("import LoginPage from '@/app/login/page';", '<LoginPage />');
  browser = await launch();
});
after(async () => { await browser?.close(); });

const token = `h.${Buffer.from(JSON.stringify({ id: 'ada', org_id: 'org', sid: 's' })).toString('base64url')}.s`;
const SESSION = { body: { accessToken: token, refreshToken: token, user: { id: 'ada' } } };

for (const [how, twoStep] of [['a password', false], ['a code', true]] as const) {
  test(`a sign-in with ${how} that cannot be stored says what to do, and signs nobody in`, async () => {
    const { tab } = await openPage(browser, script, '/login', ({ path }) => {
      if (path === '/api/auth/login') return twoStep ? { body: { two_step: { status: 'code_required', token: 'challenge' } } } : SESSION;
      if (path === '/api/auth/two-step/verify') return SESSION;
      return path === '/api/auth/has-workspace' ? { body: { hasWorkspace: true, open_signup: false } } : null;
    }, {}, { refused: true });
    await tab.getByLabel('Email address').fill('ada@example.test');
    await tab.getByLabel('Password', { exact: true }).fill('right');
    await tab.getByRole('button', { name: 'Sign in', exact: true }).click();
    if (twoStep) {
      await tab.getByLabel('Code from your authenticator app').fill('123456');
      await tab.getByRole('button', { name: 'Continue' }).click();
    }
    const said = tab.getByRole('alert').filter({ hasText: /./ });
    await said.first().waitFor();
    assert.deepEqual(await said.allInnerTexts(), ['Your browser does not let Deft store your sign-in. Allow cookies and site data for this address, then sign in again.']);
    assert.deepEqual(await tab.evaluate(() => (window as any).__went ?? []), []);
    assert.equal(await tab.getByRole('button', { name: twoStep ? 'Continue' : 'Sign in', exact: true }).count(), 1);
    await tab.close();
  });
}
