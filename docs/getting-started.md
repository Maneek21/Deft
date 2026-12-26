# Getting started

Choose the journey that matches what you want to evaluate. These examples target `v0.3.0-preview.171.5`. For the current connected-App developer preview, obtain an Apps-enabled Host (the latest, `v0.3.0-preview.171.5`, is) and the public Kit/Email artifacts from the `compatibility.json` attached to the Email release you install, then follow the [Email setup](https://github.com/Maneek21/deft-email/blob/main/docs/setup.md) and [current author guide](connected-app-author-guide.md). Email builds independently; the CLI recipe below (Protocol v0) is not its Protocol7 installation path.

## Start a team workspace

You need Docker Compose and `openssl`. Download the [preview.171.5 release assets](https://github.com/Maneek21/Deft/releases/tag/v0.3.0-preview.171.5) into an empty directory, copy `default.env.example` to `.env`, and use a separate `openssl rand -hex 32` value for each required secret: `POSTGRES_PASSWORD`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, and `ENCRYPTION_KEY`.

```bash
export DEFT_IMAGE=ghcr.io/maneek21/deft:0.3.0-preview.171.5
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml pull
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml up -d postgres
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm init
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml up -d deft
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm doctor
docker compose -f docker-compose.yml -f compose.prod.yml -f compose.release.yml run --rm smoke
```

Open `http://localhost:3000`. The first account becomes the workspace owner. Create a space and a task to confirm the workspace path. Use the [self-hosting guide](self-hosting.md) for HTTPS, backups, immutable image digests, and upgrades.

## Reuse a project's tasks

Members, admins and owners can turn the tasks of a project into a template:

1. Open the project in **Tasks**, open the menu beside **New task** and choose **Save as template**.
2. Choose up to 200 tasks, subtasks included. The open ones are already chosen.
3. Check the preview. It shows everything that is stored: titles, descriptions as plain text, status, priority, labels, estimates, subtasks and due dates as days from the start. People, comments, files, activity, dependencies and links are left out.

Everyone in the workspace except guests can see the template. Its author, admins
and owners can change, duplicate or delete it in **Settings → Task templates**.
Built-in templates cannot be changed; duplicate one and change the copy.

To use a template, choose **New task**, then **from template**, or apply it from
Settings. Pick the start date and check the due dates before you apply it.
Deleting a template leaves the tasks made from it in place.

## Sort your channels into sections

In the side menu you can sort your channels into sections of your own. Only you see them, on every device you sign in on. Guests can have them too.

1. Choose **New section** beside **Spaces** and give it a name.
2. Drag a channel onto the section, or open the channel's options (**…**) and pick the section under **Move to section**. On a phone, use the options. **No section** puts the channel back in **Spaces**.
3. Choose the section's name to close or open it.

A closed section shows how many messages are unread. A channel with something unread, a channel with a running huddle and the channel you have open stay visible under it.

A section's options rename it, move it up or down, or delete it. Deleting one puts its channels back in **Spaces**. You can have up to 20 sections, with names of up to 40 characters. Channels you join later start in **Spaces**; direct messages and agents keep their own places.

## Say how a project is doing

The line under a project's name shows its latest update: **On track**, **At risk** or **Off track**, a note, who wrote it and when. The project lists show the same word beside each name. After 14 days the word turns grey and says how old the update is.

The project's lead, owners and admins choose **Add an update**. Guests and agents cannot, and an archived project takes no new ones. A note has up to 2,000 characters and the formatting of a task comment. Members, admins and owners can read it; a guest only in projects linked to one of their rooms or that they lead. A guest sees the name of the writer only when they share a chat.

**Earlier updates** lists all of them, newest first. Those who can post can also edit and delete their own, and an edited one says "edited". An owner or an admin can delete any; the project then shows the update before it. Someone who stops being the lead can no longer post, edit or delete, and what they wrote stays. In an archived project nobody edits an update, and only an owner or an admin can delete one.

Nobody is notified of an update, except people mentioned in its note who can read it. Mentioning an agent there does not start it. Agents and personal AI apps can read the latest update when they look up the project; an answer in a chat leaves it out when a guest there cannot read it.

## Let Deft take a step when a task changes

Owners and admins make rules under **Settings → Task rules**. A rule starts when a task moves to a status, is created
or is assigned, in one project or in all of them. It can add a comment or a label, assign the task, notify someone or
send a message to a web address.

- A rule starts whoever makes the change: a person, a bulk edit, Defty, an agent, a personal AI app or a merged pull
  request. A new task that already has an assignee counts as created and as assigned. So does the next copy of a
  repeating task.
- Imported tasks, tasks from a template and the steps of a rule start no rules.
- A rule acts for the person who saved it last. Turning a rule on or off counts as saving it.

### Send to a web address

The address must be public and start with `https://`. Deft posts one JSON message for each task: an id, what happened and
when, and the task's key, title, status, priority, due date, assignee names, project and link. The form shows an
example. It never sends the description, comments, files or email addresses.

When you save the address, Deft shows a signing secret once. To check that a message comes from Deft, compute
HMAC-SHA256 with that secret over the `x-deft-webhook-timestamp` header, a dot and the body exactly as it arrived.
Compare the result with the `x-deft-webhook-signature` header:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function fromDeft(secret, headers, body) {
  const time = headers['x-deft-webhook-timestamp'];
  if (!(Math.abs(Date.now() / 1000 - Number(time)) < 300)) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(`${time}.${body}`).digest('hex')}`);
  const given = Buffer.from(headers['x-deft-webhook-signature'] ?? '');
  return expected.length === given.length && timingSafeEqual(expected, given);
}
```

- Answer with a 2xx status within 10 seconds. After no answer, a 429 or a 5xx, Deft tries again, five times in about an
  hour. Any other answer ends it, and redirects are not followed. A message can arrive twice: its `id` stays the same.
- **Last sends** lists the last 20 messages and how each went. Deft keeps the status number of an answer, not its text.
  **Send a test** sends made-up values once.
- After 20 messages in a row fail, sending pauses and Deft tells the person who last saved the rule. The rule's other
  actions still run.
- Deft sends only tasks that the person who last saved the rule may open. When that person is no longer an owner or
  admin, sending stops until another owner or admin turns it on.
- Members see that a rule sends to a web address, but not which one.

## Find messages and files

Open search with **Ctrl+K** (**⌘K** on a Mac). It finds files in drives by name, not by what is in them, and only files you can open. A file in the trash is not found.

To search only messages, choose **From**, **In**, **Before** or **After** under the search box, or type the filter:

| Type | To find messages |
|---|---|
| `from:me`, `from:asha`, `from:"Asha Rao"` | from one person |
| `in:general`, `in:"spring launch"` | in one space |
| `after:2026-12-01` | from that day on |
| `before:2026-12-31` | up to and including that day |

Days are in your time zone. Choose a suggestion while you type, or put a name with spaces in quotes. If a name fits several people or spaces, Deft asks which one. A filter works without other words: it lists the matching messages, newest first. To remove a filter, choose it again, or press Backspace at the start of the search box. Direct messages are searched too, but `in:` takes only spaces.

## Play video and audio in a drive

Open an MP4, MOV, WebM, MP3, M4A, WAV or OGG file in a drive and choose **Play**.
The button shows the size, because the whole file is loaded before it plays.
Nothing is loaded until you choose it, and **Stop** ends the loading. Everyone
who can download the file can play it.

What plays depends on your browser. If it can't play a file, download it. On a
phone, Deft suggests downloading files over 25 MB, but you can still play them.
To play an older version, download it from **Versions**.

## Connect an AI client

Start a workspace first. Sign in as the person whose permissions the client should use, open **Settings → Personal AI connections**, and choose your client. For a token connection, select the smallest set of permissions you need. Copy the generated endpoint (`https://<your-api-host>/api/mcp/v1`) and token into a client that supports streamable HTTP MCP and bearer headers.

For Claude or ChatGPT, check whether your account and workspace allow custom connectors and write actions. Follow the steps in Settings and review access when you sign in. If the app specifies no permissions, Deft starts read-only. If it requests only reads, reconnect with a client that can request write access. Select only the actions you need.

A personal connection acts as you within your permissions. Employee approval settings apply to employee actions. App approval policies still apply to personal connections. Bulk record creation proposals require approval in Deft before any records are created. Review them in **Notifications → Needs you**.

Ask your assistant for updates each time. With the relevant read permissions it can list your tasks, search knowledge and read Drive documents you can open. With write access, it can reply to messages, manage tasks and draft documents. Document edits may become suggestions for review. Drive uploads need the Full profile and workspace write access. Use Deft for chat corrections, meeting invitations and room membership, or to change who can open an existing document.

## Build a Module

For a tracker with native records and views, start with [Build your first Module](tutorials/first-module.md). Upload its `deft.module.json` with **Upload an app** in **Settings → Apps**. This path uses the Module CLI and does not require App Kit or the Apps feature flags.

## Build an internal App

An App package has a `deft.app.json` manifest and referenced Module files. Choose this flow when you need an App package and its installation lifecycle. See [Modules and Apps](modules-and-apps.md) if you are unsure which path fits.

This source/tarball path avoids assuming that `@deft/app-kit` is available from a public registry. Use a checkout matching the host release and Node.js 22.13+ with pnpm 11.10.0.

```bash
git clone --branch v0.3.0-preview.171.5 --depth 1 https://github.com/Maneek21/Deft.git deft-app-source
cd deft-app-source
pnpm install
mkdir -p "$HOME/deft-artifacts"
pnpm --dir packages/app-kit pack --pack-destination "$HOME/deft-artifacts"
mkdir -p "$HOME/deft-apps/hello-workspace"
cd "$HOME/deft-apps/hello-workspace"
pnpm init
pnpm add --save-dev "$HOME/deft-artifacts/deft-app-kit-0.1.0-alpha.43.tgz"
pnpm exec deft app init
pnpm exec deft app check
pnpm exec deft app build
pnpm exec deft app doctor --url http://localhost:3001
pnpm exec deft app install-local --url http://localhost:3001
```

These commands use the published preview.171.5 and its App Kit `0.1.0-alpha.43`. Use the guide from the same release as your host.

The host API must have `DEFT_APPS_ENABLED=true` and `DEFT_APP_DEVELOPER_PAIRING_ENABLED=true`; the web build needs `NEXT_PUBLIC_FEATURE_APPS=true`. In **Settings → Apps**, an owner or admin creates the one-time developer pairing code; enter it when `install-local` prompts. For Protocol v0, a successful install stages and activates a Deft-rendered internal App. Open **Apps** and confirm its native navigation and Module view.

Connected Apps and bounded daily actions are an experimental path in preview.171.5. They require separate review, grants, bindings, activation, and additional operator flags. Follow the [connected App author guide](connected-app-author-guide.md) and [App Run operator guide](app-run-operations.md). Current protocols do not provide arbitrary custom UI or public portals.
