# Deft

### Where humans and agents work together.

[![CI](https://github.com/Maneek21/Deft/actions/workflows/ci.yml/badge.svg)](https://github.com/Maneek21/Deft/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0--only-7c5cff.svg)](./LICENSE)
[![Status: Alpha](https://img.shields.io/badge/status-alpha-f59e0b.svg)](#project-status-and-limitations)

[Website](https://deft.ing) | [Self-hosting guide](docs/self-hosting.md) | [Contributing](CONTRIBUTING.md)

Deft is a self-hostable, open-source workspace where people and AI agents share chat, tasks, knowledge, calendar context, approvals, and action history.

Capture a team discussion into knowledge, ask Defty to propose a task using that context, review and approve the proposal, and keep the agreed details in the resulting task.

**Alpha:** for technical evaluation and controlled pilots. The screenshots show Quillmoss, a fictional team. Some rows and identifiers are hidden for clarity. The video shows an earlier interface with demo data.

[![Watch the full walkthrough — 5:09](docs/assets/repository/walkthrough.png)](https://youtu.be/7z9EH4c9k2o)

[**Watch the full walkthrough — 5:09.**](https://youtu.be/7z9EH4c9k2o)

## Quick start with Docker

This example pins the [v0.3.0-preview.171.4 release](https://github.com/Maneek21/Deft/releases/tag/v0.3.0-preview.171.4). For another version, use the Compose files, environment template and image digest from [its own release](https://github.com/Maneek21/Deft/releases) together. See the [upgrade notes](docs/self-hosting.md#upgrading) for changes to guest and agent access.

The prebuilt image targets **Linux amd64** and needs Docker Desktop or Docker Engine with Compose v2. An AI provider is optional. No source build, Node.js, or pnpm is needed for this path.

Download `docker-compose.yml`, `compose.prod.yml`, `compose.release.yml`, and `default.env.example` from that release into a **new directory**. In Bash (macOS, Linux, or Git Bash on Windows):

```bash
cp default.env.example .env
openssl rand -hex 32  # POSTGRES_PASSWORD
openssl rand -hex 32  # JWT_SECRET
openssl rand -hex 32  # JWT_REFRESH_SECRET
openssl rand -hex 32  # ENCRYPTION_KEY
```

Paste each independently generated secret into its corresponding `.env` variable. All four are required for Docker, including local evaluation. Keep the encryption key with your backups. Leave AI keys empty and `OLLAMA_URL` commented unless you intend to configure a provider.

Set `DEFT_IMAGE` in `.env` to the image digest for your release. This example is for **preview.171.4 only**.

```dotenv
DEFT_IMAGE=ghcr.io/maneek21/deft@sha256:784cfef738f6e282c68d379c8e1f1bf270014ce8da1a590c161f7fbbd88e043b
```

Then run, from that directory:

```bash
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml config --quiet
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml pull
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml up -d postgres
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm init
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml up -d deft
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm doctor
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm smoke
```

Open [http://localhost:3000](http://localhost:3000) and create the first account, which owns the workspace. Subsequent users join by invitation. This creates an empty workspace with the platform bundle, not the video's demo records. Create a chat message and a task to try the core workspace without AI.

Use `init` only with a fresh database. For custom ports, public URLs, image verification, source builds, backups, and upgrades, follow the [self-hosting guide](docs/self-hosting.md). Versioned upgrades start at `v0.2.0-preview.1`; use the backup-first upgrade flow for existing workspaces. Historical releases through `v0.2.0-preview.4` retain their shipped BSL 1.1 license; the selected release is AGPL-3.0-only.

A self-hosted install sends the Deft project an anonymous ping; [`DEFT_TELEMETRY=off`](docs/self-hosting.md#telemetry) turns it off.

**Try Deft:** [install a workspace, connect your AI client, or build an internal App](docs/getting-started.md). See the [current availability map](docs/product-status.md) before enabling an experimental feature.

[Architecture](#architecture) · [Current limitations](docs/current-limitations.md) · [Licensing](#license)

## Try one workflow

- [Set up your first workspace](docs/tutorials/first-workspace.md)
- [Ask Defty for a task and approve it](docs/tutorials/first-agent-action.md)
- [Connect a personal AI client](docs/tutorials/first-mcp-connection.md)
- [Build a small vendor Module](docs/tutorials/first-module.md)

## The core loop

1. **Capture the discussion.** Save useful decisions and references in Knowledge with links back to their source conversation.
2. **Ask Defty for a task.** With an AI provider configured, Defty can use workspace context to propose the title, owner, dates, and description.
3. **Review and approve.** Check the task title, project, assignee and due date on the card in chat or in **Notifications → Needs you**. Defty asks before creating a task at every trust level.
4. **Keep the agreed details.** The task stores the approved content, and governed agent actions have approval history and receipts to inspect.

Optional video chapters: [Knowledge capture — 1:09](https://youtu.be/7z9EH4c9k2o?t=69) · [Defty task request and approval — 2:06](https://youtu.be/7z9EH4c9k2o?t=126) · [ChatGPT connection and workspace read/write — 3:25](https://youtu.be/7z9EH4c9k2o?t=205).

**Personal MCP connections use a different authority model.** ChatGPT and other personal clients act as the authorizing user within their granted scopes and normal permissions. Their writes do not automatically enter Deft's agent approval queue. Defty and Agent Employees use agent identities and policy-based approval flows. See [MCP access and agents](docs/self-hosting.md#mcp-access-and-agents).

![Home with tasks due today, the calendar and recent agent activity](docs/assets/repository/dashboard.png)

## What ships today

### A workspace people can use normally

- Real-time chat with spaces, DMs, threads, mentions, reactions, files, presence, and rich text
- Task management with Board, Table, Timeline, Calendar, and personal views
- Drive documents, files and folders, with a Docs tab for a chat’s linked drive or folder
- Knowledge pages, decisions and a map that explains how pages are connected
- Native calendar events plus read-only ICS subscriptions
- Home widgets, Notifications, people, teams, roles and profiles
- Light, Dark or Match system with eleven accent colours or a custom colour in **Settings → Appearance**

### A work record agents can use safely

- Built-in Defty workflows for workspace questions and governed native actions
- Personal MCP access for Codex, Claude, ChatGPT, and streamable HTTP MCP clients
- [Claude Code and Codex agents](docs/agent-bridge.md) that answer mentions, thread replies, task assignments and comments in Deft
- Native task, message, wiki, note, calendar, member, team, and context-packet tools
- Approval tiers, trust levels, token scopes, revocation, activity history, and action receipts
- Provider-neutral AI configuration: OpenAI, Anthropic, OpenRouter, OpenAI-compatible endpoints, or local Ollama-style providers

Deft still works as a normal workspace without an AI provider key. Chat, tasks, Drive, Knowledge, Calendar, people and teams remain available; Defty's answers and proposals need a provider. The daily standup, and saving decisions from chat to Knowledge, also run without one.

### An extensible workspace through Modules and Apps

Modules add domain records, relationships, and native views. Apps package Module resources and may request supported connected actions. They use different manifests and installation flows; start with [Modules and Apps](docs/modules-and-apps.md). Declarative internal Apps, connected Apps, and bounded scheduled actions are opt-in alpha capabilities. General release defaults remain off; the explicitly Apps-enabled developer-preview profile described below compiles the supported browser gates on. Arbitrary custom UI and public portals are planned rather than part of the current contract.

The bundled **Contacts** module is the first example of this model. The goal is not to turn Deft's core into every application a company might need, but to let new capabilities live on the same shared substrate instead of becoming another disconnected system.

See [Deft, App Kit and domain App boundaries](docs/app-boundaries.md) for authoring contracts, permissions and execution limits. The Apps developer preview exposes generic Protocol 7 forms, external Runtime and source contracts. [Standalone Email](https://github.com/Maneek21/deft-email) is the reference implementation. Host v0.3.0-preview.171.4 uses the Apps-enabled browser profile and Author Kit 0.1.0-alpha.43. Follow the [connected App author guide](docs/connected-app-author-guide.md) and the `compatibility.json` attached to the Email release you install, which names the Host version it requires. Use an explicitly Apps-enabled preview image; enabling runtime variables cannot turn on browser features omitted at build time. This is an operator-managed developer preview, not a production Gmail replacement.

## Product surfaces

### Chat keeps the source conversation attached

Open a thread to follow a decision. When a message becomes a source for a Knowledge page you can read, its dot links to that page. Use the Docs tab to share a single Drive folder with the chat.

![A thread about a press quote in the customers channel](docs/assets/repository/chat.png)

### Tasks turn context into accountable work

Projects support Board, Table, Timeline, and Calendar views, plus dependencies, subtasks, recurrence, comments, activity diffs, bulk actions, and agent-created drafts.

Paste one title per line to preview several tasks before creating them. Import up to 1,000 tasks from a CSV, check them first, and undo the import for a day.

![Beacon launch tasks grouped by status on the board](docs/assets/repository/tasks-board.png)

### Knowledge becomes durable team memory

Deft separates transient conversation from durable concepts, entities, decisions, resources, procedures, preferences, and facts. Agents can ask for org-wide or channel-specific context instead of reading an undifferentiated transcript.

![The Knowledge graph links an incident review to recovery, rollback and the on-call rotation](docs/assets/repository/knowledge.png)

### Drive keeps files and documents together

Use **Drive** to find recent documents, spreadsheets and files. Filter by type or star an item to keep it in Favourites.

![The launch brief, brand guide and customer tracker in the company drive](docs/assets/repository/drive.png)

### On a phone

<p>
  <img src="docs/assets/repository/chat-phone.png" width="300" alt="The team makes dinner plans in chat on a phone in light mode" />
  <img src="docs/assets/repository/knowledge-phone.png" width="300" alt="The Knowledge graph with Incident review selected on a phone in dark mode" />
</p>

### Connect the AI app you already use

Open **Settings → Personal AI connections** and select your client. It acts as you, within the permissions you grant. Deft offers no approval tools to guests' AI apps. Members, admins and owners can grant `approve:actions` to decide proposals from the app. `write:workspace` also includes this permission. To approve a change, the connection also needs the permission for that change, such as `write:tasks` for a task. Approving an App Run requires both `invoke:apps` and `write:workspace`.

To get replies inside Deft, a workspace owner or admin can [connect an agent](docs/agent-bridge.md). New agents start **Private**. Agents running on a person's own Claude Code or Codex answer only their owner and cannot be shared.

## Why Deft is different

| Traditional stack | Deft |
|---|---|
| Chat, tasks, docs, calendar, and AI live in separate products | One work record connects the discussion, assigned work, durable memory, and agent action |
| Context is copied into an AI conversation by hand | Agents retrieve permission-aware workspace context through MCP or native tools |
| Agent writes are invisible or happen outside the workspace | Work by Defty and connected agents can require approval and leaves a receipt |
| AI is tied to one vendor or sidebar | Teams can use Defty, Codex, Claude, ChatGPT, or their own agent runtime |
| SaaS data and behavior are controlled by a vendor | The product is self-hostable and open source under AGPL-3.0-only |

## Local development

Requirements: Node.js 22.13+, the pnpm version pinned in `package.json`, and a running PostgreSQL 16 database with pgvector. Set the four secrets in `.env` and `DATABASE_URL` for your disposable development database before initialization; see [Contributing](CONTRIBUTING.md).

```bash
git clone https://github.com/Maneek21/Deft.git
cd Deft
pnpm install
cp .env.example .env
# Set the four secrets and DATABASE_URL before continuing.
pnpm db:push-full
pnpm db:seed
pnpm dev
```

Useful development seeds:

```bash
pnpm db:seed:demo   # Testers Tomatoes demo data
pnpm db:seed:pilot  # Demo data plus pilot fixtures
```

Both development seeds reset the database. Never run them against a production workspace.

## Architecture

```text
deft/
|-- apps/
|   |-- web/       Next.js 16, React 19, Tailwind CSS, TipTap
|   `-- api/       Hono, Socket.io, PostgreSQL job workers, agent and MCP runtime
|-- packages/
|   |-- app-kit/   Author Kit for Modules and Apps
|   |-- db/        PostgreSQL, pgvector, Drizzle schema and migrations
|   |-- mcp/       Shared MCP protocol support
|   `-- shared/    Shared types, schemas, and constants
|-- docker-compose.yml
`-- pnpm-workspace.yaml
```

| Layer | Technology |
|---|---|
| Web | Next.js 16, React 19, TypeScript, Tailwind CSS v4, TipTap |
| API | Hono on Node.js |
| Data | PostgreSQL 16, pgvector, Drizzle ORM |
| Realtime | Socket.io in-process (single app instance) |
| Jobs | PostgreSQL `job_queue` and in-process workers |
| Auth | Email/password with bcrypt, JWT access tokens, and refresh tokens |
| AI | Provider-neutral routing plus MCP |
| Storage | Local disk (the uploads volume) |
| Monorepo | pnpm workspaces |

## Project status and limitations

Deft is an **alpha**. It is suitable for technical evaluation, internal dogfooding, and controlled pilots. Expect breaking changes before a stable release.

Important current boundaries:

- One workspace per self-hosted deployment is the supported product contract.
- Versioned upgrades are supported from the `v0.2.0-preview.1` baseline forward; older untracked alpha databases require a reviewed migration or fresh install.
- Native Google, Slack, Gmail, and GitHub OAuth integrations are not part of the current self-hosted v1 promise. Use ICS for calendar subscriptions and bring external tools through your own agent or MCP runtime.
- Agent quality depends on the configured model, scopes, workspace data, and approval policy.
- Deft does not record what an employee's own runtime spends, so it shows no cost and sets no money limit. The daily action cap (`max_daily_actions`) is enforced; use it and your runtime's own limits to bound cost. The unhealthy (circuit breaker) state also applies.
- This repository is open source under GNU AGPL v3.0 only.

Security reports should follow [SECURITY.md](SECURITY.md). Operational support boundaries are documented in [docs/self-hosted-v1-contract.md](docs/self-hosted-v1-contract.md).

## Contributing

Contributions are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), run the relevant tests, and open a focused pull request.

If Deft is useful to you, starring the repository helps more teams find the project.

## Contact

Email [maneek@deft.ing](mailto:maneek@deft.ing) for questions, demos, or private support requests. See [SUPPORT.md](SUPPORT.md) for community support and [SECURITY.md](SECURITY.md) for private vulnerability reporting.

## License

Deft is free software licensed under the [GNU Affero General Public License
v3.0 only](LICENSE) (`AGPL-3.0-only`). You may use, study, modify, and
redistribute it subject to the license terms. If you modify Deft and let users
interact with that version over a network, section 13 requires you to offer
those users its Corresponding Source.

Public modified deployments should set `DEFT_SOURCE_CODE_URL` to the
public URL for the exact source they run. See [NOTICE](NOTICE) for the project
copyright notice and [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md) for
third-party attribution.
