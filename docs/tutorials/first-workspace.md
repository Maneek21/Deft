# Your first workspace

For Deft v0.3.0-preview.171.4.

## Start with a fresh workspace

Complete [Quick start](https://deft.ing/docs/quick-start/) and sign in as the owner. You can follow this tutorial without an AI provider. Use the sample names below so the next tutorial has something to work with.

## 1. Create a space

Use **Create space** beside Spaces in the sidebar. Name it **launch-room** and choose public visibility so invited workspace members can find it.

Post this message:

> We need a short launch checklist. It should cover the announcement, the demo, and the support handoff.

**Check:** the message appears in `launch-room` under your name. Public means visible within your workspace; it does not publish the conversation on the web.

### Pin what people look for

Pin a message from its **…** menu or its pin button, and it stays in the bar above the chat. Links in it can be opened from the bar: up to three stand there, and **+2 more** opens the list of pinned messages with all of them. A press on the rest of a row goes to the message. When a pinned message is edited, deleted or unpinned, the bar changes for everyone who has the channel open.

## 2. Create a project

Use **Create project** beside Projects. Name it **Launch pilot** and enter **LNCH** in **Prefix**. Use two to six characters. Deft removes spaces and capitalizes the prefix.

**Check:** the project appears in the sidebar and its name appears above the task view. If the previous project is still shown, select **Launch pilot** in the sidebar and refresh before adding a task.

## 3. Add a task

Open the project and choose **New task**. Enter:

| Field | Value |
|---|---|
| Title | Draft the launch checklist |
| Assignee | The signed-in owner account |
| Priority | P2 |
| Due date | Tomorrow's date in the date picker |
| Description | Cover the announcement, demo, and support handoff. |

Choose **Create task**, then open the task. Check the project, assignee, and description. Confirm the saved due date matches the date you selected. Its task key starts with `LNCH-`; use the actual key when referring to it later.

Move the task to **In Progress** in Board. Switch to Table and confirm it has the same status. Both views show the same task.

In Table, **Export CSV** downloads every task that matches the current filters and sort, not only the page on the screen. Subtasks follow their parent, also when only the parent matches. The file holds the tasks you can see, with these columns: Key, Title, Description, Status, Priority, Assignee, Other assignees, Start date, Due date, Estimate, Labels, Project, Parent key, Created, Updated and Completed. **My Tasks** has the same button for the tasks you are assigned to. One export holds up to 10,000 tasks; above that, add a filter.

### Write down hours

Open a task and choose **Log time**. Type how long you worked as `1:30`, `1h 30m`, `1.5` or `90m`, choose the day and add a note if you like. You log time only for yourself, for today or an earlier day, and at most 24 hours in a day. Only you can change or delete your entries.

**Hours**, beside the task views, adds them up for a week, a month or two dates, by project and task. You see your own hours. The lead of a project also sees the hours on that project, and owners and admins see everyone's. Guests and agents see none. **Download CSV** has one row for each entry in the period you chose.

Hours move with a task to another project. A deleted task keeps its hours as **Deleted task**. If you may not open a task, its hours still count, but its name and other people's notes stay hidden.

### Ask somebody to sign off

Anyone who can open a task can choose **Ask for sign-off** on it. Pick one person who can open the task (guests too, never an agent), then either the title and description or one file attached to the task, and add a note if you like. One request can be open at a time, and whoever asked can take it back.

The person you asked finds it in **Notifications** and on the task. Only they can answer: **Sign off**, or **Ask for changes** with a comment. You get the answer in **Notifications**. Both notices show only while their reader can open the task. The status of the task does not change.

A sign-off counts for exactly what was asked about. When the title or description changes, when a file with the same name is added, or when the file is removed or can no longer be opened, the task says **Changed since** and offers **Ask again**. A file with another name counts as another file, and one that Deft refuses to open is no newer version. The question then leaves **Notifications** of the person you asked until you ask again, and an answer that arrives after such a change is refused. If the person can no longer open the task, it says so and you can ask somebody else.

Cards on the board and rows in the table show a small mark: waiting, signed off, changes wanted or changed since. **Show history** on the task lists every request and answer with names and times. An agent that can read the task sees where the sign-off stands, but not the note or the comment, and it can neither ask nor answer.

### See who has overdue tasks

Owners and admins have a **Team** card on Home. It shows how many tasks each person has **Overdue**, due **This week** and **Active**, with the most overdue first. Choose a number to open the list of exactly those tasks.

- It counts tasks you can see. A task with two people counts for both. Subtasks and tasks in archived projects are left out, as on **My Tasks**.
- **Overdue** is before today, and **This week** is today and the next 7 days, both in the workspace's time zone. Done and cancelled tasks never count.
- **Active** is To Do, In Progress and In Review. **Overdue** and **This week** also count the backlog.
- You, agents and people who were removed are not on the card.

### Bring tasks from another tool

Choose **Import CSV** in a project or on **My Tasks** to add up to 1,000 tasks from one CSV file of up to 5 MB. Anyone who can add tasks to the project can import, and anyone who can create projects can choose **New project** as the place for them. Exports from Asana, Trello, Jira, Linear, ClickUp and monday.com are recognized.

1. **Choose a file.** It can be saved as UTF-8 or Windows-1252, with commas, semicolons or tabs.
2. **Match the columns.** Deft guesses what each column, status, priority and person means, and you can change every guess. Choose a status for each value Deft does not know. A person who is not an active member becomes nobody, and agents cannot be chosen. If the day and month of a date could be swapped, say once which comes first.
3. **Check.** See the first 20 tasks, and the line of every row with a problem, such as a name that is nobody here. A task takes up to 20 labels and 20 other assignees. Tasks whose title is already in the project are skipped unless you clear **Skip**. Nothing is added before you choose **Import**.

Tasks get new numbers. Subtasks go one level deep. Missing labels are created. Each assignee gets one notification for the whole import, and no automation or agent starts because of it.

For 24 hours, **Undo import** deletes the tasks again. The person who imported them, owners and admins can use it, also later from **Recent imports** in the same dialog. Tasks that somebody changed, commented on, watches or linked since are kept, and so are labels and a project that the import created.

### Bring in your documents

Open a drive you can edit and choose **Import**. It takes one Word (.docx), Markdown (.md) or HTML (.html) file, or a zip of them, up to 50 MB and 200 documents:

- **Google Docs:** in Google Drive, choose the files or a folder, then **Download**. Google makes a zip of Word files.
- **Confluence:** export the space as HTML. For one page, export to Word, then open the file in Word and save it as .docx.
- **Notion:** export as Markdown & CSV, or as HTML.

Each file becomes a document named after it, with its pictures. Pages exported from Notion and Confluence keep their own titles. Folders stay folders; a folder beside a document of the same name becomes its sub-pages.

When the import is done, Deft lists every file it skipped and why: spreadsheets, presentations, PDFs, pictures no document uses, and files that are damaged, protected by a password or too big. It also lists what it left out of the documents it made, such as comments and drawings. **Copy list** copies both. Pictures linked from outside a Word file are never loaded.

An import is saved whole or not at all: if it is interrupted, nothing is added and you can try again. If you import the same zip into the same drive again, Deft tells you first and makes a second copy only if you choose **Import a second copy**. A zip that you download anew counts as a new one.

## 4. Invite a teammate

Open **Settings → People** and choose **Invite teammate**. Enter their email and role, and choose **Generate** to create an invitation link. Share the link directly: a self-hosted Deft sends no email. A hosted workspace also emails the link to them.

On a hosted workspace, ask everyone to confirm their email address in **Settings → Profile**. Deft emails a link that lasts 24 hours. With a confirmed address a person can:

- use **Forgot password** on the sign-in page to get a reset link that lasts 60 minutes. Everyone else still asks an owner or admin for a recovery link. Two-step verification is still asked for afterwards.
- get one email when direct messages or mentions have waited for more than 4 hours and they have not been in Deft. They get no more until they have been back, and never more than one in 24 hours. Do Not Disturb and quiet hours delay it. **Email me about messages I missed** in **Settings → Profile → Availability & notifications** turns it off, and so does the link in the email.

Everyone can see where they are signed in under **Settings → Profile → Security → Where you're signed in**: each sign-in with its date and time, **This browser** on the current one, and the workspace's name when it is another one. **Sign out** ends one of them and **Sign out everywhere else** ends all but the current one, at once. Signing out everywhere else also stops browser notifications in the other browsers. Signing out one does not, because Deft does not know which notifications belong to it: remove that browser under **Availability & notifications**, in the workspace it was signed in to. AI connections, API keys and agents stay connected; end those on their own pages.

Ask the teammate to open `launch-room` and reply to your message. Invitation links expire after seven days and work once. See [First login](https://deft.ing/docs/first-login/) for recovery and administrator setup.

## You are ready for real work

You have a conversation, a project, and an assigned task. Keep them for [your first approved agent action](first-agent-action.md).

If a teammate cannot find the space, check its visibility and their membership. If a task seems missing, check the selected project and clear filters before creating it again.
