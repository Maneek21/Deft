// Runs proof scenes against a seeded workspace.
// Usage: node run.mjs --base https://localhost:8443 --out ./out --state ./private/state.json [--scenes signin,chat] [--build <sha>]
// The state file holds sessions and tokens: keep it out of anything uploaded.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { Recorder, freshBrowserSessions } from './lib/record.mjs';
import { Session } from './lib/api.mjs';
import { PASSWORD, people, AVATAR_LICENCE } from './people.mjs';
import { usage as aiUsage, deftyTurns } from './lib/ai-usage.mjs';
import * as critical from './scenes/critical.mjs';
import * as talk from './scenes/story-talk.mjs';
import * as work from './scenes/story-work.mjs';
import * as ai from './scenes/story-ai.mjs';
import { MENTION_NOTES } from './scenes/story-ai.mjs';
import * as ai2 from './scenes/story-ai2.mjs';
import * as checks from './scenes/story-checks.mjs';
import * as edges from './scenes/story-edges.mjs';
import * as cases from './scenes/proof-cases.mjs';

// Every scene by name; with no --scenes, the launch-critical slice, then the story by day.
const allScenes = { ...critical.scenes, ...talk.scenes, ...work.scenes, ...ai.scenes, ...ai2.scenes, ...checks.scenes, ...edges.scenes, ...cases.scenes };
const storyDays = ['day1', 'ai1', 'day2', 'ai3', 'day4', 'day5', 'ai6', 'day7', 'ai7', 'day8', 'day9', 'ai9', 'day10', 'ai10', 'phone'];
// Targeted checks after the story; the refresh burst runs in calibration runs (model off) only.
if (process.env.PROOF_REAL_AI !== '1') { storyDays.unshift('crowdjoin'); storyDays.push('refreshburst'); }
const allOrder = [...critical.order, ...storyDays.filter((d) => allScenes[d])];

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : dflt;
};
const BASE = arg('base', 'https://localhost:8443');
const OUT = path.resolve(arg('out', './out'));
const wanted = (arg('scenes', '') || allOrder.join(',')).split(',').map((s) => s.trim()).filter(Boolean);

const STATE = path.resolve(arg('state', path.join(OUT, 'state.json')));
const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
state.password = PASSWORD;

freshBrowserSessions(PASSWORD);

// Sessions saved by the seed may have gone stale; refresh each before the run's API calls use it.
for (const key of Object.keys(people)) {
  const saved = state.sessions[key];
  if (!saved) continue;
  const s = new Session(BASE, { ...people[key], password: PASSWORD }, saved);
  try { await s.refreshSession(); } catch (e) { console.log(`refresh ${key} failed: ${e.message}`); }
  state.sessions[key] = s.toJSON();
}

const rec = new Recorder(OUT, {
  build: arg('build', process.env.PROOF_BUILD ?? 'unknown'),
  base_kind: process.env.PROOF_BASE_KIND ?? 'hosted-config',
  scenes: wanted,
  real_ai: process.env.PROOF_REAL_AI === '1',
  seed_errors: state.errors ?? [],
  avatar_licence: AVATAR_LICENCE,
});
await rec.init();

// Features hosted ships switched off are recorded as "Off by design", not broken.
const offOnHosted = (process.env.PROOF_OFF_BY_DESIGN ?? '').split(',').map((s) => s.trim()).filter(Boolean);
for (const id of offOnHosted) rec.off(id, 'switched off in the hosted 168 settings');

// A stand-in camera and microphone, allowed without a prompt, for voice messages and calls.
// A stray promise rejection in a scene is a failed step, never the end of the whole run.
process.on('unhandledRejection', (e) => { console.log(`unhandled in ${rec.scene}: ${String(e?.message ?? e).slice(0, 300)}`); });

const AI_CEILING = Number(process.env.PROOF_AI_CEILING_USD || 10);
const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
try {
  for (const name of wanted) {
    const scene = allScenes[name];
    if (!scene) { console.log(`unknown scene ${name}`); continue; }
    // Our own stop on model spend: once the running estimate passes the ceiling, the remaining AI scenes are skipped.
    if (process.env.PROOF_REAL_AI === '1' && name.startsWith('ai')) {
      let est = null;
      try { est = aiUsage().total_estimate_usd; } catch (e) { console.log(`usage not read before ${name}: ${String(e.message).slice(0, 120)}`); }
      console.log(`model spend estimate before ${name}: US$${est ?? '?'} (ceiling US$${AI_CEILING})`);
      if (est !== null && est > AI_CEILING) {
        rec.scene = name;
        rec.untestable([`scene.${name}`], `skipped: ceiling (estimate US$${est} passed US$${AI_CEILING})`);
        continue;
      }
    }
    globalThis.PROOF_SCENE = name;
    try {
      await scene({ rec, browser, base: BASE, state, out: OUT });
    } catch (e) {
      rec.scene = name;
      await rec.prove([`scene.${name}`], `scene ${name} ran to the end`, () => { throw e; });
    }
  }
} finally {
  await browser.close();
  // Scenes where Defty was not picked from the mention list (typed "@Defty" instead): not for marketing.
  if (process.env.PROOF_REAL_AI === '1') {
    try { fs.writeFileSync(path.join(OUT, 'defty-tools.json'), JSON.stringify(deftyTurns(), null, 2)); }
    catch (e) { console.log(`defty tools not read: ${String(e.message).slice(0, 160)}`); }
  }
  fs.writeFileSync(path.join(OUT, 'typed-defty.json'), JSON.stringify({ scenes_using_typed_fallback: MENTION_NOTES }, null, 2));
  const summary = await rec.save();
  console.log(JSON.stringify({ counts: summary.counts, passed: summary.checks_passed, failed: summary.checks_failed, launch_critical: summary.launch_critical_failures.length }, null, 2));
}
