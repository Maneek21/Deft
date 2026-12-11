// The base-shot list. Each shot: who is on camera, an off-camera prep (API),
// the page it opens on (before recording) and what happens on camera.
// Light and dark takes use slightly different words so both exist side by side.
import { pause } from '../lib/camera.mjs';
import { people } from '../people.mjs';
import { MORE } from './list2.mjs';

const visibleText = (page, text, timeout = 25_000) => page.getByText(text, { exact: false }).filter({ visible: true }).first().waitFor({ state: 'visible', timeout });
const composer = (page) => page.locator('.deft-composer-editor').filter({ visible: true }).last();
const nav = (page, href) => page.locator(`a[href="${href}"]`).filter({ visible: true }).first();
// The light and dark takes of a shot use the same words and data, so an editor can cut between them.
const byTheme = (theme, light) => light;
const task = (state, title) => state.ids.tasks[title];

const MENTION = {
  light: 'can you confirm the on-call rotation for launch day is set?',
  get dark() { return this.light; },
};
const REPLY = {
  light: 'Yes, it\'s in the calendar: me primary, Nadia secondary. Runbook is pinned.',
  get dark() { return this.light; },
};

export const SHOTS = [
  // ---------------- tours ----------------
  {
    id: 'tour-chat-tasks-drive', phase: 'A', title: 'Tour: Chat, Tasks, Knowledge, Drive', feature: 'navigation',
    what: 'Nadia moves from the launch channel to the board, Knowledge and the company drive from the sidebar.', people: ['nadia'], as: 'nadia',
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.launch}`); await visibleText(page, 'Multi-region checks are feature-complete'); },
    async play({ cam, ctx, page, mark }) {
      await pause(1000);
      await cam.click(ctx, nav(page, '/tasks'), { settle: 600 });
      await cam.beat(800, 'board shown', () => visibleText(page, 'Alert rules per environment').catch(() => {}));
      mark.hero(); await pause(1800);
      await cam.click(ctx, nav(page, '/knowledge'), { settle: 2200 });
      await cam.click(ctx, nav(page, '/drive'), { settle: 2200 });
    },
  },
  {
    id: 'tour-inbox-calendar', phase: 'A', title: 'Tour: Chat, Notifications, Calendar', feature: 'navigation',
    what: 'Kai checks Notifications, then the week in Calendar, then goes back to chat.', people: ['kai'], as: 'kai',
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.eng ?? state.ids.spaces.launch}`); await pause(1500); },
    async play({ cam, ctx, page, state, mark }) {
      await pause(800);
      await cam.click(ctx, nav(page, '/inbox'), { settle: 2200 });
      await cam.click(ctx, nav(page, '/calendar'), { settle: 1000 });
      mark.hero(); await pause(1500);
      await cam.click(ctx, nav(page, '/chat'), { settle: 2000 });
    },
  },

  // ---------------- chat ----------------
  {
    id: 'launch-channel', phase: 'A', title: 'The launch channel', feature: 'chat history',
    what: 'Nadia reads back through six weeks of launch chat, then returns to the latest.', people: ['nadia'], as: 'nadia', park: [0.6, 0.5],
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.launch}`); await visibleText(page, 'Multi-region checks are feature-complete'); },
    async play({ cam, ctx, page, mark }) {
      mark.hero();
      await pause(1500);
      await cam.scroll(ctx, -8, { over: page.locator('[data-message-id]').filter({ visible: true }).last() });
      await pause(1200);
      await cam.scroll(ctx, 9);
    },
  },
  {
    id: 'mention-send', phase: 'A', title: 'Mentioning a teammate', feature: 'mentions',
    what: 'Nadia types a message, picks Kai from the mention list and sends it.', people: ['nadia', 'kai'], as: 'nadia',
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.launch}`); await visibleText(page, 'Multi-region checks are feature-complete'); },
    async play({ cam, ctx, page, theme, mark }) {
      const box = composer(page);
      await cam.click(ctx, box, { settle: 600 });
      await cam.type(ctx, 'Morning! @Ka', { settle: 900 });
      const option = page.getByRole('option', { name: /Kai Moreno/i }).first();
      await cam.click(ctx, option, { settle: 500 });
      await cam.type(ctx, ` ${MENTION[theme]}`, { settle: 700 });
      await cam.key(ctx, 'Enter', { settle: 1500 });
      await visibleText(page, MENTION[theme].slice(0, 30));
      mark.hero();
    },
  },
  {
    id: 'inbox-mention', phase: 'A', title: 'A mention in Notifications', feature: 'inbox',
    what: 'Kai opens Notifications, sees Nadia\'s mention and jumps to the message.', people: ['kai', 'nadia'], as: 'kai',
    // Starts in #general (a full channel), not the dashboard with its empty "due today" card.
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.general}`); await page.locator('.deft-composer-editor').filter({ visible: true }).last().waitFor(); await pause(1500); },
    async play({ cam, ctx, page, theme, mark }) {
      await cam.click(ctx, nav(page, '/inbox'), { settle: 800 });
      const item = page.getByText(MENTION[theme].slice(0, 28), { exact: false }).filter({ visible: true }).first();
      await cam.beat(1200, 'mention listed', () => item.waitFor({ timeout: 30_000 }));
      await cam.hover(ctx, item);
      mark.hero(); await pause(1500);
      await cam.click(ctx, item, { settle: 2500 });
    },
  },
  {
    id: 'thread-reaction', phase: 'A', title: 'A thread reply and a reaction', feature: 'threads, reactions',
    what: 'Kai answers Nadia in a thread, then adds a thumbs-up to her message.', people: ['kai', 'nadia'], as: 'kai',
    async setup({ page, state, theme }) {
      await page.goto(`/chat?space=${state.ids.spaces.launch}`);
      await visibleText(page, MENTION[theme].slice(0, 30));
    },
    async play({ cam, ctx, page, theme, mark }) {
      const row = page.locator('[data-message-id]').filter({ hasText: MENTION[theme].slice(0, 30) }).last();
      await cam.hover(ctx, row, { fx: 0.5, fy: 0.5 });
      await pause(700);
      await cam.click(ctx, row.getByRole('button', { name: /^reply$/i }).first(), { settle: 900 });
      const box = page.locator('[contenteditable="true"][aria-label^="Reply"]').filter({ visible: true }).first();
      await cam.click(ctx, box, { settle: 400 });
      await cam.type(ctx, REPLY[theme], { settle: 600 });
      await cam.key(ctx, 'Enter', { settle: 1500 });
      await cam.beat(0, 'reply shown', () => visibleText(page, REPLY[theme].slice(0, 25)));
      mark.hero(); await pause(1000);
      await cam.hover(ctx, row);
      await pause(600);
      await cam.click(ctx, row.getByRole('button', { name: /^react$/i }).first(), { settle: 700 });
      await cam.type(ctx, 'thumbs', { settle: 700 });
      await cam.click(ctx, page.getByRole('button', { name: '👍' }).or(page.getByText('👍', { exact: true })).filter({ visible: true }).first(), { settle: 1500 });
    },
  },

  // ---------------- tasks ----------------
  {
    id: 'board-task-status', phase: 'A', title: 'Board, task detail, status change', feature: 'tasks',
    what: 'Kai scans the launch board, opens a task and moves it to In review.', people: ['kai'], as: 'kai',
    async prep({ api, state }) {
      const t = task(state, 'Beta feedback triage');
      if (t) await api('kai').patch(`/api/tasks/${t.id}`, { status: 'in_progress' }).catch(() => {});
      return {};
    },
    async setup({ page, state }) { await page.goto(`/tasks?project=${state.ids.projects.launch}`); await visibleText(page, 'Alert rules per environment'); },
    async play({ cam, ctx, page, mark }) {
      mark.hero();
      await pause(1500);
      await cam.click(ctx, page.getByText('Beta feedback triage').filter({ visible: true }).first(), { settle: 2000 });
      const field = page.locator('div').filter({ has: page.getByText('Status', { exact: true }) }).filter({ has: page.getByRole('button', { name: /in progress/i }) }).last();
      await cam.click(ctx, field.getByRole('button', { name: /in progress/i }).first(), { settle: 900 });
      const opt = page.getByRole('button', { name: /in review/i }).or(page.getByRole('option', { name: /in review/i })).or(page.getByRole('menuitem', { name: /in review/i })).filter({ visible: true }).last();
      await cam.click(ctx, opt, { settle: 2000 });
    },
  },

  // ---------------- notifications ----------------
  {
    id: 'notification-popup', phase: 'A', title: 'A notification pops up', feature: 'in-app notification pop-up',
    what: 'While Kai is on the board, Nadia assigns him a task; a small pop-up appears and Kai opens it.', people: ['kai', 'nadia'], as: 'kai',
    async prep({ api, state, theme }) {
      const title = byTheme(theme, 'Write the launch-day status update', 'Check the EU probe dashboards before launch');
      const t = await api('nadia').post('/api/tasks', { project_id: state.ids.projects.launch, title, status: 'todo', priority: 'p1' });
      return { taskId: t.id };
    },
    async setup({ page, state }) { await page.goto(`/tasks?project=${state.ids.projects.launch}`); await visibleText(page, 'Alert rules per environment'); },
    async play({ cam, ctx, page, api, state, data, mark }) {
      await pause(1500);
      await api('nadia').patch(`/api/tasks/${data.taskId}`, { assignee_id: state.sessions.kai.userId });
      const card = page.locator('[data-notification-toast]').filter({ visible: true }).first();
      await cam.beat(3000, 'pop-up shown', () => card.waitFor({ timeout: 20_000 }));
      await cam.hover(ctx, card);
      mark.hero(); await pause(1600);
      await cam.click(ctx, card.locator('button').first(), { settle: 2500 });
    },
  },

  // ---------------- search ----------------
  {
    id: 'quick-find', phase: 'A', title: 'Quick find', feature: 'search',
    what: 'Jonah opens quick find, searches "quiet hours" and opens the match.', people: ['jonah'], as: 'jonah',
    // Starts in #general (a full channel), not the dashboard with its empty "due today" card.
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.general}`); await page.locator('.deft-composer-editor').filter({ visible: true }).last().waitFor(); await pause(1500); },
    async play({ cam, ctx, page, mark }) {
      await cam.key(ctx, 'Control+k', { settle: 700 });
      const input = page.getByPlaceholder('Search anything...');
      await input.waitFor({ timeout: 10_000 });
      await cam.type(ctx, 'quiet hours', { settle: 1200 });
      const hit = page.getByText('Quiet hours setting is hard to find', { exact: false }).filter({ visible: true }).first();
      await cam.beat(1500, 'result shown', () => hit.waitFor({ timeout: 20_000 }));
      mark.hero();
      await cam.click(ctx, hit, { settle: 2500 });
    },
  },

  // ---------------- phone ----------------
  {
    id: 'inbox-phone', phase: 'A', title: 'Notifications on a phone', feature: 'inbox (phone)', devices: ['phone'],
    what: 'Kai checks Notifications on his phone and opens the newest item.', people: ['kai'], as: 'kai',
    async setup({ page }) { await page.goto('/inbox'); await pause(2000); },
    async play({ cam, ctx, page, mark }) {
      mark.hero();
      await pause(1500);
      await cam.scroll(ctx, 3);
      await cam.scroll(ctx, -3);
      const first = page.getByText(/assigned|mentioned|Nadia/i).filter({ visible: true }).first();
      await cam.click(ctx, first, { settle: 2500 });
    },
  },
  ...MORE,
];

export const PEOPLE = Object.keys(people);
