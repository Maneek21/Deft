// Runs the named stories one after the other, each on a fresh install, and writes <out>/<story>/ with photos, videos
// and result.json. A story that fails does not stop the next one; the exit code is 1 when any check failed.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { launch } from './browser.mjs';
import { makeCompany } from './company.mjs';
import { createContext } from './context.mjs';
import { prepareDatabase, startInstall } from './install.mjs';
import { ENGINE, HERE, folderOf, option, plain, storyNames } from './lib.mjs';

const LIMIT_MIN = 6;
const app = path.resolve(option('app'));
const out = path.resolve(option('out'));
const known = storyNames();
const names = (option('stories', '').trim() || known.join(' ')).split(/\s+/);
const wrong = names.filter((name) => !known.includes(name));
if (wrong.length || !known.length) throw new Error(`No such story: ${wrong.join(', ')}. There is: ${known.join(', ')}`);
if (!process.env.TZ) throw new Error('TZ is not set; start this with run.sh');
const fromApp = createRequire(path.join(app, 'package.json'));
const browserType = fromApp('playwright')[ENGINE];
const { expect } = fromApp('playwright/test');

let stray = null;
process.on('unhandledRejection', (error) => { if (stray) stray(error); else { console.error(plain(error)); process.exitCode = 1; } });

async function runStory(name) {
  const began = Date.now();
  const folder = path.join(out, folderOf(name));
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const work = path.join(app, '..', `story-${name}`);
  rmSync(work, { recursive: true, force: true });
  const result = { name: folderOf(name), title: name, hosted: false, checks: [], photos: [], videos: [] };
  const fail = (what, error) => {
    result.checks.push({ what, pass: false, detail: plain(error).split('\n').slice(0, 4).join(' ').slice(0, 500) });
    console.log(`FAIL ${what} (${result.checks.at(-1).detail})`);
  };
  console.log(`\n== ${name}, ${ENGINE}`);
  let install;
  let context;
  let browsers = [];
  let timer;
  const all = async () => {
    const story = await import(new URL(`./stories/${name}.mjs`, import.meta.url));
    if (typeof story.title !== 'string' || typeof story.run !== 'function') throw new Error('A story exports title, hosted, setup and run');
    Object.assign(result, { title: ENGINE === 'chromium' ? story.title : `${story.title} (${ENGINE})`, hosted: story.hosted === true });
    install = await startInstall({ app, hosted: result.hosted, logs: path.join(work, 'logs') });
    const { sessions, company } = await makeCompany(install);
    browsers = [await launch(browserType), await launch(browserType, 300)];
    context = createContext({ result, folder, work, install, sessions, company, expect, browsers, expected: story.expected ?? [], brief: story.brief === true });
    stray = (error) => fail('Nothing goes wrong outside a step', error);
    await story.setup?.(context.ctx);
    context.setupIsDone();
    await story.run(context.ctx);
    await context.finish();
  };
  try {
    await Promise.race([all(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`The story took longer than ${LIMIT_MIN} minutes`)), LIMIT_MIN * 60_000); })]);
  } catch (error) {
    fail('The story runs to its end', error);
    await context?.pictureOfFailure(result.checks.at(-1)).catch(() => {});
    await context?.closeAll().catch(() => {});
  }
  clearTimeout(timer);
  stray = () => {};
  await Promise.all(browsers.map((browser) => browser.close().catch(() => {})));
  await install?.stop();
  stray = null;
  result.seconds = Math.round((Date.now() - began) / 1_000);
  result.pass = result.checks.length > 0 && result.checks.every((check) => check.pass);
  writeFileSync(path.join(folder, 'result.json'), JSON.stringify(result, null, 2));
  rmSync(work, { recursive: true, force: true });
  console.log(`${result.pass ? 'PASS' : 'FAIL'} ${name}: ${result.checks.filter((check) => check.pass).length} of ${result.checks.length} checks, ${result.photos.length} photos, ${result.videos.length} videos, ${result.seconds} s`);
  return result.pass;
}

await prepareDatabase(app);
let green = true;
for (const name of names) green = await runStory(name) && green;
process.exit(green && !process.exitCode ? 0 : 1);
