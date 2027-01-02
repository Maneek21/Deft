# Apps and App packages

For Deft v0.3.0-preview.184.

An **app** is what you install, build, and turn on or off in Deft. It adds record types, fields, links and views (boards, tables, timelines, forms and record pages) to your workspace. You describe it in one **app file**, `deft.module.json`. "Module" is the name of that file format in the code and on the command line; everything you see in Deft calls it an app.

An **App package** (`deft.app.json`, built with App Kit) is a different format. It wraps app files and can ask for connected actions that need a reviewed runtime. At this release App packages are for Deft's own Email, a self-hosted developer preview; hosted Deft doesn't include Email at launch. Build your own app as an app file.

## Choose what you need

| You want to… | Use | Where |
|---|---|---|
| Track vendors, candidates, content or other records your team shares | An app: start from a starter app, or upload an app file | **Settings → Apps**: **Start from a template**, or **Upload an app** |
| Change an app you installed | The app's file | **Edit** on its card in **Settings → Apps**, or **Upload new version** |
| Add Email to a self-hosted install (a developer preview; hosted Deft doesn't include Email at launch) | Deft's Email App package | Its own release and install guide |

Follow [Build your first app](tutorials/first-module.md) for the whole path, from a starter app to editing in the browser and uploading your own file. The [app file reference](module-reference.md) covers field types, search, views, quick filters and limits.

## What an app can and can't do

An app holds data and views. It can't run code of its own, add custom screens or buttons, send email, run on a schedule, or connect to outside services.

An update keeps every record. Deft refuses an update that would break a record that already exists, and names the first records that stand in the way. For a field that links records it names the field only. **Check** in the editor tells you the same before you save. The app's id and slug can't change.

An installed app can be turned off, which hides it and keeps its records, or [deleted](#delete-an-app). The id and slug of an app that is turned off stay taken. Names that belong to apps that ship with Deft, such as `contacts` or any id starting `com.deft.` or `io.deft.`, can't be used, and an App package can't carry an app that ships with Deft.

## Delete an app

Owners and admins can delete an app with **Delete app** on its card in **Settings → Apps**. They type its name to confirm. An app that this version of Deft can't read can be deleted there too. An app can't be deleted if it belongs to an App package, or if it has a public form or answers from one. You can turn off the whole package, or the app with the form, instead.

- The app is gone for everybody at once, with its records, its links to tasks and other apps, its reminders and the waiting requests to change any of these. The linked tasks stay. A waiting request for a new task that names a record of the app can still be approved; while the app is gone, the task is made without the link.
- For 30 days an owner or admin can bring it back with **Bring back** under **Recently deleted** on the same page. Until it is erased, its id and slug stay taken.
- After 30 days a daily clean-up erases the app with its records. Agent plans that used it, also finished ones, lose the record values in their steps, from any app. Unfinished ones end, and the texts they had drafted go too. Words from a record can stay in the title or description of a plan that a person or agent wrote directly. Nobody can bring the app back after that. Only a whole backup of the server from before the clean-up still holds it. Restore that into a separate copy of Deft: in your live workspace it would take everything else back to that day too. See [Backups](self-hosting.md#backups).
- Links that people remove in the meantime don't come back with it. An app that was turned off comes back turned off.
- After it is back, Defty and agent employees have no access until an owner or admin gives it again.
- Words quoted in messages and documents stay, together with the sources under an agent's answer, and so do the app's name in old requests of agents and a record's title in a task's history. For the 30 days, a finished request for a task that is linked to a record also shows the record's title to everybody who can read that request, such as the person who asked for it. A receipt from before preview.176 still has that title in the database after the clean-up; Deft doesn't show it.

For a copy of the records, open each list of the app before you delete it, clear its search and filters, then open **Tools & saved views** and choose **Export this list**. Archived records are not in it: bring back the ones you want to keep first. Each list is exported by itself, up to 10,000 rows; use filters to export a longer one in parts. These files hold the records, not the app itself. An app that is turned off has to be turned on for this.

## App packages at this release

App packages are for Deft's own Email, a self-hosted developer preview (hosted Deft doesn't include Email at launch), and we don't recommend building your own yet:

- A basic App package you build yourself (App Protocol 0, records and views only) can be staged and turned on, but **it can't be upgraded yet**: Deft refuses another version of it, and it can't be uninstalled. Changing it means starting a new App with a new id. Connected packages have a separate, reviewed upgrade flow for operators.
- App packages are off by default on a self-hosted install, and developer pairing is off on hosted workspaces. Apps made from an app file need neither setting. Hosted Deft has no Email: new hosted workspaces get no Email helper.
- Asking for a permission is a request for review, not a grant. A connected package is staged first; an owner or admin reviews it, binds an eligible provider, and activates it.

For the self-hosted Email developer preview, use the [Email reference implementation](https://github.com/Maneek21/deft-email) and the versions in the `compatibility.json` attached to its 1.9.0 preview releases. Check the required Deft version before installation. The separate Email program, 0.3.0, is installed on its own and has no such file: follow [its own guide](https://github.com/Maneek21/deft-email/blob/mail-v0.3.0/mail/README.md), and make a backup before you update it, as its [release notes](https://github.com/Maneek21/deft-email/releases/tag/mail-v0.3.0) say. The Apps browser profile alone does not establish compatibility with a particular Email release. The [App author guide](connected-app-author-guide.md) and [App Run operations guide](app-run-operations.md) cover packages and their runtime for operators.

## Know who can access the records

Workspace owners, admins and members can see and change every record in an app. Guests can't see apps at all. There are no private records, record types or fields.

Only owners and admins install, update, turn off and delete apps.

A new app gives Defty and agent employees no access until an owner or admin chooses **Read** or **Read and write** under **Defty and agents** on its card, or answers yes to "Let Defty read these records?" when installing it. Defty's changes in chat wait for approval; an agent employee's changes follow its trust level; and a request to archive a record always needs a person's review.

An agent employee also needs a right of its own to change records: **Can change records in apps** (`write:modules`). It is off at first. Switch it on where you connect the agent, or later on its **Developer** page. It only counts in apps that are set to **Read and write** for agents.

Personal MCP clients act as the connected person and need the `read:modules` and `write:modules` scopes. The **Defty and agents** setting doesn't control them.

"AI client" elsewhere in the docs means an external tool such as Claude or Codex connected through MCP. It is separate from an app installed in Deft.
