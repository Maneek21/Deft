// Reads look170.json, checks every value, resolves the commits and prints the
// two matrices the workflow needs: distinct commits to build, and the jobs.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { names, PEOPLE } from './pages.mjs';

const read = (f) => JSON.parse(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
const { jobs } = read('look170.json');
const MODES = ['light', 'dark'];
const DEVICES = ['laptop', 'phone', 'small', 'w360', 'w768', 'w820', 'w900', 'w1280'];
const ACCENTS = ['violet', 'moss', 'blue', 'plum', 'teal', 'graphite'];
const stop = (why) => { console.error(`look170.json: ${why}`); process.exit(1); };
const only = (list, allowed, what) => {
  if (!Array.isArray(list) || !list.length) stop(`${what} is empty`);
  for (const v of list) if (!allowed.has(v)) stop(`unknown ${what} "${String(v).slice(0, 40)}"`);
  return [...new Set(list)];
};
const known = new Map();
const full = (sha) => {
  if (!/^[0-9a-f]{7,40}$/.test(sha ?? '')) stop('a commit is not a hex id');
  if (!known.has(sha)) known.set(sha, execFileSync('gh', ['api', `repos/${process.env.GITHUB_REPOSITORY}/commits/${sha}`, '--jq', '.sha'], { encoding: 'utf8' }).trim());
  return known.get(sha);
};

if (!Array.isArray(jobs) || !jobs.length || jobs.length > 12) stop('1 to 12 jobs');
const out = jobs.map((j) => {
  if (!/^[a-z0-9-]{1,40}$/.test(j.name ?? '')) stop('a job name is not lower-case letters, digits and dashes');
  const kind = j.kind ?? 'pictures';
  if (!['pictures', 'sweep', 'video'].includes(kind)) stop('a job is pictures, sweep or video');
  if (kind === 'video' && !['approval', 'theme', 'motion', 'motion-reduced', 'dm-switch', 'dm-switch-429'].includes(j.journey)) stop('a video names the journey approval, theme, motion, motion-reduced, dm-switch or dm-switch-429');
  if (![undefined, 'hard'].includes(j.content)) stop('content is hard, or left out');
  return {
    kind, journey: j.journey ?? '', content: j.content ?? '',
    name: j.name, before: full(j.before), after: full(j.after),
    pages: j.pages?.[0] === 'all' ? ['all'] : only(j.pages, names, 'pages'),
    modes: only(j.modes ?? MODES, new Set(MODES), 'modes'),
    devices: only(j.devices ?? ['laptop', 'phone'], new Set(DEVICES), 'devices'),
    as: only(j.as ?? ['owner'], new Set(Object.keys(PEOPLE)), 'people'),
    accents: only(j.accents ?? ['violet'], new Set(ACCENTS), 'accents'),
  };
});
if (new Set(out.map((j) => j.name)).size !== out.length) stop('two jobs share a name');
const commits = [...new Set(out.flatMap((j) => (j.kind === 'video' ? [j.after] : [j.before, j.after])))];
fs.appendFileSync(process.env.GITHUB_OUTPUT, `commits=${JSON.stringify(commits)}\njobs=${JSON.stringify(out)}\n`);
console.log(JSON.stringify(out, null, 2));
