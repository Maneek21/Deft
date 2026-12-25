import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { launch, openPage, pageScript } from './real-page';

// Settings → Profile → Security: turning two-step verification on, and changing the authenticator app.
let browser: any;
let script = '';
before(async () => {
  script = await pageScript("import ProfilePage from '@/app/(app)/settings/profile/page';", '<ProfilePage />');
  browser = await launch();
});
after(async () => { await browser?.close(); });

async function security({ enabled = false, required = false, statusFailsAfter = false } = {}) {
  const state = { enabled, since: enabled ? '2026-05-04T10:00:00.000Z' : null as string | null };
  const page = await openPage(browser, script, '/settings/profile', ({ method, path }) => {
    if (path === '/api/auth/two-step' && method === 'GET') {
      if (statusFailsAfter && state.enabled) return { status: 500, body: { error: 'Try again later', code: 'INTERNAL' } };
      return { body: { enabled: state.enabled, confirmed_at: state.since, recovery_codes_remaining: 10, required, can_disable: !required } };
    }
    if (path === '/api/auth/two-step/enrol/start') return { body: { secret: 'JBSWY3DPEHPK3PXP', otpauth_url: 'otpauth://totp/Deft:ada' } };
    if (path === '/api/auth/two-step/enrol/confirm') {
      Object.assign(state, { enabled: true, since: '2026-12-01T10:00:00.000Z' });
      return { body: { recovery_codes: ['AAAA-BBBB-CCCC-DDDD'] } };
    }
    return null;
  });
  const { tab } = page;
  await tab.getByRole('tab', { name: 'Security' }).or(tab.getByRole('button', { name: 'Security' })).first().click();
  const button = (name: string) => tab.getByRole('button', { name, exact: true });
  const onButton = (name: string) => button(name).evaluate((el: Element) => el === document.activeElement);
  return { ...page, button, onButton };
}

test('after the last step the page stays on Security and says that it is on', async () => {
  const { tab, button, onButton, loads, sent } = await security();
  await button('Set up two-step verification').click();
  await tab.keyboard.type('a password');
  await button('Set up two-step verification').click();
  await tab.getByLabel('Code from the app').fill('123456');
  await button('Turn on two-step verification').click();
  await tab.getByText('I have saved these').click();
  const lists = () => sent.filter((one) => one.path.includes('sign-ins')).length;
  const before = lists();
  await button('Done').click();
  await tab.getByRole('status').filter({ hasText: 'Two-step verification is on.' }).waitFor();
  await tab.getByText(/^On since/).waitFor();
  assert.equal(loads(), 1, 'without loading the page again');
  assert.equal(await tab.getByRole('heading', { name: 'Two-step verification' }).isVisible(), true);
  assert.equal(await onButton('Replace authenticator'), true);
  assert.ok(lists() > before, 'the list of sign-ins is read again');
});

test('when what is on cannot be read again, it never says "Off"', async () => {
  const { tab, button } = await security({ statusFailsAfter: true });
  await button('Set up two-step verification').click();
  await tab.keyboard.type('a password');
  await tab.keyboard.press('Tab');
  await tab.keyboard.press('Enter');
  await tab.getByLabel('Code from the app').fill('123456');
  await button('Turn on two-step verification').click();
  await tab.getByText('I have saved these').click();
  await button('Done').click();
  await tab.getByRole('alert').filter({ hasText: 'Try again later' }).waitFor();
  assert.equal(await tab.getByText('Two-step verification is on.').count(), 1);
  assert.equal(await tab.getByText(/^Off\./).count(), 0);
});

for (const [how, leave] of [['Cancel', (tab: any) => tab.getByRole('button', { name: 'Cancel', exact: true }).click()], ['Escape', (tab: any) => tab.keyboard.press('Escape')]] as const) {
  test(`changing the authenticator app can be left with ${how} on both pages, and nothing is confirmed`, async () => {
    const { tab, button, onButton, sent } = await security({ enabled: true, required: true });
    await button('Replace authenticator').click();
    await leave(tab);
    await tab.getByText(/^On since/).waitFor();
    assert.equal(await onButton('Replace authenticator'), true);
    await button('Replace authenticator').click();
    await tab.keyboard.type('123456');
    await button('Replace authenticator').click();
    await tab.getByLabel('Code from the app').waitFor();
    await leave(tab);
    await tab.getByText(/^On since/).waitFor();
    assert.equal(sent.some((one) => one.path.endsWith('/enrol/confirm')), false);
  });
}

test('Escape leaves the change of the app from anywhere on the page, but not while something above it is closed', async () => {
  const { tab, button } = await security({ enabled: true, required: true });
  const code = tab.getByLabel('Current code or a recovery code');
  await button('Replace authenticator').click();
  await code.waitFor();
  await tab.evaluate(() => {
    (document.activeElement as HTMLElement).blur();
    // First a menu that takes the key, then a drawer that only closes itself.
    document.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
  });
  await tab.keyboard.press('Escape');
  await tab.waitForTimeout(100);
  assert.equal(await code.count(), 1, 'a menu took the key');
  await tab.evaluate(() => {
    const drawer = Object.assign(document.createElement('aside'), { textContent: 'Navigation' });
    drawer.setAttribute('aria-modal', 'true');
    document.body.append(drawer);
    document.addEventListener('keydown', () => drawer.remove(), { once: true });
  });
  await tab.keyboard.press('Escape');
  await tab.waitForTimeout(100);
  assert.equal(await tab.getByText('Navigation').count(), 0);
  assert.equal(await code.count(), 1, 'the drawer closed');
  await tab.keyboard.press('Escape');
  await tab.getByText(/^On since/).waitFor();
});
