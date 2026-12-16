// What the whole-app sweep shoots, and how it is split into jobs.
// One place for the rules, so the plan, each job's manifest and the final count agree.
import { rows, pick } from '../look170/pages.mjs';

// The groups of PICTURES.md, in the order a page is counted in (a page in two groups is shot once, in the first).
export const GROUPS = ['all-chat', 'all-home', 'all-tasks', 'all-calendar', 'all-drive', 'all-docs', 'all-knowledge',
  'all-notifications', 'all-settings', 'all-sign-in', 'controls', 'frame', 'layouts', 'long', 'apps-installed', 'calls'];
// The journeys filmed: look170/journeys.mjs plays the first two, sweep170/films.mjs the others.
// u2 and toasts (K30's notice-burst film) are U2's proof: an approval card's buttons under a burst of four notices.
export const FILMS = ['approval', 'theme', 'thread', 'task', 'doc', 'toasts', 'u2'];
export const OLD_FILMS = new Set(['approval', 'theme', 'motion', 'motion-reduced', 'toasts']);
// The phone at 390x844 and the tablet at 820x1024, as the month simulation held them; the others on laptop and phone.
export const filmDevices = (journey) => (['toasts', 'u2'].includes(journey) ? ['phone', 'w820s'] : ['laptop', 'phone']);
export const PERSON = { owner: 'nadia', member: 'mei', guest: 'aria' };

// A page everyone opens is shot as the owner, a member and a guest; an admin page, a signed-out page and a
// first-day page only once.
export const peopleFor = (row) => (row.who === 'everyone' ? ['owner', 'member', 'guest'] : ['owner']);
// PICTURES.md: the frame is taken with a 900 wide window too.
export const devicesFor = (group) => (group === 'frame' ? ['laptop', 'phone', 'w900'] : ['laptop', 'phone']);
export const groupsOf = (name) => rows.find((r) => r.name === name)?.group ?? [];

// Every still a job will try, in the order look170/shoot.mjs takes them, with the same skips and the same file id.
export function expected(job) {
  const out = [];
  for (const device of job.devices) {
    for (const accent of job.accents) {
      for (const mode of job.modes) {
        for (const [route, as] of pick(job.pages).flatMap((p) => job.as.map((who) => [p, who]))) {
          const id = `${route.name}-${device}-${mode}${accent === 'violet' ? '' : `-${accent}`}${as === 'owner' ? '' : `-${as}`}`;
          let skip = null;
          if (route.devices && !route.devices.includes(device)) skip = `this state exists on ${route.devices.join(', ')} only`;
          else if (route.modes && !route.modes.includes(mode)) skip = `this state exists in ${route.modes.join(', ')} only`;
          else if (route.who === 'signed out' && as !== job.as[0]) skip = 'a signed-out page is the same for everyone; taken once';
          else if (Array.isArray(route.who) && !route.who.includes(as)) skip = `only ${route.who.join(', ')} have this page`;
          out.push({ id, page: route.name, as, device, mode, accent, skip });
        }
      }
    }
  }
  return out;
}

// The pages a group asks for that cannot be shot here, with the reason routes170.json gives.
export const notPossible = (groups) => rows.filter((r) => r.needs && r.group?.some((g) => groups.includes(g))).map((r) => ({ page: r.name, group: r.group.find((g) => groups.includes(g)), reason: r.needs }));

// Splits the stills into jobs of at most `budget` shots each. A job has one list of sizes and one list of people.
export function shard({ name, commit, groups = GROUPS, only = null, modes = ['light', 'dark'], people = ['owner', 'member', 'guest'], budget = 480 }) {
  const seen = new Set();
  const buckets = new Map();
  for (const group of groups) {
    for (const row of rows.filter((r) => r.group?.includes(group) && !r.needs)) {
      if (seen.has(row.name) || (only && !only.includes(row.name))) continue;
      seen.add(row.name);
      const as = peopleFor(row).filter((p) => people.includes(p));
      if (!as.length) continue;
      const key = `${devicesFor(group).join(',')}|${as.join(',')}`;
      if (!buckets.has(key)) buckets.set(key, { devices: devicesFor(group), as, pages: [] });
      buckets.get(key).pages.push({ name: row.name, group });
    }
  }
  if (only) for (const p of only) if (!seen.has(p)) throw new Error(`the page ${p} is in none of the groups, or cannot be shot here`);
  // Each list of sizes and people is cut into as few jobs as the budget allows, of about the same size.
  const jobs = [];
  for (const b of buckets.values()) {
    const costs = b.pages.map((p) => expected({ devices: b.devices, modes, accents: ['violet'], as: b.as, pages: [p.name] }).filter((e) => !e.skip).length);
    const total = costs.reduce((x, y) => x + y, 0);
    const parts = Math.max(1, Math.ceil(total / budget));
    const target = Math.ceil(total / parts);
    let cur = null; let made = 0;
    b.pages.forEach((p, i) => {
      if (!cur || (cur.shots + costs[i] > target && cur.pages.length && made < parts)) { cur = { devices: b.devices, as: b.as, pages: [], groups: {}, shots: 0 }; jobs.push(cur); made += 1; }
      cur.pages.push(p.name); cur.groups[p.name] = p.group; cur.shots += costs[i];
    });
  }
  return jobs.map((j, i) => ({
    kind: 'base', name: `s${String(i + 1).padStart(2, '0')}`, sweep: name, commit, before: commit, after: commit, pages: j.pages, page_group: j.groups,
    devices: j.devices, modes, accents: ['violet'], as: j.as, planned_shots: j.shots,
  }));
}

export const filmJobs = ({ name, commit, films = FILMS }) => films.map((journey) => ({
  kind: 'film', name: `film-${journey}`, sweep: name, commit, before: commit, after: commit, journey, devices: filmDevices(journey), modes: ['light'], as: ['owner'],
  pages: [], page_group: {}, accents: ['violet'], planned_shots: 2,
}));
