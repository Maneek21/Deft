// Many random trials of apps/web/test/mounted/shared-editing-kinds.ts at once, counted. For this evidence branch only.
//   node --import tsx <this file> <group | failing | quiet> <how many> <first seed>      from apps/web
import { createRequire } from 'node:module';
import { appendFileSync } from 'node:fs';
import path from 'node:path';

const web = process.cwd();
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const [group, howMany, first] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])];

const result = await build({
  stdin: { contents: `import * as kinds from './test/mounted/shared-editing-kinds'; import * as quiet from './test/mounted/shared-editing-quiet'; Object.assign(window, kinds, quiet);`, resolveDir: web, loader: 'tsx' },
  bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
  banner: { js: 'var process = { env: {} }; var __name = (value) => value;' },
  alias: { '@': path.join(web, 'src'), 'node:crypto': path.join(web, 'test/mounted/random-int.ts') },
  define: { 'process.env.NODE_ENV': '"test"' },
});
const browser = await chromium.launch({ headless: true });

/** The answers of `call(first seed, count)` for all seeds, in a new tab every 200, so that nothing adds up. */
async function all(call) {
  const answers = [];
  let tab = null;
  for (let from = first; from < first + howMany; from += 20) {
    if ((from - first) % 200 === 0) {
      await tab?.close();
      tab = await browser.newPage();
      await tab.route('**/*', (route) => (route.request().url() === 'http://localhost/' ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }) : route.abort()));
      await tab.goto('http://localhost/');
      await tab.addScriptTag({ content: result.outputFiles[0].text });
    }
    answers.push(await tab.evaluate(call, [from, Math.min(20, first + howMany - from), group]));
  }
  return answers;
}

const summary = { group, from: first, trials: howMany };
let isRight = true;
if (group === 'failing') {
  const parts = await all(([from, count]) => window.failingTrials(from, count));
  Object.assign(summary, { failed: parts.reduce((sum, one) => sum + one.failed, 0), bad: parts.flatMap((one) => one.bad) });
  isRight = summary.failed > 0 && summary.bad.length === 0;
} else if (group === 'log') {
  // The steps of single trials, with the repair: node … log 1 1, with SEEDS="everyone:301818 undo:200464".
  const [logs] = await all(() => 0).then(async () => {
    const tab = browser.contexts().flatMap((context) => context.pages()).at(-1);
    return [await tab.evaluate((seeds) => seeds.map((one) => {
      const [which, seed] = one.split(':');
      return { one, repaired: window.trial(Number(seed), which, true, true), without: window.trial(Number(seed), which, false, true) };
    }), process.env.SEEDS.split(' '))];
  });
  for (const { one, repaired, without } of logs) {
    for (const [name, { log, problems }] of [['with', repaired], ['without', without]]) console.log(`##### ${one} ${name} ${JSON.stringify(problems)}\n${log}`);
  }
} else if (group === 'cases') {
  // The fixed cases of an undo end as they do without the repair.
  const [ends] = await all(async () => {
    const found = [];
    for (const { name, expect } of window.cases) if (name.startsWith('taking back')) found.push({ name, expect, without: (await window.run(name, false)).saved });
    return found;
  });
  summary.cases = ends;
  isRight = ends.length === 2 && ends.every(({ expect, without }) => expect === without);
} else if (group === 'quiet') {
  summary.bad = (await all(([from, count]) => window.quietTrials(from, count))).flat();
  isRight = summary.bad.length === 0;
} else {
  // Like compare(), and also which seeds lost more in a round that everybody began and worked the same way in.
  const done = (await all(([from, count, which]) => Array.from({ length: count }, (_, i) => {
    const [without, repaired] = [window.trial(from + i, which, false), window.trial(from + i, which, true)];
    const total = (problems) => Object.values(problems).reduce((sum, one) => sum + one, 0);
    let worse = Boolean(repaired.problems.broken);
    let losesMore = false;
    for (let round = 0; round < repaired.rounds.length && repaired.rounds[round].actions === without.rounds[round]?.actions; round += 1) {
      const [a, b] = [without.rounds[round].problems, repaired.rounds[round].problems];
      worse ||= total(b) > total(a);
      losesMore ||= (b.lost ?? 0) > (a.lost ?? 0);
    }
    return { seed: from + i, without: without.problems, repaired: repaired.problems, worse, losesMore };
  }))).flat();
  const seeds = (which, problem) => done.filter((one) => one[which][problem]).length;
  for (const problem of ['lost', 'doubled', 'twice', 'returned', 'order', 'place', 'format', 'apart', 'broken']) summary[problem] = `${seeds('without', problem)} > ${seeds('repaired', problem)}`;
  summary.letters = ['without', 'repaired'].map((which) => done.reduce((sum, one) => sum + (one[which].lost ?? 0), 0)).join(' > ');
  summary.worse = done.filter(({ worse }) => worse).map(({ seed, without, repaired }) => ({ seed, without, repaired }));
  summary.moreLost = done.filter(({ without, repaired }) => (repaired.lost ?? 0) > (without.lost ?? 0)).map(({ seed, without, repaired }) => ({ seed, without: without.lost ?? 0, repaired: repaired.lost }));
  summary.losesMore = done.filter(({ losesMore }) => losesMore).map(({ seed, without, repaired }) => ({ seed, without, repaired }));
  isRight = seeds('repaired', 'apart') + seeds('repaired', 'broken') === 0 && summary.losesMore.length === 0;
}
await browser.close();
console.log(JSON.stringify(summary, null, 1));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\`\`\`json\n${JSON.stringify(summary)}\n\`\`\`\n`);
if (!isRight) process.exitCode = 1;
