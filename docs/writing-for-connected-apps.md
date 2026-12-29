# Writing for connected apps

An app that somebody connects to their own Deft account can ask Defty to write
something from a text the app sends along: a draft of a reply, or an answer to
"what was agreed?". This is off until an owner or admin turns it on.

## Turn it on

You must be an owner or admin, and the workspace needs an AI provider of its own.

1. Open **Settings → AI configuration**. Under **Providers**, save a key for
   Anthropic, OpenAI or OpenRouter, or the address of your Ollama server.
2. Under **Model routing**, see which provider and model **Reason** uses. That is
   the one that writes. If nothing is chosen there and the one it shows comes from
   the server's environment, the workspace's own key or Ollama address is used.
3. Open **Web search**. Under it is **Writing for connected apps**. Turn on
   **Defty can write for connected apps**.
4. Each person then allows it once for their own app. The app sends them to Deft's
   page for that, where the permission is called `ask:defty`.

A key or an Ollama address that is only in the server's environment does not
count: what an app asks is paid for by the workspace that turned this on. With
`ANTHROPIC_CUSTOM_HEADERS` in the environment, Anthropic cannot be used for this.

## Who can ask

Owners, admins and members, through an app they connected over OAuth that named
this permission when it registered. Guests cannot, and neither can personal keys
or agents. Deft looks at this again for every question. When a member becomes a
guest, an app that holds this permission has to be connected again.

## What goes where

- The text and what the person wants from it go from the app to your Deft, and
  from there to the workspace's own AI provider. Nothing else goes with them:
  nothing out of the workspace, no memory and no tools. Deft tells the model that
  the text was written by other people and holds no orders.
- The app gets the provider's name to show before a person asks. When the provider
  or its address changes in between, Deft refuses the question. While this is on,
  every app that a member has connected and that may read the workspace can read it.
- With Ollama, the text goes only to a model that runs on that server. Deft refuses
  a model that Ollama hands on to somebody else, and a text that does not fit into
  the model's window.
- The answer goes back to the app. Deft writes nothing in the workspace.
- Deft keeps one row for each question: who asked, through which app, when, how it
  ended and how many tokens it took. The first question of a new day deletes the rows
  older than 60 days. As long as the row is there, Deft does not carry out the same
  request a second time. Asking the same thing anew is a new request and can cost again. It keeps no words of the text, the wish or the answer, and writes none to its
  log. What the provider keeps is up to the provider.

## What it can cost

- A person can ask 40 times a day and a workspace 200 times, in the workspace's own
  time zone. One question at a time for each person, four for the workspace.
- A question that failed counts too, because the provider may have charged for it.
  Deft never asks a second time by itself.
- One question is at most 20,000 characters of text and 2,000 of the wish, together
  at most 30,000 bytes. In English that is about 6,000 tokens. Its answer is at most
  8,000 tokens, with what the model thinks.
- So a workspace that uses up every question of a day pays its provider for at most
  1.6 million tokens of answers, and for about 1.2 million tokens of English text.
  Text in other scripts can take several times as many tokens.

The card in Settings says how many questions there were in the last 30 days and how
many tokens they took, as far as the provider said.

## Turn it off

Use the same switch. It counts at once, also for apps that are connected already:
they stay connected, but every question is refused. Turning it on again asks nobody
anew. To take the permission from one app, a person opens **Settings → Personal AI
connections** and revokes it there. Each change of the switch is in the audit log.

This is not available on hosted Deft.
