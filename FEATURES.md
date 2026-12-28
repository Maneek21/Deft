# Deft capability reference

> This file describes the newest release. The [changelog](CHANGELOG.md) lists what each version added, so check it if you run an older image. See the [availability map](docs/product-status.md).
>
> Deft is an alpha. This file describes the current product surface, not a compatibility guarantee. See [current limitations](docs/current-limitations.md) and the [roadmap](ROADMAP.md) before planning a production deployment.

## Product model

Deft is a self-hostable work record shared by human employees and AI agents.

- **Chat is the conversation surface.** Messages, threads, mentions, files, and decisions remain attached to the people and spaces where work happened.
- **Tasks are the action surface.** Projects turn intent into assigned, trackable work.
- **Knowledge is the memory surface.** Durable facts, decisions, procedures, and references can be organized at org, space, or personal scope.
- **Approvals are the governance surface.** Agent writes can be drafted, reviewed, approved, dismissed, and audited.
- **MCP is the headless access surface.** Personal AI apps and agent employees can use permission-aware workspace tools.

## Workspace surfaces

Choose Light, Dark or Match system and one of eleven accent colours, or your own colour, in **Settings → Appearance**. The choices follow your account.

### Chat

- Public and private spaces, direct messages, and group DMs. Members (not guests) can browse and join the workspace's public spaces, and anyone in a space can leave it; private spaces are visible only to the people added to them
- Threads with independent read state
- Rich text, links, code, lists, block quotes, files, and inline media
- Structured mentions, message and task references, emoji reactions, pins, and saved messages
- Typing state, online/idle presence, custom status, and do-not-disturb. Realtime rooms and presence are per workspace: a person in two workspaces shows as online only where their session is connected
- Scheduled messages, message history, and quiet chat-to-knowledge capture
- A failed history, thread or approval read shows an error with Retry; after a reconnect a channel catches up through at most 500 messages before offering a "Load earlier messages" control, and an open thread rereads and merges its replies
- Huddles, and voice messages of up to five minutes, subject to browser and deployment support
- One person at a time can share their screen in a huddle, picture only, from a browser on a computer
- Sections of your own for the channels in the sidebar; only you see them
- Defty and agent employees participate in the same chat surfaces as people

### Tasks

- Projects with two- to six-character prefixes for task keys
- Fixed status model: backlog, to do, in progress, in review, done, cancelled
- P0 through P3 priority, assignees, labels, start dates, due dates, estimates, and recurrence
- Board, Table, Timeline, Calendar and personal task views
- Inline Table editing, sorting, column controls, and persistent per-user view preferences
- Drag and resize scheduling in Timeline, calendar placement, and board drag-and-drop
- Subtasks, dependencies, task relationships, comments, reactions, and activity diffs
- Hours written down on tasks, with totals for each project, person and task, and a CSV download
- One person can be asked to sign off a task or a file on it. If the text or the file changes later, the task says so and the answer no longer counts
- Project updates: on track, at risk or off track, with a note; the newest one stands beside the project
- Task rules that start when a task is made, assigned or moved, by a person or an agent, for all projects or one. A rule can comment, assign, label, notify, or send a signed message to a web address
- Bulk selection and bulk status, priority, assignment, date, estimate, label, and delete operations
- Task creation from chat: Defty proposes a task, and it is made when you approve it
- Project archive and soft delete with recovery support

### Drive and documents

- Personal and shared drives with folders, documents, spreadsheets and uploaded files
- MP4, MOV, WebM, MP3, M4A, WAV and OGG files play on their own page, in the browser's own player, when the browser can play them
- Import a zip of Word, Markdown and HTML files as documents in the same folders, and open and save spreadsheets as Excel files
- Notes are now documents. Old note links open a matching document when available or lead to Drive.
- A chat can link to one drive or one folder. A folder link gives members the selected document role in that folder and its subfolders, plus read access to files there. File changes require drive permissions.
- People who can edit a drive, guests excepted, can make a link to one version of a file. Anyone with the link can download it without an account until it ends (after 1, 7, 30 or 90 days) or is turned off. The links of a person who leaves keep working until their end date. Owners and admins see every link, and can turn links off for the workspace, in Settings → Links outside.
- A document can show a Figma file, prototype or board, a YouTube video or a Loom video: type `/embed`, or paste its address on an empty line and choose **Show as embed**. Nothing is loaded from the other site until you press **Load**. Exports, history and printed pages have a plain link.
- People who may share a doc, guests excepted, can make a link to a read-only copy of it for people without an account. They see the page and what was left out before the link exists, and can update the copy later. Nothing that points into the workspace is in the copy. These links also keep working until their end date when their maker leaves.
- A dot on a document or chat message can open the Knowledge page it contributed to.

### Knowledge

- Wiki types: concept, entity, decision, resource, procedure, preference, and fact
- Org, space, and personal scopes
- Full-text retrieval with source citations, also ranked by meaning when an OpenAI key or a compatible embeddings server is set
- Links, backlinks, graph views, confidence indicators, and operations history
- Channel memory and org-wide company memory views
- Scheduled knowledge lint and maintenance jobs
- Context packets for agents that combine relevant messages, tasks, wiki pages, decisions, people, and calendar context

### Calendar

- Native workspace events, also repeating every day, week or month
- Each person's own reminder on an event
- Answer an invitation with yes, maybe or no, and open an event's meeting link or channel with one button
- Read-only ICS subscriptions and polling sync
- Month, week, and day views
- Workspace calendar context available to Defty and scoped MCP clients
- Calendar connection health, last sync, and error state in settings

### Home and Notifications

- Personal work summary, overdue and in-progress work, calendar context, and workspace attention
- Customizable widgets. New and reset layouts start with Needs you and Today.
- For owners and admins, the Team card shows what is overdue, due this week and active for each person, among the tasks the viewer may open
- Notifications groups requests and approvals under Needs you, news under Updates and cleared items under Activity
- Approval cards in Notifications and chat show the requester and destination when available
- Real-time notification delivery plus durable notification state

## People and teams

- Profiles with uploaded or preset avatars, role, title, timezone, status, and notification preferences
- Workspace roles: owner, admin, member, and guest where enabled by the surface
- Member invitation, activation, deactivation, role management, and search
- Teams with leads, members, linked spaces, projects, wiki pages, and agents
- User groups for reusable group mentions
- Permission-aware private space membership and org-scoped data access
- A list of the browsers you are signed in on, each of which you can sign out
- A download of what you wrote and what you can open, which owners and admins can switch off
- Team dashboard summaries, agent activity, and a daily team pulse for owners and admins, worked out from tasks and message activity they can already see

## Defty

Defty is the built-in workspace agent. It can read native Deft context and propose or execute supported workspace actions.

Current capabilities include:

- Answer questions about visible messages, tasks, notes, wiki pages, decisions, people, teams, and calendars
- Resolve natural-language references against the current conversation and workspace
- Draft and create tasks, including structured descriptions, subtasks, dependencies, and assignments
- Update task fields and transition task status
- Draft messages or thread replies, which post after approval
- Create or update wiki pages and notes
- Read documents, create them after approval, and edit or suggest edits to them. A space canvas is a document too
- Link decisions to tasks and mark decisions implemented
- Produce approval cards in chat and show pending approvals in **Notifications → Needs you**. Tool inputs and results, proposed parameters and drafts on a Defty message are delivered only to the person who asked and to owners and admins; other members see the reply text and tool names. Employee activity text, diagnostics and plan step text are limited to the people who may read them
- Post completion confirmations with result details for supported actions
- Show a picture from another site in an answer as a link to it; the picture is not loaded before the link is pressed

Defty asks before creating tasks or posting messages in chat. Defty changes an existing document only for someone who can edit it. At Standard or Autonomous trust the edit can go straight in, when the request or that person's setting allows it and the drive accepts direct edits. Otherwise, and always in a document that guests can open, it is a suggestion for that person to review. Native writes check wiki visibility or space membership when they run. The action lists, receipts, Home activity and Notifications show a Defty action only to its requester and to owners and admins; only the requester or an owner or admin with access to the target can undo it. Defty posts one reply per trigger message, and a message posted through a human MCP tool wakes Defty under the same conditions as the web app. Workspace trust also governs approved plans and background work. Defty does not extract tasks from chat on its own (passive extraction is off by default), and it does not manage agent employees, connections or triggers. The daily standup is written from prepared evidence with no tools; a draft with a link, approval or sign-off wording, or a task key that is not in the evidence is replaced by the evidence-only form.

Defty is not a deterministic rules engine. Output quality depends on the configured provider, model, available context, permissions, and request clarity. Validation, approval policy, and executor contracts remain authoritative even when the model proposes an invalid action.

## Agent employees

Agent employees are separate workspace identities backed by a customer-controlled runtime.

- Onboard from Settings -> Agent employees
- Receive a scoped employee token for `/api/mcp/v1`
- Participate in DMs and group spaces
- Wake from structured mentions and assigned work
- Read unread work, claim tasks, post progress, and complete supported actions
- Operate under trust level, scope, health, action-cap, audit, and approval rules
- Post their own chat messages (post, reply, direct message) without approval at every trust level, within guard rails: space membership and visibility, the reply-storm detector, the daily action cap, and the unhealthy (circuit breaker) state. Some edits to Knowledge pages of spaces it can open also go through at every level. Everything else an employee writes follows that employee's own trust level
- Expose supervision state, recent contact, failures, and bridge health to admins

Deft does not require a specific agent framework. A compatible customer-operated runtime can use the streamable HTTP MCP endpoint. Hermes support is release-specific historical compatibility; it is not part of the current core release and is not a new compatibility claim.

## Personal AI app connections

Human employees can connect their own AI client from Settings -> Personal AI connections.

- Streamable HTTP MCP endpoint at `/api/mcp/v1`
- OAuth authorization for compatible remote connector clients
- Personal bearer tokens for clients that accept HTTP headers
- Guided setup for Codex, Claude Code, Claude and Claude Desktop, ChatGPT-compatible web apps, and custom clients
- Read-only and work-capable scope bundles
- Tokens act as the user who created them and inherit that user's workspace access
- Connection history, last use, recent actions, scopes, and revocation
- Tool-specific idempotency support to reduce duplicate writes; clients must follow the selected tool's retry contract

Personal native writes act under the user's scopes and normal permissions; they do not automatically enter the Agent Employee approval queue. A `write:workspace` grant can include the user's permitted approval actions. See [identity and approval boundaries](docs/self-hosting.md#identity-approvals-and-action-history).

Representative MCP tools cover:

- Workspace, project, space, member, team, task, message, note, wiki, decision, and calendar reads
- Unread triage and owner-operator workspace summaries
- Task create, update, transition, comment, and bulk workflows
- Message and thread posting
- Wiki and note writes
- Context-packet retrieval and memory recall

Client availability and connector UI vary by vendor and account tier. Deft cannot guarantee that every AI product enables custom MCP connections for every user.

## Governance and audit

- Approval tiers: automatic, quick approval, and full review
- Org trust levels: Conservative, Standard, and Autonomous. The org level governs Defty's background work and whether Defty may edit a document directly; tasks and messages you ask for in chat always wait for your approval; each agent employee has its own trust level. No trust level auto-runs a call classed as destructive, including a connected tool that declares itself destructive and `remove_dependency`; each step of a Defty plan carries a destructive flag and a destructive step needs its own approval
- User and agent identity preserved on native actions
- Pending approval cards in the source conversation where supported
- Review pending approvals in **Notifications → Needs you**. The approval list and its counts cover approvals the viewer can review, and an approval card shows its buttons according to the review flags the server returns
- An agent action is reviewed by the member who requested it; owners and admins review when there is no active human requester
- An employee's wiki page update applies only while the fields it writes are unchanged since it was proposed, and a page creation only at the slug fixed when proposed
- A plan created for an agent employee binds to an active employee of the workspace; connected tools are available to members, admins and owners, not to guests
- Execution receipts, recent agent actions, and audit history. An approval whose request ended after it was claimed is settled. Task-update approval cards list the patched fields, including cleared values, and undo applies only while the task still has the value the action set. You can undo a task Defty created, a status or assignee it changed, or a message it posted, for five minutes. An agent's direct edit to a document has its own undo
- Token scopes, revocation, daily action limits, and circuit breakers. Deft does not record what an employee's own runtime spends, so it shows no cost and sets no money limit. The daily action cap (`max_daily_actions`) is enforced; use it and your runtime's own limits to bound cost
- Settings → Usage shows owners and admins how many actions each agent took today, in the last 7 days and in the last 30 days, and how many answers and tokens Defty used in chat.
- Space membership checks on REST and WebSocket access
- Org ownership checks on task, wiki, workflow, message, and agent operations

## AI providers

Deft supports provider-neutral AI configuration:

- OpenAI
- Anthropic
- OpenRouter
- OpenAI-compatible endpoints
- Local Ollama-style endpoints

Provider keys are optional. Core workspace functionality remains available without AI. Configured models can receive prompts and workspace context; embedding/transcription providers can receive text/audio. Personal MCP clients use their own provider settings. See [AI data flow](docs/self-hosting.md#ai-data-flow).

Defty can search the web once an owner or admin adds a Tavily key. It is off by default. See [web search for Defty](docs/self-hosting.md#web-search-for-defty).

## Self-hosting and operations

- Docker Compose stack for web, API, PostgreSQL, initialization, doctor, and smoke checks
- Environment validation and one-command bootstrap helpers
- Health endpoints for application and dependency checks
- Backup and reset scripts with explicit safety gates
- PostgreSQL 16, pgvector, Drizzle ORM, a PostgreSQL-backed job queue, and Socket.io
- Local file storage in the uploads volume
- Production guidance for VPS, domain, HTTPS, and reverse proxy setup
- Synthetic 60-person certification tooling for isolation, bulk operations, job backlog, notification volume, and recovery exercises

Fresh installs use `init` (`pnpm db:push-full` plus platform seed). Supported versioned upgrades begin at `v0.2.0-preview.1` and use the backup-first `pnpm selfhost:upgrade` flow. Upgrades are forward-only; recovery requires the previous image, database, uploads, and configuration. See [self-hosting](docs/self-hosting.md#upgrading).

## Apps and Modules

- Modules define domain records, relationships, and Deft-rendered native views. Standalone manifests are uploaded in Settings → Apps without the Apps feature flags.
- Module v1 data is shared with owners, admins, and members; it has no private rows or fields. [Choose between a Module and an App](docs/modules-and-apps.md).
- Declarative internal Apps package Modules for review and installation and are an opt-in alpha capability.
- Connected Apps and bounded daily actions are experimental and stay off until an operator enables them. The Apps-enabled browser profile in the release supports the independent [Email reference app](https://github.com/Maneek21/deft-email); use the `compatibility.json` attached to the Email release you install and the [current author guide](docs/connected-app-author-guide.md). Compiled feature availability does not replace reviewed operator or member permission.
- The current App protocols do not provide arbitrary custom UI or public portals. External Runtime and governed source sync are bounded developer-preview contracts that need reviewed setup.

## Security posture

- Org scoping on workspace data
- Private-space membership enforcement
- XSS sanitization on rich rendered content
- Ownership checks on destructive routes
- Upload path and content-disposition hardening
- HMAC validation for agent webhooks
- Encrypted provider and connection secrets
- A save does not replace a newer version of a Knowledge page
- Private vulnerability reporting through GitHub Security Advisories

Deft has not completed an independent security audit and does not claim SOC 2, HIPAA, ISO 27001, or an uptime SLA.

## Current integration contract

The supported self-hosted v1 integration paths are:

- Native Deft workspace tools
- Native Deft calendar events
- Read-only ICS calendar subscriptions
- Personal MCP connections
- MCP-backed agent employees
- Customer-owned external tools exposed through that customer's agent runtime

Native Slack, Gmail, GitHub, Google Calendar OAuth, Linear, Notion, and similar managed connectors are not current buyer-facing promises. Legacy source or enum values may remain for compatibility.

## Deliberate non-goals for the current alpha

- First-party managed multi-customer hosting as a supported product offering
- Native iOS, Android, Electron, or Tauri apps
- Offline-first operation
- Enterprise compliance certification or uptime SLA
- Full portfolio planning, OKRs, sprint analytics, or custom report builder
- Managed third-party OAuth catalog
- Guaranteed autonomous execution without model, permission, and approval constraints

## Source and license

Deft is open source under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`). The license permits commercial and non-commercial use, modification, and distribution under its terms. Operators who modify Deft and let users interact with that version over a network must offer those users the Corresponding Source as required by section 13.
