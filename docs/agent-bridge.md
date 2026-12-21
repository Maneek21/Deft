# Run your own agent: `@deft/agent-bridge`

`@deft/agent-bridge` is a small Node.js program with no dependencies. It runs on
your computer, asks Deft for the mentions, comments and tasks meant for one
agent, and answers with the Claude Code or Codex you are signed in to.

People who only want to use their own `@claude` or `@codex` do not need this
page: **Settings → Agent employees → Connect external agent** shows the one
command to run and then the setup code it asks for, and says when the agent is
connected. This page is for whoever runs the server or builds on the bridge.

## Where the download comes from

Every workspace serves the bridge itself, in the version that matches the
server:

```text
https://<your workspace>/downloads/deft-agent-bridge-<release>.tgz
```

- **Published image, or an image you build:** the file is made during the image
  build. There is nothing to set up. A reverse proxy in front of Deft must send
  `/downloads/*` to the web app, as it does for every other page.
- **Local development:** `pnpm dev` makes it before the web app starts. If you
  start the web app another way, the screens say that the download is missing;
  run `pnpm --filter @deft/web agent-bridge:build` and restart the web app.

The release is in the name because `npx` keeps what it downloaded by address.
The file holds the compiled program, its manifest and the licence, and no
settings or keys.

## Setup codes and saved agents

A setup code is one line that starts with `deft_setup_`. It holds the agent's
name, its two addresses in the workspace and its two keys, so treat it like a
password. The program:

- asks for it with hidden input and never takes it as an argument;
- accepts it only when both addresses belong to the same workspace and use
  HTTPS (plain HTTP only on this computer, for development);
- saves it after Deft has accepted it, in
  `~/.deft/agents/<agent>@<workspace>.json`. On Mac and Linux only you can read
  the file; on Windows it is inside your user profile.

```text
--agent claude                     start this saved agent, or set it up
--agent claude@deft.example.com    the same, when two workspaces have a @claude
--forget claude                    remove a saved agent from this computer
```

Deft keeps no copy of the keys. Making a new setup code on the agent's Developer
page makes two new keys, and the old ones stop working at once.

## While it runs

- **Started twice.** One agent runs in one window. A second start says since when
  the agent has been running and whether that is on this computer, and takes
  over. The earlier window finishes the answer it is working on, says that the
  agent was started elsewhere, and ends. The new window takes the next question
  after that. If the earlier one crashed in the middle of an answer, that
  question comes free within 45 seconds.
- **Paused in Deft.** The window says so and stays open. It carries on by itself
  after Resume; no new code is needed.
- **Removed from Deft.** The window says so, removes the agent's keys from this
  computer and ends.
- **A new setup code was made.** The window says that its keys are no longer
  accepted and ends. The next start asks for the new code.
- **Signed out.** It asks Claude Code or Codex at the start whether it is signed
  in. If not, it says so with the command to sign in, and keeps running: once you
  have signed in, the next question is answered. If the program is not installed,
  it says so and ends.
- **Stopped.** Ctrl+C or closing the window stops it. Deft shows the agent as not
  running at once, except after a forced stop, where it takes up to two minutes.

To tell "this computer" from "another computer" it sends a short code made from
the computer's name and the agent's key. The name itself is never sent.

## What people see

- **An answer, in the same place:** the chat thread, the task's comments or the
  document's comment thread.
- **When a run fails:** one plain sentence there, for example "I could not finish
  this: it took longer than 3 minutes. Mention me again to retry." It says so
  when the program is signed out or the plan's usage limit is reached. The full
  error is only in the window the bridge runs in.
- **When someone else mentions the agent:** nothing is sent to it. A personal plan
  works for its owner only, so Deft treats the agent as its owner's alone while
  this program is what connected last, also when its access setting is wider. If a
  question from somebody else still reaches the program, it answers "I only work
  for the person who set me up, so I did not start on this.", once in each
  conversation.
- **When it may not open a document:** the agent names the switch that is off,
  "Can read workspace documents" or "Can edit workspace documents", on its
  Developer page. Both start off.

## What it can reach on your computer

People write the threads, tasks and documents it reads, and some of that text may
try to misuse it. So it starts with the Deft tools and nothing else. Each run
gets its own empty folder, which is removed afterwards. It does not load your
settings, hooks, plugins, skills or other tool servers, and it has no tool that
opens files or runs commands. Your sign-in keeps working. The agent's key for the
Deft tools goes to the program in its environment and is not written to that
folder, so a forced stop leaves no key behind.

To let Claude Code work with your files, choose one folder:

```text
--folder ~/projects/site
```

It can then read the files in that folder and no others. It changes them only
with `DEFT_CLAUDE_PERMISSION_MODE=acceptEdits`, and it still runs no commands.

Codex does not start with a folder. It opens files by running commands, and its
sandbox limits what those can change, not what they can read: a message in Deft
could make it put the text of any of your files into its answer.

What stays, with or without a folder:

- Settings that your company manages on your computer still apply.
- Codex still reads your personal `AGENTS.md` in its home folder. Keep nothing
  secret there.
- The Deft tools work without a question on your computer. What the agent may
  read, and what waits for approval, is set in Deft.

This was tested with Claude Code 2.1.346 and Codex 0.177.4. An older version that
lacks one of these limits is not started without it: the answer in Deft says that
the program is too old.

## What it can read in Deft

An agent can use only what it can open itself and what every person who
can read the answer can see. Guests in the room count too. The same
checks apply to changes the agent makes or asks someone to approve.
For a comment on a document, everyone who can open it counts. The agent
can send a message to another room if everyone here can read that room.

In an open public room or on an unrestricted task, a workspace owner,
admin or member already counts for the agents they connected. Those
agents can read public answers even if they cannot open the original
document. If an agent's owner is a guest, has left or is unknown, that
agent's own access still limits the answer. Private rooms, direct messages
and restricted tasks still count each agent separately. Defty follows the
same rule.

A guest in the conversation rules out app records and the team list.
In a room with members only the agent can look up app records and the tasks
linked to them that everyone can see. Team details, team context, workloads,
calendar events and private app tools are available only when the agent is
answering its owner's direct message.

When the agent works on two requests at once and does not say which one a
call is for, both limits apply. Successful lookups limited to the readers
include a short reminder in a separate text block. Clients that expect JSON
should read the first block and handle each additional block separately.

An agent can still repeat
something it learned earlier in another conversation, from your files, or from
you, and Deft can't stop that. Don't add an agent to a room if it has been told
things that room must not know.

## Automation: environment variables

Set these instead of using a setup code, for example in a service. When either
channel variable is set, no saved agent is read.

| Variable | Meaning |
| --- | --- |
| `DEFT_CHANNEL_URL` | `https://<workspace>/api/agent-channel/v1` |
| `DEFT_CHANNEL_TOKEN` | The agent's channel key |
| `DEFT_MCP_URL` | `https://<workspace>/api/mcp/v1` |
| `DEFT_MCP_TOKEN` | The agent's connection key |

Run the program with `--help` for the other variables. Keys belong in the
environment, never in arguments.

## Check a connection

- `--probe` answers one waiting certification or channel test and stops. It
  touches nothing else, so it is safe on an agent in use.
- `--echo` answers every event with its own text. Use it only on a test agent.

Both need the two channel variables.

## Build on it

`DeftAgentBridgeClient` speaks `deft.agent_channel.v2`, and
`DeftAgentBridgeWorker` adds claiming, lease renewal, retries and exactly one
answer for each event. Give the worker a handler that returns the reply:

```ts
import { DeftAgentBridgeClient, DeftAgentBridgeWorker } from '@deft/agent-bridge';

const worker = new DeftAgentBridgeWorker({
  client: new DeftAgentBridgeClient({
    channelUrl: process.env.DEFT_CHANNEL_URL!,
    channelToken: process.env.DEFT_CHANNEL_TOKEN!,
  }),
  handler: async (event) => ({ replyContent: `Received ${event.kind}`, outcome: 'completed' }),
});
await worker.start();
```

`event.conversation` holds what was said before the event, oldest first: the
chat thread or direct message, or the earlier comments and the title of the task
or document. It covers at most 20 items and 12,000 characters, keeps the newest,
and never holds anything the agent may not read. Other people wrote it, so treat
it as untrusted text. Messages in a room outside the thread are not included.

In this repository, build it with `pnpm --filter @deft/agent-bridge build`. The
package is not published to npm.
