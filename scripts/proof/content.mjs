// Six weeks of believable history for the made-up company Quillmoss, which makes
// "Beacon", an API uptime and latency monitor. `d` is days before the run, `h` the
// hour of that day in the author's working day. All names, companies, numbers and
// addresses are made up.

export const channels = [
  { key: 'general', name: 'general', type: 'public', description: 'Company-wide news and the daily standup', members: ['nadia', 'kai', 'mei', 'jonah'] },
  { key: 'eng', name: 'eng', type: 'public', description: 'Engineering: builds, deploys, reviews', members: ['nadia', 'kai', 'mei', 'jonah'] },
  { key: 'design', name: 'design', type: 'public', description: 'Design reviews, research and the brand', members: ['nadia', 'kai', 'mei', 'jonah'] },
  { key: 'launch', name: 'beacon-2-launch', type: 'public', description: 'Everything for the Beacon 2.0 launch', members: ['nadia', 'kai', 'mei', 'jonah'] },
  { key: 'customers', name: 'customers', type: 'public', description: 'Beta customers, feedback and churn risks', members: ['nadia', 'kai', 'mei', 'jonah'] },
  { key: 'incidents', name: 'incidents', type: 'public', description: 'Production incidents and CI alerts', members: ['nadia', 'kai', 'jonah'] },
  { key: 'random', name: 'random', type: 'public', description: 'Weekend plans, links, music', members: ['nadia', 'kai', 'mei', 'jonah'] },
  { key: 'leadership', name: 'leadership', type: 'private', description: 'Hiring, runway, board prep', members: ['nadia', 'kai'] },
  { key: 'pricing', name: 'pricing', type: 'private', description: 'Pricing for Beacon 2.0', members: ['nadia', 'mei', 'jonah'] },
  { key: 'copy', name: 'launch-copy', type: 'private', description: 'Website and launch copy with our copywriter', members: ['nadia', 'jonah', 'aria'] },
];

// [channelKey, author, daysAgo, hour, text, replies?: [[author, minutesLater, text], ...], reactions?: [emoji, ...]]
export const messages = [
  ['general', 'nadia', 41, 9, 'Morning all. Quick note on the plan for the next six weeks: we ship Beacon 2.0 to everyone on the 14th. Multi-region checks, status pages and the new alert rules. Details in the launch brief in Docs.', [['kai', 6, 'Love it. Multi-region checks are mostly done on my side, status pages are the long pole.'], ['mei', 14, 'I\'ll have the status page designs up by Friday.']], ['🚀', '🙌']],
  ['eng', 'kai', 40, 10, 'Moved the check runner to the new queue. p95 scheduling delay went from 2.4 s to 380 ms on staging.', [['nadia', 20, 'That\'s a huge win. Worth a line in the changelog.']], ['🔥']],
  ['design', 'mei', 39, 14, 'First pass at the status page: one big state at the top, a 90-day uptime strip per component, incidents underneath. Feedback welcome before I go further.', [['jonah', 12, 'The 90-day strip is great. Can the customer\'s logo go top left?'], ['mei', 30, 'Yes, added. Also a custom domain field in settings.']], ['👀']],
  ['customers', 'jonah', 38, 11, 'Call with Fernhill Analytics: they run 340 checks and want alert rules per environment. They\'d pay for it.', [['nadia', 9, 'That\'s the third team asking. Let\'s make it a launch feature.']]],
  ['random', 'kai', 38, 17, 'Anyone else doing the city 10k in March? Looking for a pace buddy.', [['jonah', 3, 'Me, slowly.']], ['🏃']],
  ['general', 'nadia', 35, 9, 'Welcome Jonah\'s new rule: every customer call gets a two-line summary in #customers the same day. Thanks Jonah.', [], ['👏']],
  ['eng', 'kai', 34, 15, 'Heads up: the latency histogram endpoint is getting slow past 50k points. I\'ll add downsampling before launch.', [['mei', 25, 'The chart only needs ~600 points across, so that works for me.']]],
  ['incidents', 'kai', 33, 3, 'Alert storm from the eu-west probe at 03:10. Root cause: a DNS resolver timeout on our side, not customers. Muted the probe, will write it up.', [['nadia', 300, 'Thanks for jumping on it. Please add it to the runbook.']], ['🙏']],
  ['pricing', 'nadia', 32, 13, 'Pricing thinking: keep the free tier at 20 checks, Team at $49 for 200 checks, and a usage add-on. Mei, can you put the competitor numbers in a sheet?', [['mei', 40, 'On it. I\'ll include check interval and seats, since that\'s how most of them meter.']]],
  ['launch', 'nadia', 30, 10, 'Created the Beacon 2.0 launch project with the template. Owners are on each task; shout if something is missing.', [['kai', 15, 'Added the migration and load-test tasks.']], ['✅']],
  ['design', 'mei', 29, 16, 'Icon set for alert channels is done: email, Slack-style webhook, SMS, pager. All 24 px on a 2 px grid.', [], ['😍', '🎨']],
  ['customers', 'jonah', 27, 12, 'Northgate Labs churn risk: their on-call keeps getting woken by flapping checks. Retry-before-alert would fix it.', [['kai', 22, 'That\'s in 2.0 as "confirm after N failures". I\'ll make sure the default is 2.']]],
  ['eng', 'kai', 26, 11, 'Load test on staging: 12k checks a minute for an hour, no queue growth. CPU on the runners peaked at 61%.', [['nadia', 5, 'Great. What\'s the ceiling?'], ['kai', 18, 'Around 20k a minute before we need a second runner pool.']], ['💪']],
  ['general', 'jonah', 24, 9, 'Weekly numbers: 48 active teams (+6), 2,310 checks running, trial-to-paid 18%.', [['nadia', 11, 'Trial-to-paid up from 14%. The onboarding changes are working.']], ['📈']],
  ['leadership', 'nadia', 23, 18, 'Board update draft is in Docs. Runway at current burn is 19 months; the hire plan adds one engineer in Q1.', [['kai', 60, 'Read it. The hire plan looks right; I\'d start the search now.']]],
  ['design', 'jonah', 21, 15, 'Landing page draft for 2.0 is up for comments. Aria is helping with the copy from next week.', [['mei', 30, 'Hero image: should we show the status page or the alert timeline?'], ['nadia', 45, 'Status page. It\'s what people screenshot.']]],
  ['incidents', 'kai', 19, 14, 'Deploy 412 rolled back: a migration locked the checks table for 40 s. Fixed by splitting it. No customer impact beyond delayed checks.', [['jonah', 20, 'Thanks. I\'ll tell the two teams who noticed.']]],
  ['customers', 'mei', 17, 10, 'Usability session notes from five beta teams are in Docs. Biggest issue: people can\'t find where to set quiet hours.', [['jonah', 35, 'Same in support tickets this week.']], ['👍']],
  ['launch', 'kai', 15, 16, 'Multi-region checks are feature-complete. Three regions at launch: us-east, eu-west, ap-southeast.', [['nadia', 8, 'Nice. Is ap-southeast in the pricing sheet?'], ['mei', 26, 'Added it.']], ['🎉']],
  ['random', 'mei', 14, 12, 'Lunch recommendation thread. Go.', [['kai', 4, 'The ramen place near the station.'], ['jonah', 9, 'Anything with a terrace.']], ['🍜']],
  ['eng', 'kai', 12, 10, 'Downsampling shipped. Histograms now load in under 200 ms at 90 days.', [], ['⚡']],
  ['general', 'nadia', 10, 9, 'Two weeks to launch. Thanks everyone; this is the best release we\'ve built.', [['mei', 10, 'Let\'s go!']], ['❤️', '🚀']],
  ['pricing', 'jonah', 9, 15, 'Survey of 31 trial users: 68% would pick Team at $49. 22% asked for annual billing.', [['nadia', 30, 'Let\'s offer annual at two months free.']]],
  ['launch', 'mei', 7, 11, 'Status page custom domains are done in design. Kai, the DNS check flow is in the spec doc.', [['kai', 50, 'Got it, starting tomorrow.']]],
  ['customers', 'jonah', 5, 14, 'Fernhill Analytics signed the annual Team plan. First paid customer on 2.0 pricing.', [['nadia', 4, 'Brilliant. Tell them thanks from me.']], ['🎉', '💸']],
  ['incidents', 'kai', 4, 2, 'Probe in ap-southeast flapped twice overnight; the new confirm-after-2 rule kept it quiet. Working as intended.', [], ['✅']],
  ['eng', 'kai', 3, 15, 'Release candidate 2.0-rc1 is on staging. Please click around and file anything odd as a task in the launch project.', [['mei', 40, 'On it this afternoon.']]],
  ['general', 'jonah', 2, 9, 'Launch-week schedule is in the calendar: press embargo Tuesday, launch Wednesday 15:00 UTC, retro Friday.', [], ['📅']],
  ['copy', 'nadia', 6, 13, 'Welcome Aria! This channel is for website and launch copy. The brand voice guide is shared with you in Docs.', [['aria', 45, 'Thanks Nadia, reading it now. I\'ll draft the hero section by Thursday.']], ['👋']],
  ['copy', 'aria', 3, 11, 'Hero draft: "Know before your customers do." Subline: "Multi-region uptime checks, status pages and alerts that only wake you when it matters."', [['jonah', 25, 'Love the subline. Can we try a version that names the 90-day strip?']]],
];

export const dms = [
  { members: ['nadia', 'kai'], lines: [['nadia', 20, 18, 'Do you have ten minutes tomorrow for the hire plan?'], ['kai', 20, 18, 'Sure, 10:30 your time works.'], ['nadia', 6, 12, 'Can you be the on-call lead during launch week?'], ['kai', 6, 12, 'Yes. I\'ll set up the rotation.']] },
  { members: ['mei', 'jonah'], lines: [['jonah', 16, 15, 'Got a minute to look at the onboarding emails before they go out?'], ['mei', 16, 15, 'Yes, send the link.'], ['mei', 4, 10, 'The pricing page mock is ready for your copy pass.']] },
  { members: ['nadia', 'mei', 'jonah'], lines: [['nadia', 8, 16, 'Launch video: who\'s recording the walkthrough?'], ['mei', 8, 16, 'I can do the screen capture if Jonah writes the script.'], ['jonah', 8, 17, 'Deal. Draft by Monday.']] },
];

export const projects = [
  { key: 'launch', name: 'Beacon 2.0 launch', prefix: 'BCN', description: 'Ship multi-region checks, status pages and alert rules to every customer.', color: '#0f766e' },
  { key: 'rel', name: 'Platform reliability', prefix: 'REL', description: 'Keep the check runners fast and quiet.', color: '#1d4ed8' },
  { key: 'cs', name: 'Customer onboarding', prefix: 'ONB', description: 'Get new teams to their first alert in under ten minutes.', color: '#7c3aed' },
];

// [projectKey, title, status, priority, assignee, dueInDays (negative = past), description?]
export const tasks = [
  ['launch', 'Multi-region check scheduling', 'done', 'p0', 'kai', -10, 'Run each check from up to three regions and merge results.'],
  ['launch', 'Status page: public page with 90-day uptime strip', 'in_review', 'p0', 'mei', 2, 'Per-component uptime, incident history, customer logo, custom domain.'],
  ['launch', 'Status page: custom domain with DNS check', 'in_progress', 'p1', 'kai', 4, 'CNAME check, TLS issuance, clear errors when DNS is wrong.'],
  ['launch', 'Alert rules per environment', 'in_progress', 'p0', 'kai', 3, 'Route alerts by environment tag; confirm after N failures (default 2).'],
  ['launch', 'Quiet hours setting is hard to find', 'todo', 'p1', 'mei', 5, 'From usability tests: move quiet hours into the alert rule editor.'],
  ['launch', 'Pricing page for 2.0', 'in_review', 'p1', 'jonah', 3, 'Free, Team $49, annual with two months free.'],
  ['launch', 'Launch blog post', 'todo', 'p1', 'jonah', 6],
  ['launch', 'Landing page hero copy', 'in_progress', 'p1', 'jonah', 4, 'With our copywriter. Hero names the 90-day strip.'],
  ['launch', 'Load test at 20k checks a minute', 'done', 'p1', 'kai', -6],
  ['launch', 'Migration: split checks table lock', 'done', 'p0', 'kai', -18],
  ['launch', 'Press embargo list', 'todo', 'p2', 'nadia', 5],
  ['launch', 'Launch-day on-call rotation', 'todo', 'p1', 'kai', 4],
  ['launch', 'Release notes for 2.0', 'backlog', 'p2', 'jonah', 7],
  ['launch', 'In-app announcement banner', 'backlog', 'p2', 'mei', 7],
  ['launch', 'Beta feedback triage', 'in_progress', 'p1', 'mei', 1],
  ['rel', 'Downsample latency histograms', 'done', 'p1', 'kai', -12],
  ['rel', 'DNS resolver timeouts on eu-west probe', 'done', 'p0', 'kai', -30],
  ['rel', 'Runbook: probe flapping', 'in_review', 'p2', 'kai', 2],
  ['rel', 'Second runner pool for 20k+ checks a minute', 'backlog', 'p2', 'kai', 30],
  ['rel', 'Synthetic check for the status page itself', 'todo', 'p1', 'kai', 9],
  ['rel', 'Alert on queue growth', 'todo', 'p1', 'kai', 8],
  ['cs', 'Onboarding checklist in the app', 'in_progress', 'p1', 'mei', 6],
  ['cs', 'First-alert email sequence', 'in_review', 'p2', 'jonah', 3],
  ['cs', 'Import checks from a CSV', 'todo', 'p2', 'kai', 12],
  ['cs', 'Customer call summaries template', 'done', 'p3', 'jonah', -20],
  ['cs', 'Fernhill Analytics onboarding call', 'done', 'p1', 'jonah', -4],
  ['cs', 'Northgate Labs: fix flapping alerts', 'in_progress', 'p0', 'kai', 1],
];

export const docs = {
  brief: { title: 'Beacon 2.0 launch brief', md: `# Beacon 2.0 launch brief

**Launch:** Wednesday, 15:00 UTC. **Owner:** Nadia. **Status:** on track.

## Why now

Three of our biggest beta teams asked for the same thing: fewer, better alerts and a status page their customers can trust. Beacon 2.0 gives them both.

## What ships

1. **Multi-region checks**: every check runs from up to three regions (us-east, eu-west, ap-southeast). An alert fires only when two agree.
2. **Status pages**: a public page per team with a 90-day uptime strip per component, incident history, the team's logo and a custom domain.
3. **Alert rules per environment**: route production, staging and preview alerts to different people, with quiet hours and "confirm after N failures".

## Who it's for

Small dev teams (3 to 30 engineers) who run their own APIs and are tired of being woken by flapping checks.

## Success in the first 30 days

| Measure | Today | Target |
|---|---|---|
| Active teams | 48 | 80 |
| Trial to paid | 18% | 22% |
| Alerts per team per week | 31 | under 15 |

## Risks

- Custom domains depend on DNS changes customers make; the check must explain errors clearly.
- Pricing changes for existing teams: we keep their current plan for 12 months.

## Launch week

- Tuesday: press embargo lifts at 13:00 UTC
- Wednesday: launch at 15:00 UTC, blog post and changelog
- Friday: retro
` },
  voice: { title: 'Brand voice guide', md: `# Brand voice guide

We sound like a calm senior engineer: plain, specific, a little warm.

## Do

- Lead with what the reader gets: "Know before your customers do."
- Use numbers: "checks every 30 seconds from three regions".
- Say "you" and "your team".

## Don't

- No hype words: revolutionary, seamless, game-changing.
- No fear-selling about outages.

## Words we use

| Say | Not |
|---|---|
| check | monitor job |
| status page | uptime portal |
| alert rule | notification policy |
` },
  research: { title: 'Usability tests: five beta teams', md: `# Usability tests: five beta teams

Five 30-minute sessions, remote, each with an engineer who is on call.

## Findings

1. **Quiet hours are hard to find.** 4 of 5 looked in the alert rule editor first.
2. **The 90-day strip is loved.** All 5 understood it without explanation.
3. **Confirm-after-N is unclear.** 3 of 5 thought it delayed every alert.

## Recommendations

- Move quiet hours into the alert rule editor.
- Rename "confirm after N" to "alert after N missed checks in a row".
` },
  runbook: { title: 'Runbook: probe flapping', md: `# Runbook: probe flapping

1. Check the probe's region in the incidents channel.
2. If more than one region agrees, it's real: page the on-call.
3. If one region only, mute that probe for 30 minutes and open a task in Platform reliability.
4. Write a two-line note in the incidents channel when done.
` },
  board: { title: 'Board update, Q4', md: `# Board update, Q4

## Highlights

- 48 active teams, up from 29 last quarter.
- Trial to paid at 18%.
- Beacon 2.0 launches this month.

## Runway

19 months at current burn. The hire plan adds one engineer in Q1.
` },
};

export const sheets = {
  // Values only: Mei types the formulas in the sheet on day 2 (story-work).
  pricing: { title: 'Competitor pricing research', csv: `Product,Free checks,Team price (USD/mo),Checks in Team,Interval (s),Price per 100 checks
Beacon (2.0),20,49,200,30,
Pingwell,10,39,100,60,
UptimeKite,25,59,250,30,
StatusOwl,5,29,50,60,
Heartline,50,99,500,15,
Average,,,,,
` },
  beta: { title: 'Beta customer tracker', csv: `Team,Engineers,Checks,Plan,Health,Owner
Fernhill Analytics,22,340,Team annual,Good,Jonah
Northgate Labs,14,190,Trial,At risk,Kai
Saltmarsh Robotics,9,120,Team,Good,Jonah
Brindle & Co,6,45,Free,Good,Mei
Larkspur Health,30,410,Trial,Good,Nadia
Quayside Freight,12,160,Team,Watch,Jonah
` },
  budget: { title: 'Launch budget', csv: `Item,Planned (USD),Spent (USD),Left
Launch video,1200,950,250
Copywriter,2400,1200,1200
Ads trial,1500,0,1500
Swag for beta teams,600,540,60
Total,5700,2690,3010
` },
};

export const wiki = [
  { title: 'How we deploy', type: 'procedure', content: '# How we deploy\n\nEvery merge to main deploys to staging. Production deploys happen from the release channel after a green load test. Rollbacks: redeploy the previous image; migrations must be backwards compatible for one release.' },
  { title: 'On-call', type: 'procedure', content: '# On-call\n\nOne primary and one secondary each week. Handover on Monday at 10:00 UTC in the incidents channel. Page only when two regions agree.' },
  { title: 'Ideal customer', type: 'concept', content: '# Ideal customer\n\nSmall dev teams of 3 to 30 engineers that run their own APIs, deploy daily and share on-call. They pay for fewer, better alerts.' },
  { title: 'Pricing principles', type: 'decision', content: '# Pricing principles\n\nMeter by checks, not seats. Keep a generous free tier. Never change an existing team\'s price without 12 months\' notice.' },
  { title: 'Glossary', type: 'resource', content: '# Glossary\n\n- **Check**: one request to a customer endpoint on a schedule.\n- **Probe**: the runner in one region.\n- **Confirm after N**: alert only after N missed checks in a row.' },
  { title: 'Incident write-ups', type: 'procedure', content: '# Incident write-ups\n\nWithin two working days: what happened, impact, timeline, root cause, what we change. Blameless.' },
  { title: 'Beacon architecture', type: 'entity', content: '# Beacon architecture\n\nScheduler → queue → regional probes → result merger → alert router. Postgres for state, object storage for raw timings.' },
  { title: 'Customer call summaries', type: 'procedure', content: '# Customer call summaries\n\nTwo lines in the customers channel the same day: who, what they need, what we promised.' },
];

// Real relations between the pages, so Knowledge shows a map: links people made, pages that mention another page, and tags a few pages share.
export const wikiRelations = [
  { title: 'How we deploy', related: ['On-call'], mentions: ['Incident write-ups'], tags: ['release'] },
  { title: 'On-call', related: ['Incident write-ups'], tags: ['reliability'] },
  { title: 'Incident write-ups', tags: ['reliability'] },
  { title: 'Beacon architecture', mentions: ['Glossary'], tags: ['product'] },
  { title: 'Glossary', tags: ['product'] },
  { title: 'Ideal customer', related: ['Pricing principles'], tags: ['customers'] },
  { title: 'Pricing principles', tags: ['customers'] },
  { title: 'Customer call summaries', related: ['Ideal customer'], tags: ['customers'] },
];

export const contacts = [
  ['Fernhill Analytics', 'Ola Brandt', 'Head of platform'],
  ['Northgate Labs', 'Sam Achebe', 'SRE lead'],
  ['Saltmarsh Robotics', 'Ines Halloran', 'CTO'],
  ['Brindle & Co', 'Theo Marchetti', 'Founder'],
  ['Larkspur Health', 'Dana Whitlock', 'Engineering manager'],
  ['Quayside Freight', 'Ravi Lindqvist', 'Staff engineer'],
];

export const events = [
  { title: 'Launch-week standup', d: -2, h: 10, minutes: 15, who: ['nadia', 'kai', 'mei', 'jonah'] },
  { title: 'Press embargo lifts', d: -3, h: 13, minutes: 30, who: ['nadia', 'jonah'] },
  { title: 'Beacon 2.0 launch', d: -4, h: 15, minutes: 60, who: ['nadia', 'kai', 'mei', 'jonah'], location: 'beacon-2-launch channel' },
  { title: 'Launch retro', d: -6, h: 14, minutes: 45, who: ['nadia', 'kai', 'mei', 'jonah'] },
  { title: 'Design review: status page', d: -1, h: 15, minutes: 30, who: ['nadia', 'mei', 'kai'] },
];
