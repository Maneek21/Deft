# Feature evidence

Photos and videos of new features, made from small story files.
Every person, company and text is made up, and no real key or account is used.

## Start it on GitHub

1. Make a branch from the commit to show. Its name must contain `evidence`, for example `claude/tables-evidence`.
2. Add story files to `scripts/feature-evidence/stories/`, and nothing outside this folder and the workflow file.
3. Open a draft pull request. It is never merged. Each push to it runs again.
4. When the run ends, download the artifact `feature-evidence`, unpack it and open `index.html`. `summary.json` and
   `summary.md` hold the same results, and the run page shows the summary.

The run tests the commit the branch starts from: it goes back from the newest commit past every commit that only changes
files of this tool. To run it by hand (Actions, Feature evidence, Run workflow), the workflow file must also be on the
default branch.

## Write a story

One file, one feature: `stories/<name>.mjs`, with small letters, digits and dashes. It is found by itself.

```js
export const title = 'Reply in a thread';
export const hosted = false; // true for a hosted install with the fake hosting service beside it

// Optional. Prepares what the story needs. Only here db() works.
export async function setup({ api, company }) {
  await api('admin', 'POST', `/api/messages/${company.spaces.launch}`, { content: '<p>Who brings the lamps?</p>' });
}

export async function run({ open, photo, video, step, check, seen, company }) {
  const room = `/chat?space=${company.spaces.launch}`;

  await video('A reply shows for both people', ['member', 'admin'], async (priya, leo) => {
    // Before the first step: open the pages. The video starts with the first step.
    for (const page of [priya, leo]) { await page.goto(room); await seen(page, 'Who brings the lamps?'); }

    await step(priya, 'Priya, on the left, writes an answer');
    await priya.locator('.deft-composer-editor').last().click();
    await priya.keyboard.type('I do.', { delay: 60 });
    await priya.keyboard.press('Enter');
    await check('Leo sees it', () => seen(leo, 'I do.'));
    // ... more steps, until the video is at least 30 seconds long
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(room);
    await seen(page, 'Who brings the lamps?');
    await photo(page, 'The room');
  }
}
```

A feature that asks an outside service needs a stand-in: `export const standIns = { 'https://api.example.com': 'http://localhost:4014' };`
sends the API's requests for the first address to the second, where the story file itself listens (`web-search.mjs` does).

A feature that needs Deft at an https address of its own: `export const address = 'https://team.example';`. Everybody then opens
Deft there, and `export const beside = { 'https://app.team.example': 4015 };` puts what the story serves on that port next to it.
Only in Chromium; the names are made up and never leave the machine (`own-address.mjs`, `front.mjs`).

`example-tasks.mjs` and `example-hosted-invite.mjs` are complete ones.

### People

`owner`, `admin`, `member`, `member2`, `guest`, and `outsider`, a member of another workspace on the same install.
`company` has what the story starts with (`company.mjs`): `name`, `people` (with `name`, `email`, `password`, `id`),
`spaces` (`general`, `launch`, `design`; the guest is only in `launch`), `project`, and `tasks` by title.

### What a story gets

| Call | What it does |
| --- | --- |
| `open(person, { theme: 'dark', phone: true })` | A signed-in Playwright page. Without options: desktop, light. |
| `visitor({ theme, phone })` | A page of someone who is not signed in. |
| `api(person, method, path, body)` | Asks the API as this person and returns the JSON. A refusal throws an error with `status` and `code`. |
| `step(page, 'text')` | Starts a step. The number is added. In a video the caption shows 2 seconds before anything happens. |
| `check('what is true', fn)` | Fails when `fn` throws or returns `false`. The story goes on. Every step needs at least one. |
| `photo(page, 'name', { whole: true })` | A PNG once the page is still. `whole` makes the window as tall as the longest list in the page. |
| `video('name', people, fn)` | One journey as an mp4. `fn` gets one page per person. A person is a name, or `{ person: 'visitor', phone: true, theme, name: 'Ines, invited' }`. |
| `mail()` | Every email the fake hosting service was asked to send, oldest first. Hosted only. |
| `mailApp(page, mail, { subject, link, button })` | Shows a stand-in for a mail app with this email, or an empty one without `mail`. |
| `clock.due(table, id, column)` | Makes one row due now, with the background jobs that name it. |
| `clock.back(table, id, columns, { days, hours, minutes })` | Moves a row's times into the past. |
| `clock.run(job)` | Runs a waiting background job now, by its name in `job_queue`, and waits for its end. |
| `db(sql, values)` | Straight to the database. In `setup` only. |
| `look(sql, values)` | Reads from the database at any time, to compare it with a page. It cannot change anything. |
| `copied(page)`, `copy(page, text)` | What the person has just copied; puts a text on the clipboard. Works in every browser. |
| `fileName(download)` | The name a file is saved under. |
| `connection(page, bytes)` | Makes answers come this fast, in bytes a second, or as fast as they do without a number. |
| `typeDate(page, 'MMDDYYYY', delay)` | Types a date into the date field that has the focus. |
| `engine`, `skip(what, reason)` | The browser of this run; lists a check it cannot make for a reason outside Deft. Not in Chromium. |
| `seen`, `until`, `drag`, `expect`, `sleep`, `web`, `company` | Wait for a text; wait for a condition; drag with the mouse; Playwright's `expect`; pause; the address of the app; the company. |

To check that someone may not do something:

```js
await check('A guest cannot create a project', () => api('guest', 'POST', '/api/projects', { name: 'X', prefix: 'XX' })
  .then(() => false, (error) => error.status === 403));
```

### Rules the tool checks

- Each story has a photo on a light desktop (1440x960), a dark desktop and a phone (390x844), and a video.
- A video is 30 to 120 seconds long and under 10 MB. A step takes about 5 seconds, so plan six steps or more.
- A story ends within 6 minutes. Two or three videos fit.
- Console errors, page errors and failed requests are failures. If a story causes one on purpose, list a part of its text
  or a pattern: `export const expected = [/403/, 'Failed to load resource'];`. Keep each one as narrow as possible.
- A failed check keeps a picture. The other stories still run, and the last job fails.

### So that a video is easy to follow

- Load the first pages before the first step, and wait with `seen` for something on them. End on the result.
- One thing per step. Name who acts ("Priya saves the task") and, with two screens, on which side.
- Type with `pressSequentially(text, { delay: 60 })`; `fill` changes the text at once.
- Only the page that `video` hands over is recorded, not a new tab it opens.

## Run one story on your own machine

You need Linux or macOS, Node 22, pnpm, `ffmpeg`, `openssl`, and Postgres with pgvector on port 5432:

```sh
docker run -d --name evidence-db -p 127.0.0.1:5432:5432 -e POSTGRES_PASSWORD=postgres \
  mirror.gcr.io/pgvector/pgvector@sha256:ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b
pnpm exec playwright install chromium

bash scripts/feature-evidence/run.sh --out /tmp/pack example-tasks
node scripts/feature-evidence/pack.mjs --out /tmp/pack --stories example-tasks
```

Then open `/tmp/pack/index.html`. The first run builds the app, which takes a few minutes; later runs of the same commit
do not. Use `--commit <ref>` to test another commit. Changes that are not committed are not tested, except in this folder.
Without names all stories run. The app uses the ports 4010, 4011 and 4013, so only one run at a time is possible.

Other settings: `FEATURE_EVIDENCE_POSTGRES` (another local server, as `postgres://user:password@localhost:port`; the
databases `feature_evidence_test` and `feature_evidence_template_test` are replaced), `FEATURE_EVIDENCE_WORK` (where the
build goes), and `DEFT_CHROMIUM` (another Chromium).

## Another browser

`DEFT_EVIDENCE_BROWSER=chromium|firefox|webkit` chooses the browser, Chromium without it. `webkit` is the engine of Safari.
Install it first (`pnpm exec playwright install --with-deps webkit`).

- Every check runs in each browser, also those inside a video. A check that a browser cannot make for a reason outside Deft
  is skipped by name, with the reason, and is listed in the pack.
- Outside Chromium the videos come from Playwright's own recording, and `relay.mjs` stands at the API's address so that a
  connection can be slow.
- WebKit words a few harmless things as errors: a request cancelled because its page was left, a page load that became a
  download. `browser.mjs` lets each one pass only when what should have come after it did come.
- WebKit on Linux is not Safari itself. It allows copying without a press, has no screens to share, plays media with other
  parts, and draws select boxes its own way.
- Screens can only be shared, and calls only connect, on a machine with a network connection besides localhost.

## How it works

- `plan.mjs` finds the commit and puts the stories in groups of four at most. `build.sh` builds the commit once.
- `run-stories.mjs` gives each story a fresh install (`install.mjs`): an empty database, the API and the web app in
  production mode with only the settings named there, then the company (`company.mjs`). Stories cannot disturb each other.
- A hosted install also has `hosting-service.mjs`: https on this machine, a signed count of 25 seats, and the email routes
  of `apps/api/test/fixtures/invite-mail-service.ts` from the commit under test. Owners and admins set up two-step
  verification, as they must there. The web app is the same build for both kinds, with `NEXT_PUBLIC_DEFT_SELF_HOSTED=true`.
- `context.mjs` is what a story gets, `browser.mjs` opens and watches the pages, `film.mjs` makes the videos: it records
  every screen with clock times, puts them next to each other and adds the caption bar below the picture.
- Every run uses a timezone in which it is about ten in the morning (`zone.sh`), so the day does not change during it.
- `front.mjs` is the proxy in front of a Deft with an address of its own, with a certificate made for the run.
- `relay.mjs` passes everything on to the API for the browsers that cannot slow a connection down themselves.
- `pack.mjs` writes the pages of the pack.
