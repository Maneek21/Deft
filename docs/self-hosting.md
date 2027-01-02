# Self-Hosting Deft

This guide covers first boot, production hardening, upgrades, and the main
operator tasks for a self-hosted Deft workspace.

## Overview

Self-hosted Deft is a single-workspace deployment. You run the PostgreSQL
database and application stack yourself. Workspace storage is on your infrastructure;
configured AI providers and external clients can receive workspace content as
described under [AI data flow](#ai-data-flow).

Each deployment supports one organisation. The first user to sign up becomes
the workspace owner; everyone else joins through invite links generated from
Settings -> People. This one-workspace boundary is the supported v1 product
contract, not a license restriction. AGPL-3.0-only permits network use under
its terms, including the Corresponding Source obligation for modified versions.

AI is bring-your-own-provider. Deft can use Anthropic, OpenAI, OpenRouter, or a
local Ollama server, but the core workspace works without any AI provider.

Background and scheduled work runs through Deft's PostgreSQL-backed job queue;
Redis and BullMQ are not runtime dependencies. See the
[job queue architecture decision](./decisions/2026-08-17-postgres-job-queue.md).

## Prerequisites

| Requirement | Notes |
|---|---|
| Docker Desktop or Docker Engine | A running Linux container engine and Compose v2 |
| openssl | Used to generate secrets; ships with macOS, Linux, Git for Windows |
| AI provider | Optional; configure later from Settings -> AI configuration |

Start with 2 vCPU / 4 GB RAM for a small evaluation and measure resource use on
your workload. Capacity depends on your hardware and how people use Deft.
In a test with two shared CPUs, 12 people worked at once without errors.
With about 25 people active at once, Deft slowed down sharply after a few
minutes. Give a busy workspace more CPU.
Commands below use Bash. On Windows, use WSL or Git Bash with Docker Desktop; in
Git Bash, run `export MSYS_NO_PATHCONV=1` before the backup and restore commands.

## First Boot

### Recommended: prebuilt release

For the independently sideloaded Email developer preview, use a Host
built with the **apps-developer-preview** browser profile, such as
`v0.3.0-preview.184`; its `browser-feature-evidence.json` lists the profile. Follow the independent
[Email setup guide](https://github.com/Maneek21/deft-email/blob/main/docs/setup.md)
and the `compatibility.json` attached to the Email release being installed
for the exact Host version and image digest, schema version, sealed Kit downloads, HTTPS/OAuth and
Runtime configuration.
This path requires an operator; it is not the stable
core quick start below. Feature flags beginning `NEXT_PUBLIC_` are compiled
into the browser bundle. Setting them only when a container starts does not
enable Apps, resource sync or attachments missing from that build. Server gates,
purpose-separated keys, reviewed grants and the independent Runtime are also
required. Keep only one active Host when operating the small demo database;
overlapping Host processes consume separate connection pools.

For a fresh evaluation, follow the [README quick start](../README.md#quick-start-with-docker),
which pins `v0.3.0-preview.184` and its image digest. Use that release's own Compose
files and environment template together; this source checkout can differ from
the published image. The source-build instructions below are for contributors.
Tagged preview releases publish an amd64 image to
`ghcr.io/maneek21/deft`. The release image injects `NEXT_PUBLIC_APP_URL`,
`NEXT_PUBLIC_API_URL`, and `NEXT_PUBLIC_WS_URL` when the container starts, so
the same image works on localhost or a custom domain.

For a named release, download `docker-compose.yml`, `compose.prod.yml`,
`compose.release.yml`, `default.env.example`, `self-hosting.md`,
`release-manifest.json`, and `SHA256SUMS` from the selected GitHub release into
a new directory. Copy
`default.env.example` to `.env`. Generate separate values with `openssl rand -hex 32`
for **all four** required secrets: `POSTGRES_PASSWORD`, `JWT_SECRET`,
`JWT_REFRESH_SECRET`, and `ENCRYPTION_KEY`. Production startup requires distinct
JWT signing keys of at least 32 characters, rejects known template/default values
and surrounding whitespace, and preserves accepted key bytes exactly. Docker
runs in production mode even on localhost. Set the image in `.env` to match
the release you downloaded. The image tag has no leading `v`.

```bash
DEFT_IMAGE=ghcr.io/maneek21/deft:0.3.0-preview.184
```

For another host or port, set `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_API_URL`,
and `NEXT_PUBLIC_WS_URL` to the browser-reachable URLs first. Keep their defaults
for localhost ports 3000/3001. Leave provider keys empty for a basic evaluation.

Keep the database image pinned in your release's `docker-compose.yml`.
Deft checks the PostgreSQL and extension versions during installation and
upgrades. A floating `pg16` tag can point to a version it does not recognise.

Use the release overlay in every application/tool command:

```bash
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml pull
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml up -d postgres
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm init
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml up -d deft
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm doctor
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm smoke
```

Release assets include `SHA256SUMS`, an SPDX SBOM, and a manifest containing
the exact commit, image digest, keyless-signing identity, provenance type, and
upgrade baseline. New `deft.release.v2` manifests explicitly identify
`release_scope` as `core` or `hermes-certified`. Core releases contain no Hermes
bundle or certification claims. Historical `deft.release.v1` manifests retain
their original release-specific Hermes evidence. Hermes-certified releases include
`hermes-employee-release-gate.json` and
`deft-hermes-integration-<version>.tar.gz`. The release manifest binds their
SHA-256 digests, the bundle manifest and content digests, compatibility range,
and exact tested Hermes runtime. Release-tagged images are signed by the release
workflow and carry GitHub build provenance. Verify checksums and the image
digest before deploying or installing the Hermes bundle:

```bash
export TAG="$(jq -r .tag release-manifest.json)"
export VERSION="${TAG#v}"
export IMAGE=ghcr.io/maneek21/deft
export DIGEST="$(docker buildx imagetools inspect "$IMAGE:$VERSION" --format '{{json .Manifest.Digest}}' | tr -d '"')"
export SIGNATURE_IDENTITY="$(jq -r .signature_identity release-manifest.json)"
cosign verify "$IMAGE@$DIGEST" \
  --certificate-identity "$SIGNATURE_IDENTITY" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com"
gh attestation verify "oci://$IMAGE@$DIGEST" --repo Maneek21/Deft
```

Verify downloaded assets against `SHA256SUMS`; older checksum files may name
`default.env.example` as `.env.example`, so verify the unedited template under
that name before copying it to `.env`. Do not compare your secret-filled `.env`
against the template checksum. Image verification above additionally requires
`jq`, Cosign, Docker Buildx, and GitHub CLI.

Compare `DIGEST` with `release-manifest.json` and verify every downloaded asset
against `SHA256SUMS`. For a Hermes-certified release, also confirm the manifest's
Hermes archive and certificate digests before extracting the integration. That
scope requires two consecutive clean-state gates against the manifest-pinned
runtime and an archive that exactly matches the certified bundle. Core releases
omit those integration artifacts; they still require image signing, provenance,
SBOM and corresponding source. Then set `DEFT_IMAGE` to the immutable
`ghcr.io/maneek21/deft@<digest>` reference. Use `init` only for a fresh database.
Versioned release upgrades begin at `v0.2.0-preview.1` and use the dedicated
`upgrade` service described below.

Preview.171 is a core release. It includes no Hermes bundle and makes no
Hermes compatibility claim.

### Source checkout: bootstrap wrapper

If you are working from a cloned repo with Node.js and pnpm available on the
host, first complete the clone and configuration step below, then use the
bootstrap wrapper:

```bash
pnpm install --frozen-lockfile
pnpm selfhost:bootstrap
```

That validates `.env`, builds and starts Compose, runs the database init, runs
the doctor, and runs the OAuth/MCP smoke test. For a demo/pilot environment
with seeded Testers Tomatoes data:

```bash
pnpm selfhost:bootstrap --seed-pilot
```

For a hardened production overlay:

```bash
pnpm selfhost:bootstrap --prod
```

To check `.env` for missing or placeholder values before starting or rebuilding
containers (the length of the sign-in keys is checked when Deft starts):

```bash
pnpm selfhost:bootstrap --prod --check-only
```

The Docker-only path below remains supported and does not require host-side
Node.js or pnpm.

### 1. Clone and configure

```bash
git clone https://github.com/Maneek21/Deft.git
cd Deft
cp .env.example .env
```

Open `.env` and set these required values:

```bash
openssl rand -hex 32   # paste into POSTGRES_PASSWORD
openssl rand -hex 32   # paste into JWT_SECRET
openssl rand -hex 32   # paste into JWT_REFRESH_SECRET
openssl rand -hex 32   # paste into ENCRYPTION_KEY
```

All four are required for Docker, including local evaluation. `ENCRYPTION_KEY`
must be a unique, non-placeholder secret of at least 32 characters.

Leave `OLLAMA_URL` commented unless an Ollama server is actually running.
Otherwise Deft will correctly show AI features as off until a provider is
configured.

If you are deploying to a remote server, set the public URLs before the first
build because Next.js bakes them into the browser bundle:

```bash
NEXT_PUBLIC_APP_URL=http://your-domain-or-ip:3000
NEXT_PUBLIC_API_URL=http://your-domain-or-ip:3001
NEXT_PUBLIC_WS_URL=http://your-domain-or-ip:3001
DEFT_APP_BIND_HOST=
DEFT_SOURCE_CODE_URL=https://example.com/your-fork/tree/EXACT_COMMIT
```

The empty `DEFT_APP_BIND_HOST` lets other devices reach ports 3000 and 3001. Keep
it at `127.0.0.1` if a reverse proxy on the same server handles visitors. See
[Who can reach the web and API ports](#who-can-reach-the-web-and-api-ports).

The microphone, calls and browser notifications work only over `https` (or on
`localhost`), so we recommend `https` with a
[reverse proxy](./self-hosting-vps-domain-https.md#3-reverse-proxy).

Official images default this source offer to the exact upstream release. If
you expose a modified Deft server to users over a network, set
`DEFT_SOURCE_CODE_URL` to a no-charge, publicly reachable copy of the exact
Corresponding Source you run, including the scripts needed to build and install
it. The in-product `/license` page presents this link to users.

If signup or login shows "Failed to fetch", the browser is probably trying to
call the wrong API URL. Fix the `NEXT_PUBLIC_*` values. Rebuild source images;
for prebuilt releases, recreate the app container with `up -d --force-recreate deft`
and the same three Compose files so startup injects the new URLs.

### 2. Start the stack

```bash
docker compose build deft init doctor smoke
docker compose up -d postgres
```

This builds the app and one-shot tool images, then starts Postgres with pgvector.
The first build can take a few minutes. Building `init`, `doctor`,
and `smoke` alongside `deft` matters on updates because those services run
schema and verification code from the image.

### 3. Initialise the database

Run the one-shot init service once:

```bash
docker compose run --rm init
```

The init service first refuses any database that already contains application
tables, then runs `pnpm db:push-full && pnpm db:seed` inside the Deft image.
No host Node.js or pnpm install is required for the Docker self-host path.
After successful initialization, start the app:

```bash
docker compose up -d deft
```

`db:push-full` enables the `vector` extension, syncs the schema, and applies the
supplemental SQL files for search indexes and safe metadata backfills that
Drizzle cannot fully express. `db:seed` seeds Defty, internal agent/tool bundles,
task templates, and first-party employee templates. It is idempotent and does not
insert demo users.

Start from an empty database with no added extension other than `vector`, on the
Postgres image pinned in `docker-compose.yml`. Any other version of Postgres or
pgvector is refused for a new installation. Add other extensions, such as
`pg_stat_statements`, after the installation.

### 4. Verify

```bash
docker compose run --rm doctor
```

The doctor checks API health, web reachability, browser/API origin agreement,
the Postgres schema, database/host clock agreement, and the platform seed.

Run the doctor on the API host so its clock check compares the systems that
produce record timestamps. If database time differs by more than five seconds
(allowing for request latency), synchronize the host and database/VM clocks
before continuing. Creation and audit entries can use database time while
updates and action runs use API time; clock drift can make an update appear
earlier than creation. The doctor only checks time and never rewrites historical
timestamps. Recheck after suspending or resuming a local VM.

Then run the public connector smoke test:

```bash
docker compose run --rm smoke
```

The smoke test verifies API health, OAuth discovery metadata, dynamic client
registration, MCP initialize, and the protected MCP auth challenge. To also
exercise an authenticated MCP `tools/list` call, set `DEFT_MCP_BEARER_TOKEN` in
`.env` to a personal MCP token from Settings -> Personal AI connections and rerun smoke.

### 5. Open the app

Open `http://localhost:3000`, create the first account, and keep that account as
the owner/admin seat. Post a message in a space, then create and update a task.
Doctor and smoke check infrastructure and connector protocol behavior; they do
not prove first login, chat, task creation, or a model-driven approval flow.

## Fresh Reset For A Pilot Or Internal Workspace

Use `selfhost:reset` when the stack already exists and you want to return it to
a clean first-user experience. The command takes a Postgres backup by default,
stops only the app container, drops and recreates the application schema, clears
the local uploads volume, runs the supported `init` path, restarts
the app, and then runs doctor + smoke. It rebuilds the app and tool images before
the destructive reset so the validation containers match the checked-out code.

Empty internal workspace, ready for the first owner signup:

```bash
pnpm selfhost:reset --platform-only --force
```

Fresh Testers Tomatoes/demo workspace:

```bash
pnpm selfhost:reset --seed-pilot --force
```

For a public or production-overlay deployment, the command intentionally needs a
second confirmation flag:

```bash
pnpm selfhost:reset --prod --platform-only --force --force-production-reset
```

If your server uses a site-specific Compose overlay, append it after the base
and production files:

```bash
pnpm selfhost:reset --prod --compose-file compose.demo.yml --platform-only --force --force-production-reset
```

Preview the exact plan without touching data:

```bash
pnpm selfhost:reset --prod --platform-only --dry-run
```

Take only a backup:

```bash
pnpm selfhost:backup --prod
```

Reset safety notes:

- `--force` is required for any real reset.
- `--force-production-reset` is also required when URLs or overlays look public.
- Backups are written to `./backups` unless `--backup-dir` is supplied. The reset
  backup holds the database only. Uploaded files are deleted without a copy: run
  `pnpm selfhost:backup` first if you may want them back.
- Use `--skip-build` only when you intentionally want to reuse the existing
  Docker images.
- The command never deletes Docker volumes or reverse-proxy state.
- Use `--keep-uploads` only when you intentionally want files to survive.

## Production Overlay

For production, use the overlay that does not publish Postgres to host ports:

```bash
docker compose -f docker-compose.yml -f compose.prod.yml build deft init doctor smoke
docker compose -f docker-compose.yml -f compose.prod.yml up -d postgres
docker compose -f docker-compose.yml -f compose.prod.yml run --rm init
docker compose -f docker-compose.yml -f compose.prod.yml up -d deft
docker compose -f docker-compose.yml -f compose.prod.yml run --rm doctor
docker compose -f docker-compose.yml -f compose.prod.yml run --rm smoke
```

If default local ports are already occupied, change these values in `.env`
before building, and set `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_API_URL` and
`NEXT_PUBLIC_WS_URL` to the same ports:

```bash
DEFT_WEB_PORT=3000
DEFT_API_PORT=3001
DEFT_APP_BIND_HOST=127.0.0.1
DEFT_BIND_HOST=127.0.0.1
DEFT_POSTGRES_PORT=5432
```

The app still listens on ports 3000 and 3001 inside the container. These values
only control host-side published ports.

For a full VPS, DNS, reverse proxy, and HTTPS runbook, see
[`docs/self-hosting-vps-domain-https.md`](./self-hosting-vps-domain-https.md).

## Workspace Name, Logo And Time Zone

Owners and admins set these in **Settings → Workspace**. Each change is recorded
in the audit log.

- **Name:** 1 to 80 characters. The sidebar shows it, and everybody who is
  online sees a new name at once. Invitation pages show it too. The workspace's
  address does not change.
- **Logo:** a PNG, JPEG or WebP file up to 2 MB, shown whole in a square in the
  sidebar and on open invitations. Files are kept in `workspace-logos` in the
  uploads volume. Without a logo, Deft's own is shown.
- **Time zone:** the daily standup is posted at 09:00 in this time zone, and
  meeting notes and agents use its dates. A change applies from the next check
  for due standups, within about five minutes. Each calendar day there has one
  standup, including the day of the change. If one was already posted that day,
  the next comes the day after.

A new workspace starts in the time zone of the browser that signs up. An older
workspace stays on UTC until an owner or admin changes it.

## Invites And Password Recovery

After the first account is created, direct signup is blocked. Add teammates from
Settings -> People. Deft generates one-time invite URLs; share them out of band.

Core self-hosted account recovery does not send email. This is separate from the independently installed Email App. Password recovery is admin-generated:
owners/admins create recovery URLs from Settings -> People and share them
manually. Admins can make new admins (invite or promote someone who has never been
an owner or admin), but only the owner can change, remove, re-invite or recover a
person who is or was an owner or admin, a pending admin invite included. The same
applies to an agent that is or was an owner or admin: only the owner resets its
keys, manages its API keys and webhooks, pauses or resumes it, or edits, clones or
deletes it. Admins can manage member-level agents, except an agent on someone's own
Claude Code or Codex: they can pause it, and only that person can change it. A
[Claude or Codex that a member connected](agent-bridge.md#your-own-claude-and-codex)
has fixed settings; admins can pause, resume or delete it. The first
account stays the owner: this release has no way to hand that role to someone else, so
create it for the person who will keep it.

If the owner has forgotten their password, an operator with shell access to the
server prints a one-time recovery URL (valid 24 hours):

```bash
docker compose exec deft sh -c "cd /app/apps/api && node --import tsx src/scripts/make-recovery-url.ts owner@example.com"
```

A recovery URL sets a new password only. It never removes two-step
verification: the person still needs a code from their authenticator app or one
of their recovery codes. Signing in with a recovery code signs out every session that
person has and gives no session of its own: they must first set up a new authenticator
(30 minutes from the sign-in, in the same browser tab), which replaces the old one and
their recovery codes. Until then the old authenticator and the unused recovery codes
still work. If someone loses both, a recovery URL does not help, so ask everyone, the
owner first, to keep their recovery codes somewhere safe.

## MCP Access And Agents

Defty is seeded by `docker compose run --rm init`. It becomes active once a
usable AI provider is configured. Without a provider, Defty does not answer
and AI features stay off. Two jobs still run: the daily standup, and saving clear
decisions from channels as Knowledge pages. Chat, tasks, notes, calendar, wiki, and the
dashboard continue to work.

In **Settings → Personal AI connections**, select your AI client.
Create a personal token, choose the permissions it needs, and paste the
generated streamable HTTP MCP config into Claude Desktop, Claude Code, ChatGPT
MCP clients, or any compatible MCP runtime. Personal tokens act as the user who
created them. Writes create tasks, messages, and wiki pages under that user's
identity. With the corresponding scopes, personal clients can also manage the
user's notes, native calendar events, inbox state, assigned approvals, projects,
saved task views, and bounded agent-employee state. Initial authentication,
connector authorization, member administration, and credentials remain UI-only. A
personal client can archive a project or move a document to the trash, and cancelling
one of the user's own calendar events deletes it for good. In that sense Deft is operationally
headless after setup, not a UI-free product.

### AI client compatibility

For a copyable CRM workflow, see the [CRM AI assistant guide](crm-ai-assistants.md).

Deft exposes a streamable HTTP MCP endpoint at:

```text
https://your-domain.com/api/mcp/v1
```

Use `POST`. Other methods return `405 Method Not Allowed` with `Allow: POST`.
Quick setup uses `?profile=full` so the client can see all tools you allow.
For a shorter list, choose `?profile=core` or `?profile=work` in connection
details. Both shorter lists omit wiki edits and App records. Profiles never grant permissions. The
[client compatibility matrix](mcp-client-compatibility-matrix.md) separates
server checks from tests with each live client.

For remote AI apps that support OAuth MCP, use the public endpoint and Deft's
OAuth discovery metadata:

```text
https://your-domain.com/.well-known/oauth-protected-resource
https://your-domain.com/.well-known/oauth-authorization-server
```

For clients that support HTTP MCP but do not complete OAuth, create a personal
token in Settings -> Personal AI connections and use it as a bearer token.
For Claude Code, replace the domain and token placeholder in this example.
Keep the server name and URL before `--header` because Claude Code treats
the values that follow it as headers.

```sh
claude mcp add --transport http --scope user deft "https://your-domain.com/api/mcp/v1?profile=full" --header "Authorization: Bearer <paste-token-here>"
```

| Client | Status | Recommended setup |
|---|---|---|
| Claude Code | Verified with Deft remote HTTP MCP. Runtime tool use still depends on the user's Claude Code subscription/API access. | `claude mcp add --transport http deft https://your-domain.com/api/mcp/v1`, then authenticate if the client asks. |
| Codex CLI / IDE | Codex documents streamable HTTP MCP with bearer-token and OAuth support. | Add Deft as a streamable HTTP MCP server in Codex config. Use OAuth when available, or a personal bearer token from Settings -> Personal AI connections. |
| ChatGPT main app | Account gated. Developer Mode/custom MCP apps are not visible in every plan or workspace. | In an eligible ChatGPT workspace, create a custom app/connector that points at the Deft MCP endpoint and follows the OAuth flow. |
| Claude Desktop / Claude web | Support varies by surface and release channel. | Prefer OAuth when the client offers it; otherwise use a personal bearer token if HTTP MCP headers are supported. |
| Generic MCP runtime | Compatible when it supports streamable HTTP plus OAuth or bearer headers. | Point the runtime at `/api/mcp/v1` and grant only the scopes needed for that workflow. |

Start pilots with read-only scopes (`read:workspace`, `read:wiki`,
`read:tasks`, `read:messages`, `read:calendar`, `read:modules`). Add write scopes only when the
user expects that AI client to create or update Deft records under their own
identity. The write scopes are `write:tasks`, `write:messages`, `write:wiki`,
`write:calendar`, `write:workspace`, and `write:modules`. App workflows additionally
use `read:apps`, `invoke:apps`, and `read:app-runs`. The broad workspace scope covers notes,
inbox state, approvals, projects, saved views, and owner/admin-only agent state;
it does not expose secrets or member administration.

### Connect an agent that answers in Deft

Only workspace owners and admins can create agents. For Claude Code or
Codex, follow the [bridge setup](agent-bridge.md). Run the command from
**Settings → Agent employees → Connect external agent** on the signed-in
computer and enter the setup code when prompted. Reverse proxies must send
`/downloads/` to the web app so it can serve the matching bridge.

New agents start **Private**. An agent running on a person's own Claude Code
or Codex answers only its owner, even if it was shared before the upgrade.
**Agent access** explains why you can't share it. For other agents, it shows
who gains or loses access before you share with a team or the workspace.
Check the [limits on what an agent can read](agent-bridge.md#what-it-can-read-in-deft)
before asking about private information in a room or document comment.

For another runtime, connect its tools through MCP.

```text
POST https://your-domain.com/api/mcp/v1
```

Create an agent employee from Settings -> Agent employees, copy the bearer token,
and paste the generated MCP config into your runtime. Agent employee tokens act
as that employee and are governed by the employee's trust level, approval rules,
health status, and MCP audit log. Deft does not record what an employee's own runtime spends, so it shows no cost and sets no money limit. The daily action cap (`max_daily_actions`) is enforced; use it and your runtime's own limits to bound cost. The unhealthy (circuit breaker) state also applies.

Personal tokens and agent employee tokens use the same endpoint, but they are not
the same authority model. Use personal tokens when a human wants their own AI
assistant to help with work. Use agent employee tokens when an autonomous or
semi-autonomous runtime should show up as a shared coworker in Deft.

### Identity, approvals, and action history

Personal ChatGPT and other MCP connections act as the authorizing user. Scopes
limit available tools; handlers also enforce the user's organization, role,
membership, and resource access. Personal native writes execute under that user
and do **not** automatically enter the Agent Employee approval queue.
Deft offers no approval tools to guests' AI apps. For other users,
`read:workspace` lets a client list and read approvals. Grant `approve:actions`
to let it approve or reject proposals the user may decide. `write:workspace`
also grants this permission. Approving an App Run requires both `invoke:apps`
and `write:workspace`. When a guest becomes a member, reconnect any AI app
they linked as a guest with `approve:actions` or `write:workspace`.

If your AI app stops waiting for an answer, Deft may still make the change.
Check the result before asking again.

Defty and Agent Employees use agent identities. The API routes governed writes
through tool tiers and trust policy, then resolves required approvals on the
server. In the shared tier policy, Conservative auto-executes `auto` actions,
Standard also permits `quick`, and Autonomous also permits `full`. No trust level
auto-runs a call classed as destructive (admin tools, `delete_*` tools, module
archive and unlink, bulk record creation, or a delete, pause or revoke mode); those
always wait for approval. Individual workflows can require stricter review.
Task creation is normally `quick`; posting a message is `full`. An agent employee's
own chat messages, and some edits to Knowledge pages of spaces it can open, go through at
every trust level. A task proposal
in the walkthrough is not a promise that every configured task write pauses.

Defty asks before creating tasks or posting messages in chat. Defty changes an existing document only for someone who can edit it. At Standard or Autonomous trust the edit can go straight in, when the request or that person's setting allows it and the drive accepts direct edits. Otherwise, and always in a document that guests can open, it is a suggestion for that person to review. Workspace trust also governs approved plans and background work.

An agent employee can normally post, reply and send direct messages without
approval at any trust level. Room membership, visibility, limits on repeated
replies and the daily action cap still apply. If Deft stops an agent on a schedule because
it keeps repeating the same task or message, it can read but cannot make changes
until a workspace owner or admin restarts it. Other writes follow the agent's own trust level.

Passive task-candidate extraction from chat is disabled by default; operators can enable it with `DEFT_ENABLE_BACKGROUND_TASK_CAPTURE=1`. Defty does not manage agent employees, connections or triggers. A connected tool that declares itself
destructive always needs approval. Only an action's requester, or an owner or
admin who still has access to the target, can undo it.

The person who asked decides on an agent's proposal. An owner or admin with access steps in only when nobody asked or the requester cannot decide. Guests can see their own proposals but cannot approve or reject them. Assigning an approver does not override this rule. Notifications, Attention and the personal MCP tools use the same rule to list and count approvals.

An agent employee can cite the chat message it answers in a proposal
(`source_message_id`, or `params.source_message_id` for `request_human_approval`);
when the server recorded that the message's author, then a non-guest member,
addressed the employee with it, the proposal is not tied to another delivery or
room and is made within 24 hours, and the author is now an active human member,
not a guest, who can read the room, the author reviews it. Personal MCP approval tools follow the same rule as the web.
A wiki proposal that cites a message from a room the page does not take its
sources from is refused when proposed (`WIKI_SOURCE_MESSAGE_ROOM`). Workspace
owners and admins manage agent webhooks. If an agent runs on a person's own
Claude Code or Codex, only that person can set up its triggers, webhooks and
scheduled work or start a connection test or certification.

Requests under `/api` need a web session (CORS preflight is answered by the CORS
policy) unless the path is one of the
routes that use their own authentication or are intentionally public (auth, MCP,
MCP Drive uploads, Agent Channel, webhooks, invites, metrics, browser error reports, App
developer pairing, App runtime and public App routes, `POST /api/agent-webhooks/:slug` and ICS feed URLs). Link previews are fetched only from public internet
addresses. Calendar feeds are too, except the exact URLs an operator lists in
`DEFT_CALENDAR_PRIVATE_URL_ALLOWLIST`.

### Internal calendar feeds

On a self-hosted install (`DEFT_SELF_HOSTED=true`, exactly), set
`DEFT_CALENDAR_PRIVATE_URL_ALLOWLIST` to a JSON array of exact feed URLs, for
example `["http://radicale.lan:5232/team/work.ics"]`. A listed URL may use its
own port and may resolve to loopback, RFC 1918 or IPv6 unique-local addresses;
cloud metadata addresses are always refused. Matching is by the whole URL
(scheme, host, port, path and query; `webcal://` counts as `https://`), with no
wildcards or prefixes, and an entry may not contain credentials. Redirects from a
listed URL are followed only to another listed URL. A malformed value disables
the list and logs a warning. The variable is ignored on hosted installs and
cannot be set by workspace owners or admins.

Every account that knows a listed URL, members and guests alike, can have the
server fetch that exact URL repeatedly and import its events. List only
read-only feed URLs, and update the entry when a feed's token rotates.

The resolver checks review authority and action state and claims pending work
before execution. Repeated approval of a completed action returns its existing
state. Idempotency and stale-target checks vary by tool; do not assume global
exactly-once execution or that every intervening edit invalidates a proposal.
Inspect the proposed details and current target before approving.

Personal token/grant revocation blocks subsequent authenticated calls. It does
not undo completed writes or withdraw content already read by an external client.
Governed agent actions use signed receipts; personal MCP calls have OAuth/MCP
audit history. Receipts use a deployment-held HMAC secret, not independent
third-party proof. Receipt recording can fail after a write succeeds, so inspect
the resulting record and operational logs when reconciling an uncertain result.

### Knowledge and AI data flow

Knowledge capture stores durable wiki records and source citations. Access
depends on the workspace and, for restricted pages, ownership or room
membership. Guests see company Knowledge only from their own rooms. See the
[limits](current-limitations.md#guests-chat-and-tasks) for details, also about older pages.
Check the source before relying on an AI summary. Correct the durable knowledge record as well as the source
when needed; do not assume editing a chat message rewrites every derived page or
already-created task. Wiki editing and version history support human correction.

#### AI data flow

With a provider enabled, Deft sends the messages of public channels to the
configured model to sort them, each with up to six earlier messages of the same
conversation. It sorts messages in private channels and direct messages itself.
To save decisions and facts as Knowledge pages, it also sends discussions from
public channels, and from private channels Defty was added to. Shortly before a
meeting it can send recent channel messages from the attendees to prepare the
meeting brief; direct messages are left out. Defty can send prompts, tasks, knowledge, tool results
and messages found in any chat the person asking can open, their direct messages
included, when a request needs them. Catch up sends up to 100 unread
messages of the chat it is pressed in, or the latest 50 if none are unread; direct
messages too. Embedding and transcription features can
send text or audio to their separately configured providers. The text of a voice clip
can also go to the configured model to be summarized, in direct messages too. Personal MCP clients
and external employee runtimes receive the records returned by their permitted
tools and have their own provider, retention, and cost policies. Self-hosting the
workspace does not by itself keep model traffic local.

Without a Deft AI provider, normal chat, tasks, notes, manual knowledge editing,
calendar, and auth remain usable. Model-driven extraction and Defty reasoning
need a provider; deterministic capture paths may still run. A personal MCP client
can supply its own AI independently of Deft's provider configuration.

### Web search for Defty

Defty can look something up on the web through [Tavily](https://tavily.com). It is off until an
owner or admin adds the workspace's own Tavily key in **Settings → AI configuration → Web search**.
Deft tries the key with one search, keeps it encrypted and never shows it again. The switch turns web
search off at once, and the key can be deleted.

- Defty searches only while it answers a mention or a direct message from an owner, admin or member. It
  does not search for guests or agents, in threads it follows, or in summaries, standups, plans and
  other background work.
- Defty sends the words it searches for to `https://api.tavily.com`: one line of at most 200
  characters. Deft takes out links into the workspace, ids, task keys, email addresses, anything shaped
  like a key, and the names of the workspace, the room and the people in the workspace, guests too. When
  nothing is left, no search is made. Defty is told to search with general words, but the model chooses them.
- The answer says that it used the web, and when a search did not work. The person who asked, and owners
  and admins in the room, also see the words and the pages found.
- An answer that searched links only to the pages it found, to addresses in the question and to Deft
  itself. Of any other address the text stays.
- In everything Defty writes, also when somebody forwards it, a picture from another site is shown as a link
  to it. The picture is not loaded, and the other site is asked only when someone presses the link. Where a
  link is not possible, the description of the picture stays.
- Results are outside text: at most 5 pages, each with its title, address and a short excerpt. After a
  search, Defty changes nothing by itself in that answer. Tasks, messages and other proposals wait for
  approval, document edits wait as suggestions, and it does not save memories or draft plans. Once it has
  read something in the workspace after a result, it does not search again in that answer.
- An answer can make at most 3 searches and a workspace 100 a day, in its own time zone. A search has
  10 seconds. If it does not work, Defty answers without it.

An app that somebody connected can ask Defty to write from a text it sends along, once an owner or
admin turns that on. See [Writing for connected apps](writing-for-connected-apps.md).

## Environment Variables

| Variable | Required | Purpose | Default |
|---|---|---|---|
| `POSTGRES_PASSWORD` | Yes | Database password for Compose Postgres | none |
| `JWT_SECRET` | Yes | Signs access tokens | none |
| `JWT_REFRESH_SECRET` | Yes | Signs refresh tokens | none |
| `ENCRYPTION_KEY` | Yes for Docker/production | Encrypts stored credentials and signs receipts; at least 32 characters, unique and non-placeholder | none suitable for Docker |
| Apps flags | No | See "Apps feature flags" below; all are off by default | off |
| `DEFT_SHEETS_ENABLED` | No | Spreadsheets in Drive; `false` or `0` switches them off and hides every spreadsheet without deleting it | on |
| `DEFT_DRIVE_FILES_ENABLED` | No | Files in drives; `false` or `0` switches them off and hides them without deleting rows or bytes | on |
| `DEFT_PDF_VIEWER_ENABLED` | No | The file page's PDF viewer (only while files in drives are on); `false` or `0` switches it off and PDFs download instead | on |
| `DEFT_DOCS_IMPORT_EXPORT_ENABLED` | No | Document import and export; `false` or `0` switches them off | on |
| `DATABASE_URL` | No for Compose | External Postgres URL for non-Compose installs | derived |
| `DEFT_DATABASE_POOL_MAX_LIFETIME_SECONDS` | No | Seconds after which the API closes a pooled database connection, when it is next idle (never while in use), so memory a Postgres connection kept is given back; 30 to 86400, anything else stops startup | `300` |
| `DEFT_DATABASE_POOL_IDLE_TIMEOUT_SECONDS` | No | Seconds after which the API closes a pooled database connection nothing has used; 1 to 3600, anything else stops startup | `10` |
| `NEXT_PUBLIC_APP_URL` | Recommended | Public web URL and invite-link base | `http://localhost:3000` |
| `NEXT_PUBLIC_API_URL` | Recommended | Public API URL seen by browser | `http://localhost:3001` |
| `NEXT_PUBLIC_WS_URL` | Recommended | Public WebSocket/API URL seen by browser | `http://localhost:3001` |
| `DEFT_SOURCE_CODE_URL` | Required for modified public deployments | Public Corresponding Source URL shown on `/license` | Image-embedded upstream source URL |
| `API_PORT` | No | API port inside the app container | `3001` |
| `DEFT_WEB_PORT` | No | Host port for web | `3000` |
| `DEFT_API_PORT` | No | Host port for API | `3001` |
| `DEFT_APP_BIND_HOST` | No | Host address the web and API ports answer on. `127.0.0.1` is this machine only; empty is every address | empty; `.env.example` sets `127.0.0.1` |
| `DEFT_BIND_HOST` | No | Host address for local database publishing | `127.0.0.1` |
| `DEFT_INVITE_TRUSTED_PROXIES` | Behind a reverse proxy | Comma-separated exact IPs or DNS names of the proxies in front of the API. When the API's socket peer is one of them, every IP rate limit keys on the last `X-Forwarded-For` entry instead of the peer: auth, login, invites, MCP, webhooks, OAuth, uploads and the default limiter, and the Apps limiters (App Runtime channel, public App routes, resource sync and the App connection, data and job routes). Despite the name it is not specific to invites. The proxy must append the real client address as the final `X-Forwarded-For` entry. Unset: the socket peer is used and forwarding headers are ignored. See [`docs/self-hosting-vps-domain-https.md`](./self-hosting-vps-domain-https.md) | none |
| `DEFT_POSTGRES_PORT` | No | Host Postgres port in local compose | `5432` |
| `ANTHROPIC_API_KEY` | No | Optional AI provider fallback | none |
| `OPENAI_API_KEY` | No | Optional AI provider/embedding/transcription fallback | none |
| `OPENROUTER_API_KEY` | No | Optional AI provider fallback | none |
| `OLLAMA_URL` | No | Optional local Ollama endpoint; set only when running | none |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | For browser notifications | Key pair for web push; create it once with `pnpm --filter @deft/api exec web-push generate-vapid-keys` and keep it | none; browser notifications stay off |
| `GITHUB_WEBHOOK_SECRET` | No | Secret for `POST /api/webhooks/github`; unset disables that endpoint (503). GitHub PR-to-Done runs through the scheduled per-workspace GitHub sync and does not use it | none |
| `DEFT_GITHUB_SYNC_INTERVAL_MIN` | No | Minutes between scheduled syncs of each connected GitHub account (at most 10 connections queued per minute; failures back off, rate limits wait for GitHub's reset). `0` or `off` disables the schedule; manual sync still works | `10` |
| `DEFT_PROJECT_DOCS_ENABLED` | No | A project's Docs tab and a task's linked docs; `false` or `0` switches them off and hides every link without deleting it. A link is a pointer and never gives anyone access to a drive or a document | on |
| `DEFT_TELEMETRY` | No | The anonymous install ping (see "Telemetry" below). `off` turns it off; so does `false`, `0`, `no` or any value other than `on`, `true`, `1` or `yes` | on |
| `DEFT_SUPPORT_EMAIL` | No | An address people in your workspace can write to for help. When set, the user menu shows "Get help" with it; when unset, there is no help item. Nothing is sent anywhere | none |
| `METRICS_SCRAPE_TOKEN` | No | Bearer token for `/api/metrics` and `/health/queue`; unset disables detailed telemetry | none |
| `DEFT_PAUSED_START` | No | Exactly `true` starts Deft read-only, for example to look at a restored copy before releasing it; see "Health checks and a paused start" below. Any value other than exactly `true` or `false` stops startup | unset (normal start) |
| `DEFT_PAUSED_REASON` | No | Why a paused install is paused, shown to signed-in people: `restore_review`, `billing` or `emergency_stop` (outgoing activity is stopped while a problem is looked into). Any other value stops startup. It changes nothing that is refused | `restore_review` |
| `DEFT_HOSTED` and the hosted-only settings | Leave unset | For the hosted Deft service only. Unset `DEFT_HOSTED` means self-hosted; when set it must be exactly `true` or `false`, or startup stops. `DEFT_SETUP_TOKEN_SHA256`, `DEFT_SETUP_TOKEN_EXPIRES_AT`, `DEFT_CELL_ID`, `DEFT_SEAT_PUBLIC_KEYS`, `DEFT_SEAT_STATEMENT_URL`, `DEFT_SEAT_FETCH_TOKEN`, `DEFT_HOSTED_SEATS_URL` and the per-workspace limits (`DEFT_HOSTED_LIMIT_OUTGOING_PER_MINUTE`, `DEFT_HOSTED_LIMIT_OUTGOING_PER_HOUR`, `DEFT_HOSTED_LIMIT_SCHEDULED_MESSAGES`, `DEFT_HOSTED_LIMIT_REMINDERS`, `DEFT_HOSTED_LIMIT_STORAGE_PERCENT`, `DEFT_HOSTED_LIMIT_STORAGE_FREE_MB`) stop startup when they are defined, even empty, without `DEFT_HOSTED=true`: remove them from a self-hosted environment | unset |
| `DEFT_TEST_FAILURE_SWITCHES` | Leave unset | For test installs only: it lets a tester make an approved assistant action fail, or an assistant reply hang, so failure handling can be checked. Never set it on an install people use. Only the process environment can set it (no screen or API can). Self-hosted, the value must be exactly `on`; any other value stops startup. With it on, startup logs a warning and only actions or messages that carry a test marker are affected: for a posted-message action (`post_message`), `deft-test-fail-final` or `deft-test-fail-retryable` in its proposed parameters makes its approval fail without running (the retryable one stays pending and runs normally on the next approval); other action kinds can behave differently, for example a wiki page proposal may still run, and `deft-test-hang-reply` in a message makes the assistant's reply wait until the worker job timeout (120 seconds by default). Remove the variable from any environment file you copy to another install | unset |

The hosted service's per-workspace limits (hosted only; each a whole number, anything else stops startup):

| Setting | Default | Range | What it limits |
|---|---|---|---|
| `DEFT_HOSTED_LIMIT_OUTGOING_PER_MINUTE` | `60` | 1 to 10000 | Requests to addresses people give (link previews, calendar feeds) a minute |
| `DEFT_HOSTED_LIMIT_OUTGOING_PER_HOUR` | `1000` | 1 to 100000 | The same, an hour |
| `DEFT_HOSTED_LIMIT_SCHEDULED_MESSAGES` | `500` | 1 to 1000000 | Scheduled messages waiting at once |
| `DEFT_HOSTED_LIMIT_REMINDERS` | `2000` | 1 to 1000000 | Reminders waiting at once; one on an event counts once, also when it repeats |
| `DEFT_HOSTED_LIMIT_STORAGE_PERCENT` | `90` | 1 to 99 | How full the uploads volume may get before a file is refused |
| `DEFT_HOSTED_LIMIT_STORAGE_FREE_MB` | `200` | 1 to 1000000 | The free space a file write must leave |

Owners and admins see the storage limit in **Settings → Storage** and get one notice when more than 80% of it is used. They get the next one only after use was below 75%.

### Job notifications, imports and request limits

| Variable | Default | When to change it |
|---|---|---|
| `DEFT_WORKER_QUEUE_WAKE` | On | Use `off` for polling alone. Listening for jobs needs one extra PostgreSQL connection per worker process. With `max_connections` below 21 or unavailable, Deft uses polling. |
| `DEFT_WORKER_FALLBACK_POLL_MS` | `10000` | Sets the interval between fallback polls while connected, capped at 12000 ms. Without the listener the default is 1000 ms. |
| `DEFT_WORKER_POLL_INTERVAL_MS` | Unset | An explicit positive interval takes precedence in both modes. |
| `DEFT_IMPORT_WORKER_ENTRY` | Automatic | Production uses a verified bundle and falls back to source. Set `source` to always use source or `prebuilt` to try the bundle in development. |
| `DEFT_UPLOAD_RATE_LIMIT_PER_MINUTE` | `20` in production | Changes the shared per-user allowance for uploads, document imports and exports, and previews and copies of docs for people outside. Each Drive upload counts once. |
| `DEFT_FILE_LINK_RATE_LIMIT_PER_MINUTE` | `30` in production | Downloads a minute through one link to a Drive file, or openings of one link to a copy of a doc. |
| `DEFT_FILE_LINK_ADDRESS_RATE_LIMIT_PER_MINUTE` | `60` in production | Requests a minute from one client address to links to Drive files and to copies of docs. The images of copies are counted apart, with ten times this allowance. |

Forward the `Retry-After` response header through your proxy. If an uncached MCP gateway check receives HTTP 429 with `Retry-After: 1`, wait one second before retrying. Deft permits two concurrent uncached gateway scans per API process and one per source address.

### Links to Drive files for people without an account

Someone who can edit a drive, guests excepted, can choose **Share outside** on a
file. That makes a link to the file's current version, which ends after 1, 7
(the default), 30 or 90 days. A file can have 20 links at a time. Whoever has the
link sees the workspace's name, the file's name and size and the end date, and can
download that version. Uploading a new version does not change it.

- **Address.** Links are `/f/link#<token>` on your web address. Browsers do not
  send the part after `#`, and the page sends the token to the API in the body of
  `POST /api/file-links/open` and `POST /api/file-links/download`. A proxy that
  already sends `/api/*` to the API needs no change.
- **When a link stops.** It stops when it ends or is turned off; when its file,
  its version or its drive is deleted; when the person who made it is still a
  member and can no longer edit the drive; and when links are turned off for the workspace. If what stopped
  it is undone, for example the file is restored, a link that has not ended or been
  turned off works again, and the person who restored the file is told.
- **When someone leaves.** The links of a person who leaves the workspace keep
  working until their end date, unless the person could no longer edit the drive
  by then. Such a link works while its file is in the drive it was in when the
  person left; moved to another drive it stops, and moved back it works again.
  The people who edit the drive, owners and admins can turn it off. The question
  before a removal says how many links stay, and how many of them don't work now
  because their file is in the trash or blocked. The links of a person who becomes a
  guest are turned off for good.
- **Links that ended.** Deft clears the stored token of a link that ended, and
  deletes a link 90 days after it ended or was turned off.
- **Seeing and ending links.** Everyone who can edit the drive sees a file's links
  on the file's page. Owners and admins see every link of the workspace in
  **Settings → Links outside**, with a switch for all of them.
- **Records.** The audit log has an entry when a link is made, copied again, kept
  because its maker left or turned off, and for each download, with the actor type `someone_with_a_link`.
  Deft stores no address of the person who downloads.
- **`ENCRYPTION_KEY`.** The database holds a hash of each token and the token
  encrypted with this key. If you change the key, links keep working but can't be
  copied again.
- **Limits.** Downloads through links have four slots of their own, at most two
  for one address, apart from those of signed-in people.

### Links to a copy of a doc for people without an account

Someone who may share a doc, guests excepted, can choose **Share outside** in its
Share window. Deft first shows the page as people outside will see it, with a list
of what was left out, and then makes the link. The link shows that copy: later
changes to the doc don't show until someone chooses **Update the copy**, which
shows the new page first and keeps the address and the end date. Sheets have no
such links.

These links follow the rules of links to Drive files above: the same end dates,
20 at a time for each doc, the same page when a link has stopped, and the same list
and switch in **Settings → Links outside**. What differs:

- **What is in a copy.** Text, headings, lists, tables, code and images, up to the
  size a doc may have. People mentioned stay as plain names. Tasks, docs, files,
  live task views, Knowledge pages and chat messages, and links and addresses that
  lead into the workspace, are replaced by "Not part of this copy". Comments,
  suggestions, history, author names, the drive and the folder are never in it.
  A Figma, YouTube or Loom block is a plain link to that site.
- **Your addresses.** Deft knows the workspace's own addresses from
  `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_API_URL`, `DEFT_PUBLIC_URL` and the address
  the person making the link has open. A link to another address of yours, such as
  an old domain, stays in the copy.
- **Images.** PNG, JPEG, GIF and WebP images of the doc, at most 100, up to 10 MB
  each and 100 MB together. Others, SVG among them, and images on other sites are
  left out.
- **Address.** Links are `/d-shared#<token>` on your web address, and the page uses
  `POST /api/file-links/document` and `POST /api/file-links/document-image`. The
  page has a strict content security policy of its own; a proxy must not replace it.
- **When a link stops.** Also when the doc or its drive goes to the trash, and when
  the person who made it is still a member and may no longer share the doc.
- **When someone leaves.** The links to docs the person could still share keep
  working until their end date, while the doc is in the drive it was in then. The
  numbers in the question before a removal include them.
- **What is kept.** The copy is deleted when its link is turned off, when its maker
  becomes a guest or leaves without the right to share the doc, and within an hour of
  its end. Copies count in the
  workspace's storage under **Other**.
- **Records.** The audit log has an entry when a link is made, updated, copied again,
  kept because its maker left or turned off, and for each opening.

### Health checks and a paused start

- `/health` is a liveness check. It answers 200 with `status: "ok"` while the API
  process is up, and reports `release`, `schema_head`, `schema_applied` and `paused`.
- `/health/ready` is the readiness check. It answers 200 with `status: "ready"` when
  the database query succeeds, the agent-channel claim and lease columns and the
  `wiki_memory_syncs` table exist, and job-worker startup has completed. Otherwise it
  answers 503 with `status: "not_ready"` (`code: "DATABASE_NOT_READY"` when the
  database cannot be read). It does not compare the upgrade ledger with `schema_head`;
  read `schema_applied` on `/health` for that. It also reports `paused`.
- Route traffic only when `/health/ready` returns 200 and `paused` is `false`. A paused
  install reports `"paused": true` on both endpoints: `/health` returns 200, and
  `/health/ready` returns 200 once its normal readiness checks pass, so that an
  operator can reach it. A load balancer must read that field and must not treat a
  paused install as serving, except when you paused it so that people can read (see
  "Going back to 171").

`DEFT_PAUSED_START=true` starts Deft so an operator can look at it, without letting it
work. The setting is read once, when the API process starts. While paused:

- the scheduler and the background jobs do not run, and startup work that writes or
  re-queues is skipped;
- every request other than `GET`, `HEAD` and `OPTIONS` is refused with 503 and
  `code: "PAUSED"`, except sign-in (including two-step verification and, where it is
  required, enrolment), token refresh, logout, and the two requests that read an app's
  list and its totals. What is still written: sign-ins, an empty first-steps record for
  a person who has none yet, and the audit entry when a drive file is downloaded or
  previewed;
- the agent channel (except its static contract), the calendar feeds and the few reads
  that change shared state are refused, and realtime connections are refused;
- the API process does not call AI and embedding providers, transcription, outside tool
  servers, the App Runtime, call relays, web push or any web address;
- signed-in people see a notice with the reason from `DEFT_PAUSED_REASON`. With `billing`,
  guests read only that the workspace is paused.

To resume, remove `DEFT_PAUSED_START` (or set it to exactly `false`) and restart the
API; with Compose, recreate the app with `up -d deft`, because a plain `restart` does
not read `.env` again. Leave it unset in normal operation. The pause covers the API process only: if you
run the separate Email helper, stop it yourself before you restore.

### Who can reach the web and API ports

`DEFT_APP_BIND_HOST` in `.env` decides which address ports 3000 and 3001 answer on.

- **New installs** copy `.env.example`, which sets `127.0.0.1`. Only this machine
  can open Deft directly. A reverse proxy on the same machine, or one in the same
  Compose network, works with this setting.
- **To open Deft from other devices** without a proxy, leave the value empty
  (`DEFT_APP_BIND_HOST=`) and set the three `NEXT_PUBLIC_*` addresses to ones those
  devices can reach. The same applies if your reverse proxy runs on another machine.
- **Upgraded installs** keep their existing bindings if you leave `.env` unchanged.
  Without a host in either setting, the ports answer on every address.

For a reverse proxy on the same machine, specify the host only once. A
`docker-compose.yml` from `0.3.0-preview.168` or earlier ignores
`DEFT_APP_BIND_HOST`. Keep the address in each port and clear the separate host
setting. This also works after upgrading.

```bash
DEFT_APP_BIND_HOST=
DEFT_WEB_PORT=127.0.0.1:3000
DEFT_API_PORT=127.0.0.1:3001
```

To use the separate host setting with a newer Compose file, replace all three
lines together. Remove the address from **both** ports and keep your own port
numbers. Combining the two formats gives Compose an invalid address.

```bash
DEFT_APP_BIND_HOST=127.0.0.1
DEFT_WEB_PORT=3000
DEFT_API_PORT=3001
```

After a change, run `up -d deft` with your usual Compose files. Then check the
addresses with `docker compose ps`: `127.0.0.1:3000->3000/tcp` is closed to other
devices, `0.0.0.0:3000->3000/tcp` is open.

Docker's published ports are not covered by host firewall tools such as `ufw`, so
a firewall rule alone does not close them.

### The user Deft runs as

The container starts as root, prepares its files, then runs the web and API
servers as the unprivileged `node` user (uid 1000). Releases up to
`0.3.0-preview.168` ran both servers as root, so their uploads belong to root.
You don't need to change anything when you upgrade: each start gives `node` any
file in the uploads folders that belongs to another user. The first start after
the upgrade takes longer if you have many files. Going back to an older image
also works, because root can read and write the same files.

- If you mount a folder from the host instead of the `uploads` volume, its files
  will belong to uid 1000 on the host.
- The same happens with files that root writes later, for example when you
  restore a backup or copy files in by hand: the next start gives them to `node`.
  If you do it while Deft is running, restart the `deft` container so that Deft
  can change or delete them.
- If the container isn't allowed to change user, or the storage doesn't let
  `node` write to every uploads folder (some network shares), Deft keeps running
  as root as before and says so in the first lines of its log.
- Commands you run yourself with `docker compose run` or `docker compose exec`
  still run as root.

### Apps feature flags

**Core: set nothing.** Every Apps flag is off by default. A flag is on only when
its value is exactly `true`. A normal install needs none of them.

#### Apps developer preview

The preview is two separate things. Do not treat one as the other.

**1. The browser build profile.** Three web flags are compiled into the browser
bundle at build time:

| Build flag | Needs |
|---|---|
| `NEXT_PUBLIC_FEATURE_APPS` | nothing |
| `NEXT_PUBLIC_FEATURE_APP_RESOURCE_SYNC` | `NEXT_PUBLIC_FEATURE_APPS` |
| `NEXT_PUBLIC_FEATURE_APP_ATTACHMENT_BROKER` | `NEXT_PUBLIC_FEATURE_APP_RESOURCE_SYNC` |

`release/browser-profile.json` names the profile (`apps-developer-preview` or
`core`). The release workflow builds the published image with the flags that
profile selects and writes the result to `browser-feature-evidence.json`.
Check that file for the image you plan to use. The profile is allowed only on
prerelease versions (see [RELEASING.md](../RELEASING.md)).

Setting these variables when a container starts does not change a built image.
To change them, use a published image built with the profile you want, or
rebuild. With Compose, set the three variables in `.env` and run
`docker compose build`. Compose passes only these three to the build. The
`Dockerfile` also declares `NEXT_PUBLIC_FEATURE_APP_PRIVATE_SHARING` and
`NEXT_PUBLIC_FEATURE_APP_PRIVATE_MCP`, off by default: pass them with
`docker build --build-arg`. `NEXT_PUBLIC_FEATURE_APP_PRIVATE_DEFTY` has no
effect in this release.

**2. The server flags.** The repository does not define one complete server
set for the preview. The Email developer preview documents its own server
settings with the Email app. The checklist below lists what each flag needs, so
you can build your own set. Do the steps in order and enable only what you need.

Compose gives `.env` to the `deft`, `init`, `upgrade`, `doctor` and `smoke`
services (`env_file: .env`). Every variable below can therefore be set in `.env`
and reaches the API container. `docker-compose.yml` also lists a few of them under
`environment:` for the `deft` service (`DEFT_APPS_ENABLED` and
`DEFT_APP_DEVELOPER_PAIRING_ENABLED`). Those two entries use Compose
interpolation, so a value exported in your shell overrides the one in `.env`.
Make sure both agree. After a change, recreate the container.

| Step | Server flag | Must already be on | Notes |
|---|---|---|---|
| 1 | `DEFT_APPS_ENABLED` | none | Turns on the Apps API |
| 2 | `DEFT_APP_DEVELOPER_PAIRING_ENABLED` | step 1 | Developer pairing codes |
| 3 | `DEFT_APP_RUNS_ENABLED` | a valid `DEFT_APP_RUN_KEYRINGS` | Missing or invalid keyrings stop startup. Generate keyrings as described in the keyring section below |
| 4 | `DEFT_APP_RUN_APP_ORIGIN_ENABLED` | steps 1 and 3 | Startup fails if Apps or Runs is off |
| 5 | `DEFT_APP_RUN_LEGACY_MCP_CUTOVER_ENABLED` | step 3 | Startup fails if Runs is off |
| 6 | `DEFT_APP_AUTOMATIONS_ENABLED` | steps 1, 3 and 4 | Startup fails if any is off |
| 7 | `DEFT_APP_RUNTIME_CHANNEL_ENABLED` | steps 3 and 4 | |
| 8 | `DEFT_APP_V5_RUNTIME_ACTIONS_ENABLED` | step 7 | |
| 9 | `DEFT_APP_NATIVE_CALENDAR_ENABLED` | steps 1, 3 and 4 | |
| 10 | `DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED` | steps 1, 3 and 4 | Private resource sync |
| 11 | `DEFT_APP_RESOURCE_SYNC_SCHEDULER_ENABLED` | step 10 | |
| 12 | `DEFT_APP_EXPERIENCE_RESOURCE_EXPOSURE_ENABLED` | step 10 | |
| 13 | `DEFT_APP_PRIVATE_STATE_ENABLED` | step 12 | |
| 14 | `DEFT_APP_ATTACHMENT_BROKER_ENABLED` | step 10 | |
| 15 | `DEFT_APP_OWNER_CONNECTIONS_ENABLED` | step 14 | |
| 16 | `DEFT_APP_PRIVATE_SHARING_ENABLED` | step 10 | |
| 17 | `DEFT_APP_PRIVATE_MCP_ENABLED` | step 16 | |
| 18 | `DEFT_APP_PRIVATE_DEFTY_ENABLED` | step 10 | |
| 19 | `DEFT_APP_PUBLIC_INGRESS_ENABLED` | step 1 | Mounts `/api/public/apps` |

Only the combinations marked "startup fails" stop the API. For every other
flag, a missing requirement leaves the feature off without stopping startup.
Requests to a route whose feature is off can answer `503`.

Several owner-connection routes answer `503` until steps 1, 3, 4, 10, 14 and 15
are on, with valid Run keyrings: `/api/app-connection-sessions`, `/api/app-connection-forms`,
`/api/app-data`, the App data actions, App integration tools, App local jobs and
App resource observations. Resource observations also need step 14.

Enabling a flag grants no data access. Grants, consent and reviews are still
required for each App.

### Opt-in Governed App Run keyrings

Governed App Runs stay off by default. Existing self-hosts do not need any Run
variable and retain the legacy connector execution path. The engine, connected
App intake, and legacy MCP intake are intentionally separate:

| Run engine | Connected App intake | Legacy MCP intake | Meaning |
|---|---|---|---|
| Off | Off | Off | Default legacy behavior; no Run keyrings required |
| On | Off | Off | Run service can decrypt, resume, and drain accepted work; no new governed intake |
| On | On | Off | Reviewed connected-App actions enter App Runs; legacy MCP remains legacy |
| On | Off | On | Exact default-off legacy MCP canary enters App Runs |
| On | On | On | Both independently reviewed intake planes enter the same governed engine |
| Off | On | Any | Invalid; API startup rejects the configuration |
| Off | Any | On | Invalid; API startup rejects the configuration |

Operators preparing the engine must generate three independent 32-byte keys
with this Node.js command:

```bash
node -e "const c=require('node:crypto');const k=()=>c.randomBytes(32).toString('base64');console.log(JSON.stringify({schema_version:'deft.app_run_keyring.v1',run_encryption:{current:'enc-v1',keys:{'enc-v1':k()}},receipt_signing:{current:'sign-v1',keys:{'sign-v1':k()}},fingerprint:{current:'fp-v1',keys:{'fp-v1':k()}}}))"
```

Store the single-line output verbatim as `DEFT_APP_RUN_KEYRINGS`, then set
`DEFT_APP_RUNS_ENABLED=true` while leaving
`DEFT_APP_RUN_APP_ORIGIN_ENABLED=false` and
`DEFT_APP_RUN_LEGACY_MCP_CUTOVER_ENABLED=false`. Add a new key ID and make it
`current` to rotate; keep older entries configured for reads and verification.
Back up this setting with the database. Removing a key that is still referenced
by retained Run payloads, receipts, or fingerprints is unrecoverable data loss.
Startup checks that inventory before any governed effect can execute.

Enable the separate legacy intake flag only for a certified canary. To stop new
governed MCP admission without stranding accepted work, turn the intake flag
off and leave the engine on until the Run ledger and queue are quiescent.

Enable `DEFT_APP_RUN_APP_ORIGIN_ENABLED=true` only after Apps are enabled and
the connected App has passed explicit grant review and activation. The flag
admits only exact persisted App bindings; it does not create a grant, connector,
or provider authority. To stop new App-origin admission without stranding
accepted work, turn this intake flag off and leave the Run engine and matching
keyring available until the governed ledger is quiescent.

Read [Governed App Run operations](./app-run-operations.md) before enabling the
feature. It contains rotation, retirement, backup/restore, disaster recovery,
split-control drain/pause behavior, and the exact rollback-floor rules.

## Telemetry

Self-hosted Deft sends one thing to the Deft project: an anonymous install
ping. It sends the project no error reports, no usage data and no problem reports.
Some features do contact others: Deft opens links posted in chat to show a preview,
and browsers in a call use public Google and Twilio servers to find each other.

**What is sent.** A `POST` to `https://get.deft.ing/v1/installs/ping` with
exactly four fields:

```json
{ "install_id": "1b4e28ba-2fa1-4d2b-883f-0016d3cca427", "event": "installed", "version": "0.3.0-preview.152", "sent_at": "2026-11-25T10:00:00.000Z" }
```

- `install_id` is a random-looking ID (UUID v4) that stays the same for your
  install. It is a keyed hash (HMAC-SHA256) of your workspace's own random
  database ID under your server's `ENCRYPTION_KEY`, which never leaves your
  server. Nobody without that key, the Deft project included, can compute it
  from your workspace ID or turn it back into one. It needs no extra table: a
  restored backup with the same `ENCRYPTION_KEY` keeps it.
- `event` is `installed` once, when the first owner finishes creating the
  workspace, or `person_added` each time someone accepts an invite and joins
  (guests too; agents never send one).
- `version` is the Deft release; `sent_at` is the time.

No names, email addresses, workspace names, message or file content, counts,
or credentials. Deft sends no cookies or credentials with the ping. The Deft
project keeps, per `install_id`, when it was first and last seen, the last
version and how many people were added, and stores no IP address, user agent
or headers for it.

**When it is not sent.** With `DEFT_TELEMETRY=off` (see "Environment
Variables"), on a paused start, from a development build (only
`NODE_ENV=production` builds send it, as the Docker image is), and never on
the hosted Deft service. Sending never delays signup or an invite: it is one
attempt with a five-second limit, and a failure is dropped. The setup screen
says this in one line while the ping is on.

**Turn it off.** Add `DEFT_TELEMETRY=off` to `.env` and recreate the app with the
Compose files you started it with, for example `docker compose -f docker-compose.yml
-f compose.prod.yml -f compose.release.yml up -d deft`. No more pings are sent.

**Browser errors.** The web app reports errors in the page to your own API
server (`POST /api/telemetry/client-error`). A self-hosted server keeps
nothing and answers that reporting is off, and the page stops reporting.

**Getting help.** Set `DEFT_SUPPORT_EMAIL` to show your own support address
in the user menu ("Get help"). "Report a problem", which sends a report to the
Deft team, exists only on the hosted service.

**Counters.** `/api/metrics` (with `METRICS_SCRAPE_TOKEN`) shows how many
pings were sent and how many failed: `deft_telemetry_install_pings_total`.

## Agent usage

**Settings → Usage** shows owners and admins, for each connected agent:

- the actions counted today against its daily limit, and when that count starts again (midnight UTC,
  shown in the reader's own time);
- the recorded actions of the last 7 and 30 days, with how many waited for approval, were refused or
  failed. Work that only waits for an agent is not counted;
- when it was last active.

Today's number is the count the daily limit is held to. It is kept apart from the recorded actions and
starts at 0 again after **Reset action count**, so it can differ from the other two.

Of a member's own Claude or Codex, the page shows today's count and when it was last seen. An agent
that is or was an owner or admin shows its numbers to the workspace owner only. An agent's own page
shows the same numbers. A member who owns an agent sees that page without the log of its scheduled
checks, and the numbers of their own Claude and Codex in **Settings → Personal AI connections**.
Members and guests cannot open **Usage**.

For Defty, the page shows answers in chat and their tokens for each of the last 30 days, in the
workspace's time zone, and by model. Other AI work, such as summaries, writing help and sorting
messages, is not recorded and not shown. With Claude models, the tokens in leave out what was read
from the prompt cache.

The page shows no cost. Connected agents run on their owner's plan and report nothing about it.

## Storage use

**Settings → Storage** shows owners and admins how much space files take and how much is free on
the disk that holds the uploads volume. Self-hosted Deft sets no limit. If the disk can't be
measured, the page says so and still shows what files take.

The page lists the space by kind: files in drives, older versions, trash, files in chat, tasks and
documents, clips, and other. It shows sums only, never the name of a file, drive or person. The
sums come from the database and are kept for a minute. They leave out custom emoji and files of
apps, so the uploads volume can hold more than the page shows.

To make room, delete files from a drive and then from its **Trash** with **Delete forever**. A
file's older versions are deleted with it. Deft empties the trash by itself after 30 days.

### Old notices and logs

Deft deletes a notice when at least 12 months have passed since it was read, and its technical
logs after 12 months. It does this by itself once a day, a limited number at a time, so a large
backlog takes a few days. The logs are the check-ins of agents and the runs of task rules.

An unread notice stays, unless its Inbox entry was closed more than a year ago: then it goes as
well. A few old records that still have a use stay as well, such as the notice of a mention in a
document comment: it keeps an edit of that comment from telling the person again.
Messages, tasks and their history, documents, files, Knowledge pages, approvals, the audit log and
the record of what each agent did are never deleted by this.

The 12 months are fixed: no setting changes them. A backup made earlier still holds the older rows,
so make one before you upgrade if you want to keep them. Restored on 173 or later, it loses the
older rows again at the next daily run (05:00 UTC).

## Backups

Deft takes no backups by itself on your own server. Schedule one of the commands below,
at a quiet hour because it stops the app for a moment, and keep a copy on another machine.

Persistent data lives in Docker volumes:

| Volume | Contents |
|---|---|
| `pgdata` | PostgreSQL data |
| `uploads` | User-uploaded files |

Upgrades from a release that bundled Redis may leave an orphaned Redis
container and `redisdata` volume. Deft does not remove either automatically.
After confirming no other workload uses them, an operator may identify the
exact Compose project resources with `docker ps -a` and `docker volume ls`, then
remove those exact resources manually. Back up anything uncertain first.

For a source checkout, the complete recovery-set helper is:

```bash
pnpm selfhost:backup
```

The backup command briefly stops the app and writes a timestamped recovery
directory under `./backups`. It contains the database, persistent uploads,
any legacy uploads found in the running container writable layer, `.env`
(including keyrings), the standard Compose files, and the running image identity. Copy
your own overlay and reverse-proxy files into it yourself. The uploads are stored
uncompressed (`uploads.tar`), so the backup needs as much free space as the uploads
take.
For the production overlay:

```bash
pnpm selfhost:backup --prod
```

For a recoverable release deployment, capture one stopped recovery point. This
keeps the database and local uploads at the same point in time and preserves the
configuration, App Run keyrings, and immutable image selection needed to decrypt
and verify retained data. Run these commands from the downloaded release-asset
directory. Use the Compose project name this install already has: `docker compose ls`
shows it, and unless you chose one it is the folder's name in lower case. Set it in the
first line below. Afterwards check that the database dump is whole:
`gunzip -c "$RECOVERY/database.sql.gz" | tail -n 8` must show
`PostgreSQL database dump complete`. If it does not, do not upgrade; run the backup again:

```bash
export COMPOSE_PROJECT_NAME=deft
export RECOVERY="recovery-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$RECOVERY"
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml stop deft
container_id="$(docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml ps -aq deft)"
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml \
  exec -T postgres pg_dump -U postgres --clean --if-exists --no-owner --no-privileges deft \
  | gzip -9 > "$RECOVERY/database.sql.gz"
docker run --rm \
  -v "${COMPOSE_PROJECT_NAME}_uploads:/source:ro" \
  -v "$PWD/$RECOVERY:/backup" alpine:3.22 \
  tar -C /source -cf /backup/uploads.tar .
mkdir -p "$RECOVERY/legacy-container-uploads"
if [ -n "$container_id" ]; then
  docker cp "$container_id:/app/apps/api/uploads/." "$RECOVERY/legacy-container-uploads/"
  docker inspect "$container_id" --format '{{.Image}}' > "$RECOVERY/running-image-id.txt"
  docker image inspect "$(cat "$RECOVERY/running-image-id.txt")" --format '{{json .RepoDigests}}' \
    > "$RECOVERY/running-image-repo-digests.json"
fi
cp .env docker-compose.yml compose.prod.yml compose.release.yml release-manifest.json "$RECOVERY/"
cp SHA256SUMS "$RECOVERY/release-SHA256SUMS"
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml config --images \
  > "$RECOVERY/configured-images.txt"
while IFS= read -r image; do
  docker image inspect "$image" --format '{{json .RepoDigests}}'
done < "$RECOVERY/configured-images.txt" > "$RECOVERY/image-repo-digests.jsonl"
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml start deft
(cd "$RECOVERY" && find . -type f ! -name SHA256SUMS -print0 \
  | sort -z | xargs -0 sha256sum > SHA256SUMS)
chmod 600 "$RECOVERY/.env" "$RECOVERY/database.sql.gz" "$RECOVERY/uploads.tar"
```

Store that directory together as a protected recovery artifact. `.env` contains
authentication secrets, provider credentials, and `DEFT_APP_RUN_KEYRINGS` when
configured. Losing a retained App Run key makes its encrypted payload or receipt
unrecoverable. Uploads are always in the local `uploads` volume, so keep it in every
backup. Keep the release manifest and
`SHA256SUMS` beside the recovery artifact when available.

Restore into a new empty directory and a new, empty Compose project first. Do not
run `init` and do not restore over an initialized application database. A restored copy
starts its reminders, syncs and alerts at once. To look first, set
`DEFT_PAUSED_START=true` in its `.env`, and remove it before you run smoke or put the copy
to work.

The daily clean-up erases deleted apps whose 30 days are over, but never in the first hour
after the server started. If you restored an old backup to get an app back, bring the app
back within that hour. While the server is started paused, no app is erased, but you can't
bring one back either: the hour begins when you start it without `DEFT_PAUSED_START`.

To restore:

```bash
mkdir deft-restore && cd deft-restore
cp /secure/recovery/.env /secure/recovery/docker-compose.yml \
  /secure/recovery/compose.prod.yml /secure/recovery/compose.release.yml .
export COMPOSE_PROJECT_NAME=deft-restore
# First set DEFT_IMAGE in .env to the exact prior repo digest recorded in
# running-image-repo-digests.json. On a machine that still runs Deft, use
# docs/examples/operations/restore-release.sh instead: it picks other ports.
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml pull
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml up -d --wait postgres
gunzip -c /secure/recovery/database.sql.gz \
  | docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml \
      exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres deft
docker run --rm \
  -v "${COMPOSE_PROJECT_NAME}_uploads:/target" \
  -v /secure/recovery:/backup:ro alpine:3.22 \
  tar -C /target -xf /backup/uploads.tar
# A backup made by an older release holds uploads.tar.gz instead. For that one
# use: tar -C /target -xzf /backup/uploads.tar.gz
docker run --rm \
  -v "${COMPOSE_PROJECT_NAME}_uploads:/target" \
  -v /secure/recovery/legacy-container-uploads:/legacy:ro alpine:3.22 \
  cp -a /legacy/. /target/
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml up -d deft
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm doctor
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm smoke
```

Before switching traffic, compare the restored image list and recovery checksums,
sign in, open representative uploaded files, and exercise any configured provider
key. If App Runs are enabled, follow `docs/app-run-operations.md` from the matching
source archive to verify key inventory and receipts and to inspect pending or
unknown outcomes. Keep the original deployment stopped until these checks pass.
The recovery point loses writes accepted after the app was stopped; measure the
dump/archive/restore time during a rehearsal to set the installation's RPO/RTO.

To return to the original deployment after a rehearsal:

```bash
cd /path/to/original-release-directory
export COMPOSE_PROJECT_NAME=deft
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml start deft
```

### Supported database restore routes

Two ways of restoring the database are supported. Both restore into a new, empty
database, as a PostgreSQL role that may create the `vector` extension (the
Compose `postgres` user may). Dump and restore with PostgreSQL client tools of
the same major version as the server: the Compose commands above run them inside
the `postgres` container, which does this. A newer `pg_dump` on the host (version
17 or later) writes `SET transaction_timeout`, which a version 16 server rejects
when the dump is restored.

| Dump | Restore | Status |
|---|---|---|
| Plain SQL: `pg_dump --clean --if-exists --no-owner --no-privileges`, the `database.sql.gz` that `pnpm selfhost:backup` and the commands above write | `psql -v ON_ERROR_STOP=1` | Supported. This is the documented route. |
| Custom format: `pg_dump --format=custom --no-owner --no-privileges` | `pg_restore --no-owner --no-privileges --exit-on-error --dbname deft` | Supported. |

Both need a dump taken at schema `0.3.0-preview.148` or later; see below for
older dumps. Nothing else is supported: not a restore over an initialized
database, not a partial restore (`--data-only`, `--schema-only`, single tables),
and not a copy of the PostgreSQL data directory of a running server. The
directory and tar dump formats have not been tested.

`pnpm --filter @deft/db test:restore` checks both routes against a disposable
test database: it stores an App connection record, dumps the database both ways,
restores each dump into an empty database and compares the row count of every
table. This covers the database only: restoring uploads and secrets, and keeping
people removed since the backup removed after a restore, are not covered.

A restored backup also restores old access. Before you switch traffic to it,
remove again whoever you removed since the backup, and change the role again of
whoever you made a guest. A paused start is read-only, so do this without it.

CI also runs `pnpm --filter @deft/db check:add-only-upgrades`. It checks SQL files
added since the release tag named by `origin/master` and refuses changes to
released SQL. New files may add tables, optional columns and non-unique indexes;
drops, renames, type changes, narrowing constraints and data rewrites fail.
Procedural or otherwise unclassified SQL fails closed, unless the checksum of the
file is on the list of reviewed files in the script. This structural check
does not replace testing the previous application release on the new schema.

#### Dumps taken before schema `0.3.0-preview.148`

`pnpm db:upgrade --status`, run from a current release, lists the upgrades a database
still lacks: if `0.3.0-preview.148` is listed, its dump is an older dump. A dump taken at
`0.3.0-preview.137` or earlier, in either format, can fail to restore when the
workspace holds App connection or consent records: rows in
`app_connection_sessions`, `app_connection_forms`, `app_data_consents`,
`app_data_invocations`, `app_resource_observation_consents`,
`app_local_job_schedules`, `app_native_bindings` or
`app_public_cancellation_selections`. Whether a row stops the restore depends on what it
records; a connection session that carries an action consent does. The restore
then stops while loading the table:

```text
ERROR:  function deft_app_consent_valid(jsonb, text) does not exist
CONTEXT:  PL/pgSQL function public.deft_app_consent_deadline(jsonb,text) line 3 at IF
COPY app_connection_sessions, line 1
```

The data in the dump is intact; PostgreSQL restores a dump with an empty
`search_path`, and before `0.3.0-preview.148` the functions that check those rows
could not find each other without it. A workspace with no rows in those tables is
not affected.

The backup that `pnpm selfhost:upgrade` takes before it upgrades is such an older
dump, and it is the one to restore if an upgrade fails. After upgrading to
`0.3.0-preview.148`, take a fresh backup and rehearse restoring that one.

To restore an older dump, give those functions their search path in the new
database before the rows load. `fix.sql` below holds the 11 `ALTER FUNCTION` lines
of `packages/db/upgrades/0.3.0-preview.148-restore-safe-check-helpers.sql` from the
release source (`grep '^ALTER FUNCTION' <that file> > fix.sql`). A dump older than
`0.3.0-preview.120` does not define every one of those functions: remove the lines
of any function the dump lacks (`pg_restore --list database.dump | grep ' FUNCTION '`,
or `gunzip -c database.sql.gz | grep 'CREATE FUNCTION'`), or the fix stops with
"function does not exist". Restore into a new, empty database as above.

Custom format: restore in three steps, with the fix between the first two:

```bash
pg_restore --no-owner --no-privileges --exit-on-error --section=pre-data --dbname deft database.dump
psql -v ON_ERROR_STOP=1 -d deft -f fix.sql
pg_restore --no-owner --no-privileges --exit-on-error --section=data --dbname deft database.dump
pg_restore --no-owner --no-privileges --exit-on-error --section=post-data --dbname deft database.dump
```

Plain SQL: put the same lines before the first `COPY` of the dump:

```bash
gunzip -c database.sql.gz \
  | awk 'FNR==NR{fix=fix $0 "\n"; next} /^COPY /&&!done{printf "%s", fix; done=1} 1' fix.sql - \
  | psql -v ON_ERROR_STOP=1 -d deft
```

Both were checked on PostgreSQL 16 with a connection session that carries an action
consent: each restored it with the row intact.

### Content exports

To export a whole workspace's content (spaces, messages, attachments, tasks,
notes, wiki, events, Contacts and members) as a portable archive, run the
workspace export command; it works while the app is stopped. See
[workspace export](workspace-export.md).

Smaller exports also exist: wiki JSON/Markdown/CSV (`GET /api/wiki/export`,
with `format=md` or `format=csv`), a single Drive document as Markdown or Word, and
calendar ICS feeds. None of these is a restorable backup. Use Postgres, uploads, and
configuration backups for recovery.

## Upgrading

### Moving from 183 to 184

184 has one database upgrade, which adds two indexes and changes nothing that is stored.
Make a backup, stop the old app and follow the [upgrade procedure](#upgrade-procedure).
It usually takes seconds. Allow more time on a large installation. If it was stopped in
the middle, run it again. Check that `/health` reports `0.3.0-preview.184` as the release
and for both `schema_head` and `schema_applied`. Reload open pages afterwards.

If you have an API client that reads `GET /api/inbox` page by page, let it send
`next_cursor` back exactly as it came.

**Going back to 183.** Stop 184, set `DEFT_IMAGE` to the 183 image digest you used
before, and start it with the same database and uploads. Don't run the upgrade command of
183: it refuses, because the database is newer. Keep a fresh backup, as before every
change of version.

### Moving from 182 to 183

183 has no database upgrade of its own. Follow the [upgrade procedure](#upgrade-procedure)
as usual; its upgrade step finds nothing to do. Check that `/health` reports
`0.3.0-preview.183` as the release and `0.3.0-preview.182` for both `schema_head` and
`schema_applied`. Reload open pages afterwards.

**Going back to 182.** Stop 183, set `DEFT_IMAGE` to the 182 image digest you used
before, and start it with the same database and uploads. Keep a fresh backup, as
before every change of version.

### Moving from 181 to 182

182 has one database upgrade, which adds four indexes and changes nothing that is
stored. Make a backup, stop the old app and follow the
[upgrade procedure](#upgrade-procedure). The upgrade usually takes seconds; with a million
messages it took up to 14 seconds in our tests. If it was stopped in the middle, run it
again. Check that `/health` reports `0.3.0-preview.182` as the release and for both
`schema_head` and `schema_applied`. Reload open pages afterwards.

If a connected tool has a name like `mcp__crm__search` and you had switched it off, look at
it in **Settings → Integrations** after the update, and switch it off once more if it is on.

**Going back to 181.** Stop 182, set `DEFT_IMAGE` to the 181 image digest you used
before, and start it with the same database and uploads. Don't run the upgrade command of
181: it refuses, because the database is newer. Keep a fresh backup, as before every
change of version.

### Moving from 180 to 181

181 has no database upgrade of its own. Follow the [upgrade procedure](#upgrade-procedure)
as usual; its upgrade step finds nothing to do. Check that `/health` reports
`0.3.0-preview.181` as the release and `0.3.0-preview.179` for both `schema_head` and
`schema_applied`. Reload open pages afterwards.

**Going back to 180.** Stop 181, set `DEFT_IMAGE` to the 180 image digest you used
before, and start it with the same database and uploads. Keep a fresh backup, as
before every change of version. A reaction with one of your team's own emoji shows as
a code on 180, and as the emoji again on 181.

### Moving from 179 to 180

180 has no database upgrade of its own. Follow the [upgrade procedure](#upgrade-procedure)
as usual; its upgrade step finds nothing to do. Check that `/health` reports
`0.3.0-preview.180` as the release and `0.3.0-preview.179` for both `schema_head` and
`schema_applied`. Reload open pages afterwards.

**Going back to 179.** Stop 180, set `DEFT_IMAGE` to the 179 image digest you used
before, and start it with the same database and uploads. Keep a fresh backup, as
before every change of version. Documents can be edited on 179 and nothing in them is
lost. A table of contents made with 180 looks empty on 179 and is there again on 180.
Plan steps that closed on 180 because somebody lost access stay closed.

### Moving from 171 to 172

Stop the old app before you run `pnpm db:upgrade`, and start the new one after
it. The upgrades only add tables, columns and indexes. Check that `/health`
reports `0.3.0-preview.172` as the release and `0.3.0-preview.172.23` for both
`schema_head` and `schema_applied`. If you go straight to a newer one, it reports that
release, and `0.3.0-preview.184` for both.

- The first start ends agent keys, live connections and webhooks made by
  somebody who is no longer a member: removed, or now a guest. An agent that
  used such a key needs a new one: open **Settings → Agent employees** and
  choose the agent. If it says **Its owner has left**, take it over first,
  make the key, then resume it. A webhook that ended cannot be turned on
  again: delete it, make a new one, and give the sender its new address and
  key. The server's log says how many agents had a key or webhook end.
- If the server's log says that the check of agent keys could not finish, see
  that the database answers and start Deft again.
- Three things are on after the upgrade, each with its own switch: members'
  own Claude and Codex (**Settings → Agent employees**), links for people
  without an account (**Settings → Links outside**) and **Download your data**
  (**Settings → Workspace**).
- Set the time zone in **Settings → Workspace**. An older workspace stays on
  UTC until you do.
- Backups now hold `uploads.tar`, not compressed. Restore them with the script
  of this release; it also reads older backups.

**Going back to 171.** On 171 everybody reads by the rules of 171 again, also
what was written since the update. If guests use your workspace, don't go back.
Start the new version read-only instead, and update to the next release when it
is out. Put these two lines in `.env`:

```bash
DEFT_PAUSED_START=true
DEFT_PAUSED_REASON=emergency_stop
```

Then recreate the app with the Compose files you started it with, for example
`docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml up -d deft`.
A plain `docker compose restart` does not read `.env` again. Check that `/health`
shows `"paused": true`.

People can then sign in, read chats, tasks, documents, sheets, Knowledge and the
lists in apps, and open and download files. Until you start normally again,
these don't work: Notifications, links for people without an account, calendar
feeds, live updates, and everything agents and Defty do.

To start normally again, take the two lines out and recreate the app the same
way. Check that `/health` shows `"paused": false`. Pages that are still open say
so within a minute or two and offer **Reload**. Until they are reloaded, new
messages do not appear on their own. Open documents and sheets connect again by
themselves and can then be edited.

The steps below are for workspaces without guests.

Going back was tried with a small workspace, back and forward again: nothing
saved was lost. But 171.6 drops some of the work 172 leaves waiting, so take
these steps first, on 172. They are the same from 173 or newer, and back to
any 171:

1. Turn **Personal agents** off and pause the ones that are connected. Don't
   pause other agents for this: 171.6 drops webhook calls to an agent that is
   paused or at its daily limit. If calls already wait for such an agent,
   resume it or raise its limit first; the query in step 5 does not show them.
2. Turn off the task rules made for one project. On 171.6 they work in every
   project.
3. Delete the workspace's own templates in **Settings → Task templates**. 171
   has only the built-in ones. Copy what you want to keep first.
4. From 174 or newer: 171 doesn't know the filter **Next 30 days** and can't
   show its list of apps while an app uses it. On 174 or 175, update to 176
   first. Then delete the apps that use it; of the starters these are Client
   work, Event planner and Vendor tracker. **Bring back** returns them for 30
   days. Ask people to pick another filter in their own saved views that use
   it. Otherwise they don't see their saved views of that list until you go
   forward again.
5. Choose a moment when nobody works, and leave 172 running for a minute. Then
   run this on Deft's database. It must show no rows, or the notices of the
   last messages are lost (the messages themselves are safe):

   ```sql
   SELECT name, status, count(*) FROM job_queue
   WHERE status = 'running'
      OR (status = 'pending' AND cron_key IS NULL
          AND run_at < now() + interval '5 min')
   GROUP BY 1, 2;
   ```

6. Stop 172 and make a backup. Then put away the notices 171 doesn't know,
   about sign-offs, project updates and app reminders:

   ```sql
   UPDATE notifications SET metadata = metadata || '{"document_id": "way-back"}'
   WHERE jsonb_typeof(metadata) = 'object' AND NOT metadata ? 'document_id'
     AND metadata ?| ARRAY['sign_off_id', 'project_update_id', 'named_app_id'];
   UPDATE attention_items SET metadata = metadata || '{"document_id": "way-back"}'
   WHERE jsonb_typeof(metadata) = 'object' AND NOT metadata ? 'document_id'
     AND metadata ?| ARRAY['sign_off_id', 'project_update_id', 'named_app_id'];
   ```

7. Start 171.6 on the same database. Don't run its `db:upgrade`; it refuses a
   newer database. `/health` then shows a newer `schema_applied` than
   `schema_head`, which is right here.

Until you are on 172 again:

- An event that repeats shows only on its first date, and only to the person
  who made it.
- Event reminders and agent schedules do not run. Task rules that start when a
  task is made or assigned do not run either, and no rule sends to a web
  address. Reminders missed meanwhile come once, late.
- A webhook that starts a schedule gives its agent only the call itself,
  without the schedule's prompt and without a message in the room.
- Figma, YouTube and Loom in a document show "Image not available". They stay
  in the document.
- Keys and webhooks that ended stay ended.

To go forward again, stop 171.6, run 172's `pnpm db:upgrade`, bring the notices
back, and start 172:

```sql
UPDATE notifications SET metadata = metadata - 'document_id'
WHERE metadata->>'document_id' = 'way-back';
UPDATE attention_items SET metadata = metadata - 'document_id'
WHERE metadata->>'document_id' = 'way-back';
```

Check the reminders of events that were moved meanwhile.

### Moving from 170 to 171

Use the upgrade flow below. When upgrading from 170, `pnpm db:upgrade`
adds a column, an index and entries in the history of Knowledge pages. Check that `/health`
reports `0.3.0-preview.171.5` as the release and `0.3.0-preview.171.4` for both `schema_head` and `schema_applied`.
Coming from 171.4, no database upgrade is needed.

- Tell guests they will see company Knowledge only from their own rooms.
  Some older pages may close for them in 171.5; your team still sees every page.
  They can add tasks only to projects they lead or that link to their rooms.
  They can no longer change project names, descriptions, icons or colours.
- Check **Settings → Agent employees** for **Its owner has left**. Agents
  whose owner left before the upgrade can still be running. Choose **Pause**
  or **Take over**. From 171, removing someone pauses their agents and revokes
  their keys. After a takeover, issue new keys before reconnecting.
- Existing agents keep their names. If a name is blank, reserved (such as
  Defty) or already in use, an owner or admin must rename the agent before
  choosing **Take over**.
- The person who asked now decides on the proposal. Owners and admins step
  in only when that person cannot decide or nobody asked. Guests cannot
  approve or reject proposals.
- `DEFT_MCP_COMPACT_PROFILES` defaults to on. It gives a shorter tool list only to apps that ask for one with `?profile=core` or `?profile=work`. Turn it off to give everyone the full list.
- `DEFT_AGENT_THREAD_FOLLOW` defaults to on. Turn it off to require explicit mentions in threads.
- `DEFT_EXTERNAL_DECISION_CARDS` defaults to off. Turn it on to accept decision cards from connected agents. See the [switches and their effects](mcp-client-compatibility-matrix.md#3-feature--rollback-flags).

**Going back to 170.** Pause **Private** and **Team** agents first. Version
170 delivers mentions from anyone to those agents. Guests regain access to
company Knowledge. Agents paused because their owner left stay paused.
People who picked a new accent colour see violet until they return to 171.

### Upgrade procedure

Review the [worker and request settings](#job-notifications-imports-and-request-limits)
if you limit database connections or pass MCP through a proxy.

The first supported versioned schema baseline is `v0.2.0-preview.1`. The
upgrader fingerprints an untracked database before adopting that baseline,
records checksums in `deft_schema_migrations`, applies each later migration in
a transaction, and refuses unknown, newer, or modified migration histories.

For a source checkout:

```bash
git pull --ff-only
pnpm selfhost:upgrade --prod
```

For a named GHCR release, first create the recovery artifact above using the
current `.env` and previous image digest, but leave `deft` stopped: skip the
`start deft` command near the end, and still run the commands after it, because the
next step checks the checksums they write. Then pin `DEFT_IMAGE` in the working
`.env` to the target digest. Keep Deft stopped and set `RECOVERY` to the absolute
recovery-folder path. Before replacing its container, copy any captured legacy
uploads into the persistent volume; older releases may have written files into
the container's writable layer.

```bash
set -euo pipefail
test -d "$RECOVERY" || { echo 'Set RECOVERY to the absolute recovery folder path.'; exit 1; }
(cd "$RECOVERY" && sha256sum -c SHA256SUMS)
if [ -d "$RECOVERY/legacy-container-uploads" ]; then
  container_id="$(docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml ps -aq deft)"
  uploads_volume="$(docker inspect "$container_id" --format '{{range .Mounts}}{{if eq .Destination "/app/uploads"}}{{.Name}}{{end}}{{end}}')"
  test -n "$uploads_volume" || { echo 'Uploads volume not found. Keep Deft stopped and check its storage mounts.'; exit 1; }
  docker run --rm -v "$uploads_volume:/target" -v "$RECOVERY/legacy-container-uploads:/legacy:ro" alpine:3.22 cp -a /legacy/. /target/
fi
```

Then download `docker-compose.yml`, `compose.prod.yml`, `compose.release.yml`,
`release-manifest.json` and `SHA256SUMS` of the target release into this folder, in
place of the old ones. The recovery folder keeps the old ones, with any change you
made to them. Then run:

```bash
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml pull deft upgrade doctor smoke
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm upgrade
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml up -d --force-recreate deft
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm doctor
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm smoke
```

The source-checkout wrapper stops app writes, records the complete recovery set
and previous image identity before a mutable target tag can be pulled, overlays
any captured legacy container uploads into the corrected persistent volume,
then builds or pulls the target, runs the `upgrade` service, recreates the app,
and requires doctor plus MCP smoke to pass. Site-specific overlays can be
appended with `--compose-file <file>`.

Schema upgrades are forward-only. The migration ledger is checksummed and a
failed migration transaction rolls back, but there is no automatic downgrade
path after a successful upgrade. Recovery means stopping Deft, restoring the
pre-upgrade Postgres backup and uploads backup, and running the exact previous
image digest. Rehearse that restore on a disposable host before upgrading data
that cannot be recreated.

For a source checkout, preview the exact sequence without changing data:

```bash
pnpm selfhost:upgrade --prod --release --dry-run
```

Database-only checks are also available inside the target image:

```bash
pnpm db:upgrade --status
pnpm db:upgrade --dry-run
pnpm db:upgrade
```

Do not run `init`, `db:push-full`, or raw `db:migrate` as an upgrade mechanism.
If the upgrader rejects a pre-preview or incomplete schema, restore the backup
and use a reviewed migration or a fresh deployment. Uploads remain in the
Docker volume and are not deleted by the upgrade command; back them up according
to your storage policy before high-risk changes.

See [current limitations](current-limitations.md) before upgrading production.

## Checking For Rows Stamped With The Wrong Org

Most tables carry an `org_id`; the others belong to a row that does. The audit script lists rows whose `org_id`
differs from the org of the space, task, note or other row they belong to, and users who hold a
grant or authorship column (space member, task assignee or watcher, note share,
token, OAuth grant, agent employee and workflow rule owners and similar) without
a membership in the row's org. It only reports; it never changes data and has no repair mode.

```bash
pnpm --filter @deft/api exec tsx src/scripts/audit-mixed-org-rows.ts \
  --database-url postgresql://user@host:5432/deft \
  --json mixed-org-report.json --limit 50
```

- The target (host and database name, no credentials) is printed before any
  query runs. `DATABASE_URL` is used when `--database-url` is omitted.
- All queries run in one `READ ONLY` transaction with a 30 second statement
  timeout (`--timeout-ms` changes it), so the database rejects any write.
- Stdout has one line per check with its tables and mismatch count, followed by
  the list of things deliberately not checked. Rows whose only fault is an
  inactive membership are counted separately as informational, as is each org
  where the built-in Defty user has no membership row (older versions wrote
  Defty messages without one; `apps/api/src/scripts/backfill-defty-membership.ts`
  repairs it). Defty is not counted as a mismatch elsewhere.
- `--json` writes up to `--limit` samples per check. Samples contain row ids,
  both org ids and `created_at`, never message text, note bodies, names or
  emails.
- Error output is deliberately terse: an unrecognised argument is reported by
  position only, and a failure prints a fixed description with the SQLSTATE or
  network code, never the connection string, user name or driver message. A
  check that hits its statement timeout is listed as an error and the exit code
  is `1`.
- Exit code `0` means no mismatches, `2` means mismatches were found, `1` means
  an error or an unfinished check. Running through `pnpm exec` can report `1`
  for any non-zero exit; call `tsx` directly if a script needs to tell them apart.

Review the list before deciding anything. Take a backup first and ask for
review before correcting rows by hand.

## Optional web app installation and message previews

Official prebuilt release images enable `NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL=true`.
Source builds and `PUSH_MESSAGE_PREVIEWS_ENABLED` default off; when web app
installation is off, the manifest endpoint serves an empty manifest with no
installation metadata. For a source build, set
`NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL=true` before building (Compose forwards it
as a build argument). This adds the standalone manifest, square app icons and
an iPhone Safari hint: tap Share, then Add to Home Screen. Installation is
optional; the app still requires a network connection. Phones need HTTPS;
localhost is sufficient for desktop development. The icons reuse the existing
Deft logo; the maskable variant keeps it within the central safe circle.

Set `PUSH_MESSAGE_PREVIEWS_ENABLED=true` at API startup to include up to
100 characters of plain chat text in browser notifications. This changes
lock-screen text for existing subscribed devices too. Without the setting,
the alert still names the sender and the channel, and says "Open Deft to review." Browser notification
configuration, user preferences and quiet hours still apply. Message previews
are checked against the recipient's current workspace and space access at send
time. Deleted messages, unavailable sources, private Defty messages and non-chat
items retain generic text. A legacy thread notification that points at the
recipient's own parent message stays generic rather than quoting the wrong turn.

On iPhone, browser notifications require launching the installed Home Screen
app (iOS 16.4 or later) and enabling notifications there.

Push endpoints require HTTPS on port 443 and every resolved address must be public,
including on self-hosted installs. Private-network push servers cannot subscribe.

The Deft phone apps get their alerts through a push relay (`mobile/push-relay`), which passes
on encrypted messages it cannot read. A self-hosted server needs the VAPID settings and no other setting for it.

## What's Not In Self-Hosted v1

- Managed hosting or one-click cloud deployments
- Multi-org / multi-tenant mode
- Email delivery for invites or password resets
- Native Slack/Gmail/GitHub OAuth promises
- Managed agent runtime provisioning
