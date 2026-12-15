# Proof run

A walk through the product as a made-up five-person company, recorded as
screenshots and videos for a feature-by-feature report. It runs only on GitHub
Actions (`.github/workflows/proof-run.yml`), never on a laptop. It runs on the
evidence branch's own draft pull request, which never merges. Run options
(image tag, scenes, seats, `real_ai`, spend cap) are committed in `run.json`.

## The company

Quillmoss makes Beacon, an API uptime monitor, and is shipping Beacon 2.0. The
company, its people, customers and numbers are all made up (`people.mjs`,
`content.mjs`). The avatars are drawn from SVG in `people.mjs` and dedicated to
the public domain (CC0 1.0). There are no photos and no real people.

| Person | Role | Works with |
|---|---|---|
| Nadia Okafor | owner | an AI desktop client over personal MCP |
| Kai Moreno | admin | a coding agent (Forge) |
| Mei Lin Zhang | member | a chat assistant over MCP (Scout) |
| Jonah Becker | member | Defty in chat, mostly on a phone |
| Aria Costa | guest | none |

AI-client turns come from a scripted MCP client (`lib/mcp.mjs`), labelled
"scripted client" in the report. Defty uses a real model only when the run is
started by hand with `real_ai`.

## What a run does

1. Starts the published release image with hosted settings behind a local
   HTTPS proxy, with a stand-in seat statement server (`lib/seat.mjs`).
2. `seed.mjs` builds the company through the public API, as the people
   themselves. Owners and admins sign in with an authenticator code
   (`lib/totp.mjs`). The seeded history is then moved back six weeks.
3. `run.mjs` runs the scenes (`scenes/*.mjs`) in Chromium at desktop, tablet
   and phone sizes. Each step names the features it proves.
4. The evidence pack is uploaded as an artifact:
   - `results.json`: checks, per-feature status, launch-critical failures
   - `manifest.json`: every image and video, with a `marketing_safe` flag
   - `shots/`, `videos/` (mp4), `avatars/`, `mcp-transcript.jsonl`
   - `seed-report.json`, `image-digest.txt`

Sessions, keys and tokens stay in a private folder on the runner and are
never uploaded. Before upload, `lib/secret-check.mjs` (the secret check) scans every file in the
pack for this run's secrets and authenticator seeds, and fails the job (no
upload) if any appears. Generated secrets are also masked in the job log.

## Status words

| Status | Meaning |
|---|---|
| proven | the step passed and has a screenshot or video |
| broken | the step failed (a failure screenshot is kept) |
| issue | it works, with a problem worth noting |
| off | switched off in the settings under test, by design |
| untestable | cannot run here (for example, needs an outside account) |

## Look pictures (`look170/`)

`.github/workflows/look170.yml` takes the same stills of two commits and compares
them. A push that changes `look170.json` runs the jobs in it, each on its own
runner. Pages are named in `routes170.json`, one row per page file of the app.

1. Each commit's image is built once and kept as an artifact for 14 days.
2. The company is seeded on the "before" app, moved to fixed clock times, and the
   database and uploads are copied, one copy per side. The "after" copy is upgraded.
3. `shoot.mjs` visits every page in the same order with a fixed browser clock and
   no background jobs, and keeps a still only when two in a row are the same.
4. `compare.mjs` writes `diff.json`, `controls.json`, `console.json`, `index.html`.

A row in `routes170.json` can also open a state: `do` (click, hover, focus, fill,
press, see), `fail` and `late` (one answer fails or comes late), `storage`, and
`answers` (a made-up reply, for a state the company is not in; its note says so).
`change` keeps the real reply and changes a few of its values. `with` names other people who have the
same page open, `print` takes the page as it prints, and `call` starts a real call between two windows
(`call.mjs`): `incoming`, `join`, `open`, `notices`. The documents and the outside app that asks for access
are made by `papers.mjs`.
`group` names a set of rows: `retest` holds the 170 retest states (seeded by `retest.mjs`), `long` holds long and full content (`long.mjs`), and
`apps-installed` the pages of a small made-up App with one screen
(`app-package.mjs`, installed by `app.mjs` inside the throwaway stack). Also `calls`, `frame`, `all-docs`
and `all-sign-in`. A job chooses `as` (owner, admin, member, guest), `devices`
and `accents`, and can be another `kind`:

- `sweep`: `sweep.mjs` walks the `layouts` group at 360, 390, 768, 1280 and 1440,
  light and dark, as owner, member and guest, and lists sideways scroll, text under
  11px, small or covered touch targets, serious accessibility findings, console
  errors, and controls the "before" commit has and this one has not. The job is red
  when it finds something. `content: "hard"` adds long names, other scripts and big counts.
- `video`: `journeys.mjs` films the journey `approval`, `theme`, `motion`, `motion-reduced`, `dm-switch` or `dm-switch-429` (the same switches with the approvals reads' 429s simulated in the browser, captioned on screen)
  (quick switches between conversations, then the approval cards, with no "Could not load approvals.") on "after".
