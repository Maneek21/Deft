import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';

// The question before logging out and before changing the password, in the real frame with its side menu: a change of a
// task, a message and a Knowledge page that wait. lib/document-page-mounted.test.ts has it for a document.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { chromium } = createRequire(path.join(web, 'package.json'))('playwright');

let css = '', js = '', browser: any;
before(async () => {
  [css, js] = await Promise.all([appStyles(['src/app/(app)/layout.tsx', 'src/components', 'src/app/(app)/tasks', 'src/app/(app)/knowledge', 'src/app/(app)/settings']), frameScript('../../test/mounted/log-out-pages.tsx')]);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const TASK = {
  id: 't4', number: 4, title: 'Saddle stitch and trim', status: 'todo', description: null, priority: 'p1', assignee_id: null, assignee_name: null, assignee_avatar: null, created_by: 'u-priya', creator_name: 'Priya Shah',
  due_date: null, start_date: null, estimation: null, sort_order: 4, source_message_id: null, is_deleted: false, project_id: 'p1', project_prefix: 'FEST', project_name: 'Harbor Lit Fest', project_color: '#336699', labels: [],
  parent_task_id: null, subtask_count: 0, subtask_done_count: 0, recurrence: null, metadata: null, subtasks: [], created_at: '2026-12-01T09:00:00.000Z', updated_at: '2026-12-01T09:00:00.000Z',
};
const PROJECT = { id: 'p1', name: 'Harbor Lit Fest', prefix: 'FEST', color: '#336699', task_counter: 4, total_tasks: 1, done_tasks: 0 };
const PAGE = {
  id: 'w1', type: 'entity', scope: 'org', title: 'Paper stock', slug: 'paper', summary: 'What we print on.', content: 'Coated, 135 g.', confidence: 1, tags: [], version: 1, space_id: null, created_via: 'manual',
  created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:00:00Z', link_count: 0, linked_pages: [], backlinks: [], citations: [],
};
const TOKEN = `x.${Buffer.from(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 's' })).toString('base64url')}.x`;

async function open(t: any, at: string) {
  const session = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', (route: any) => (route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort()));
  await page.goto(`${ORIGIN}${at}`);
  // What waits is answered with \`__answer\`.
  await page.evaluate(`{ const server = ${SERVER}, task = ${JSON.stringify(TASK)};
    window.__deftTestData = ${JSON.stringify({ spaces: SPACES, people: PEOPLE })}; window.__deftAccessToken = ${JSON.stringify(TOKEN)}; window.__deftTestUser = { role: 'admin' };
    const answered = new Promise((resolve) => { window.__answer = resolve; });
    window.__deftApiOverride = (method, bare) => {
      if (method === 'PATCH' && bare === '/api/tasks/t4') { const change = window.__deftLastPatch; return answered.then(() => ({ body: Object.assign(task, change, { updated_at: '2026-12-01T09:00:01.000Z' }) })); }
      if (method === 'POST' && bare === '/api/messages/space-a') { const { content } = window.__deftLastPost; return answered.then(() => ({ status: 201, body: { id: 'sent-1', space_id: 'space-a', content, user_id: 'u-priya', user_name: 'Priya Shah', created_at: '2026-12-14T10:00:00.000Z', parent_id: null, reactions: [], reply_count: 0, file_ids: [] } })); }
      if (method === 'POST' && bare === '/api/spaces') return { status: 201, body: { id: 'space-new', name: 'Bindery', type: 'private' } };
      if (bare === '/api/native-mentions/backlinks') return { body: { backlinks: [], limited: false } };
      if (method !== 'GET') return server(method, bare);
      if (bare === '/api/projects') return { body: [${JSON.stringify(PROJECT)}] };
      if (bare === '/api/projects/p1/tasks') return { body: [task] };
      if (bare === '/api/tasks/t4') return { body: task };
      if (bare === '/api/messages/space-a') return { body: { messages: [] } };
      if (bare === '/api/wiki') return { body: { pages: [], total: 0 } };
      if (bare === '/api/wiki/graph') return { body: { nodes: [], edges: [] } };
      if (bare === '/api/wiki/paper') return { body: ${JSON.stringify(PAGE)} };
      if (bare === '/api/projects/p1/velocity') return { body: { average: 0 } };
      if (bare.endsWith('/dependencies')) return { body: { blocks: [], blocked_by: [], relates_to: [] } };
      if (bare.endsWith('/sign-offs')) return { body: { requests: [], can_ask: true } };
      if (bare.endsWith('/references')) return { body: { references: [] } };
      if (bare.endsWith('/module-records')) return { body: { links: [], total: 0, limit: 25, offset: 0, next_offset: null } };
      if (bare === '/api/auth/sign-ins') return { body: { sign_ins: [] } };
      return server(method, bare);
    }; }`);
  await page.addScriptTag({ content: js });
  return page;
}
const dialog = (page: any, name: string) => page.getByRole('dialog', { name, exact: true });
const logOutQuestion = (page: any) => dialog(page, 'Log out without saving?');
const logOut = async (page: any) => {
  await page.locator('aside').getByRole('button', { name: 'More options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
};
const logOuts = (page: any): Promise<unknown[]> => page.evaluate(() => (window as any).__deftLogOuts ?? []);
const passwordsSent = (page: any): Promise<unknown[]> => page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => call.path === '/api/auth/password'));
const answer = (page: any) => page.evaluate(() => (window as any).__answer());
const goTo = (page: any, address: string) => page.evaluate((url: string) => { (window as any).__deftRouter.push(url); }, address);

/** Something that waits: how it comes to wait, what the question says of it, and how it is over. */
const changeTask = async (page: any) => {
  const field = page.getByRole('region', { name: 'Task', exact: true }).getByRole('group', { name: 'Status', exact: true });
  await field.getByRole('button').click();
  await page.getByRole('dialog', { name: 'Status' }).getByRole('button', { name: 'Done', exact: true }).click();
};
const WAITS: Record<string, { at: string; make: (page: any) => Promise<void>; says: string; end: (page: any) => Promise<void> }> = {
  'a change of a task': { at: '/tasks?project=p1&view=board&task=FEST-4', make: changeTask, says: 'A change to a task is not saved yet.', end: answer },
  'a message': {
    at: '/chat?space=space-a', says: 'A message is not sent yet.', end: answer,
    make: async (page) => { await page.locator('.deft-composer-editor').first().click(); await page.keyboard.type('Launch is Friday'); await page.keyboard.press('Enter'); },
  },
  'a Knowledge page': {
    at: '/knowledge?slug=paper', says: 'What you wrote in Knowledge is not saved yet.',
    make: async (page) => { await page.getByRole('button', { name: 'Edit', exact: true }).click(); await page.getByRole('textbox', { name: 'Content' }).fill('Coated, 170 g.'); },
    end: (page) => page.getByRole('textbox', { name: 'Content' }).fill(PAGE.content),
  },
};

for (const [name, { at, make, says, end }] of Object.entries(WAITS)) {
  test(`Log out asks first while ${name} waits; Stay keeps it, and once it is over nothing is asked`, async (t) => {
    const page = await open(t, at);
    await make(page);
    await logOut(page);
    const question = logOutQuestion(page);
    await question.getByText(`${says} If you log out now, you may lose what is not saved.`, { exact: true }).waitFor();
    await question.getByRole('button', { name: 'Stay' }).click();
    await question.waitFor({ state: 'detached' });
    assert.deepEqual(await logOuts(page), []);
    // Answered while the question is open: it says so.
    await logOut(page);
    await question.waitFor();
    await end(page);
    await question.getByText('Everything is saved now.').waitFor();
    await question.getByRole('button', { name: 'Stay' }).click();
    await logOut(page);
    await page.waitForFunction(() => (window as any).__deftLogOuts?.length === 1);
    assert.equal(await question.count(), 0);
  });

  test(`Log out anyway while ${name} waits logs out, once`, async (t) => {
    const page = await open(t, at);
    await make(page);
    await logOut(page);
    await logOutQuestion(page).getByRole('button', { name: 'Log out anyway' }).click();
    await logOutQuestion(page).waitFor({ state: 'detached' });
    assert.equal((await logOuts(page)).length, 1);
  });
}

test('the shortcuts to another place ask first while a Knowledge page is not saved', async (t) => {
  const { at, make } = WAITS['a Knowledge page']!;
  const page = await open(t, at);
  await make(page);
  await page.getByRole('textbox', { name: 'Content' }).blur();
  const place = () => page.evaluate(() => location.pathname);
  const question = dialog(page, 'Discard what you wrote?');
  for (const keys of [['g', 't'], ['g', 'n'], ['Control+,']]) {
    for (const key of keys) await page.keyboard.press(key);
    await question.getByRole('button', { name: 'Keep writing' }).click();
    await question.waitFor({ state: 'detached' });
    assert.equal(await place(), '/knowledge', keys.join(' '));
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  }
  assert.equal(await page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => call.method === 'POST' && call.path === '/api/documents').length), 0);
  assert.equal(await page.getByRole('textbox', { name: 'Content' }).inputValue(), 'Coated, 170 g.');
  for (const key of ['g', 't']) await page.keyboard.press(key);
  await question.waitFor();
  // While it asks, the shortcuts do nothing: the answer is about the place that was asked for.
  for (const key of ['g', 'c', 'Control+,']) await page.keyboard.press(key);
  await question.getByRole('button', { name: 'Discard' }).click();
  await page.waitForFunction(() => location.pathname === '/tasks');
});

test('the account menu, a new space and a card about a message ask first while a Knowledge page is not saved', async (t) => {
  const { at, make } = WAITS['a Knowledge page']!;
  const page = await open(t, at);
  await make(page);
  const question = dialog(page, 'Discard what you wrote?');
  for (const choose of [
    ...['Settings', 'Appearance'].map((name) => async () => {
      await page.locator('aside').getByRole('button', { name: 'More options', exact: true }).click();
      await page.getByRole('menuitem', { name, exact: true }).click();
    }),
    async () => {
      await page.evaluate(() => (window as any).__deftDeliver('notification:new', { id: 'n1', user_id: 'u-priya', type: 'mention', title: 'Mei Lin mentioned you', body: 'Which paper?', link: '/chat?space=space-a' }));
      await page.getByRole('button', { name: /Mei Lin mentioned you/ }).first().click();
    },
    async () => {
      await page.keyboard.press('Control+k');
      await page.getByPlaceholder('Search anything...').fill('/new space');
      await page.getByText('New space', { exact: true }).click();
      const room = dialog(page, 'Create a space');
      await room.getByRole('textbox').first().fill('Bindery');
      await room.getByRole('button', { name: /^Create/ }).click();
    },
  ]) {
    await choose();
    await question.getByRole('button', { name: 'Keep writing' }).click();
    await question.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => location.pathname), '/knowledge');
  }
  assert.equal(await page.getByRole('textbox', { name: 'Content' }).inputValue(), 'Coated, 170 g.');
});

test('the password form asks first while something waits, and changes nothing until the person says so', async (t) => {
  const page = await open(t, WAITS['a change of a task']!.at);
  await changeTask(page);
  await goTo(page, '/settings/profile');
  await page.getByRole('tab', { name: /Security/ }).click();
  await page.getByPlaceholder('Current password').fill('old password');
  await page.getByPlaceholder('New password').fill('new password');
  const change = page.getByRole('button', { name: 'Change password', exact: true });
  const question = dialog(page, 'Change your password without saving?');
  await change.click();
  await question.getByText('A change to a task is not saved yet. Changing your password logs you out, and you may lose what is not saved.', { exact: true }).waitFor();
  await question.getByRole('button', { name: 'Stay' }).click();
  await question.waitFor({ state: 'detached' });
  assert.deepEqual([await passwordsSent(page), await logOuts(page)], [[], []]);
  assert.equal(await page.getByPlaceholder('New password').inputValue(), 'new password');
  await change.click();
  await question.getByRole('button', { name: 'Change password anyway' }).click();
  await page.waitForFunction(() => (window as any).__deftLogOuts?.length === 1);
  assert.deepEqual([(await passwordsSent(page)).length, await page.evaluate(() => (window as any).__deftLastPatch)], [1, { current_password: 'old password', new_password: 'new password' }]);
});

test('the password form asks nothing when nothing waits', async (t) => {
  const page = await open(t, '/settings/profile');
  await page.getByRole('tab', { name: /Security/ }).click();
  await page.getByPlaceholder('Current password').fill('old password');
  await page.getByPlaceholder('New password').fill('new password');
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await page.waitForFunction(() => (window as any).__deftLogOuts?.length === 1);
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal((await passwordsSent(page)).length, 1);
});
