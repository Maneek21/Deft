# Current limitations

This page covers `v0.3.0-preview.184`. Read the [changelog](../CHANGELOG.md) for changes by version. The connected Email App and its Runtime ship separately. For its 1.9.0 previews, use the `compatibility.json` attached to the release. The separate Email program, 0.3.0, is installed on its own and has no such file. See also the [current author guide](connected-app-author-guide.md) and the [Email limits](https://github.com/Maneek21/deft-email/blob/main/docs/limitations.md). The preview.184 browser build includes App packages. An operator must enable them on the API. Apps that you make or install from an app file work without that.

Deft is an alpha. It is suitable for technical evaluation, internal use, and controlled pilots where an operator can tolerate breaking changes and investigate failures.

## Installation and upgrades

- Preview.184 has one database upgrade, which adds two indexes. Preview.183 has none of its own. Preview.182 has one, which adds indexes. Preview.181 and 180 have none of their own. Preview.179 has one, which adds indexes. Preview.178, 177, 176 and 175 have none of their own, preview.174 has three, preview.173 has none, and preview.172 has eighteen. They only add to the database; nothing you saved is changed or deleted. Make a backup, stop the old app, run `pnpm db:upgrade`, then start the new one. The schema head is `0.3.0-preview.184`. See [moving from 171 to 172](self-hosting.md#moving-from-171-to-172).
- Preview.171.5 needs no database upgrade when you come from 171.4. Preview.171.4 adds two small ones: a column for sign-ins, and an index and starting entries for the history of Knowledge pages. Run `pnpm db:upgrade` before you start the new app.
- Before [going back to 170](self-hosting.md#upgrading), pause **Private** and **Team** agents. On 170 anyone can mention them and guests regain access to company Knowledge. Agents paused because their owner left stay paused. People who chose a new accent colour see violet until they return to 171.
- Fresh installs use `pnpm db:push-full` to apply the Drizzle schema plus supplemental search and index SQL.
- Supported release-to-release upgrades use `pnpm db:upgrade` and begin at the `v0.2.0-preview.1` schema baseline.
- Named GHCR preview images are currently amd64-only.
- Historical databases created before `v0.2.0-preview.1` are not automatically adopted. The upgrader refuses unknown or incomplete schemas rather than mutating them.
- Raw `pnpm db:migrate` remains unsupported; the release upgrader owns the checksum ledger and compatibility checks.
- Schema migrations are forward-only; successful upgrades do not have an
  automatic downgrade. Operators should pin an image digest, back up Postgres
  and uploads, and rehearse restoring both with the previous image digest
  before updating.
- The [workspace export](workspace-export.md) covers selected records and attachments. Recovery requires database, uploads and configuration backups.

## Deployment contract

- One workspace per self-hosted deployment is the supported v1 contract.
- Docker Compose is the primary documented deployment path.
- The API requires a long-running container host with WebSocket support; it is not suited to a request-only serverless runtime.
- Self-hosters operate DNS, HTTPS, reverse proxy, backups, storage, monitoring, and incident response.
- No uptime SLA or managed support contract is included with the repository.

## AI and agents

- Only workspace owners and admins can create shared agents. Every member can connect one [Claude Code and one Codex of their own](agent-bridge.md#your-own-claude-and-codex); guests cannot.
- Your own Claude or Codex has fixed settings: it proposes changes for your approval and takes at most 50 actions a day. It has no apps, app records, connected tools, webhooks, triggers or schedules, and it does not run plans. Team details and workloads, calendar events and work records are not available to it either.
- Your own Claude or Codex writes messages only where you asked it. In a direct message with you, it cannot post to a room or change a room's page; ask it in that room instead. It proposes a workspace page only in a room that everyone who can read the page is in.
- Before going back to 171, turn **Personal agents** off under **Agent employees** and pause the ones that are connected. 171 does not know the switch or these limits.
- An agent running on a person's own [Claude Code or Codex](agent-bridge.md) answers only its owner. You can't share it with anyone else, even if it was shared before the upgrade. It answers while its window is open.
- When you remove a person, Deft pauses their agents and revokes the keys. Check **Agent employees** after upgrading. Agents whose owner left before 171 can still be running.
- Ending an agent's key under **Settings → Service API access** ends that key everywhere. A key you have ended cannot be turned on again. To replace a key, make a new one on the agent's page: that ends the old one and keeps the agent's document access. An agent can hold a second key for its chat channel, so to stop an agent altogether, pause it.
- If you turned off or deleted an agent's key before 171.4, open the agent and make a new key. That ends every older one.
- Agents keep their existing names. If a name is blank, reserved (such as Defty) or already in use, an owner or admin must rename the agent before choosing **Take over**. An agent that shares a person's name won't receive mentions meant for that person.
- A question posted directly in a room gives the agent no earlier messages. Use a thread for follow-up questions.
- With an AI provider set, Deft sends messages in public channels to it to sort them. It sorts messages in private channels and direct messages itself. It can still send messages from private channels Defty was added to, to save decisions and facts in Knowledge, and any message when Defty looks for an answer to someone who can read it. Shortly before a meeting it can send recent channel messages to prepare the brief, but no direct messages. See [AI data flow](self-hosting.md#ai-data-flow).
- An agent gets no notice of the next copy of a repeating task until someone assigns it to the agent or mentions it.
- In a public room, other people's agents can read an answer even if they cannot open the document it came from. Ask in a direct message for private information.
- When an agent answers in a document comment, Deft gives it only what everyone who can open the document can see, so the answer may leave something out. The agent can still repeat something it learned elsewhere.
- In a workspace with just one person and their agents, Defty may use that person's documents in a public room. People who join later can read the answers.
- Deft refuses an agent's edits to a document or sheet after your request expires.
- If an agent leaves out who asked for a proposal, Deft can associate an unrelated proposal with the person whose request the agent is working on. Check the details before deciding.
- Core workspace features run without a Deft AI provider. Defty reasoning needs one; personal MCP clients can use their own AI provider.
- Personal MCP clients act as the authorizing user; their writes do not automatically enter the Agent Employee approval queue. See [identity and approval boundaries](self-hosting.md#identity-approvals-and-action-history).
- Knowledge summaries can be wrong or outlive a correction to their source; review and correct durable knowledge and resulting tasks.
- Self-hosted storage does not imply local AI processing: configured providers and permitted external clients can receive workspace content. See [AI data flow](self-hosting.md#ai-data-flow).
- Model output is probabilistic. Deft validates structured drafts and applies permission and approval rules, but cannot guarantee perfect interpretation.
- Agent employees require a separately operated compatible runtime. Deft does not host every external runtime or tool.
- A seeded demo identity is not proof of a live Hermes integration. Preview.184 is a core release and makes no Hermes compatibility claim.
- A healthy token or connection does not guarantee that an external runtime is online, subscribed, or able to finish assigned work.
- Autonomous behavior remains bounded by scopes, trust, approvals, action caps, provider availability, and customer configuration.
- Defty asks before creating tasks or posting messages when you ask it in chat. It changes an existing document only for someone who can edit it. At Standard or Autonomous trust the edit can go straight in, which includes replacing or deleting text, when the request or that person's setting allows it and the drive accepts direct edits. You can undo the edit. Otherwise, and always in a document that guests can open, it is a suggestion for that person to review.
- An agent employee can normally post, reply and send direct messages without approval. Room membership, visibility, limits on repeated replies and the daily action cap still apply. If Deft stops an agent on a schedule because it keeps repeating the same task or message, it can read but cannot make changes until an owner or admin restarts it. Some edits to Knowledge pages of spaces it can open also go through without approval. Other writes follow the agent's trust level.
- No trust level auto-runs a call classed as destructive. That includes a connected tool that declares itself destructive, tools whose names match a destructive name in any letter case, and `remove_dependency`. A destructive action held for approval is stored at the full tier. Each step of a Defty plan carries a destructive flag, and a destructive step needs its own approval.
- The action lists, receipts, Home activity and Notifications show a Defty action only to its requester and to owners and admins (guests: their own only). Only the requester, or an owner or admin who can still see the target, can undo it, and only while the task still has the value the action set. Defty posts one reply per trigger message.
- The person who asked decides on an agent's proposal. An owner or admin with access steps in only when nobody asked or the requester cannot decide. Guests can see their own proposals in Deft but cannot approve or reject them. Deft offers no approval tools to guests' AI apps. Assigning an approver does not override this rule. Notifications, Attention and the personal MCP tools use the same rule to list and count approvals.
- An employee's wiki page update is applied only while the fields it writes are unchanged since it was proposed, and a page creation only at the slug fixed when proposed; otherwise the approval ends and nothing is written. A plan created for an agent employee binds to an active employee of the same workspace. Connected tools are available to members, admins and owners, not to guests.
- The daily standup and the meeting brief are written from prepared evidence with no tools, so they appear in their evidence-only form when the draft contains a link, approval or sign-off wording, or a task key that is not in the evidence. Meeting briefs go only to active members of the workspace the meeting belongs to. Run text (employee activity entries, diagnostics, plan step text) is limited to the people who may read it, which can be fewer than the people who see the entry; other members see the entry or status without the text.
- Deft does not record what an employee's own runtime spends, so it shows no cost and sets no money limit. The daily action cap (`max_daily_actions`) is enforced; use it and your runtime's own limits to bound cost.
- Defty does not turn chat messages into tasks on its own. It does save decisions and facts from public channels, and from private channels it was added to, as Knowledge pages without asking. Direct messages are left out. Write “don’t save this” or “do not save this” in a discussion to keep it out, and check new pages in Knowledge. Defty does not manage agent employees, connections or triggers.

## Guests, chat and tasks

- Realtime rooms and presence are per workspace: a person who belongs to two workspaces shows as online only in the workspace where their session is connected.
- A guest can open a company Knowledge page only when it came from one of their rooms and Deft added no text to it from a room they are not in. Deft can't tell where pasted text came from. Pages that left a room before 171.5 stay as they are; if you invite guests, check which of those they can open.
- Guests see Deft's built-in skills, not the skills your team wrote.
- Guests cannot change a project's name, description, icon or colour. They can add tasks only to projects they lead or that link to their rooms.
- Somebody who is made a guest no longer leads their projects and teams. Someone who became a guest before preview.174 may still lead a project and see it. **Settings → People** names them to owners and admins, and **End lead** there ends all leads of that guest.
- Guests see only the built-in task templates, not the workspace's own. A label a template needs is left out when a guest applies it and the workspace lacks it, or uses it only where the guest can't see it. Descriptions in a template are plain text.
- If two people replace the same selected word or number in a Drive document at the same time, their edits can run together. For example, replacing `2025` with `2026` and `2027` can leave `202726`.
- **Import Excel** in a spreadsheet reads the first visible tab of an `.xlsx` file of up to 10 MB and replaces the sheet, for anyone who can edit it. The window shows the first rows and what is left out before anything changes, and **History** keeps the sheet from before. Only values are imported: a formula gives its last saved result, a merged area its value in the first cell. Percentages become plain numbers, times become text, and a currency a sheet does not have becomes a plain number. A column of digits kept as text, and whole numbers of 13 digits or more without a currency or thousands separators, stay text. A tab with more than 5,000 rows, 50 columns or 40,000 filled cells is refused, as are `.xls`, `.xlsb` and password-protected files.
- **Export Excel** writes the current results of a spreadsheet, not its formulas, to one tab. Dates before March 1900 are written as text. Anyone who can open the spreadsheet can export it.
- If the editor can't preserve the formatting of an imported task description, Deft keeps the original and shows a read-only preview without loading images from other sites.
- **Export CSV** holds up to 10,000 tasks, subtasks included, and one export runs at a time for each person. **Completed** is empty for a task that was created as done. Text that a spreadsheet would run as a formula starts with an apostrophe.
- **Export this list** in an app holds up to 10,000 records and says so when there are more. Every field is a column, and people who are no longer in the workspace are written as **Former member**. The app's **Import CSV** reads up to 100 rows at a time, so a bigger exported file has to be split before it can be read back. People and links are in the file but are not read back.
- **Hours** has no timer. A week begins on Sunday, as in the calendar. **Download CSV** there holds up to 100,000 entries; its **Hours** column is rounded to two decimals, and **Minutes** is exact.
- **Download your data** leaves out files, mail and the text of private assistant conversations, and is not a backup. It holds up to 2 GB of content. It can take several minutes in a large workspace. See [workspace export](workspace-export.md#download-your-data).
- If one person moves blocks of a task description while another changes its text, **Keep both** can show a moved block twice. The text is preserved.
- Members can browse public channels, read them and find their messages in search before joining. They join to post. Guests see only the channels they were added to. Use a private channel for anything the whole team should not see.
- Leaving a channel does not transfer management. When a creator is removed from the workspace, their named replacement takes over only the public and private channels they already belong to. The replacement must be an active workspace member. Guests and agents cannot take over. Nobody is added automatically. Without an eligible replacement, no one inherits the creator’s controls.
- Self-hosted Deft sends no email. Invites and password recovery are links an admin generates and shares.

## MCP and external tools

- Deft supports streamable HTTP MCP with OAuth or personal bearer-token access, depending on the client.
- If your AI app stops waiting for an answer, Deft may still make the change. Check the result before asking again.
- Client support varies by vendor, application, account tier, and connector policy.
- Native Slack, Gmail, GitHub, Google Calendar OAuth, Linear, and Notion connectors are not part of the current self-hosted v1 promise.
- External tools should be connected through a customer-owned agent runtime or MCP server.
- Calendar subscriptions through ICS are read-only and are fetched only from public internet addresses on ports 80 and 443, except exact feed URLs a self-hosted operator lists in `DEFT_CALENDAR_PRIVATE_URL_ALLOWLIST`; native Deft calendar events are writable inside Deft.
- People on a Deft event say yes, maybe or no in Notifications or in the event, until it ends. Everybody on the event sees the answers, and its organizer has one notice with them. A guest answers and joins the meeting in Notifications only, because guests do not see calendar events. A guest who organizes an event gets answers only from people they share a room with. Agents and people outside the workspace are not told, no email is sent, and events from subscribed calendars, accepted invitations and events made by apps take no answer.
- An event's meeting link is an https address or a channel. A channel's name shows only to people who can open it. Deft does not create Google Meet, Zoom or Microsoft Teams meetings.
- A Deft event repeats every day, week or month, on the day of its first date. The 31st falls on the last day of a shorter month. An edit changes all its dates; one date can be deleted but not changed on its own. The clock time follows the time zone of the person who made it.
- The published calendar feed has a repeating event as one series, with its deleted dates left out.
- Everyone who sees an event can set their own reminder on it: at the start, or 5, 10 or 30 minutes, an hour or a day before. Nobody else sees it. A repeating event reminds before every date. An all-day event starts at the person's own midnight, also after a change of time zone. After a time in which the server was off, the reminder that was waiting comes late, and those of other missed dates do not come.
- A single event that is taken out of a subscribed calendar goes from Deft after the next complete reading, unless it has already begun.

## Apps and Modules

[Modules and Apps](modules-and-apps.md) use different packaging and installation paths. Standalone Modules do not require the experimental Apps flags. Module v1 records are organization-wide for owners, admins, and members; guests are denied, and private rows, collections, and fields are not supported.

- App packages are disabled by default. The API requires `DEFT_APPS_ENABLED=true`, and the web build requires `NEXT_PUBLIC_FEATURE_APPS=true`.
- Connected App execution and bounded automations add further flags and operator review. They are experimental and disabled by default in preview.184.
- Internal Apps provide declarative records and native views. The Apps developer preview adds bounded trusted UI, external Runtime and governed source-sync contracts that need reviewed setup. Arbitrary custom UI, public portals and self-granted execution are not provided.
- A package's requested permissions are review input. The host owns installation, grants, connector binding, activation, and execution authority.

## Scale and performance

- In a test on a small server with two shared CPUs, 12 people worked at once without errors. With about 25 people active at once, Deft slowed down sharply after a few minutes. Give a busy workspace more CPU.
- The project includes synthetic 60-person certification and substantial local/public-demo dogfooding.
- That evidence is not a production benchmark, capacity guarantee, or substitute for load testing on the operator's hardware.
- Sustained concurrency, large file volume, long retention, WebSocket fanout, notification bursts, and job backlog should be tested for each deployment.

## Security and compliance

- Deft has ongoing auth, org-isolation, space-membership, MCP, upload, and rich-content security tests.
- Deft has not completed an independent security audit.
- Deft does not claim SOC 2, ISO 27001, HIPAA, GDPR certification, DLP, eDiscovery, or an uptime SLA.
- Operators remain responsible for regional privacy, retention, backup, access, and compliance obligations.

## Product boundaries

- Web application only; no native desktop or mobile app.
- No offline-first mode. If the connection drops while you write in a document or spreadsheet, stay on that page until you reconnect; leaving or closing it first can lose your latest changes.
- Huddles are browser-based and connect people directly. On strict office or hotel networks a call may need a relay, which an operator sets with the two `CLOUDFLARE_TURN_*` settings in `.env`. Huddles are not a substitute for a dedicated large-group meeting platform.
- Cameras and screen sharing work in huddles of up to four people. One person at a time can share a screen, a window or a tab; when a fifth person joins, sharing stops and cameras go off. Sharing needs a computer: phones can watch only. The sound of the computer is not sent, and nothing is recorded. While someone shares, their screen takes the place of their camera.
- Knowledge is link- and graph-oriented, not a full Notion-style block database system.
- Task management does not currently target portfolio planning, sprint analytics, OKRs, billing, or a custom report builder.
- Some lower-frequency settings and administrative flows have less dogfood depth than chat, tasks, knowledge, MCP, and agent workflows.
- A Figma, YouTube or Loom block opens the whole file or video: a link to one Figma frame opens the file at its start, and a Figma branch stays a link. YouTube's player runs only when it learns where it is shown, so after **Load** YouTube gets the address of your workspace, never the document's. Figma and Loom get no address.

These limitations should shrink over time. Track direction in [ROADMAP.md](../ROADMAP.md) and release-specific changes in [CHANGELOG.md](../CHANGELOG.md).
