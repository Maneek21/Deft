// Targeted checks that run after the story, so they cannot spoil its scenes.
// Refresh burst: twelve people behind one network address whose sessions all refresh in the same minute
// (as when a team signs in together and their access tokens run out together). They sign in near the start
// of the run ("crowdjoin") and open Deft together at the end, once their 15-minute access tokens have expired.
// They join as guests in #general, so they take no paid seats and the story's seat checks are unchanged. Records every
// /api/auth/refresh answer, what each person's screen shows, whether it recovers by itself within
// two minutes, whether one reload fixes it, and whether anyone is signed out. Made-up people only.
import fs from 'node:fs';
import path from 'node:path';
import { pause, personaContext, closeWithVideo } from '../lib/record.mjs';
import { Session, sharedSession, inviteTokenFrom } from '../lib/api.mjs';
import { people } from '../people.mjs';

const CROWD = ['Ama Owusu', 'Bram Vos', 'Chen Yu', 'Dara Flynn', 'Elif Kaya', 'Femi Adeyemi',
  'Greta Lind', 'Hiro Tanaka', 'Ines Duarte', 'Jonas Weber', 'Kemi Bello', 'Luca Moretti'];

async function screenState(page) {
  if (/\/(login|signin)/.test(new URL(page.url()).pathname)) return 'signed-out';
  if (await page.getByText('Reconnecting to Deft').first().isVisible().catch(() => false)) return 'reconnecting';
  if (await page.locator('.deft-composer-editor').last().isVisible().catch(() => false)) return 'ok';
  // A guest may not get a message box in every channel: the workspace's own navigation counts as signed in and working.
  if (await page.getByRole('link', { name: /^Chat/ }).first().isVisible().catch(() => false)) return 'ok';
  return 'other';
}

let CROWD_JOINED = []; // { person, s, signedInAt }

export const scenes = {
  // Does the @-mention list offer Defty in a new workspace? (Model not needed: only the list is checked.)
  async deftymention({ rec, browser, base, state, out }) {
    rec.scene = 'deftymention';
    const nadia = sharedSession(state, base, 'nadia', people.nadia);
    const ctx = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia });
    await rec.prove(['chat.mention_defty'], 'the @-mention list offers Defty', async () => {
      const raw = await nadia.raw('GET', '/api/native-mentions/search?q=Defty');
      const found = raw.json ?? {};
      const caps = await nadia.raw('GET', '/api/native-mentions/capabilities');
      fs.writeFileSync(path.join(out, 'defty-mention-search.json'), JSON.stringify({ at: new Date().toISOString(), workspace: 'brand-new (seed only, before any story scene)',
        request: 'GET /api/native-mentions/search?q=Defty (as the owner)', status: raw.status, body: raw.json, capabilities: caps.json }, null, 2));
      await ctx.page.goto(`/chat?space=${state.ids.spaces.launch}`);
      const box = ctx.page.locator('.deft-composer-editor').last();
      await box.click();
      await box.pressSequentially('@Defty', { delay: 60 });
      await pause(3000);
      await rec.shot(ctx.page, { name: 'mention-list-defty', ids: ['chat.mention_defty'], persona: 'nadia', caption: 'Typing @Defty in a channel' });
      const offered = await ctx.page.getByRole('option', { name: /Defty/i }).first().isVisible().catch(() => false);
      const labels = (found?.items ?? []).map((i) => i.label).join(', ');
      if (!offered) throw new Error(`not offered; search answered ${(found?.items ?? []).length} item(s)${labels ? ` (${labels})` : ''}`);
      return `offered; search: ${labels}`;
    }, { page: ctx.page });
    await closeWithVideo(rec, ctx, { name: 'mention-list-defty', ids: ['chat.mention_defty'], persona: 'nadia', caption: 'Mentioning Defty' });
  },
  async crowdjoin({ rec, base, state }) {
    rec.scene = 'crowdjoin';
    const nadia = sharedSession(state, base, 'nadia', people.nadia);
    const general = state.ids.spaces.general;
    await rec.prove(['auth.refresh_burst'], 'twelve guests join and sign in together', async () => {
      for (const name of CROWD) {
        const key = name.split(' ')[0].toLowerCase();
        const person = { key, name, email: `${key}@studio-guests.example`, password: state.password };
        const invite = await nadia.post('/api/members/invite', { email: person.email, role: 'guest' });
        const s = new Session(base, person);
        await s.acceptInvite(inviteTokenFrom(invite.invite_url));
        await s.patch('/api/auth/onboarding', { profile_set: true }).catch(() => {});
        await s.patch('/api/auth/onboarding', { completed: true }).catch(() => {});
        // A new guest may already be in #general (the workspace adds them); that is fine.
        if (general) await nadia.post(`/api/spaces/${general}/members`, { user_id: s.userId }).catch((e) => { if (e.status !== 409) throw e; });
        CROWD_JOINED.push({ person, s, signedInAt: Date.now() });
      }
    });
  },

  async refreshburst({ rec, browser, base, state }) {
    rec.scene = 'refreshburst';
    const general = state.ids.spaces.general;
    const crowd = CROWD_JOINED;
    const result = { what: 'twelve people, one address, access tokens expired together, all open Deft in the same minute', people: [], refresh_statuses: {}, summary: {} };
    if (crowd.length < 11) { rec.untestable(['auth.refresh_burst'], `only ${crowd.length} of 12 joined`); return; }
    // Wait until every access token (15 minutes) has run out.
    const waitMs = Math.max(0, Math.max(...crowd.map((c) => c.signedInAt)) + 15.5 * 60_000 - Date.now());
    if (waitMs) { console.log(`refresh burst: waiting ${Math.round(waitMs / 1000)} s for the access tokens to expire`); await pause(waitMs); }

    // Each person in their own browser (no shared tabs). All twelve load Deft at the same moment;
    // each one's access token has expired, so each must refresh.
    const open = [];
    let t0 = 0;
    await rec.prove(['auth.refresh_burst'], 'twelve refreshes in the same minute (measurement)', async () => {
      for (const { person, s } of crowd) {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, baseURL: base, ignoreHTTPSErrors: true, colorScheme: 'light', locale: 'en-US', timezoneId: 'Europe/London' });
        await context.addInitScript(({ access, refresh }) => {
          try {
            if (!localStorage.getItem('proof-seeded')) {
              localStorage.setItem('deft-access-token', access);
              localStorage.setItem('deft-refresh-token', refresh);
              localStorage.setItem('deft-theme', 'light');
              localStorage.setItem('proof-seeded', '1');
            }
          } catch {}
        }, { access: s.access, refresh: s.refresh });
        const page = await context.newPage();
        const statuses = [];
        page.on('response', (r) => { try { if (new URL(r.url()).pathname === '/api/auth/refresh') statuses.push(r.status()); } catch {} });
        open.push({ person, context, page, statuses });
      }
      t0 = Date.now();
      await Promise.all(open.map((o) => o.page.goto(general ? `/chat?space=${general}` : '/chat').catch(() => {})));
      await pause(10_000);
      for (const o of open) o.after_burst = await screenState(o.page);
      const worst = open.find((o) => o.after_burst === 'reconnecting') ?? open.find((o) => o.after_burst === 'signed-out');
      if (worst) await rec.shot(worst.page, { name: 'refresh-burst-worst', ids: ['auth.refresh_burst'], persona: worst.person.key, caption: 'What a person sees when the refresh is refused' });
      const fine = open.find((o) => o.after_burst === 'ok');
      if (fine) await rec.shot(fine.page, { name: 'refresh-burst-ok', ids: ['auth.refresh_burst'], persona: fine.person.key, caption: 'A person whose refresh went through' });

      // Recovery without a reload: look every 10 s for up to 2 minutes.
      const stuck = open.filter((o) => o.after_burst !== 'ok');
      for (let i = 0; i < 12 && stuck.some((o) => !o.recovered_s); i += 1) {
        await pause(10_000);
        for (const o of stuck) if (!o.recovered_s && (await screenState(o.page)) === 'ok') o.recovered_s = Math.round((Date.now() - t0) / 1000);
      }
      for (const o of stuck) {
        o.after_2_min = await screenState(o.page);
        if (o.after_2_min !== 'ok') {
          await o.page.reload().catch(() => {});
          await pause(8000);
          o.after_reload = await screenState(o.page);
        }
      }
      const stillBad = stuck.find((o) => o.after_reload && o.after_reload !== 'ok');
      if (stillBad) await rec.shot(stillBad.page, { name: 'refresh-burst-after-reload', ids: ['auth.refresh_burst'], persona: stillBad.person.key, caption: 'After one reload' });

      for (const o of open) {
        result.people.push({ person: o.person.key, refresh_statuses: [...o.statuses], after_burst: o.after_burst, recovered_without_reload_s: o.recovered_s ?? null, after_2_min: o.after_2_min ?? o.after_burst, after_reload: o.after_reload ?? null });
        for (const st of o.statuses) result.refresh_statuses[st] = (result.refresh_statuses[st] ?? 0) + 1;
      }
      const count = (f) => result.people.filter(f).length;
      result.summary = {
        refreshes: Object.values(result.refresh_statuses).reduce((a, b) => a + b, 0),
        refused_429: result.refresh_statuses[429] ?? 0,
        screen_after_burst: { ok: count((p) => p.after_burst === 'ok'), reconnecting: count((p) => p.after_burst === 'reconnecting'), signed_out: count((p) => p.after_burst === 'signed-out'), other: count((p) => p.after_burst === 'other') },
        recovered_by_itself_within_2_min: count((p) => p.after_burst !== 'ok' && p.recovered_without_reload_s !== null),
        fixed_by_one_reload: count((p) => p.after_reload === 'ok'),
        still_not_ok_after_reload: count((p) => p.after_reload && p.after_reload !== 'ok'),
        signed_out_at_end: count((p) => (p.after_reload ?? p.after_2_min) === 'signed-out'),
        note: 'The run itself also refreshes now and then from the same address, so a refusal can land on any of the twelve.',
      };
      fs.writeFileSync(path.join(rec.out, 'refresh-burst.json'), `${JSON.stringify(result, null, 2)}\n`);
      console.log(`refresh burst: ${JSON.stringify(result.summary)}`);
      return JSON.stringify(result.summary);
    });
    for (const o of open) await o.context.close().catch(() => {});
  },
};
