# Speed evidence

Photos, videos and numbers of two commits, side by side. The workflow is `.github/workflows/speed-evidence.yml`.
It is for changes after which the product should look and behave the same and only answer sooner.

## Start it

1. Put the two full commit ids (40 characters) in `run.json`, commit, and push to `claude/speed-evidence`.
2. Open a draft pull request from `claude/speed-evidence`. It is never merged. Each later push to it runs again.
3. When the run ends, download the artifact `speed-evidence` and open `index.html`. The run page shows a summary.

To run it by hand (Actions, Speed evidence, Run workflow), GitHub needs the workflow file on the default branch too.
The form then takes the two commit ids.

## What a run does

Three jobs run at the same time: `photos`, `numbers` and `videos`. Each builds the commit before, starts it as in
production on an empty database, fills in the same made-up company (`seed.mjs`) and captures its part. Then it does
the same for the commit after. A last job compares both (`compare.mjs`).

- `run-photos.mjs`: pages, menus, panels and dialogs, on a desktop in light and dark and on a phone.
- `run-numbers.mjs`: per page the requests, bytes and time until the content shows, for a first visit and for a second one. Then `busy-workspace.mjs` adds more projects, tasks and messages and times work that takes long there.
- `run-videos.mjs`: eleven stories. Where two people take part, their screens are next to each other.

Every step also checks for console errors, failed requests and the expected texts. A failed check is listed and the
other steps still run. The last job fails when a check failed, a photo differs by any pixel, or a noted value differs.
Photos and values marked `onPurpose` show what a change is meant to alter; they are listed in a part of their own.

Before a photo, clock times, ages ("3 minutes ago") and random ids are replaced by fixed text. All jobs use a timezone in
which it is about ten in the morning, so the day does not change during a run.

## Try it on your own machine

With Postgres (the pgvector image in `ci.yml`) on port 5432, `psql`, `ffmpeg` and `pnpm exec playwright install chromium`:

```sh
export TZ=$(bash scripts/speed-evidence/zone.sh)
for side in before after; do
  for part in photos numbers videos; do
    bash scripts/speed-evidence/run-side.sh $side <commit> $part /tmp/pack
  done
done
node scripts/speed-evidence/compare.mjs --out /tmp/pack --before <commit> --after <commit>
```

With the same commit on both sides, every photo pair must be identical.
