// The numbers: for each page, how many requests, how many bytes, and how long until its content shows.
// "First visit" has an empty browser cache; "again" is the same address opened a second time by the same browser.
import { clean, launch, open, readSeed, Report } from './browser.mjs';
import { Session, option, sleep } from './lib.mjs';
import { measureBusyWorkspace } from './busy-workspace.mjs';

const out = option('out');
const rounds = Number(option('rounds', '5'));
const seed = readSeed(out);
const report = new Report(out, 'numbers');
const board = `/tasks?project=${seed.project}`;
const PAGES = [
  ['Sign-in', '/login', 'Sign in to your workspace'], ['Home', '/dashboard', 'Defty needs approval'], ['Room', `/chat?space=${seed.spaces.launch}`, 'Clear. I will take the posters.'],
  ['Inbox', '/inbox', 'Omar Reyes assigned you WEB-3'], ['Tasks, board', board, 'Draw the seating plan'], ['Tasks, list', `${board}&view=table`, 'Draw the seating plan'],
  ['Open task', `${board}&task=${seed.tasks['Write the press kit'].key}`, 'One page, two pictures and a short quote.'], ['Knowledge, page', `/knowledge?slug=${seed.wiki[0]}`, 'Write a draft in the drive'],
  ['Drive', `/drive/${seed.drive}`, 'Guest list'], ['Document, text', `/d/${seed.documentId}`, 'Keep the side entrance free.'], ['Document, sheet', `/d/${seed.budget}`, 'Posters'],
  ['Large sheet', `/d/${seed.guests}`, 'Guest 12'], ['Settings', '/settings', 'Common settings'],
];
const middle = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const browser = await launch();
const found = new Map(PAGES.map(([name]) => [name, { first: [], again: [] }]));
for (let round = 1; round <= rounds; round += 1) {
  // One sign-in a round: an account may sign in only ten times a minute.
  const session = await new Session({ ...seed.people.tilda }).login();
  for (const [name, address, text] of PAGES) {
    const seat = await open(browser, seed.people.tilda, { signedIn: name !== 'Sign-in', session });
    const network = await seat.context.newCDPSession(seat.page);
    await network.send('Network.enable');
    let requests = 0;
    let bytes = 0;
    let last = Date.now();
    network.on('Network.requestWillBeSent', () => { requests += 1; last = Date.now(); });
    network.on('Network.loadingFinished', (event) => { bytes += event.encodedDataLength; last = Date.now(); });
    await report.check(`Numbers: ${name}, round ${round}`, async () => {
      for (const visit of ['first', 'again']) {
        requests = 0;
        bytes = 0;
        await seat.page.goto(address, { waitUntil: 'commit' });
        const shown = await seat.page.waitForFunction((wanted) => (document.body?.textContent.includes(wanted) ? performance.now() : 0), text, { polling: 'raf' });
        const ms = await shown.jsonValue();
        const end = Date.now() + 8_000;
        while (Date.now() < end && Date.now() - last < 700) await sleep(50);
        found.get(name)[visit].push({ requests, bytes, ms });
      }
    }, seat.page);
    await clean(report, seat, `Numbers, ${name}, round ${round}`);
    await seat.context.close();
  }
}
for (const [name, visits] of found) {
  const sum = (list) => (list.length ? {
    requests: middle(list.map((entry) => entry.requests)), bytes: middle(list.map((entry) => entry.bytes)), ms: Math.round(middle(list.map((entry) => entry.ms))),
    fastest: Math.round(Math.min(...list.map((entry) => entry.ms))), slowest: Math.round(Math.max(...list.map((entry) => entry.ms))),
  } : null);
  report.pages.push({ name, first: sum(visits.first), again: sum(visits.again) });
}
await report.check('Numbers: the busy workspace was measured to its end', () => measureBusyWorkspace(browser, report, seed));
await browser.close();
report.save();
