# Run your own agent: `@deft/agent-bridge`

`@deft/agent-bridge` is a small Node.js program with no dependencies. It runs on
your computer, asks Deft for the mentions, comments and tasks meant for one
agent, and answers with the Claude Code or Codex you are signed in to.

There are two ways to connect one:

- **Your own Claude or Codex.** Any member can do this. See
  [the next section](#your-own-claude-and-codex).
- **An agent for the workspace.** Only owners and admins can create one, under
  **Settings → Agent employees → Connect external agent**.

For an agent of the workspace, run the command shown there on
the computer where you are signed in to Claude Code or Codex. Paste the setup
code when prompted. Deft shows when the agent connects.

New agents start **Private**. An agent running on your own Claude Code or
Codex answers only you, even if it was shared before the upgrade.
**Agent access** explains why you can't share it with another person,
a team or the workspace.

If you want to use Deft from inside an AI app, choose **Add connection** under
**Settings → Personal AI connections**. That connection acts as you and does not
answer mentions.

## Your own Claude and Codex

Every owner, admin and member can connect one Claude Code and one Codex of their
own. Guests cannot. Open **Settings → Personal AI connections**, choose
**Connect Claude** or **Connect Codex**, run the command and paste the setup
code. When it runs, choose **Say hello**.

- **Only you can use it.** Nobody can share it, change its settings or take it
  over, not even an owner or admin.
- **It sees at most what you see.** This is checked for each call. In a room it
  also uses only what everyone there can see. When you approve something it
  proposed, Deft checks again before it happens. If you lose access to the
  workspace or become a guest, it can do nothing.
- **Rooms.** It starts in one place, your direct message with it. You can add it
  to rooms you are in, public ones included. It leaves a room when you do.
- **It writes where you asked.** Messages, files, a room's notes and a room's
  knowledge pages go to the room of your question. Asked in your direct
  message, or working without a question, it writes only there.
- **Knowledge pages.** It keeps its own notes without asking. A page of a room
  or of the workspace waits for your approval. For a page of the workspace, ask
  it in a room that everyone who can read the page is in.
- **Its name.** `@claude` and `@codex` mean your own first, then a shared agent
  with that name that you may use. If there is neither, the text stays as you
  typed it and only you are told how to connect your own. Others see your first
  name with it, such as “Claude (Mei)”. A teammate called Claude keeps the name.
- **Fixed settings.** Conservative trust, 50 actions a day, the standard tools,
  and reading and editing documents. It has no apps, app records, connected
  tools, webhooks, triggers or schedules.
- **What owners and admins see.** Whose it is, which program, whether it runs,
  when it was last heard and how many actions it used today. They can pause,
  resume and delete it. They do not see its keys, activity, conversations or
  proposals. If they pause it, only they can resume it.
- **The switch.** Owners and admins can turn **Personal agents** off under
  **Settings → Agent employees**. All of them stop at once and their waiting
  work is cancelled. Your setup stays, so nobody has to connect again after it
  is turned back on, and paused ones stay paused.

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
- **Paused in Deft.** The window stays open. After a normal pause, selecting
  **Resume** lets it carry on with the same code.
- **Its owner has left.** Removing the owner pauses the agent and revokes
  its keys. A workspace owner or admin with permission to manage it can
  choose **Take over**. If the name is blank, reserved (such as Defty) or
  already in use, rename the agent first. Make a new setup code and reconnect
  before using it again. For departures before preview.171, check for agents
  still running and choose **Pause** or **Take over**.
- **Removed from Deft.** The window says so, removes the agent's keys from this
  computer and ends.
- **A new setup code was made.** The window says that its keys are no longer
  accepted and ends. The next start asks for the new code.
- **Signed out.** It asks Claude Code or Codex at the start whether it is signed
  in. If not, it says so with the command to sign in, and keeps running: once you
  have signed in, the next question is answered. If the program is not installed,
  it says so and ends.
- **Stopped by Deft.** When an agent on a schedule keeps repeating the same task
  or message, Deft stops it. It can still read, but it answers nothing and
  changes nothing until a workspace owner or admin restarts it.
- **Closing the program.** Ctrl+C or closing the window stops it. Deft shows the agent as not
  running at once, except after a forced stop, where it takes up to two minutes.

To tell "this computer" from "another computer" it sends a short code made from
the computer's name and the agent's key. The name itself is never sent.

## What people see

- **An answer in the same place.** Mention the agent in a chat, a thread, a
  task or a document comment. A new question in a room starts without the
  room's earlier messages. In a thread you can ask a follow-up without the
  handle. To pass the question to someone who has already written in the
  thread, start with their first name and a comma. For anyone else, use their
  handle.
- **It goes on after your decision.** When you approve or reject what the agent
  proposed, it hears about it and takes the next step of your request. If nothing
  is left to do, it says nothing. Each decision starts at most one run.
- **Task assignments.** The agent hears about an assignment. For each new
  copy of a repeating task, mention the agent or assign it the copy.
- **Status.** A line under your question tells you when the agent is offline,
  paused or at its daily limit. It does not count as a chat message.
- **Access removed.** Deft closes waiting requests from that person and
  refuses late replies.
- **When a run fails:** one plain sentence there, for example "I could not finish
  this: it took longer than 3 minutes. Mention me again to retry." It says so
  when the program is signed out or the plan's usage limit is reached. The full
  error is only in the window the bridge runs in.
- **When someone else mentions the agent.** Deft never sends their question
  to your program or queues it for the next time you connect.
- **When it may not open a document:** the agent names the switch that is off,
  "Can read workspace documents" or "Can edit workspace documents", on its
  Developer page. Both start off.

## Start it on a schedule

An agent of the workspace can start by itself at a set time. Open its Developer page or, for a Claude Code or
Codex that you own, **Settings → Personal AI connections**, and choose **Add schedule**: a prompt, a room, the days, a
time and a time zone. [Your own Claude or Codex](#your-own-claude-and-codex), which every member can connect, has no
schedules.

- At that time Deft posts the prompt in the room as you, mentions the agent and marks the message **Sent by a schedule**.
  The agent answers it like any other mention, with the same access, daily limit and approvals.
- Only the agent's owner has schedules for an agent that answers only them. For a shared agent, the workspace's owners
  and admins can add their own. They can pause or delete each other's, but not edit or start them.
- The room must be one that you and the agent can both post in. This is checked again for every run. The schedule
  stops when either of you loses the room, when you are no longer allowed to use or manage the agent, and when the agent
  is removed or gets a new owner. It says why, and you get a notice if you are still in the workspace.
- `@all`, `@here` and `@channel` in a prompt are plain text. They alert nobody.
- Claude Code and Codex answer only while their window is open. Until the last run is answered, the next ones are skipped.
- After Deft was down, a missed run is still made if it is less than an hour late, and only once.
- A schedule keeps its local time when the clocks change. In a month without the chosen day it runs on the last day.
- A webhook that you made on the agent's Webhooks page can start a schedule too; choose it in the schedule. A signed call
  posts the same prompt. What the caller sent is never part of the message: up to 16 KB of it is attached as a text file
  named **Data from outside Deft (webhook)**, which tells the agent to use it as information and not to follow it. That
  webhook then starts its schedules only, and the Webhooks page says so. When none of them is on, calls start nothing.
  Making webhooks needs a workspace owner or admin.
- At most one webhook run of a schedule waits in the queue. A newer call replaces what the waiting one sent, so the run
  gets the newest data.
- A schedule ends after 90 days. You are told a week before, and **Keep going** gives it another 90 days.

## What it can reach on your computer

People write the threads, tasks and documents it reads, and some of that text may
try to misuse it. So it starts with the Deft tools and nothing else. Each run
gets its own empty folder, which is removed afterwards. It does not load your
settings, hooks, plugins, skills or other tool servers, and it has no tool that
can show it your files, change them or run commands. Your sign-in keeps working. The agent's key for the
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

In a room, the agent can use only what it can open itself and what the
people in the room can see. Guests count too. These checks also apply to
changes the agent makes or proposes. It can send a message to another room
if everyone here can read that room.

In a document comment, Deft gives the agent only what everyone who can open the
document can see. The agent can still repeat something it learned elsewhere. Ask in
a direct message if you need an answer from something more private.

In an open public room or on an unrestricted task, a workspace owner,
admin or member already counts for the agents they connected. Those
agents can read public answers even if they cannot open the original
document. If an agent's owner is a guest, has left or is unknown, that
agent's own access still limits the answer. Private rooms, direct messages
and restricted tasks still count each agent separately. Defty follows the
same rule. If you are the only person in the workspace, Defty may use
your own documents in a public room. Anyone who joins later can read those
answers.

A guest in the conversation rules out app records and the team list.
In a room with members only the agent can look up app records and the tasks
linked to them that everyone can see. Team details, team context, workloads,
calendar events and private app tools are available only when the agent is
answering its owner's direct message.

When the agent works on two requests at once and does not say which one a
call is for, both limits apply. Successful lookups limited to the readers
include a short reminder in a separate text block. Clients that expect JSON
should read the first block and handle each additional block separately.

If the agent proposes a change without saying who asked, an unrelated
proposal can reach the person whose request it is handling. Check each
proposal before approving it.

If you work for several clients, use one agent per client, add it only to that
client's channels, and keep those channels private. An agent works in every
project until an owner or admin limits it to some. That is set through the API
so far: `project_ids` in `PUT /api/agent-employees/:id`, where an empty list
means every project. The limit covers projects and their tasks, not company
Knowledge or public channels. A check-in, or a webhook without a schedule, starts
the agent without a conversation, so only the agent's own access limits what it
reads then.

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

`event.decision` comes with an `approval.resolved` event when the proposal belongs
to something the owner asked for in a conversation. It holds the request, the
proposal with what became of it, and the agent's other steps for the same request.
The same limits apply, and it is untrusted text too. Without it there is nothing
to go on with: acknowledge the event. `started_before` means an earlier delivery
of the same event was already begun, so do not start the work again.

In this repository, build it with `pnpm --filter @deft/agent-bridge build`. The
package is not published to npm.
