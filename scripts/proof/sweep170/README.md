# The whole-app sweep (release 170)

Plain pictures of every main screen of one commit, and short films of the main journeys, for the release review.
No before/after pairs, no overlays: each picture is the screen as a person sees it. It reuses the look pictures
(`../look170`): the same made-up company, the same camera (`look170/shoot.mjs --side base`), the same route list
(`../routes170.json`) and the same films (`look170/journeys.mjs` for approval and theme).

A push to `evidence/170-sweep` that changes `scripts/proof/sweep170.json` starts `.github/workflows/sweep170.yml`:

| job | what it does |
| --- | --- |
| plan | `plan.mjs`: checks the request, splits the stills into jobs of about 480 (`expect.mjs`) |
| image | builds the commit's app image once, or reuses `look170-image-<commit>` |
| base sNN | seeds a company, shoots its pages in light and dark, on laptop and phone, as each person; `manifest.mjs` |
| film X | the same company with time running; one film on laptop and phone, light; `manifest.mjs` |
| manifest | `collect.mjs`: one `manifest.json`, `manifest.csv` and `summary.txt` for the whole sweep |

What is shot: every page of the groups in `expect.mjs` (`GROUPS`), each page once, in the first group that lists it.
A page everyone opens is shot as the owner, a member and a guest; an admin page, a signed-out page and a first-day
page only as the owner. `frame` also 900 wide. Films: approval, theme, thread, task, doc.

Every row of the manifest is one file, or one file that should have been there: `taken`, `skipped` (a state that
exists on one size or in one mode only), `redirect` (an old address, its landing checked), `stopped` (a film that did
not reach its end; the last frame is kept) or `not taken` with the reason.

Artifacts: `sweep170-<name>-<job>` (the files), `meta170-<name>-<job>` (that job's manifest) and
`sweep170-<name>-manifest`.
