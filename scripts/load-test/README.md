# Load test

Measures one version of Deft with up to 25 signed-in people on this machine, to compare it with another version. Load only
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
- The API and the database each get one processor (0 and 1) and 1 GB; `server.sh` names the settings that change it.
  `taskset` keeps the load generator off both.
- Compare at least three runs of each version. A difference inside the spread of the runs says nothing.
- What a browser tab asks for is in `requests-<name>.json`. When a commit changes that in the web app, copy the table,
  change it, and name it with `--requests`. `browser.mts` explains the fields. There is one for c344e46 and d01488b.
- `--people 6` signs in the first six people only.
- Requests that failed or got no answer in time are under `errors`, not in the times: read both together.
- Result files hold measurements of your machine. Do not commit them.

## A long run

`--mixed 60` runs one hour of ordinary work in place of the six phases: most people read, some write, change rooms, or
move a card. The load follows `--people`; the rates are in `mixed.mts`. The result has an entry per minute.

```sh
UPLOADS_MB=2000 API_MEMORY=2g DB_SETTINGS="-c work_mem=8MB" scripts/load-test/server.sh up
taskset -c 2,3 node --import tsx scripts/load-test/run.mts --requests c344e46 --people 25 --mixed 60 --label long --out long.json \
  --at 10 'docker run --rm --network deft-load-test --cpuset-cpus 2,3 -e PGPASSWORD=postgres $(docker inspect -f "{{.Config.Image}}" deft-load-test-db) pg_dump -h deft-load-test-db -U postgres -Fc -f /tmp/dump deft_load_test' \
  --at 20 'docker exec deft-load-test-api tar -czf /tmp/uploads.tar.gz -C /app/apps/api uploads' \
  --at 30 'docker update --memory 512m --memory-swap 512m deft-load-test-api'
pnpm exec tsx scripts/load-test/compare.mts long.json [other-long.json]
```

- `--at MINUTE 'COMMAND'` runs a shell command on this machine at that minute, while the load goes on. The result says
  when it started and ended, and its exit code. A command still running at the end of the run is left running.
- Names for commands: containers `deft-load-test-api` and `deft-load-test-db`, network `deft-load-test`, volume
  `deft-load-test-uploads` (with `UPLOADS_MB`), uploads folder `/app/apps/api/uploads` in the API container, database
  `deft_load_test` with user and password `postgres`. In the API container only `/tmp` and the uploads can be written.
- `docker update --cpus 2` needs `--cpuset-cpus` with two processors as well.
- Minutes count from 0, as in `--at`. A request belongs to the minute it started in. `unanswered` got no answer in 30
  seconds or lost its connection, `failed` got an error; neither is in the times.
- A figure that could not be read is null. Processor seconds of the API then count in the next minute that could be.
  They are of the API process: a command inside its container shares the limit, but is not counted.
- `databaseConnections` are those of the API's own pools; `peakWaiting` are queries waiting for one. `jobs` are those that
  could start and have not.
- Ctrl-C, or two minutes without any answer, ends the run: the result keeps what was measured and has `complete: false`.
  The file is also written every minute. After Ctrl-C the last requests take up to 40 seconds: wait for "Wrote". Start
  the run with `node` as above for that, because `pnpm exec` returns at once.

Tests: `pnpm exec tsx --test scripts/load-test/*.test.mts`
