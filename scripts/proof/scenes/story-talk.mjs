// Story part A, "talk": days 4, 7 and 9 of the Beacon 2.0 launch.
// Day 4: the standup, Catch Up on a busy channel, a voice message from a phone, the inbox.
// Day 7: a CI hook posting into #eng, a keyword alert, Do Not Disturb.
// Day 9: a scheduled message, a reminder, a calendar event, an @all
// announcement, and a new hire at the seat limit.
import { personaContext, closeWithVideo, say, typeSlow, pause } from '../lib/record.mjs';
import { Session } from '../lib/api.mjs';
import { setSeats } from '../lib/seat.mjs';
import { people } from '../people.mjs';

const REAL_AI = process.env.PROOF_REAL_AI === '1';
const html = (t) => `<p>${t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`;
const expectText = (page, text, timeout = 20_000) => page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout });
const composer = (page) => page.locator('.deft-composer-editor').last();
const api = (state, base, key) => new Session(base, { ...people[key], password: state.password }, state.sessions[key]);
const has = (json, needle) => JSON.stringify(json ?? '').includes(needle);

// Poll an API read until `ok(json)` or give up (bounded: never more than `tries`).
async function until(read, ok, { tries = 20, waitMs = 3000, what = 'condition' } = {}) {
  let last;
  for (let i = 0; i < tries; i += 1) {
    last = await read().catch((e) => ({ error: e.message }));
    if (ok(last)) return last;
    await pause(waitMs);
  }
  throw new Error(`${what} not seen after ${Math.round((tries * waitMs) / 1000)} s`);
}

async function typeAndSend(page, text) {
  const box = composer(page);
  await typeSlow(box, text);
  await page.keyboard.press('Enter');
}

export const order = ['day4', 'day7', 'day9'];

export const scenes = {
  // ---------------- Day 4 ----------------
  async day4({ rec, browser, base, state }) {
    rec.scene = 'day4';
    const { general, launch } = state.ids.spaces;

    // Mei posts her standup in #general on her laptop.
    const mei = await personaContext(browser, rec, { base, person: people.mei, session: state.sessions.mei });
    const standup = 'Standup: yesterday the status page empty states, today the 90-day uptime strip, no blockers.';
    await rec.prove(['chat.post', 'chat.standup'], 'standup posted in #general', async () => {
      await mei.page.goto(`/chat?space=${general}`);
      await say(mei.page, 'Day 4. Mei posts her standup');
      await typeAndSend(mei.page, standup);
      await expectText(mei.page, 'today the 90-day uptime strip');
      await rec.shot(mei.page, { name: 'standup-general', ids: ['chat.post'], persona: 'mei', caption: 'A standup in #general' });
    }, { page: mei.page });
    await closeWithVideo(rec, mei, { name: 'standup', ids: ['chat.post'], persona: 'mei', caption: 'Posting a standup' });

    // Jonah was out for two days: Catch Up reads the launch channel for him.
    const jonah = await personaContext(browser, rec, { base, person: people.jonah, session: state.sessions.jonah });
    await jonah.page.goto(`/chat?space=${launch}`);
    await expectText(jonah.page, 'Multi-region checks are feature-complete').catch(() => {});
    if (REAL_AI) {
      await rec.prove(['ai.catch_up'], 'Catch Up summarises a busy channel', async () => {
        await say(jonah.page, 'Jonah was out for two days. Catch Up reads the channel');
        const done = jonah.page.waitForResponse((r) => r.url().includes('/recap') && r.request().method() === 'POST', { timeout: 120_000 }).catch(() => null);
        await jonah.page.getByRole('button', { name: 'Catch up on this space' }).click();
        const res = await done;
        if (!res?.ok()) throw new Error(`recap answered ${res?.status() ?? 'nothing'}`);
        await jonah.page.getByText('Reading...').waitFor({ state: 'hidden', timeout: 60_000 }).catch(() => {});
        await pause(1200);
        await rec.shot(jonah.page, { name: 'catch-up', ids: ['ai.catch_up'], persona: 'jonah', caption: 'Catch Up on two days of launch chat' });
      }, { page: jonah.page });
    } else {
      rec.untestable('ai.catch_up', 'needs the model: covered in the full story runs');
    }
    await closeWithVideo(rec, jonah, { name: 'catch-up', ids: ['ai.catch_up'], persona: 'jonah', caption: 'Catching up on a busy channel' });

    // A voice message from Jonah's phone (the runner's browser has a stand-in microphone).
    const phone = await personaContext(browser, rec, { base, person: people.jonah, session: state.sessions.jonah, device: 'phone' });
    await phone.context.grantPermissions(['microphone'], { origin: base });
    await rec.prove(['chat.voice'], 'voice message recorded and sent from a phone', async () => {
      const page = phone.page;
      await page.goto(`/chat?space=${launch}`);
      await say(page, 'On the train, Jonah sends a voice note');
      const clips = () => page.locator('[data-message-id]').filter({ hasText: /audio clip/i });
      const before = await clips().count();
      await page.getByRole('button', { name: 'Record voice memo' }).first().click();
      await page.getByRole('button', { name: 'Send voice message' }).waitFor({ timeout: 10_000 });
      await pause(3500);
      await rec.shot(page, { name: 'recording-voice', ids: ['chat.voice'], persona: 'jonah', caption: 'Recording a voice message' });
      await page.getByRole('button', { name: 'Send voice message' }).click();
      await clips().nth(before).waitFor({ timeout: 30_000 });
      await pause(800);
      await rec.shot(page, { name: 'voice-sent', ids: ['chat.voice'], persona: 'jonah', caption: 'A voice message in the channel' });
    }, { page: phone.page });
    await closeWithVideo(rec, phone, { name: 'voice-from-phone', ids: ['chat.voice'], persona: 'jonah', caption: 'A voice message from a phone' });

    // Nadia's inbox in the morning, dark theme (hero), then the same on her phone.
    for (const device of ['desktop', 'phone']) {
      const ctx = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia, device });
      await rec.prove(['inbox.all'], `inbox shows the morning's items (${device})`, async () => {
        await ctx.page.goto('/inbox');
        await ctx.page.waitForLoadState('networkidle').catch(() => {});
        await say(ctx.page, 'One inbox: mentions, DMs, tasks and approvals', 1500);
        await ctx.page.locator('main').first().waitFor();
        await rec.shot(ctx.page, { name: `inbox-${device}`, ids: ['inbox.all'], persona: 'nadia', caption: 'The inbox' });
      }, { page: ctx.page });
      await closeWithVideo(rec, ctx, { name: `inbox-${device}`, ids: ['inbox.all'], persona: 'nadia', caption: 'The inbox' });
    }
  },

  // ---------------- Day 7 ----------------
  async day7({ rec, browser, base, state }) {
    rec.scene = 'day7';
    const { eng, customers, design } = state.ids.spaces;
    const kaiApi = api(state, base, 'kai');

    // CI posts into #eng through an incoming hook (made by an admin; the hook has no page of its own).
    const build = `Build 1482 on main passed: 212 checks green, staging deploy started.`;
    await rec.prove(['integrations.channel_hook'], 'a CI hook posts into #eng', async () => {
      const made = await kaiApi.post(`/api/spaces/${eng}/hooks`, { name: 'CI' });
      if (!made?.url) throw new Error('no hook address returned');
      const res = await fetch(`${base}${made.url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: build }) });
      if (!res.ok) throw new Error(`hook answered ${res.status}`);
      // A form post, the other shape CI tools send.
      const form = new URLSearchParams({ payload: JSON.stringify({ text: 'Build 1483 on main passed: 214 checks green.' }) });
      const res2 = await fetch(`${base}${made.url}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form });
      if (!res2.ok) throw new Error(`hook (form) answered ${res2.status}`);
      // A wrong address is refused.
      const bad = await fetch(`${base}${made.url.replace(/[^/]+$/, 'x'.repeat(24))}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"hi"}' });
      if (bad.ok) throw new Error('a hook address with the wrong key was accepted');
    });
    const kai = await personaContext(browser, rec, { base, person: people.kai, session: state.sessions.kai });
    await rec.prove(['integrations.channel_hook'], 'hook posts show in the channel', async () => {
      await kai.page.goto(`/chat?space=${eng}`);
      await expectText(kai.page, '212 checks green');
      await say(kai.page, 'CI reports straight into #eng');
      await rec.shot(kai.page, { name: 'ci-hook-in-eng', ids: ['integrations.channel_hook'], persona: 'kai', caption: 'CI posts into #eng' });
    }, { page: kai.page });
    await closeWithVideo(rec, kai, { name: 'ci-hook', ids: ['integrations.channel_hook'], persona: 'kai', caption: 'CI posting into a channel' });

    // Nadia sets keyword alerts; a message about Fernhill reaches her inbox without a mention.
    const nadia = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia });
    await rec.prove(['notify.keywords', 'settings.profile'], 'keyword alerts saved in profile settings', async () => {
      const page = nadia.page;
      await page.goto('/settings/profile');
      await page.getByRole('button', { name: 'Availability & notifications' }).or(page.getByRole('tab', { name: 'Availability & notifications' })).first().click();
      await say(page, 'Nadia asks to hear about a key account, without being tagged');
      const field = page.getByPlaceholder('launch, buyer, blocker, invoice');
      await field.fill('');
      await typeSlow(field, 'Fernhill, churn, renewal');
      const saved = page.waitForResponse((r) => /\/api\/auth\/me/.test(r.url()) && r.request().method() === 'PATCH', { timeout: 15_000 }).catch(() => null);
      await page.getByRole('button', { name: /Save profile & preferences/ }).click();
      if (!(await saved)?.ok()) throw new Error('profile save not confirmed');
      await rec.shot(page, { name: 'keyword-alerts', ids: ['notify.keywords'], persona: 'nadia', caption: 'Keyword alerts' });
    }, { page: nadia.page });
    const keywordMsg = 'Fernhill asked about SSO pricing again before their renewal call on Friday.';
    await rec.prove(['notify.keywords', 'inbox.all'], 'a keyword in a channel reaches the inbox', async () => {
      await kaiApi.post(`/api/messages/${customers}`, { content: html(keywordMsg) });
      const nadiaApi = api(state, base, 'nadia');
      await until(() => nadiaApi.get('/api/inbox'), (j) => has(j, 'SSO pricing again'), { what: 'keyword alert in the inbox' });
      await nadia.page.goto('/inbox');
      await expectText(nadia.page, 'SSO pricing again');
      await say(nadia.page, 'The message names Fernhill, so it lands in her inbox');
      await rec.shot(nadia.page, { name: 'keyword-in-inbox', ids: ['notify.keywords'], persona: 'nadia', caption: 'A keyword alert in the inbox' });
    }, { page: nadia.page });
    await closeWithVideo(rec, nadia, { name: 'keyword-alert', ids: ['notify.keywords'], persona: 'nadia', caption: 'Keyword alerts' });

    // Mei turns on Do Not Disturb; a mention still lands in her inbox for later.
    const mei = await personaContext(browser, rec, { base, person: people.mei, session: state.sessions.mei });
    const meiApi = api(state, base, 'mei');
    await rec.prove(['presence.dnd'], 'Do Not Disturb set from profile settings', async () => {
      await mei.page.goto('/settings/profile');
      await mei.page.getByRole('button', { name: 'Availability & notifications' }).or(mei.page.getByRole('tab', { name: 'Availability & notifications' })).first().click();
      await say(mei.page, 'Mei needs two quiet hours for the status page');
      await mei.page.getByRole('button', { name: 'Set DND' }).click();
      await expectText(mei.page, 'DND enabled', 10_000);
      await until(() => meiApi.get('/api/auth/me'), (j) => JSON.stringify(j).includes('\u{1F319}'), { tries: 10, waitMs: 1500, what: 'DND on the profile' });
      await rec.shot(mei.page, { name: 'dnd-set', ids: ['presence.dnd'], persona: 'mei', caption: 'Do Not Disturb on' });
    }, { page: mei.page });
    const quiet = 'when you are back, can you check the dark mode contrast on the uptime strip?';
    await rec.prove(['presence.dnd', 'inbox.mentions'], 'a mention during DND waits in the inbox', async () => {
      const nadiaApi = api(state, base, 'nadia');
      await nadiaApi.post(`/api/messages/${design}`, { content: `<p><@${state.sessions.mei.userId}|Mei Lin Zhang> ${quiet}</p>` });
      await until(() => meiApi.get('/api/inbox'), (j) => has(j, 'dark mode contrast'), { what: 'mention in the inbox during DND' });
      await mei.page.goto('/inbox?tab=mentions');
      await expectText(mei.page, 'dark mode contrast');
      await rec.shot(mei.page, { name: 'mention-waits-during-dnd', ids: ['presence.dnd'], persona: 'mei', caption: 'Mentions wait in the inbox during Do Not Disturb' });
    }, { page: mei.page });
    await meiApi.patch('/api/users/dnd', { enabled: false }).catch(() => {});
    await closeWithVideo(rec, mei, { name: 'do-not-disturb', ids: ['presence.dnd'], persona: 'mei', caption: 'Do Not Disturb' });
  },

  // ---------------- Day 9 ----------------
  async day9({ rec, browser, base, state }) {
    rec.scene = 'day9';
    const { launch, general } = state.ids.spaces;
    const jonahApi = api(state, base, 'jonah');
    const kaiApi = api(state, base, 'kai');

    // Scheduled send: one from the composer (for the picture), one due in about a minute (to see it arrive).
    const jonah = await personaContext(browser, rec, { base, person: people.jonah, session: state.sessions.jonah });
    const dueSoon = 'Press kit is live: logos, screenshots and the founder quote are in the Brand drive.';
    await rec.prove(['chat.schedule_send'], 'a message scheduled from the composer', async () => {
      const page = jonah.page;
      await page.goto(`/chat?space=${launch}`);
      await say(page, 'Day 9. Jonah queues the embargo note for the morning');
      await typeSlow(composer(page), 'Embargo lifts at 13:00 UTC today. Posts go out in this order: blog, newsletter, socials.');
      await page.getByTitle('Schedule send').click();
      await rec.shot(page, { name: 'schedule-menu', ids: ['chat.schedule_send'], persona: 'jonah', caption: 'Schedule send' });
      await page.getByRole('button', { name: 'Tomorrow 9:00 AM' }).click();
      await page.waitForFunction(() => (document.querySelector('.deft-composer-editor')?.textContent ?? '').trim() === '', null, { timeout: 10_000 });
      const list = await jonahApi.get('/api/scheduled-messages');
      if (!has(list, 'Embargo lifts at 13:00 UTC')) throw new Error('not in the scheduled list');
      await jonahApi.post('/api/scheduled-messages', { space_id: launch, content: html(dueSoon), scheduled_for: new Date(Date.now() + 70_000).toISOString() });
    }, { page: jonah.page });

    // One reminder due in about a minute (set through the API), to see a reminder fire.
    await kaiApi.post('/api/reminders', { content: 'Check the EU-west probe dashboard before the 15:00 deploy', remind_at: new Date(Date.now() + 65_000).toISOString() }).catch((e) => console.log(`reminder api: ${e.message}`));
    // Kai sets a reminder on a message.
    const kai = await personaContext(browser, rec, { base, person: people.kai, session: state.sessions.kai });
    await rec.prove(['reminders.message'], 'a reminder set on a message', async () => {
      const page = kai.page;
      await page.goto(`/chat?space=${launch}`);
      const row = page.locator('[data-message-id]').filter({ hasText: 'Multi-region checks are feature-complete' }).last();
      await row.scrollIntoViewIfNeeded();
      await row.hover();
      await row.getByRole('button', { name: 'More message actions' }).click();
      await page.getByText('Remind me', { exact: true }).last().click();
      await page.getByText('In 20 minutes', { exact: true }).last().waitFor({ timeout: 10_000 });
      await rec.shot(page, { name: 'remind-me', ids: ['reminders.message'], persona: 'kai', caption: 'Remind me about a message' });
      const made = page.waitForResponse((r) => /\/api\/reminders$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 15_000 }).catch(() => null);
      const in20 = page.getByText('In 20 minutes', { exact: true }).last();
      await in20.scrollIntoViewIfNeeded().catch(() => {});
      await in20.click({ timeout: 5000 }).catch(() => in20.dispatchEvent('click'));
      const res = await made;
      if (!res?.ok()) throw new Error(`reminder answered ${res?.status() ?? 'nothing'}`);
    }, { page: kai.page });

    // Nadia adds the go/no-go meeting to the calendar.
    const nadia = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia });
    await rec.prove(['calendar.create_event'], 'an event created on the calendar', async () => {
      const page = nadia.page;
      await page.goto('/calendar');
      await say(page, 'Nadia books the go/no-go meeting');
      await page.getByRole('button', { name: /New event/ }).first().click();
      await typeSlow(page.getByPlaceholder('Event title'), 'Beacon 2.0 go/no-go');
      const d = new Date(Date.now() + 86_400_000);
      const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      await page.locator('input[type="date"]').first().fill(ymd);
      await page.locator('input[type="time"]').first().fill('16:00');
      await page.locator('input[type="time"]').nth(1).fill('16:30').catch(() => {});
      await page.getByPlaceholder('Add description').fill('Checklist: multi-region checks, status pages, alert rules, pricing page, press kit.').catch(() => {});
      await rec.shot(page, { name: 'new-event', ids: ['calendar.create_event'], persona: 'nadia', caption: 'A new calendar event' });
      const made = page.waitForResponse((r) => /\/api\/events/.test(r.url()) && r.request().method() === 'POST', { timeout: 15_000 }).catch(() => null);
      await page.locator('form button[type="submit"]').last().click();
      const res = await made;
      if (!res?.ok()) throw new Error(`event answered ${res?.status() ?? 'nothing'}`);
      await page.keyboard.press('Escape').catch(() => {});
      await pause(800);
      await rec.shot(page, { name: 'calendar-week', ids: ['calendar.view'], persona: 'nadia', caption: 'The launch week on the calendar' });
    }, { page: nadia.page });

    // @all in #general: every member hears it, even with the channel on mentions only.
    const announce = 'Launch is go for Thursday 15:00 UTC. Thank you, everyone.';
    await rec.prove(['chat.broadcast_all', 'inbox.mentions'], '@all reaches every member\'s inbox', async () => {
      const page = nadia.page;
      await page.goto(`/chat?space=${general}`);
      const box = composer(page);
      await typeSlow(box, '@all');
      await pause(600);
      await page.keyboard.press('Escape'); // keep "@all" as typed, close any suggestion list
      await box.pressSequentially(` ${announce}`, { delay: 18 });
      await page.keyboard.press('Enter');
      await expectText(page, 'Launch is go for Thursday');
      await rec.shot(page, { name: 'announce-all', ids: ['chat.broadcast_all'], persona: 'nadia', caption: 'An announcement to everyone' });
      const meiApi = api(state, base, 'mei');
      await until(() => meiApi.get('/api/inbox'), (j) => has(j, 'Launch is go for Thursday'), { what: '@all in a member\'s inbox' });
    }, { page: nadia.page });

    // A new hire at the seat limit: refused with a way to buy seats, then allowed once a seat is added.
    const seatState = process.env.PROOF_SEAT_STATE;
    if (!seatState) rec.untestable('billing.seat_limit', 'seat state not passed to the scenes');
    else {
      await rec.prove(['billing.seat_limit', 'members.invite'], 'an invite at the seat limit is refused, then allowed after adding a seat', async () => {
        const page = nadia.page;
        await page.goto('/settings/members');
        await expectText(page, 'paid seats in use');
        await say(page, 'Rosa joins next week as support lead');
        await rec.shot(page, { name: 'seats-in-use', ids: ['billing.seat_limit'], persona: 'nadia', caption: 'Seats in use' });
        await page.getByRole('button', { name: /Invite teammate|^Invite$/ }).first().click();
        await typeSlow(page.getByPlaceholder('name@company.com'), 'rosa@quillmoss.example');
        await page.getByRole('button', { name: 'Generate' }).click();
        await expectText(page, 'paid seats are in use', 15_000);
        await say(page, 'Every paid seat is taken, so the invite waits');
        await rec.shot(page, { name: 'seat-limit-refusal', ids: ['billing.seat_limit'], persona: 'nadia', caption: 'At the seat limit' });
        setSeats(seatState, 5);
        let ok = false;
        for (let i = 0; i < 4 && !ok; i += 1) {
          await pause(12_000); // the app re-reads its seat count at most every 10 s after a refusal
          await page.getByRole('button', { name: 'Generate' }).click();
          ok = await page.getByText(/Invite link for/).first().waitFor({ timeout: 8000 }).then(() => true, () => false);
          if (!ok && !(await page.getByRole('button', { name: 'Generate' }).isVisible())) break;
        }
        if (!ok) throw new Error('invite still refused after adding a seat');
        await rec.shot(page, { name: 'invite-after-seat', ids: ['members.invite'], persona: 'nadia', caption: 'Invite link for a new hire' });
      }, { page: nadia.page });
    }

    // The due-soon scheduled message and reminder should have arrived by now.
    await rec.prove(['chat.schedule_send'], 'a scheduled message is posted at its time', async () => {
      await until(() => jonahApi.get(`/api/messages/${launch}?limit=30`), (j) => has(j, 'Press kit is live'), { tries: 30, waitMs: 5000, what: 'scheduled message in the channel' });
      await jonah.page.goto(`/chat?space=${launch}`);
      await expectText(jonah.page, 'Press kit is live');
      await rec.shot(jonah.page, { name: 'scheduled-arrived', ids: ['chat.schedule_send'], persona: 'jonah', caption: 'A scheduled message, posted on time' });
    }, { page: jonah.page });
    await rec.prove(['reminders.fire', 'inbox.all'], 'a reminder fires into the inbox', async () => {
      // A fired reminder is an Updates item in the inbox (kind "system"), not a "needs you" one.
      await until(() => kaiApi.get('/api/inbox?kind=system'), (j) => has(j, 'EU-west probe dashboard'), { tries: 30, waitMs: 5000, what: 'reminder in the inbox' });
      // What Kai sees when it fires: the default inbox and its count, then the Updates view.
      const countDefault = await kaiApi.get('/api/inbox?count_only=1').catch(() => null);
      const inDefaultApi = has(await kaiApi.get('/api/inbox').catch(() => ({})), 'EU-west probe dashboard');
      await kai.page.goto('/inbox');
      await kai.page.waitForLoadState('networkidle').catch(() => {});
      const inDefaultView = await kai.page.getByText('EU-west probe dashboard').first().isVisible().catch(() => false);
      await rec.shot(kai.page, { name: 'reminder-default-inbox', ids: ['reminders.fire'], persona: 'kai', caption: 'The inbox when a reminder fires' });
      await kai.page.getByRole('button', { name: /Updates/ }).first().click().catch(() => {});
      await expectText(kai.page, 'EU-west probe dashboard');
      await rec.shot(kai.page, { name: 'reminder-fired', ids: ['reminders.fire'], persona: 'kai', caption: 'A reminder, on time' });
      return `default inbox api: ${inDefaultApi}, default view: ${inDefaultView}, badge count: ${JSON.stringify(countDefault)}`;
    }, { page: kai.page });

    await closeWithVideo(rec, jonah, { name: 'schedule-send', ids: ['chat.schedule_send'], persona: 'jonah', caption: 'Scheduling a message' });
    await closeWithVideo(rec, kai, { name: 'reminder', ids: ['reminders.message'], persona: 'kai', caption: 'A reminder on a message' });
    await closeWithVideo(rec, nadia, { name: 'event-announce-seats', ids: ['calendar.create_event', 'chat.broadcast_all', 'billing.seat_limit'], persona: 'nadia', caption: 'Go/no-go, an announcement and a new hire' });
  },
};
