// Story part C, "AI", continued: Defty's hero moments on days 7, 9 and 10, then the phone captures.
// Day 7: Kai asks Defty to sum up the CI and incident traffic in #eng.
// Day 9: Nadia asks Defty for a go/no-go brief for the launch.
// Day 10: Mei asks the Knowledge page what the launch retro says.
// Phone: the main screens at 390x844, kept in light and dark.
// Model turns run only when the run's options turn the model on.
import { personaContext, closeWithVideo, say, typeSlow, pause } from '../lib/record.mjs';
import { people } from '../people.mjs';
import { askDefty } from './story-ai.mjs';

const REAL_AI = process.env.PROOF_REAL_AI === '1';
const NEEDS_MODEL = 'needs the model: covered in the full story runs';

export const scenes = {
  // ---------------- Day 7 (AI) ----------------
  async ai7({ rec, browser, base, state }) {
    rec.scene = 'ai7';
    if (!REAL_AI) { rec.untestable(['defty.ci_summary'], NEEDS_MODEL); return; }
    const kai = await personaContext(browser, rec, { base, person: people.kai, session: state.sessions.kai });
    await rec.prove(['defty.ci_summary', 'ai.real'], 'Defty sums up the build traffic in #eng', async () => {
      await kai.page.goto(`/chat?space=${state.ids.spaces.eng}`);
      await say(kai.page, 'Day 7. Kai asks Defty what CI said today');
      await askDefty({ page: kai.page, state, base, asker: 'kai', spaceId: state.ids.spaces.eng,
        question: 'sum up what CI posted here today: which builds failed, which passed, and is anything still red?' });
      await rec.shot(kai.page, { name: 'defty-ci-summary', ids: ['defty.ci_summary'], persona: 'kai', caption: 'Defty sums up the builds' });
    }, { page: kai.page });
    await closeWithVideo(rec, kai, { name: 'defty-ci-summary', ids: ['defty.ci_summary'], persona: 'kai', caption: 'Asking Defty about the builds' });
  },

  // ---------------- Day 9 (AI) ----------------
  async ai9({ rec, browser, base, state }) {
    rec.scene = 'ai9';
    if (!REAL_AI) { rec.untestable(['defty.brief'], NEEDS_MODEL); return; }
    const nadia = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia });
    await rec.prove(['defty.brief', 'ai.real'], 'Defty writes a go/no-go brief for the launch', async () => {
      await nadia.page.goto(`/chat?space=${state.ids.spaces.launch}`);
      await say(nadia.page, 'Day 9. Nadia asks Defty for the go/no-go picture');
      await askDefty({ page: nadia.page, state, base, asker: 'nadia', spaceId: state.ids.spaces.launch,
        question: 'give me a short go/no-go brief for Wednesday\'s launch: open P0 and P1 tasks with owners, anything blocked, and your call.' });
      await rec.shot(nadia.page, { name: 'defty-go-no-go', ids: ['defty.brief'], persona: 'nadia', caption: 'A go/no-go brief from Defty' });
    }, { page: nadia.page });
    await closeWithVideo(rec, nadia, { name: 'defty-go-no-go', ids: ['defty.brief'], persona: 'nadia', caption: 'Go/no-go with Defty' });
  },

  // ---------------- Day 10 (AI) ----------------
  async ai10({ rec, browser, base, state }) {
    rec.scene = 'ai10';
    const mei = await personaContext(browser, rec, { base, person: people.mei, session: state.sessions.mei });
    const { page } = mei;
    // The ask box is there either way; the answer needs the model.
    await rec.prove(['knowledge.ask_box'], 'the Knowledge page offers an ask box', async () => {
      await page.goto('/knowledge');
      await page.getByPlaceholder('Ask what the workspace knows...').waitFor({ timeout: 20_000 });
    }, { page });
    if (REAL_AI) {
      await rec.prove(['knowledge.ask', 'ai.real'], 'Knowledge answers from the retro', async () => {
        await say(page, 'Day 10. Mei asks what the retro says');
        const box = page.getByPlaceholder('Ask what the workspace knows...');
        await typeSlow(box, 'What did the Beacon 2.0 launch retro say we should keep and change?');
        const answered = page.waitForResponse((r) => r.url().includes('/api/wiki/ask'), { timeout: 120_000 }).catch(() => null);
        await page.keyboard.press('Enter');
        const res = await answered;
        if (!res) throw new Error('no answer request seen');
        if (!res.ok()) throw new Error(`ask returned ${res.status()}`);
        await pause(3000);
        await rec.shot(page, { name: 'knowledge-answer', ids: ['knowledge.ask'], persona: 'mei', caption: 'Asking what the workspace knows' });
      }, { page });
    } else {
      rec.untestable(['knowledge.ask'], NEEDS_MODEL);
    }
    await closeWithVideo(rec, mei, { name: 'knowledge-ask', ids: ['knowledge.ask'], persona: 'mei', caption: 'Asking the workspace' });
  },

  // ---------------- Phone ----------------
  async phone({ rec, browser, base, state }) {
    rec.scene = 'phone';
    const nadia = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia, device: 'phone' });
    const { page } = nadia;
    const screens = [
      ['phone-launch-channel', `/chat?space=${state.ids.spaces.launch}`, 'The launch channel on a phone'],
      ['phone-inbox', '/inbox', 'The inbox on a phone'],
      ['phone-board', `/tasks?project=${state.ids.projects.launch}`, 'The launch board on a phone'],
      ['phone-launch-plan', state.ids.docs.plan ? `/d/${state.ids.docs.plan}` : null, 'The launch plan on a phone'],
      ['phone-knowledge', '/knowledge', 'Knowledge on a phone'],
      ['phone-calendar', '/calendar', 'The calendar on a phone'],
    ];
    for (const [name, route, caption] of screens) {
      if (!route) continue;
      await rec.prove(['mobile.web'], `${caption}`, async () => {
        await page.goto(route);
        await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
        await pause(1500);
        if (/\/(login|signin)/.test(page.url())) throw new Error('sent to sign-in');
        await rec.shot(page, { name, ids: ['mobile.web'], persona: 'nadia', caption, hero: true });
      }, { page });
    }
    await closeWithVideo(rec, nadia, { name: 'phone-tour', ids: ['mobile.web'], persona: 'nadia', caption: 'Deft on a phone' });
  },
};
