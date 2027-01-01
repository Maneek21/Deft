// More of Quillmoss's six weeks: the everyday chat around the launch. Same shape
// as content.mjs: [channel, author, daysAgo, hour (UTC), text, replies?, reactions?].
// All made up.

export const moreMessages = [
  // week 6 (days 42-36)
  ['general', 'jonah', 42, 14, 'Reminder: the beta feedback form closes Friday. 23 responses so far.', [['mei', 20, 'I\'ll pull the themes into a doc on Monday.']], ['👍']],
  ['eng', 'kai', 42, 16, 'Upgraded the probe runtime on staging. Cold start is down from 900 ms to 310 ms.', [['nadia', 30, 'Nice. Any risk for production?'], ['kai', 41, 'Low. Rolling it out region by region next week.']], ['🚀']],
  ['design', 'mei', 41, 11, 'Moodboard for the 2.0 visual refresh is in the Design drive. Calmer greens, more whitespace, fewer borders.', [['jonah', 25, 'The green is perfect for "all good". Feels trustworthy.'], ['nadia', 60, 'Agree. Ship the palette.']], ['😍']],
  ['customers', 'jonah', 41, 15, 'Saltmarsh Robotics asked whether checks can send a custom header. Logged it as a request.', [['kai', 35, 'Already supported in the API, just not in the UI. I\'ll add it to backlog.']]],
  ['random', 'jonah', 40, 12, 'Found the best coffee place near the co-working space. Oat flat white is unreal.', [['mei', 8, 'Adding to my list.'], ['kai', 30, 'Is it the one with the blue door?'], ['jonah', 32, 'That one.']], ['☕']],
  ['eng', 'kai', 40, 9, 'Postmortem for last week\'s probe outage is up. Short version: one region\'s DNS resolver, no customer data at risk.', [], ['🙏']],
  ['incidents', 'kai', 39, 4, 'Brief spike in us-east latency (p95 1.9 s for 6 minutes). Upstream provider maintenance. Resolved on its own.', [['jonah', 240, 'Two customers asked; I pointed them at the status page.']]],
  ['general', 'nadia', 39, 10, 'Friday demo moved to 16:00 UTC so Mei can join from Singapore at a sane hour.', [['mei', 5, 'Thank you 🙏']], ['❤️']],
  ['pricing', 'mei', 38, 9, 'First draft of the pricing sheet is in Docs. Competitors meter by checks, seats or both.', [['jonah', 45, 'Checks-only is simpler to explain. I\'d keep it.'], ['nadia', 90, 'Agreed, checks only.']]],
  ['leadership', 'kai', 37, 17, 'Interview loop for the second engineer: one take-home, one pairing session, one values chat. Thoughts?', [['nadia', 50, 'Keep the take-home under three hours. Otherwise good.']]],
  ['design', 'jonah', 37, 13, 'Could we get an empty-state illustration for "no incidents in 90 days"? It\'s a nice moment.', [['mei', 30, 'Yes! Something quiet, like a lighthouse at dusk.']], ['🎨']],
  ['eng', 'mei', 36, 10, 'Front-end question: is the status page served from the same app or a separate one?', [['kai', 15, 'Separate, statically rendered every 60 s. Keeps it up when the dashboard isn\'t.'], ['mei', 22, 'Perfect, that changes a few design choices.']]],
  // week 5 (days 35-29)
  ['general', 'mei', 35, 8, 'Design crit tomorrow 09:00 UTC: status page v2 and the alert rule editor.', [], ['👀']],
  ['customers', 'nadia', 35, 16, 'Larkspur Health wants SSO before they buy. Not for 2.0, but let\'s keep a list of who asks.', [['jonah', 20, 'Started a column for it in the beta tracker.']]],
  ['eng', 'kai', 34, 11, 'Alert routing refactor merged. Each rule now has an environment tag; untagged rules behave exactly as before.', [['nadia', 12, 'Love that it\'s backwards compatible.']], ['✅']],
  ['random', 'mei', 34, 18, 'Weekend plans? I\'m finally visiting the botanic gardens.', [['jonah', 10, 'Hiking if it doesn\'t rain.'], ['kai', 40, 'Fixing my bike. Again.']]],
  ['design', 'mei', 33, 10, 'Alert rule editor wireframes are up. Quiet hours now live inside each rule, per the usability notes.', [['kai', 35, 'Much clearer. One question: can quiet hours differ per environment?'], ['mei', 50, 'Yes, each rule has its own.']], ['💡']],
  ['customers', 'jonah', 33, 14, 'Quayside Freight is on Team now. They run 160 checks across two environments.', [['nadia', 5, '🎉']], ['🎉']],
  ['pricing', 'jonah', 32, 15, 'Talked to three trial teams about annual billing. All three would take it with a discount.', [['nadia', 20, 'Two months free feels right.']]],
  ['incidents', 'kai', 31, 2, 'eu-west probe flapped for 12 minutes; confirm-after-2 kept every alert quiet. No pages sent.', [['nadia', 360, 'This is exactly the story for the launch post.']], ['✅']],
  ['general', 'jonah', 31, 9, 'Weekly numbers: 44 active teams (+3), trial-to-paid 16%, median time to first alert 7 minutes.', [['mei', 30, 'Seven minutes! The onboarding checklist is paying off.']], ['📈']],
  ['eng', 'kai', 30, 15, 'Moved the result merger to a separate worker pool. Merging three regions now takes 40 ms at p95.', [], ['⚡']],
  ['design', 'mei', 30, 11, 'Status page color tokens: operational, degraded, partial outage, major outage, maintenance. Contrast checked for both themes.', [['jonah', 40, 'Can the maintenance color be less alarming? Customers read blue as calm.'], ['mei', 55, 'Switched maintenance to blue.']], ['👍']],
  ['customers', 'mei', 29, 13, 'Northgate Labs session notes: they want to see which region saw the problem first. Adding a region timeline to the incident view.', [['kai', 30, 'The data is already there. Easy win.']]],
  // week 4 (days 28-22)
  ['general', 'nadia', 28, 9, 'We\'re officially four weeks out. Launch brief updated with the final scope: no SSO, yes annual billing.', [['kai', 15, 'Scope looks right.'], ['jonah', 18, 'Updating the landing page draft to match.']], ['🚀']],
  ['eng', 'kai', 28, 14, 'Custom headers in the check editor UI are done. Saltmarsh will be happy.', [['jonah', 10, 'Telling them now.']]],
  ['random', 'kai', 27, 19, 'Mechanical keyboard update: the new switches are quieter than expected. Calls are safe again.', [['mei', 20, '🙏 thank you']], ['⌨️']],
  ['design', 'mei', 26, 10, 'Logo slot on the status page supports SVG and PNG up to 512 px. Dark-mode variant optional.', [], ['✨']],
  ['customers', 'jonah', 26, 15, 'Brindle & Co asked for a monthly uptime report by email. We could export the 90-day strip as a PDF.', [['mei', 40, 'I can design a one-page report.'], ['nadia', 80, 'Let\'s keep it on the list for after launch.']]],
  ['pricing', 'nadia', 25, 10, 'Decision: Free 20 checks, Team $49 for 200 checks, $10 per extra 100. Annual = two months free.', [['mei', 15, 'Updating the sheet and the pricing page mock.'], ['jonah', 25, 'Updating the FAQ.']], ['✅']],
  ['eng', 'kai', 25, 16, 'Heads up: Thursday maintenance window 02:00–02:20 UTC for the database upgrade. Status page will show it.', [['jonah', 30, 'I\'ll post a notice for customers.']]],
  ['incidents', 'kai', 24, 2, 'Maintenance done in 14 minutes. All regions green.', [], ['🎉']],
  ['general', 'mei', 23, 15, 'Show and tell Friday: I\'ll demo the alert rule editor prototype.', [['nadia', 20, 'Can\'t wait.']], ['🙌']],
  ['eng', 'mei', 23, 11, 'Kai, is there an endpoint for "last 90 days per component"? The strip needs one call, not ninety.', [['kai', 25, 'Will add one tomorrow. Daily rollups are already stored.']]],
  ['customers', 'jonah', 22, 14, 'Fernhill wants to beta the status page with their own domain. Volunteered as launch reference.', [['nadia', 10, 'Perfect. Let\'s give them early access next week.']], ['🙌']],
  ['design', 'jonah', 22, 16, 'Pricing page copy draft is in the shared folder. Feedback welcome before Aria starts.', [['mei', 30, 'Left a few comments, mostly on the comparison table.']]],
  // week 3 (days 21-15)
  ['eng', 'kai', 21, 10, 'Per-component 90-day endpoint is live: /v2/components/:id/uptime?days=90. One call, 6 ms.', [['mei', 15, 'You\'re a hero.']], ['🔥']],
  ['general', 'jonah', 21, 9, 'Weekly numbers: 46 active teams (+2), trial-to-paid 17%, 2,180 checks running.', [], ['📈']],
  ['random', 'jonah', 20, 18, 'Recommendation thread: best podcast for a long train ride?', [['kai', 10, 'Anything about the history of the internet.'], ['mei', 30, 'Design-focused interviews. Will share a list.']]],
  ['customers', 'mei', 20, 10, 'Second round of usability sessions booked: four teams, 30 minutes each, next Tuesday.', [['jonah', 15, 'I\'ll take notes on two of them.']]],
  ['design', 'mei', 19, 12, 'Final status page design is up. Light and dark, desktop and phone. Ready for build.', [['kai', 20, 'Starting the custom domain flow next.'], ['nadia', 45, 'Gorgeous. Ship it.']], ['😍', '🚀']],
  ['pricing', 'mei', 19, 14, 'Pricing page mock now shows the annual toggle with "2 months free" next to it.', [['jonah', 20, 'Copy fits. Nice.']]],
  ['eng', 'kai', 18, 15, 'Status pages render from a static snapshot every 60 s, plus on any incident update. So they stay up even if the app is down.', [], ['🛡️']],
  ['leadership', 'nadia', 18, 17, 'Signed the agreement with the second-engineer candidate. Start date is three weeks after launch.', [['kai', 10, 'Great news.']], ['🎉']],
  ['customers', 'jonah', 17, 15, 'Larkspur Health: still on trial, but they like the region timeline. SSO remains their blocker.', []],
  ['general', 'nadia', 16, 9, 'Launch messaging in one line: "Know before your customers do." Thanks Aria for the draft.', [['jonah', 10, 'Love it.'], ['mei', 15, 'Fits the status page perfectly.']], ['💯']],
  ['design', 'mei', 16, 11, 'Announcement banner designs are in the Design drive: one in-app banner, one email header.', []],
  ['eng', 'kai', 15, 9, 'Custom domain flow: CNAME check, TLS, and a clear message when DNS isn\'t pointed yet. Half done.', [['mei', 30, 'Can the DNS message include the exact record to add?'], ['kai', 40, 'Yes, with a copy button.']]],
  // week 2 (days 14-8)
  ['general', 'jonah', 14, 9, 'Weekly numbers: 47 active teams, trial-to-paid 17.5%, 2,260 checks.', [], ['📈']],
  ['customers', 'jonah', 14, 15, 'Fernhill is live on the status page beta with their own domain. Zero issues so far.', [['kai', 20, 'The DNS check caught one typo in their CNAME. Working as intended.']], ['🎉']],
  ['eng', 'kai', 13, 11, 'Release branch cut for 2.0. Only fixes from here; new work goes to main.', [['nadia', 10, 'Noted.']], ['🌿']],
  ['design', 'mei', 13, 14, 'Onboarding checklist v2: four steps, the last one is "set up your status page". Mock in Figma-style frames in the drive.', [['jonah', 30, 'Can step 3 link to the alert rule docs?'], ['mei', 40, 'Added.']]],
  ['random', 'nadia', 12, 18, 'Team dinner after launch: I\'ll book somewhere with a big table and a vegetarian menu.', [['mei', 5, 'Yes please!'], ['kai', 20, 'In.'], ['jonah', 22, 'In.']], ['🍽️']],
  ['customers', 'mei', 11, 10, 'Second usability round done. Quiet hours are now found in under 10 seconds by all four teams.', [['nadia', 15, 'That\'s the before/after for the blog post.']], ['🙌']],
  ['incidents', 'kai', 11, 3, 'ap-southeast probe lost connectivity for 4 minutes. Two other regions disagreed, so no alert fired. Correct behaviour.', []],
  ['eng', 'kai', 10, 15, 'All three regions on the new runtime. p95 check scheduling delay: 210 ms.', [['mei', 30, 'From 2.4 s six weeks ago. Wow.']], ['🔥']],
  ['pricing', 'nadia', 9, 10, 'Existing teams keep their current plan for 12 months. Jonah, can you draft the email?', [['jonah', 30, 'Draft in Docs by tomorrow.']]],
  ['design', 'mei', 8, 15, 'Launch video storyboard: 45 seconds, status page first, then alert rules, then the 90-day strip.', [['jonah', 25, 'Script draft is in the launch-copy channel.']]],
  // week 1 (days 7-1)
  ['general', 'nadia', 7, 9, 'Launch week plan is pinned in #beacon-2-launch. One week to go!', [], ['🚀', '🙌']],
  ['eng', 'kai', 6, 11, 'Release candidate rc2 on staging: fixes the DNS message on mobile and two status page layout nits.', [['mei', 20, 'Checked on my phone. Looks right.']]],
  ['customers', 'jonah', 6, 15, 'Press: two newsletters want a short quote and a screenshot. Nadia, can you write the quote?', [['nadia', 30, 'Yes, by tomorrow morning.']]],
  ['design', 'mei', 5, 10, 'Final screenshots for the press kit are in the Design drive, light and dark.', [], ['✨']],
  ['random', 'kai', 5, 18, 'Launch-week playlist? Something calm for the on-call nights.', [['mei', 10, 'Lo-fi, obviously.'], ['jonah', 12, 'Seconded.']]],
  ['eng', 'kai', 4, 10, 'rc3 is the release build. Load runs pass at 20k checks a minute.', [['nadia', 15, 'Ship it.']], ['🚢']],
  ['general', 'jonah', 3, 9, 'Weekly numbers: 48 active teams, trial-to-paid 18%, 2,310 checks. Highest ever on all three.', [['nadia', 10, 'What a week to launch.']], ['📈', '🎉']],
  ['customers', 'jonah', 2, 14, 'Northgate Labs converted to Team. Flapping alerts were the reason they stayed.', [['kai', 10, 'Best kind of feedback.']], ['🎉']],
  ['design', 'mei', 1, 11, 'Last check of the in-app banner copy before it goes live. All good from me.', []],
];

// The launch channel and the copy channel, where most of the launch work is talked through.
export const launchMessages = [
  ['launch', 'nadia', 29, 11, 'Launch checklist v1 is in the project. Every task has an owner and a due date; ping me if a date looks wrong.', [['jonah', 20, 'Blog post date looks tight, moving it two days.'], ['nadia', 25, 'Fine by me.']], ['👍']],
  ['launch', 'kai', 27, 16, 'Engineering scope frozen: multi-region, status pages with custom domains, alert rules per environment.', [['mei', 10, 'Design scope matches.']], ['🧊']],
  ['launch', 'jonah', 26, 10, 'Draft launch timeline: press Tuesday 13:00 UTC, launch Wednesday 15:00 UTC, retro Friday.', [['nadia', 15, 'Locked.'], ['kai', 30, 'On-call for the whole week, with Nadia as secondary.']], ['📅']],
  ['launch', 'mei', 24, 9, 'Status page empty state: the lighthouse illustration is in. "No incidents in 90 days" reads lovely.', [['jonah', 12, 'This is going in the launch video.']], ['😍']],
  ['launch', 'kai', 22, 15, 'Alert rules per environment: backend done, UI wired, docs next.', [['mei', 20, 'Ping me for screenshots.']]],
  ['launch', 'jonah', 20, 14, 'Launch blog outline: the problem (flapping alerts at 3am), the fix (confirm after N, multi-region), the proof (beta numbers).', [['nadia', 25, 'Lead with the 3am story. Everyone has one.']], ['💡']],
  ['launch', 'nadia', 18, 10, 'Risk review: DNS-dependent custom domains and the pricing change for existing teams. Both have owners and a plan.', [['kai', 15, 'DNS check gives exact records to copy. Covered.'], ['jonah', 20, 'Email to existing teams drafted.']]],
  ['launch', 'mei', 16, 15, 'In-app announcement banner: one line, dismissible, links to the blog post. Final design attached in the drive.', []],
  ['launch', 'kai', 14, 11, 'Status page custom domains are live behind a flag for Fernhill. Everything else ships at launch.', [['jonah', 10, 'Fernhill is thrilled.']], ['🚦']],
  ['launch', 'jonah', 12, 9, 'Press list: six newsletters, two podcasts, one community post. Embargo Tuesday 13:00 UTC.', [['nadia', 30, 'Great list.']]],
  ['launch', 'nadia', 10, 16, 'Dress rehearsal Monday: we run the launch from this channel, start to finish, on staging.', [['kai', 5, 'I\'ll prep the release notes and the rollback plan.'], ['mei', 10, 'I\'ll have the banner and screenshots ready.']], ['🎬']],
  ['launch', 'kai', 9, 11, 'Rehearsal went smoothly. One fix: the banner showed for free teams on the old plan. Fixed.', [['nadia', 12, 'That\'s why we rehearse.']], ['✅']],
  ['launch', 'jonah', 8, 15, 'Launch email to all teams scheduled for Wednesday 15:05 UTC.', [], ['📬']],
  ['launch', 'mei', 6, 10, 'Launch video final cut: 44 seconds. Uploaded to the Design drive.', [['nadia', 20, 'Perfect length.'], ['jonah', 25, 'Captions added for social.']], ['🎥']],
  ['launch', 'kai', 5, 14, 'Go/no-go list is in the project as a checklist task. All green except release notes.', [['jonah', 15, 'Release notes by tomorrow noon.']]],
  ['launch', 'nadia', 3, 10, 'Final go/no-go: GO. Thank you all. See you Wednesday at 15:00 UTC in this channel.', [['kai', 2, '🚀'], ['mei', 3, 'Let\'s go!'], ['jonah', 4, 'Ready.']], ['🚀', '❤️']],
  ['copy', 'jonah', 5, 12, 'Aria, the pricing page needs a short FAQ: annual billing, what counts as a check, and what happens to existing plans.', [['aria', 60, 'On it. Draft by tomorrow.']]],
  ['copy', 'aria', 4, 10, 'FAQ draft is in the shared doc. I kept each answer under 40 words.', [['jonah', 30, 'Perfect. Two small edits left as comments.'], ['nadia', 45, 'Lovely voice. Matches the brand guide.']], ['✨']],
  ['copy', 'aria', 2, 11, 'Launch tweet thread draft: five posts, one per feature, last one is the 90-day strip GIF.', [['jonah', 20, 'Love the order.']], ['🧵']],
  ['copy', 'nadia', 1, 9, 'Aria, thank you for everything this month. The copy is the best we\'ve had.', [['aria', 40, 'It was a joy. Good luck on Wednesday!']], ['💜']],
];

export const moreDms = [
  { members: ['kai', 'mei'], lines: [['mei', 33, 10, 'Do you have time for a quick walkthrough of the rule editor build?'], ['kai', 33, 11, 'Sure, after standup.'], ['kai', 13, 15, 'The DNS copy button is in. Try it on your phone?'], ['mei', 13, 16, 'Works great.']] },
  { members: ['nadia', 'jonah'], lines: [['nadia', 25, 9, 'Great call with Fernhill yesterday. Can you send me the notes?'], ['jonah', 25, 10, 'Sent, in the customers channel and the tracker.'], ['jonah', 6, 15, 'Press quote draft is in Docs whenever you\'re ready.']] },
];

export const moreTasks = [
  ['launch', 'Press kit screenshots, light and dark', 'done', 'p2', 'mei', -5],
  ['cs', 'Monthly uptime report as PDF', 'backlog', 'p3', 'mei', 40],
  ['rel', 'Region timeline in the incident view', 'in_review', 'p2', 'kai', 3, 'Show which region saw the problem first.'],
];
