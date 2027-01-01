import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// An agent's schedules, mounted in Chromium with the network replaced: what each person is shown and offered, what
// is said while a run waits, and what the form sends. Made-up names only.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

let browser: any, script: string;
before(async () => {
  const out = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AgentSchedules, OwnAgentSchedules } from ${JSON.stringify(path.join(web, 'src/components/agent-schedules.tsx'))};
import { SentBySchedule } from ${JSON.stringify(path.join(web, 'src/components/sent-by-schedule.tsx'))};
import { decorateSpaceChatHtml } from ${JSON.stringify(path.join(web, 'src/lib/chat-links.ts'))};
import { sanitizeHtml } from ${JSON.stringify(path.join(web, 'src/lib/sanitize.ts'))};
import { ThreadMessageContent } from ${JSON.stringify(path.join(web, 'src/components/thread-panel.tsx'))};
const Room = ({ content }) => createElement('div', { dangerouslySetInnerHTML: { __html: sanitizeHtml(decorateSpaceChatHtml(content)) } });
const views = { room: [Room, { content: window.__metadata }], thread: [ThreadMessageContent, { content: window.__metadata }], agent: [AgentSchedules, { agentId: 'e1' }], own: [OwnAgentSchedules, {}], mark: [SentBySchedule, { metadata: window.__metadata }] };
createRoot(document.getElementById('root')).render(createElement(...views[window.__view]));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src'), 'lucide-react': require.resolve('lucide-react') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{ name: 'link', setup(b: any) {
      b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'js', resolveDir: web,
        contents: "import { createElement } from 'react'; export default function Link({ children, ...rest }) { return createElement('a', rest, children); }" }));
    } }],
  });
  script = out.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const schedule = (over: object = {}) => ({
  id: 's1', mine: true, owner_name: 'Mo', prompt: 'List what is late', room: { id: 'r1', name: '#ops' }, repeats: 'weekly', weekdays: [1, 5], month_day: null,
  time_of_day: '09:00', timezone: 'Europe/Berlin', status: 'active', stop_text: null, next_run_at: '2030-01-04T08:00:00Z', last_skipped_at: null,
  ends_at: '2030-03-04T08:00:00Z', ends_soon: false, webhook: null, last_run: null, ...over,
});
const listOf = (schedules: object[], over: object = {}) => ({
  agent: { id: 'e1', name: 'Casey', own_program: true, can_add: true }, rooms: [{ id: 'r1', name: '#ops' }], timezone: 'Asia/Tokyo', webhooks: [{ id: 'w1', label: 'Shop' }], schedules, ...over,
});

type ApiReply = { status?: number; body: unknown };

async function mount(view: string, api: (method: string, url: URL, body: unknown) => ApiReply | Promise<ApiReply>, metadata?: unknown, hash = '', pageBody = '<div id="root"></div>') {
  const tab = await browser.newPage({ viewport: { width: 390, height: 844 } });
  tab.setDefaultTimeout(6000);
  const sent: Array<[string, string, any]> = [];
  const errors: Error[] = [];
  tab.on('pageerror', (err: Error) => errors.push(err));
  await tab.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/page') return route.fulfill({ contentType: 'text/html', body: pageBody });
    const method = route.request().method();
    const body = route.request().postDataJSON();
    if (method !== 'GET') sent.push([method, url.pathname, body]);
    const answer = await api(method, url, body);
    if (tab.isClosed()) return;
    return route.fulfill({ status: answer.status ?? 200, contentType: 'application/json', body: JSON.stringify(answer.body) });
  });
  if (hash) await tab.clock.install();
  await tab.goto(`http://127.0.0.1/page${hash}`);
  await tab.evaluate(([v, m]: [string, unknown]) => { (window as any).__view = v; (window as any).__metadata = m; }, [view, metadata]);
  await tab.addScriptTag({ content: script });
  return { tab, sent, errors };
}
const names = (tab: any) => tab.getByRole('listitem').getByRole('button').allTextContents();

test('a schedule says when it runs, and that a run waits for the closed window', async () => {
  const run = { at: '2026-12-20T08:00:00Z', message_id: 'm1', space_id: 'r1', waiting: true, waiting_state: 'off' };
  const { tab } = await mount('agent', () => ({ body: listOf([schedule({ last_run: run })]) }));
  await tab.getByText('Every Monday and Friday at 9:00 AM (Europe/Berlin)').waitFor();
  await tab.getByText(/answer only while their window is open/).waitFor();
  await tab.getByText(/Open its window on your computer to get the answer\. The next run is skipped until it is answered\./).waitFor();
  assert.equal(await tab.getByRole('link', { name: 'Open the thread: List what is late' }).getAttribute('href'), '/chat?space=r1&thread=m1');
  assert.deepEqual(await names(tab), ['Run now', 'Pause', 'Edit', 'Delete']);
  await tab.close();
});

test('a run of a shared agent waits for an agent that is off, and nothing speaks of a window', async () => {
  const run = { at: '2026-12-20T08:00:00Z', message_id: 'm1', space_id: 'r1', waiting: true, waiting_state: 'off' };
  const { tab } = await mount('agent', () => ({ body: listOf([schedule({ last_run: run })], { agent: { id: 'e1', name: 'Casey', own_program: false, can_add: true } }) }));
  await tab.getByText('Every Monday and Friday at 9:00 AM (Europe/Berlin)').waitFor();
  assert.equal(await tab.getByText(/window/).count(), 0);
  await tab.getByText(/The last run waits for Casey, which isn't running now\. The next run is skipped until it is answered\./).waitFor();
  assert.equal(await tab.getByRole('link', { name: 'Open the thread: List what is late' }).getAttribute('href'), '/chat?space=r1&thread=m1');
  assert.deepEqual(await names(tab), ['Run now', 'Pause', 'Edit', 'Delete']);
  await tab.close();
});

test('each state offers what can be done in it, and another person\'s schedule only stopping', async () => {
  for (const [over, buttons, says] of [
    [{ status: 'paused', next_run_at: null }, ['Run now', 'Resume', 'Edit', 'Delete'], 'Paused'],
    [{ status: 'stopped', next_run_at: null, stop_text: 'The agent has a new owner.' }, ['Resume', 'Edit', 'Delete'], 'The agent has a new owner.'],
    [{ status: 'ended', next_run_at: null, ends_soon: true }, ['Keep going', 'Edit', 'Delete'], 'It ended after 90 days.'],
    [{ ends_soon: true }, ['Run now', 'Keep going', 'Pause', 'Edit', 'Delete'], /It ends on/],
    [{ mine: false, prompt: null, room: null }, ['Pause', 'Delete'], 'Private'],
  ] as const) {
    const { tab } = await mount('agent', () => ({ body: listOf([schedule(over)]) }));
    await tab.getByText(says as any, typeof says === 'string' ? { exact: true } : {}).first().waitFor();
    assert.deepEqual(await names(tab), buttons);
    await tab.close();
  }
});

test('nothing is shown to a person who may not manage the agent, or for an agent that has none; a failure can be tried again', async () => {
  for (const [status, code] of [[403, 'FORBIDDEN'], [404, 'NOT_FOUND']] as const) {
    const refused = await mount('agent', () => ({ status, body: { error: 'No', code } }));
    await refused.tab.waitForFunction(() => document.getElementById('root')!.childElementCount === 0);
    await refused.tab.close();
  }
  let down = true;
  const { tab } = await mount('agent', () => down ? { status: 500, body: {} } : { body: listOf([]) });
  await tab.getByRole('alert').waitFor();
  down = false;
  await tab.getByRole('button', { name: 'Try again' }).click();
  await tab.getByText('No schedules yet.').waitFor();
  assert.equal(await tab.getByRole('alert').count(), 0);
  await tab.close();
});

test('the form sends the prompt, the room, the days and the person\'s time zone, and says why it was refused', async () => {
  let refuse = true;
  const { tab, sent } = await mount('agent', (method) => method === 'GET' ? { body: listOf([]) }
    : refuse ? { status: 400, body: { error: 'Choose a room that both you and the agent can post in.', code: 'ROOM_UNAVAILABLE' } } : { status: 201, body: {} });
  await tab.getByRole('button', { name: 'Add schedule' }).click();
  const dialog = tab.getByRole('dialog', { name: 'Add schedule' });
  assert.equal(await dialog.getByRole('button', { name: 'Save' }).isDisabled(), true);
  await dialog.getByLabel('Prompt').fill('Sum up the week');
  await dialog.getByLabel('Room').selectOption('r1');
  await dialog.getByLabel('Repeats').selectOption('weekly');
  for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday']) await dialog.getByRole('button', { name: day }).click();
  assert.equal(await dialog.getByRole('button', { name: 'Friday' }).getAttribute('aria-pressed'), 'true');
  await dialog.getByLabel('Time', { exact: true }).fill('16:30');
  await dialog.getByLabel('Also start it with a webhook').selectOption('w1');
  await dialog.getByText(/attached as a file marked as coming from outside/).waitFor();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.getByRole('alert').getByText('Choose a room that both you and the agent can post in.').waitFor();
  refuse = false;
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(sent.at(-1), ['POST', '/api/agent-schedules',
    { agent_employee_id: 'e1', prompt: 'Sum up the week', space_id: 'r1', repeats: 'weekly', time_of_day: '16:30', timezone: 'Asia/Tokyo', webhook_id: 'w1', weekdays: [5] }]);
  await tab.close();
});

test('Run now says why it could not run, and Delete asks first', async () => {
  let rows = [schedule()];
  const { tab, sent } = await mount('agent', (method) => {
    if (method === 'POST') return { status: 409, body: { error: 'The last run has no answer yet.', code: 'STILL_WAITING' } };
    if (method === 'DELETE') rows = [];
    return { body: listOf(rows) };
  });
  await tab.getByRole('button', { name: 'Run now: List what is late' }).click();
  await tab.getByRole('alert').getByText('The last run has no answer yet.').waitFor();
  await tab.getByRole('button', { name: 'Delete: List what is late' }).click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  assert.equal(sent.length, 1);
  await tab.getByRole('button', { name: 'Delete: List what is late' }).click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await tab.getByText('No schedules yet.').waitFor();
  assert.deepEqual(sent.map(([method, at]) => `${method} ${at}`), ['POST /api/agent-schedules/s1/run', 'DELETE /api/agent-schedules/s1']);
  await tab.close();
});

test('Personal AI connections names each own agent, and nothing without one', async () => {
  const own = (agents: object[]) => mount('own', (_method, url) => ({ body: url.pathname.endsWith('/agents') ? { agents } : listOf([]) }));
  const { tab } = await own([{ id: 'e1', name: 'Casey' }]);
  await tab.getByRole('region', { name: 'Schedules for Casey' }).waitFor();
  await tab.close();
  const none = await own([]);
  await none.tab.waitForTimeout(300);
  assert.equal(await none.tab.locator('#root').textContent(), '');
  await none.tab.close();
});

test('a run that was skipped is said in the list, and the last day in plain words', async () => {
  const now = new Date(), run = (waiting: boolean) => ({ at: new Date(now.getTime() - 86_400_000 * 3).toISOString(), message_id: 'm1', space_id: 'r1', waiting, waiting_state: null });
  for (const [over, says] of [
    [{ last_skipped_at: now.toISOString(), last_run: run(true) }, /^Skipped today at \d+:\d\d [AP]M: the last run is still waiting for an answer\.$/],
    [{ last_skipped_at: now.toISOString(), last_run: run(false) }, /^Skipped today at .*: the last run was still waiting for an answer\.$/],
    [{ ends_soon: true, ends_at: now.toISOString() }, /^It ends today at \d+:\d\d [AP]M\.$/],
    [{ ends_soon: true, ends_at: new Date(now.getTime() + 86_400_000 * 3).toISOString() }, /^It ends on \w+day, \w+ \d+ at \d+:\d\d [AP]M\.$/],
  ] as const) {
    const { tab } = await mount('agent', () => ({ body: listOf([schedule(over)]) }));
    await tab.getByText(says).waitFor();
    await tab.close();
  }
  const earlier = { last_skipped_at: new Date(now.getTime() - 86_400_000 * 4).toISOString(), last_run: run(false) };
  const { tab } = await mount('agent', () => ({ body: listOf([schedule(earlier)]) }));
  await tab.getByText('Last run').waitFor();
  assert.equal(await tab.getByText(/Skipped/).count(), 0);
  await tab.close();
});

test('the list is asked for again every half minute, and a notice\'s link opens the section', async () => {
  let asked = 0;
  const { tab } = await mount('agent', () => { asked += 1; return { body: listOf(Array.from({ length: 12 }, (_, i) => schedule({ id: `s${i}` }))) }; }, null, '#schedules-e1');
  await tab.getByRole('listitem').nth(11).waitFor();
  assert.deepEqual(await tab.locator('section').evaluateAll((all: Element[]) => all.map((each) => each.id)), ['schedules-e1']);
  asked = 0;
  await tab.clock.runFor(4 * 60_000);
  await tab.waitForTimeout(200);
  assert.equal(asked, 8);
  await tab.close();

  const below = await mount('agent', () => ({ body: listOf([schedule()]) }), null, '#schedules-e1');
  await below.tab.waitForFunction(() => { const top = document.getElementById('schedules-e1')?.getBoundingClientRect().top; return top !== undefined && top < window.innerHeight; });
  await below.tab.close();
});

test('each of two agents has a section of its own, and the page asks as often as for one', async () => {
  const asks = async (agents: object[]) => {
    let asked = 0;
    const { tab } = await mount('own', (_method, url) => {
      if (url.pathname.endsWith('/agents')) return { body: { agents } };
      asked += 1;
      return { body: listOf([]) };
    }, null, '#schedules-e2');
    await tab.getByText('No schedules yet.').nth(agents.length - 1).waitFor();
    const ids = await tab.locator('section').evaluateAll((all: Element[]) => all.map((each) => each.id));
    asked = 0;
    await tab.clock.runFor(4 * 60_000);
    await tab.waitForTimeout(200);
    await tab.close();
    return { asked, ids };
  };
  const one = await asks([{ id: 'e1', name: 'Casey' }]);
  const two = await asks([{ id: 'e1', name: 'Casey' }, { id: 'e2', name: 'Robin' }]);
  assert.deepEqual(two.ids, ['schedules-e1', 'schedules-e2']);
  assert.deepEqual([one.asked, two.asked], [8, 8]);
});

test('a notice\'s link opens the section of its agent', async () => {
  const { tab } = await mount('own', (_method, url) => url.pathname.endsWith('/agents') ? { body: { agents: [{ id: 'e1', name: 'Casey' }, { id: 'e2', name: 'Robin' }] } }
    : { body: listOf(url.searchParams.get('agent_employee_id') === 'e1' ? Array.from({ length: 12 }, (_, i) => schedule({ id: `s${i}` })) : [schedule()]) }, null, '#schedules-e2');
  await tab.waitForFunction(() => { const top = document.getElementById('schedules-e2')?.getBoundingClientRect().top; return window.scrollY > 0 && top !== undefined && top < window.innerHeight; });
  await tab.close();
});

const gate = () => { let open!: () => void; const ready = new Promise<void>((resolve) => { open = resolve; }); return { ready, open }; };
const within = <T>(work: Promise<T>, label: string, ms = 4000): Promise<T> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
  work.then((value) => { clearTimeout(timer); resolve(value); }, (err) => { clearTimeout(timer); reject(err); });
});
const twelve = () => Array.from({ length: 12 }, (_, i) => schedule({ id: `s${i}`, prompt: `Task ${i}` }));
type MountedTab = Awaited<ReturnType<typeof mount>>['tab'];
const waitInView = (tab: MountedTab, id: string) => tab.waitForFunction((target: string) => {
  const top = document.getElementById(target)?.getBoundingClientRect().top;
  return window.scrollY > 0 && top !== undefined && top >= -1 && top < window.innerHeight;
}, id);
const waitSettledScrollY = (tab: MountedTab): Promise<number> => tab.evaluate(`new Promise((resolve) => {
  let prev = -1, same = 0;
  const tick = () => {
    const y = window.scrollY;
    if (y > 0 && y === prev && ++same >= 3) return resolve(y);
    if (y !== prev) same = 0;
    prev = y;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})`);

test('a linked section waits for an earlier section to finish loading before scrolling into view', async () => {
  const e1Asked = gate(), e1Gate = gate();
  const { tab } = await mount('own', async (_method, url) => {
    if (url.pathname.endsWith('/agents')) return { body: { agents: [{ id: 'e1', name: 'Casey' }, { id: 'e2', name: 'Robin' }] } };
    if (url.searchParams.get('agent_employee_id') === 'e1') { e1Asked.open(); await e1Gate.ready; return { body: listOf(twelve()) }; }
    return { body: listOf([schedule({ prompt: 'Robin prompt' })], { agent: { id: 'e2', name: 'Robin', own_program: true, can_add: true } }) };
  }, null, '#schedules-e2', '<div style="height:1200px"></div><div id="root"></div>');
  try {
    await within(e1Asked.ready, 'e1 request');
    await tab.getByText('Robin prompt').waitFor();
    await tab.waitForTimeout(100);
    assert.equal(await tab.evaluate(() => window.scrollY), 0);
    e1Gate.open();
    await tab.getByText('Task 11').waitFor();
    await waitInView(tab, 'schedules-e2');
  } finally {
    e1Gate.open();
    await tab.unrouteAll({ behavior: 'ignoreErrors' });
    await tab.close();
  }
});

test('scrolling or pressing a key before an earlier section settles cancels the automatic jump', async () => {
  for (const kind of ['wheel', 'keydown'] as const) {
    const e1Asked = gate(), e1Gate = gate();
    const { tab } = await mount('own', async (_method, url) => {
      if (url.pathname.endsWith('/agents')) return { body: { agents: [{ id: 'e1', name: 'Casey' }, { id: 'e2', name: 'Robin' }] } };
      if (url.searchParams.get('agent_employee_id') === 'e1') { e1Asked.open(); await e1Gate.ready; return { body: listOf(twelve()) }; }
      return { body: listOf([schedule({ prompt: 'Robin prompt' })], { agent: { id: 'e2', name: 'Robin', own_program: true, can_add: true } }) };
    }, null, '#schedules-e2', '<div style="height:2000px"></div><div id="root"></div>');
    try {
      await within(e1Asked.ready, `${kind}: e1 request`);
      await tab.getByText('Robin prompt').waitFor();
      assert.equal(await tab.evaluate(() => window.scrollY), 0);
      if (kind === 'wheel') { await tab.mouse.move(200, 200); await tab.mouse.wheel(0, 300); }
      else { await tab.keyboard.press('PageDown'); }
      const leftAt = await within(waitSettledScrollY(tab), `${kind}: scroll settling`);
      e1Gate.open();
      await tab.getByText('Task 11').waitFor();
      await tab.waitForTimeout(150);
      const after = await tab.evaluate(() => ({ y: window.scrollY, top: document.getElementById('schedules-e2')!.getBoundingClientRect().top, h: window.innerHeight }));
      assert.equal(after.y, leftAt, `${kind}: scrollY moved after user interaction`);
      assert.ok(after.top > after.h, `${kind}: should not jump to #schedules-e2`);
    } finally {
      e1Gate.open();
      await tab.unrouteAll({ behavior: 'ignoreErrors' });
      await tab.close();
    }
  }
  let failAgents = true;
  const { tab, errors } = await mount('own', (_method, url) => {
    if (url.pathname.endsWith('/agents')) {
      return failAgents ? { status: 500, body: {} } : { body: { agents: [{ id: 'e1', name: 'Casey' }, { id: 'e2', name: 'Robin' }] } };
    }
    if (url.searchParams.get('agent_employee_id') === 'e1') return { body: listOf(twelve()) };
    return { body: listOf([schedule({ prompt: 'Robin prompt' })], { agent: { id: 'e2', name: 'Robin', own_program: true, can_add: true } }) };
  }, null, '#schedules-e2', '<div style="height:200px"></div><div id="root"></div>');
  try {
    await tab.getByRole('alert').waitFor();
    failAgents = false;
    await tab.getByRole('button', { name: 'Try again' }).click();
    await tab.getByText('Task 11').waitFor();
    await tab.getByText('Robin prompt').waitFor();
    await tab.waitForTimeout(150);
    const after = await tab.evaluate(() => ({ y: window.scrollY, top: document.getElementById('schedules-e2')!.getBoundingClientRect().top, h: window.innerHeight }));
    assert.equal(after.y, 0);
    assert.ok(after.top > after.h);
    assert.deepEqual(errors, []);
  } finally {
    await tab.unrouteAll({ behavior: 'ignoreErrors' });
    await tab.close();
  }
});

test('a linked section still scrolls into view when an earlier section fails or is hidden', async () => {
  for (const e1Reply of [
    { status: 500, body: {} },
    { status: 403, body: { error: 'No', code: 'FORBIDDEN' } },
    { body: listOf([], { agent: null }) },
  ] as ApiReply[]) {
    const e1Asked = gate(), e1Gate = gate();
    const { tab } = await mount('own', async (_method, url) => {
      if (url.pathname.endsWith('/agents')) {
        return { body: { agents: [{ id: 'e0', name: 'Alex' }, { id: 'e1', name: 'Casey' }, { id: 'e2', name: 'Robin' }] } };
      }
      const id = url.searchParams.get('agent_employee_id');
      if (id === 'e0') return { body: listOf(twelve(), { agent: { id: 'e0', name: 'Alex', own_program: true, can_add: true } }) };
      if (id === 'e1') { e1Asked.open(); await e1Gate.ready; return e1Reply; }
      return { body: listOf([schedule({ prompt: 'Robin prompt' })], { agent: { id: 'e2', name: 'Robin', own_program: true, can_add: true } }) };
    }, null, '#schedules-e2');
    try {
      await within(e1Asked.ready, 'e1 request');
      await tab.getByText('Task 11').waitFor();
      await tab.getByText('Robin prompt').waitFor();
      assert.equal(await tab.evaluate(() => window.scrollY), 0);
      e1Gate.open();
      await waitInView(tab, 'schedules-e2');
    } finally {
      e1Gate.open();
      await tab.unrouteAll({ behavior: 'ignoreErrors' });
      await tab.close();
    }
  }
});

test('a hidden or failed linked target leaves scroll at the top without errors', async () => {
  for (const [e2Reply, absent] of [
    [{ status: 403, body: { error: 'No', code: 'FORBIDDEN' } }, true],
    [{ status: 404, body: { error: 'No', code: 'NOT_FOUND' } }, true],
    [{ body: listOf([], { agent: null }) }, true],
    [{ status: 500, body: {} }, false],
  ] as Array<[ApiReply, boolean]>) {
    const { tab, errors } = await mount('own', (_method, url) => {
      if (url.pathname.endsWith('/agents')) return { body: { agents: [{ id: 'e1', name: 'Casey' }, { id: 'e2', name: 'Robin' }] } };
      if (url.searchParams.get('agent_employee_id') === 'e1') return { body: listOf(twelve()) };
      return e2Reply;
    }, null, '#schedules-e2');
    try {
      await tab.getByText('Task 11').waitFor();
      if (absent) await tab.waitForFunction(() => document.getElementById('schedules-e2') === null);
      else await tab.locator('#schedules-e2').getByRole('alert').waitFor();
      await tab.waitForTimeout(150);
      assert.equal(await tab.evaluate(() => window.scrollY), 0);
      if (absent) assert.equal(await tab.locator('#schedules-e2').count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await tab.unrouteAll({ behavior: 'ignoreErrors' });
      await tab.close();
    }
  }
});

test('a mention of an agent with signs in its name reads as the name, in the room and in the thread', async () => {
  // As apps/api/src/lib/agent-schedules.ts writes the name.
  for (const [written, name] of [['Ops &gt; Infra', 'Ops > Infra'], ['Bot &lt;1&gt;', 'Bot <1>'], ['R&amp;D &#124; Lab', 'R&D | Lab'], ['&lt;@x&#124;y&gt;', '<@x|y>'], ['&lt;b&gt;Bo&lt;/b&gt;', '<b>Bo</b>']] as const) {
    for (const view of ['room', 'thread']) {
      const { tab } = await mount(view, () => ({ body: {} }), `<p><@u1|${written}> Go on</p>`);
      const chip = tab.locator('p > span');
      await chip.waitFor();
      assert.deepEqual([await chip.textContent(), await tab.locator('p').textContent(), await tab.locator('b').count()], [`@${name}`, `@${name} Go on`, 0], `${view}: ${name}`);
      await tab.close();
    }
  }
});

test('only a message that a schedule posted is marked', async () => {
  for (const [metadata, text] of [[{ schedule: { id: 's1' } }, 'Sent by a schedule'], [{ schedule: { id: 's1', started_by: 'webhook' } }, 'Sent by a schedule, started by a webhook'], [{}, ''], [null, '']] as const) {
    const { tab } = await mount('mark', () => ({ body: {} }), metadata);
    await tab.waitForTimeout(100);
    assert.equal(await tab.locator('#root').textContent(), text);
    await tab.close();
  }
});
