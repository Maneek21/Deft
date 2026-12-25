// Numbers of work that takes long in a busy workspace: 60 more projects with 100 tasks each and 200 more messages in two
// rooms are added first. Each line is the middle value of several measurements, with the fastest and slowest beside it.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { clean, open } from './browser.mjs';
import { Session, sleep } from './lib.mjs';

const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
const middle = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

function fill(seed) {
  const { tilda, omar, june, pavel } = seed.people;
  const people = `(ARRAY[${[tilda, omar, june, pavel].map(({ id }) => quote(id)).join(', ')}])`;
  const sql = [
    `CREATE TEMP TABLE busy AS SELECT gen_random_uuid()::text AS id, n FROM generate_series(1, 60) AS n`,
    `INSERT INTO projects (id, org_id, name, prefix, task_counter, created_at, updated_at)
      SELECT busy.id, own.org_id, 'Area ' || n, 'AR' || n, 100, now() - interval '9 days', now() - interval '9 days' FROM busy, projects AS own WHERE own.id = ${quote(seed.project)}`,
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, assignee_id, created_by, sort_order, created_at, updated_at)
      SELECT gen_random_uuid()::text, own.org_id, busy.id, k, 'Step ' || k || ' of area ' || busy.n, (ARRAY['backlog', 'todo', 'in_progress', 'in_review', 'done'])[1 + k % 5]::task_status, 'p2',
        ${people}[1 + (k + busy.n) % 4], ${quote(tilda.id)}, k, now() - interval '9 days', now() - interval '9 days'
      FROM busy, generate_series(1, 100) AS k, projects AS own WHERE own.id = ${quote(seed.project)}`,
    `INSERT INTO messages (id, org_id, space_id, user_id, content, created_at, updated_at)
      SELECT gen_random_uuid()::text, room.org_id, room.id, ${people}[1 + k % 4], '<p>Note ' || k || ' from last week.</p>', now() - interval '8 days' + k * interval '1 minute', now() - interval '8 days'
      FROM spaces AS room, generate_series(1, 200) AS k WHERE room.id IN (${quote(seed.spaces.launch)}, ${quote(seed.spaces.design)})`,
    'ANALYZE',
  ];
  execFileSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', process.env.DATABASE_URL, ...sql.flatMap((line) => ['-c', line])], { stdio: ['ignore', 'inherit', 'inherit'] });
}

/** The longest that somebody else's small request took while `work` ran. */
async function longestWait(other, work) {
  let running = true;
  let longest = 0;
  const asking = (async () => {
    while (running) {
      const start = performance.now();
      await other.get('/api/spaces');
      longest = Math.max(longest, performance.now() - start);
      await sleep(10);
    }
  })();
  await sleep(100);
  try { await work(); } finally { running = false; }
  await asking;
  return longest;
}

const serverMemory = () => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${process.env.API_PID}/status`, 'utf8'))[1]) / 1024;

export async function measureBusyWorkspace(browser, report, seed) {
  const { tilda, omar } = seed.people;
  const measure = (name, times, run) => report.check(`Numbers: ${name}`, async () => {
    const values = [];
    for (let n = 0; n < times; n += 1) values.push(await run(n));
    report.pages.push({ name, moment: Math.round(middle(values)), spread: `${Math.round(Math.min(...values))} to ${Math.round(Math.max(...values))}` });
  });
  const took = async (run) => { const start = performance.now(); await run(); return performance.now() - start; };

  await report.check('Numbers: the busy workspace is filled', () => fill(seed));
  const one = await new Session({ ...tilda }).login();
  const two = await new Session({ ...omar }).login();

  // ---- the server ----
  await measure('List of projects (ms)', 15, () => took(() => one.get('/api/projects')));
  const { sheet: { snapshot } } = await one.get(`/api/documents/${seed.guests}/sheet`);
  await measure("Longest wait of others while a sheet of 24,000 cells is sorted (ms)", 6, (n) => longestWait(two, () =>
    one.post(`/api/documents/${seed.guests}/sheet/sort`, { col_id: snapshot.cols[4], direction: n % 2 ? 'asc' : 'desc', preserve_header_row: true })));
  // An account signs in at most ten times a minute, so the four people take turns.
  await measure('Eight sign-ins at the same time, until all are in (ms)', 3, () => took(() =>
    Promise.all([...Object.values(seed.people), ...Object.values(seed.people)].map((person) => new Session({ ...person }).login()))));

  // ---- the page, on a computer four times slower ----
  const slow = async (person, session, address, text) => {
    const seat = await open(browser, person, { session });
    const devtools = await seat.context.newCDPSession(seat.page);
    await seat.context.addInitScript(() => {
      window.busyMs = 0;
      new PerformanceObserver((list) => { for (const entry of list.getEntries()) window.busyMs += entry.duration; }).observe({ type: 'longtask' });
    });
    await seat.page.goto(address);
    await seat.page.getByText(text).filter({ visible: true }).first().waitFor();
    await sleep(2_000);
    await devtools.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    return seat;
  };
  /** How long the page could not answer the person while `work` and what follows from it ran. */
  const blocked = async (seat, work) => {
    await seat.page.evaluate(() => { window.busyMs = 0; });
    await work();
    await sleep(2_500);
    return seat.page.evaluate(() => window.busyMs);
  };

  const chat = await slow(tilda, one, `/chat?space=${seed.spaces.launch}`, 'Clear. I will take the posters.');
  const last = { launch: 'Clear. I will take the posters.', design: 'the icons are exported.' };
  const goTo = async (name) => {
    const link = chat.page.locator('aside, nav').getByText(name, { exact: true }).filter({ visible: true }).first();
    const ms = await link.evaluate((node, text) => new Promise((resolve) => {
      const start = performance.now();
      node.click();
      const look = () => {
        const there = [...document.querySelectorAll('[data-message-id]')].some((row) => row.textContent.includes(text) && row.getClientRects().length > 0);
        if (there || performance.now() - start > 15_000) requestAnimationFrame(() => resolve(performance.now() - start));
        else requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    }), last[name]);
    if (ms > 15_000) throw new Error('the room did not show its last message');
    await sleep(2_000);
    return ms;
  };
  await report.check('Numbers: both rooms were opened once', async () => { await goTo('design'); await goTo('launch'); });
  await measure('Back to a room seen before, until its last message shows (ms)', 12, (n) => goTo(n % 2 ? 'launch' : 'design'));
  await measure('Page blocked for each new message in the open room (ms)', 8, (n) => blocked(chat, () => two.post(`/api/messages/${seed.spaces.launch}`, { content: `<p>Another note, number ${n + 1}.</p>` })));
  await clean(report, chat, 'Numbers, busy room');
  await chat.context.close();

  const sheet = await slow(tilda, one, `/d/${seed.guests}`, 'Coming');
  await measure('Page blocked for each cell saved in a sheet of 24,000 cells (ms)', 8, (n) => blocked(sheet, async () => {
    await sheet.page.locator(`[data-cell="${n + 2}:5"]`).click();
    await sheet.page.keyboard.type('Seat by the door');
    await sheet.page.keyboard.press('Enter');
  }));
  await clean(report, sheet, 'Numbers, large sheet');
  await sheet.context.close();

  const visit = (name, address, text) => measure(name, 5, async () => {
    const seat = await open(browser, tilda, { session: one });
    try {
      await seat.page.goto(address, { waitUntil: 'commit' });
      const shown = await seat.page.waitForFunction((wanted) => (document.body?.textContent.includes(wanted) ? performance.now() : 0), text, { polling: 'raf' });
      return await shown.jsonValue();
    } finally { await seat.context.close(); }
  });
  await visit('Home in the busy workspace, until its content shows (ms)', '/dashboard', 'Defty needs approval');
  await visit('A board in the busy workspace, until its cards show (ms)', `/tasks?project=${seed.project}`, 'Draw the seating plan');
  await visit('A task from a link, until its text shows (ms)', `/tasks?project=${seed.project}&task=${seed.tasks['Write the press kit'].key}`, 'One page, two pictures and a short quote.');
  await measure('Memory of the server at the end (MB)', 1, serverMemory);
}
