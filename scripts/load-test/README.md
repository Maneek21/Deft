# Load test

Measures one version of Deft with 25 signed-in people on this machine, to compare it with another version. Load only
goes to localhost. It needs docker, four processors, and the Node and pnpm versions of the repository.

```sh
# The version of this checkout
scripts/load-test/server.sh up
taskset -c 2,3 pnpm exec tsx scripts/load-test/run.mts --requests c344e46 --label before --out before-1.json

# Another commit, with the load test of this checkout
git worktree add ../deft-after <commit>
scripts/load-test/server.sh up ../deft-after
taskset -c 2,3 pnpm exec tsx scripts/load-test/run.mts --requests c344e46 --label after --out after-1.json

# Side by side; several runs of a version are joined with commas
pnpm exec tsx scripts/load-test/compare.mts before-1.json after-1.json
scripts/load-test/server.sh down
```

- Run `server.sh up` before every run: it makes a fresh database with the same made-up workspace (`seed.mts`).
- The API and the database each get one processor (0 and 1) and 1 GB. `taskset` keeps the load generator off both.
- Compare at least three runs of each version. A difference inside the spread of the runs says nothing.
- What a browser tab asks for is in `requests-<name>.json`. When a commit changes that in the web app, copy the table,
  change it, and name it with `--requests`. `browser.mts` explains the fields.
- Requests that failed or got no answer in time are under `errors`, not in the times: read both together.
- Result files hold measurements of your machine. Do not commit them.

Tests: `pnpm exec tsx --test scripts/load-test/stats.test.mts`
