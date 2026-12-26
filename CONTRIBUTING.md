# Contributing to Deft

Deft welcomes focused bug fixes, tests, documentation, accessibility improvements, and product changes that fit the current self-hosted workspace scope.

## Before you start

- Search existing issues and pull requests.
- Open an issue before a large architectural or product change.
- Keep pull requests narrow enough to review and revert safely.
- Do not include secrets, customer data, generated reports, local databases, or unrelated formatting churn.
- Read [current limitations](docs/current-limitations.md) and the [roadmap](ROADMAP.md) before building around a deferred capability.

## Development setup

### Requirements

- Node.js 22.13.0 or newer
- pnpm 11.10.0 (pinned in `package.json`)
- PostgreSQL 16 with pgvector

```bash
git clone https://github.com/Maneek21/Deft.git
cd Deft
pnpm install
cp .env.example .env

createdb deft
# Set DATABASE_URL for this database and generate the four secrets in .env.
# See docs/self-hosting.md before continuing.
pnpm db:push-full
pnpm db:seed
pnpm dev
```

The web app runs at `http://localhost:3000`; the API runs at `http://localhost:3001`.

Use `pnpm db:seed` for the production-safe platform bundle. To load a demo instead, create a new, empty database, run `pnpm db:push-full` and then one of these seeds, before you start the app. Both refuse a database that already holds data, so drop and recreate it to load them again:

```bash
pnpm db:seed:demo
pnpm db:seed:pilot
```

Demo users use the password `tomato123`. Start with `diego@testers-tomatoes.com`.

## Repository structure

```text
deft/
|-- apps/
|   |-- web/               Next.js App Router application
|   `-- api/               Hono API, WebSocket, jobs, agents, and MCP
|-- packages/
|   |-- db/                Drizzle schema, migrations, and seeds
|   `-- shared/            Shared schemas, types, and constants
|-- scripts/               Bootstrap, smoke, pilot, and certification tools
|-- docs/                  User docs and engineering records
|-- docker-compose.yml
`-- pnpm-workspace.yaml
```

## Code standards

- TypeScript strict mode
- Zod validation at request and external-data boundaries
- Drizzle ORM for application data access
- `org_id` and permission checks on every workspace query
- Functional React components and existing local component patterns
- Tailwind CSS and shared tokens from `apps/web/src/app/globals.css`
- Kebab-case files and PascalCase React components
- Error responses shaped as `{ error: string, code: string }`
- Succinct comments only where the implementation is not self-explanatory

## Tests and gates

Choose tests based on the change. CI runs the required repository gates, but local focused tests should pass before a pull request is opened.

| Change | Minimum local validation |
|---|---|
| Documentation only | `git diff --check` and local-link review |
| Web UI | `pnpm --filter @deft/web lint`, `pnpm --filter @deft/web typecheck`, and browser verification at relevant desktop/mobile breakpoints |
| API or agent behavior | Focused API test files plus `pnpm --filter @deft/api typecheck` |
| Database schema | Fresh `pnpm db:push-full`, seed, focused API tests, and an explicit upgrade/rollback note |
| Self-host or Docker | `pnpm selfhost:doctor`, `pnpm selfhost:smoke`, and the affected Compose flow |
| MCP | Focused protocol tests and one real client-style workflow when behavior changes |

Before requesting review:

```bash
pnpm typecheck
pnpm --filter @deft/web lint
pnpm --filter @deft/api test
pnpm build
```

If a broad command cannot run in your environment, say so in the pull request and include the focused evidence you did collect.

In CI the API tests run as eight parallel shards that start alongside Type Check; the `Test API` check passes only when all eight pass. A failure in one shard can come from a test that relied on rows left by another file, so run the failing file on its own as well. CodeQL findings reviewed as false positives are pinned to the code on the flagged path in `.github/codeql-reviewed-false-positives.json`; see [CodeQL reviewed findings](docs/security/codeql-reviewed-findings.md) before changing that file.

### Two TypeScript compilers

The repository uses two compilers on purpose. `typescript` (6.x) is the compiler for everything that emits or loads the compiler API: `build` scripts (`apps/api`, `@deft/app-kit`), `next build`, ESLint, `tsx`, and `drizzle-kit`. The `typecheck` scripts run the much faster native TypeScript 7 compiler, installed as the root alias `ts7` and invoked by explicit path (`node ../../node_modules/ts7/bin/tsc ...`). Do not call bare `tsc` for a typecheck, and do not add `ts7` to a package's own dependencies: both packages expose a `tsc` bin, and the root `node_modules/.bin/tsc` resolves to 7.x, so every workspace package that runs `tsc` declares its own `typescript` ^6 to keep `tsc` on 6.x there. To check a package against both, run `pnpm --filter <pkg> typecheck` (TS 7) and `pnpm --filter <pkg> exec tsc --noEmit` (TS 6).

For quick feedback while you work, `pnpm typecheck:fast` checks the same packages with [`tsc-rs`](https://github.com/pingdotgg/ts-rust), a Rust port of the TypeScript 7 compiler, using the same config files. It is not a dependency of this repository: `pnpm dlx` fetches the version named in the scripts when you run it. It is an early release, so the `typecheck` scripts decide: they are the ones CI runs, and `pnpm typecheck` must pass before you request review.

## API and database changes

1. Validate requests and responses with Zod.
2. Resolve the authenticated user and org before querying workspace data.
3. Enforce space, role, and entity ownership explicitly.
4. Add or update focused tests for success, permission denial, cross-org denial, and malformed input.
5. Register new routes in the existing router structure.
6. Document migrations, fresh-install behavior, and upgrade behavior.

## Agent and MCP changes

- Treat model output as an untrusted proposal.
- Keep resolver and executor validation authoritative.
- Route risky writes through the established approval tiers.
- Preserve actor identity and produce an audit receipt.
- Add idempotency for externally retried writes.
- Test ambiguous references, revoked credentials, stale state, private resources, duplicate commands, and partial failure.

## Pull requests

- Use a short descriptive branch name.
- Use conventional commit prefixes such as `feat:`, `fix:`, `docs:`, `test:`, or `chore:`.
- Explain the user-visible behavior, implementation boundary, validation, and residual risk.
- Include before/after screenshots for UI work.
- Link an issue when one exists.
- Keep generated certification artifacts out of the repository unless maintainers explicitly request them.

By contributing, you agree that your contribution is licensed under the repository's [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`) terms.
