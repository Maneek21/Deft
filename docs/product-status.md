# What you can use today

Deft is a self-hostable workspace where people and agents share conversations,
tasks and company knowledge. You can use the workspace without an AI provider.
When you connect one, agents work through scoped tools and review policies.

The project is in alpha. Use a named preview for evaluation, read its release
notes before upgrading, and keep a tested backup of your workspace.

## What changed in preview.184

This release has one database upgrade, which adds two indexes.

- Inbox opens faster when many people come back at once, and entries that arrived at the same moment keep their order.
- When nobody else can decide on an agent's request, all active owners and admins get it, as long as each of them may read everything it refers to.
- Words from a chat message in an agent's request are shown only to people who can open that conversation.
- A conversation with an agent keeps its people. Adding someone starts a new group.
- Agents' messages show your team's emoji.
- The title of a document or spreadsheet keeps what you type when a refresh arrives.
- An agent's edit blocks a large spreadsheet for less time.

## What changed in preview.183

This release has no database upgrade of its own.

- Point at a message with a mouse and react with one press.
- A long task table no longer skips tasks saved within the same fraction of a second, and sizes sort from XS to XL.
- The title of a document or spreadsheet is saved when you go to another page.
- The Team card leaves out invited people who never signed in and have no open task you can see, and Home counts shared tasks too.
- The speaking ring in a call goes out when somebody stops talking.
- A paused plan goes on at the earliest step that isn't done.
- New Knowledge pages with a title in any script get an address that works.
- Task details are much smaller to load in a workspace with profile photos.

## What changed in preview.182

This release has one database upgrade, which adds indexes. Make a backup, stop the old app and run `pnpm db:upgrade`.

- Your team's own emoji work in messages too, and copying a message keeps their names.
- Slides show pictures and tables. A closed fold-out shows only its title.
- Unread counts are quicker, and count what the chat shows.
- A document sent to one person goes to a chat with just the sender and recipient.
- Scheduled messages and voice messages tell people like typed ones.
- A person is on a task once: the one it is assigned to, or an additional person.
- The card for sending from an app counts everybody who can read it there, and asks again when something has changed.
- Calendar feeds show all-day events as whole days and leave out cancelled ones.
- The setup lines for Email name Email 0.3.0.

## What changed in preview.181

This release has no database upgrade of its own. Coming from 178 or older, stop the old app, make a backup and run the upgrade of preview.179.

- A document can be moved to its exact place: the drive, and then the top of it, a folder or a page.
- Your team's own emoji are in the emoji picker, and you can react with them.
- Slides name the people, tasks and pages that a document mentions, for each reader by what they may see.
- A guest reads an agent's name only when they share a room with it, and links pages of the rooms they write in.
- The action log in Settings names who asked for each action.
- A project opens fast right after many tasks were made at once, and so do the task lists of very large projects.
- The calendar opens on today in the time zone of your profile, however many invitations you have accepted.
- Home shows today's standup to teammates in every time zone.

## What changed in preview.180

This release has no database upgrade of its own. From 174 to 178, make a backup, stop the old app and run `pnpm db:upgrade` (one upgrade, of preview.179). From 173 or older, read "Before you upgrade" of preview.174 in the [changelog](../CHANGELOG.md) first.

- Snoozed messages have their own tab on the Reminders page, and "Pause for…" switches Do Not Disturb on for the time you choose.
- Code blocks in documents have colours, a choice of language and a Copy button.
- An archived room takes nothing new, and it says so.
- Several messages forwarded into one room at the same moment all arrive.
- A plan step that waits for a yes closes when the person whose plan it is loses access.
- Documents have a table of contents (type /toc), subpages, and a Present view that shows them as slides.
- Templates can be applied and saved on a project's task page, and Cancelled is in the Status menu for several tasks at once.
- Everybody assigned to a task is on its card, and Defty and connected assistants see them too.
- A repeating event reminds you of the date that is on or comes next after Deft was stopped for a while.

## What changed in preview.179

This release has one database upgrade. It adds five indexes and changes nothing you have. Stop the old app, make a backup, then run it.

- After Deft was stopped for a while, old alerts stay away, and Defty asks before it answers an old question.
- Watching a restricted task no longer opens it. Add the person as an additional assignee, or name them on the task.
- The content of an agent's request is shown to who asked and to people who can read the rooms it came from.
- While Deft is started read-only, a refused change says so.
- A half-typed task comment stays in the browser tab.
- Home, My insights and the team overview answer sooner in a big workspace.

## What changed in preview.178

A small repair version. This release has no database upgrade of its own. Coming from 173 or older, make a backup and run the upgrades of preview.174.

- Words stay under their headings when a table with uneven rows is edited.
- "Open knowledge" is back on finished requests that named the page only by its id.
- When a task can't take the status that was approved, a sentence says which one was asked for and that nothing was changed.

## What changed in preview.177

A repair version. This release has no database upgrade of its own. Coming from 173 or older, make a backup and run the upgrades of preview.174.

- With a table inside a cell, the bar under a table works in the table it stands at.
- Words typed without a connection stay on the page while live editing is full.
- App lists can be read while Deft is started read-only, and open pages say when it runs normally again.
- Requests have a size limit in more places.

If your team approves requests of connected agents, or your Deft can be reached from the internet, install it soon.

## What changed in preview.176

This release has no database upgrade of its own. Coming from 173 or older, make a backup and run the upgrades of preview.174.

- Owners and admins can [delete an app](modules-and-apps.md#delete-an-app) and bring it back for 30 days.
- Documents open and close more reliably, also with content from an import or a connected agent.
- After a yes or no, the line in a room names a task, a project or a room only when everybody there can open it.

If your team works with many documents, install it soon.

## What changed in preview.175

This release has no database upgrade of its own. Coming from 173 or older, make a backup and run the upgrades of preview.174.

- An owner or admin chooses on an agent's Access page which projects it works in.
- What a connected agent asks for is shown to the person who asked and to whoever decides. Others see that there was a request.
- **Settings → People** names the guests who lead a project or a team. A guest who has tasks in a project sees its name and those tasks, without its description.
- One app whose file can't be read no longer empties the list of apps.

If your workspace has guests or AI agents, install it soon.

## What changed in preview.174

This release has three database upgrades. They only add tables. Make a backup before you upgrade: to go back to 173, you restore it.

- Nine starter apps, each with sample records to look at before you add it. Reminders for a date in an app, and a CSV export of a list.
- A task from an agent or a connected AI app goes to the project that is named. When it is not clear which one is meant, they are asked.
- Somebody who is made a guest no longer leads projects and teams. Guests see less of agents.
- Two people who edit one app record no longer lose what they typed.
- With your OpenAI key, answers use GPT-6.3 Astra. Summaries and finding tasks use GPT-6 Luna.

If your workspace has guests or AI agents, install it soon.

## What changed in preview.173

This release repairs 172. It has no new settings and no database upgrade of its own.

- Defty and agents give a person only the messages, tasks, files, Knowledge pages and calendar entries that person may see. Plans are given to agents by members.
- Guests see less of what is not theirs.
- A task change that could not be saved keeps what you typed. Spreadsheets keep every letter. The board of a big project no longer freezes.
- Scheduled messages for the same minute are all sent. One that is more than an hour late goes back to its sender.
- Once a day Deft deletes notices that were read at least 12 months ago, and technical logs older than 12 months.

If your workspace has guests or AI agents, install it soon.

## What changed in preview.172

- Every member can connect one [Claude Code and one Codex of their own](agent-bridge.md#your-own-claude-and-codex). It answers only its owner.
- Tasks have hours, sign-off, project updates and templates of your own. Import them from another tool's CSV file, and export them.
- Events can repeat and take answers. You can set your own reminder on one.
- Share a file or a read-only copy of a document with people outside, by a link that ends after 1 to 90 days.
- Import a zip of Word, Markdown or HTML files, and read and write Excel files in a spreadsheet.
- With an AI provider set, only messages in public channels go to it to be sorted.

Read [moving from 171 to 172](self-hosting.md#moving-from-171-to-172) before you upgrade. It also says how to go back.

## What changed in preview.171

- Mention `@claude` or `@codex` in Deft, then ask another question in the same thread without repeating the handle. A workspace owner or admin sets up the [agent](agent-bridge.md). New agents start **Private**.
- **Settings → Personal AI connections** helps you use Deft from your own AI app. Its recipes give the app the full list of tools. An app that needs a shorter list can use the same address with `?profile=core` or `?profile=work` instead of `?profile=full`. Grant `approve:actions` to decide proposals from the app. Deft offers no approval tools to guests' AI apps.
- The person who asked decides on a proposal. An owner or admin steps in if that person cannot decide or nobody asked. Guests can see their own proposals but cannot decide them.
- Guests see company Knowledge only from their own rooms. They can add tasks only to projects they lead or that link to their rooms. They cannot change project details.
- **Settings → Appearance** offers eleven accent colours and a custom colour. Buttons and text adjust for Light and Dark.
- If the editor can't preserve the formatting of an imported task description, Deft keeps the original and shows a read-only preview without loading images from other sites.
- People can edit the same task description together. Simultaneous changes to the order of blocks in a very long description can still leave duplicates.

See the [known limits](current-limitations.md#ai-and-agents) and [upgrade instructions](self-hosting.md#upgrading) before switching versions.

## Choose a version

**v0.3.0-preview.184** is a **core** release with the Apps-enabled browser profile and Author Kit `0.1.0-alpha.43`. The API switches for Apps stay off by default. The standalone Email App and its Runtime ship separately. Check the `compatibility.json` attached to your Email release for its required Host version. See [App release boundaries](app-release-boundaries.md).

Use the files and image from the same [published release](https://github.com/Maneek21/Deft/releases). The [changelog](../CHANGELOG.md) lists changes by version.

| Capability | Availability | How to start |
|---|---|---|
| Chat, Tasks, Drive documents, Knowledge, Calendar and team administration | Available in the published preview | [Install Deft](self-hosting.md) |
| Defty | Available when an operator configures a supported AI provider. Task proposals in chat need your approval | [AI and agent limits](current-limitations.md#ai-and-agents) |
| Personal MCP access | Acts as you. Authentication and [client support](mcp-client-compatibility-matrix.md) vary | [Connect an AI client](getting-started.md#connect-an-ai-client) |
| Connected agents | An agent running on a person's own Claude Code or Codex answers only its owner and cannot be shared. Other agents can serve a team or the workspace | [Run your own agent](agent-bridge.md) |
| Standalone Modules | Available; upload a manifest in Settings → Apps | [Build your first Module](tutorials/first-module.md) |
| Internal App packages | Experimental and disabled by default; package declarative resources with App Kit | [Build an internal App](getting-started.md#build-an-internal-app) |
| Connected Apps and bounded scheduled actions | Included in the published preview; experimental; the runtime flags below are off unless an operator sets them | [Connected App author guide](connected-app-author-guide.md) |
| Certified Hermes bundle | Preview.184 makes no Hermes compatibility claim | Read the chosen release's compatibility and certification notes |
| External Runtime, governed source sync and trusted App UI | Available in the scoped Apps developer preview; requires reviewed setup and compatible artifacts | [Connected App author guide](connected-app-author-guide.md) |
| Arbitrary custom App UI and public portals | Planned; outside the trusted renderer contract | [Roadmap](../ROADMAP.md) |
| Hosted Deft service | Not currently offered | Self-host using the supported Docker Compose path |

Standalone Modules do not need the experimental Apps flags. See [Modules and Apps](modules-and-apps.md) for the two installation paths.

Apps require `DEFT_APPS_ENABLED=true` on the API and
`NEXT_PUBLIC_FEATURE_APPS=true` in the web build. Connected execution needs
`DEFT_APP_RUNS_ENABLED=true`, `DEFT_APP_RUN_APP_ORIGIN_ENABLED=true` and a valid
`DEFT_APP_RUN_KEYRINGS` secret. Bounded automations also need
`DEFT_APP_AUTOMATIONS_ENABLED=true`. Follow the [operator guide](app-run-operations.md)
when enabling these together. Flags do not grant an App permission: its package
and requested access still need operator review.
The example configuration leaves these features off. See the author and operator
guides before enabling them; do not assume an image was built with an opt-in UI.

## What Deft controls

Deft is authoritative for the shared workplace record and access to it. Its
supported tools enforce workspace permissions; governed actions follow approval
policies and produce attributable receipts. Ordinary workspace edits retain the
history provided by that feature. Personal MCP access acts with the permissions
of the person who authorized it.

When you ask Defty for something in chat, tasks, messages and other changes wait for your approval at every trust level. Some work runs without asking: the daily standup in the default channel, notes Defty remembers for you, and Knowledge pages made from decisions and facts in public channels and in private channels Defty was added to.

An edit to an existing document can go straight in when the workspace trust level is Standard or Autonomous, the person who asked can edit the document and the drive accepts direct edits. Unless your request or your choice in **Settings → Documents** says otherwise, that happens while nobody else has the document open; otherwise it arrives as a suggestion that only you review. Defty always suggests in a document that guests can open. The workspace trust level governs Defty's background work and is the upper limit for every direct document edit, also by agent employees and by your own AI app. Before Defty uses a document in a shared channel, it checks that everyone who reads the channel at that moment can open it. People who join later, and other people's agents in a public channel, can still read the answer.

An agent employee can normally post, reply and send direct messages without approval. Room membership, visibility, limits on repeated replies and the daily action cap still apply. If Deft stops an agent on a schedule because it keeps repeating the same task or message, it can read but cannot make changes until an owner or admin restarts it. Some edits to Knowledge pages of spaces it can open also go through without approval. Other writes follow the agent's trust level.

Tool inputs and results and proposed parameters on a Defty message are delivered only to the person who asked and to owners and admins. No trust level auto-runs a call classed as destructive, and each step of a Defty plan carries a destructive flag and needs its own approval when destructive. The action lists, receipts, dashboard activity and inbox show a Defty action only to its requester and to owners and admins. Employee activity text, diagnostics and plan step text are limited to the people who may read them; other members see the status without the text.

Deft does not record what an employee's own runtime spends, so it shows no cost and sets no money limit. The daily action cap (`max_daily_actions`) is enforced; use it and your runtime's own limits to bound cost. Passive task-candidate extraction from chat is disabled by default; operators can enable it with `DEFT_ENABLE_BACKGROUND_TASK_CAPTURE=1`.

The person who asked decides on an agent's proposal. An owner or admin with access steps in only when nobody asked or the requester cannot decide. Guests can see their own proposals but cannot approve or reject them. Assigning an approver does not override this rule. Notifications, Attention and the personal MCP tools use the same rule to list and count approvals.

An employee's wiki page update is applied only while the fields it writes are unchanged since it was proposed, and a page creation only at the slug fixed when proposed; otherwise the approval ends and nothing is written. A plan created for an agent employee binds to an active employee of the same workspace. Connected tools are available to members, admins and owners, not to guests.

The daily standup and the meeting brief are written from prepared evidence with no tools, so they appear in their evidence-only form when the draft contains a link, approval or sign-off wording, or a task key that is not in the evidence. Meeting briefs go only to active members of the workspace the meeting belongs to. Defty does not manage agent employees, connections or triggers.

An external agent can also have private memory, its own skills, model settings and
tools. Its operator owns those choices and the costs they incur outside Deft.
Deft-side limits are not a cap on every action or model call that runtime makes.
Shared Knowledge and private runtime memory serve different purposes; connecting
an agent does not give Deft control over the agent's entire execution environment.

## Apps and Modules

A Module describes domain records, relationships and native views. An App packages
supported extensions for review and installation in a workspace. Connected Apps
can request additional supported capabilities, subject to a separate review.

Start with an internal workflow, such as tracking vendors and linking their records
to tasks. A public vendor portal also needs external-user access and custom
experiences that the current general App contract does not provide.

## Three ways to try Deft

Follow [Getting started](getting-started.md) to create a small workspace, connect a
personal AI client, or build a supported internal App. Each route identifies the
prerequisites and the result you should see. For operating limits, read
[Current limitations](current-limitations.md); for changes between versions, read
the [Changelog](../CHANGELOG.md).
