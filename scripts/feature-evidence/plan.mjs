// Which commit is tested, and which stories run together.
//   plan.mjs commit   prints the commit under test: the newest one before the evidence branch's own commits
//   plan.mjs          prints commit, zone and groups as lines for GITHUB_OUTPUT
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { HERE, storyNames } from './lib.mjs';

const OWN = /^(scripts\/feature-evidence\/|\.github\/workflows\/feature-evidence\.yml$)/;
const GROUP_SIZE = 3;
const git = (...args) => execFileSync('git', ['-C', HERE, ...args], { encoding: 'utf8' }).trim();

/** Goes back from the evidence commit past every commit that only holds evidence files. A merge is never passed. */
export function commitUnderTest(from = 'HEAD') {
  let commit = git('rev-parse', `${from}^{commit}`);
  for (;;) {
    const parents = git('rev-list', '--parents', '-n', '1', commit).split(' ').slice(1);
    if (parents.length !== 1) return commit;
    const files = git('diff', '--name-only', parents[0], commit).split('\n').filter(Boolean);
    if (!files.length || !files.every((file) => OWN.test(file))) return commit;
    commit = parents[0];
  }
}

/** Groups of four at most, as even as they can be. */
export function groups(names, size = GROUP_SIZE) {
  const count = Math.ceil(names.length / size);
  return Array.from({ length: count }, (_, n) => names.filter((_, at) => at % count === n));
}

if (process.argv[2] === 'commit') console.log(commitUnderTest());
else {
  // Calls and sound need a screen and a sound output: they have a run of their own.
  const names = storyNames().filter((name) => !['media', 'screen-share'].includes(name));
  if (!names.length) throw new Error('There are no stories');
  console.log(`commit=${commitUnderTest()}`);
  console.log(`zone=${execFileSync('bash', [path.join(HERE, 'zone.sh')], { encoding: 'utf8' }).trim()}`);
  console.log(`groups=${JSON.stringify(groups(names).map((group, n) => ({ number: n + 1, stories: group.join(' ') })))}`);
}
