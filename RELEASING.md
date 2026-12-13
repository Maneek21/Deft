# Releasing Deft

This document describes how to cut a new Deft release.

## Versioning during alpha (0.x)

Deft is pre-1.0. The project uses a loose interpretation of SemVer during
alpha:

- **Minor** (`0.X.0`) — may include breaking changes to schema, API
  contracts, env vars, or wire formats. Read the CHANGELOG entry before
  upgrading.
- **Patch** (`0.X.Y`) — non-breaking fixes only. Safe to bump in place.

Tag format: `vMAJOR.MINOR.PATCH[-channel]`. During alpha the channel is
`preview` (for example `v0.3.0-preview.6`). Older docs mentioned
`alpha` / `beta` / `rc`; keep using `preview` unless the project
explicitly changes channel. Once 1.0 ships, the channel suffix drops.

The Git tag includes the leading `v`. The GHCR image tag does not:

```text
git tag     v0.3.0-preview.6
GHCR image  ghcr.io/maneek21/deft:0.3.0-preview.6
```

## Cutting a release

### App host, Author Kit, and Email example

The host and `packages/app-kit` are independently versioned artifacts in this
repository. Prepare their matching candidate versions and compatibility metadata
together. Email lives in its independent
[repository](https://github.com/Maneek21/deft-email). Its release `v1.9.0-preview.32`
ships App `1.9.1-preview.12` and Runtime `0.4.0-preview.29`, both on Kit
`0.1.0-alpha.42`, and its compatibility manifest names Host `0.3.0-preview.138`
as the minimum. Preserve the sealed artifacts; no npm publication is required. The authoritative Email
release compatibility manifest binds the final Host digest, source commits,
App/Runtime/Kit downloads and checksums. See [App release boundaries](docs/app-release-boundaries.md).

`release/browser-profile.json` is separate from the core/Hermes release scope.
The `apps-developer-preview` profile is allowed only for prerelease versions;
it compiles Apps, resource sync and attachment-broker browser flags into the
image. The release workflow checks the actual digest's client bundle before
publication and includes `browser-feature-evidence.json`. A runtime environment
change cannot enable a feature excluded from that bundle. The `core` browser
profile preserves the ordinary defaults; neither profile grants server access.

Pack the Kit from the exact reviewed candidate source with
`pnpm --dir packages/app-kit pack --pack-destination /absolute/path/to/artifacts`.
Record the tarball hash and verify installation, public exports, and the CLI in
a clean consumer before preparing an Email package. A packed tarball is not
evidence of npm publication. Do not repack changed contracts under a released
version or update consumer lockfiles to a different artifact with the same
identity. No registry publishing workflow is introduced by this preparation.

### Author Kit release artifact

The Author Kit tarball is produced from the tagged Host commit by the
`Package the released Author Kit` job in `.github/workflows/release.yml`:

- `pnpm --dir packages/app-kit pack --pack-destination "$GITHUB_WORKSPACE/dist"`
  packs the reviewed `packages/app-kit` source into `deft-app-kit-<version>.tgz`.
- `node scripts/prepare-author-kit-release.mjs` validates that the working tree is
  clean, `RELEASE_COMMIT` equals `HEAD`, `RELEASE_VERSION` equals the root
  `package.json` version, the built `DEFT_APP_KIT_VERSION` matches
  `packages/app-kit/package.json`, and then writes
  `dist/author-kit-release.json` with the tarball sha256/sha512, source commit,
  source repository (`Maneek21/Deft`), and Host release.

The tarball and `author-kit-release.json` are published as release assets.
The Email app pins the exact released bytes: its
`scripts/verify-kit-release.mjs` downloads `author-kit-release.json` and the
`deft-app-kit-<version>.tgz` asset for the Host release named in its
`KIT42-CERTIFICATION.json`, checks that the metadata schema is
`deft.author_kit_release.v1`, and compares sha256/sha512 of the app, runtime,
and downloaded archives against the metadata. If any byte differs the
verification fails (`KIT42_RELEASE_ARCHIVE_CHANGED` /
`KIT42_RELEASE_INTEGRITY_CHANGED`).

The Kit and Host are independently versioned; `packages/app-kit` keeps its own
version (currently `0.1.0-alpha.43`). A Kit release is only produced from a
Host tag, so consumers must wait for that Host release before using a new Kit.

Keep operator account configuration, Runtime credentials, private fixtures,
database dumps, generated mail journals, and proof reports outside source and
release artifacts. Email builds pin the exact Kit artifact; operator setup
remains separate from authoring and preserves normal host review and consent.

### 1. Pre-flight

On `master`, confirm required check-runs are green on the latest commit
(Type Check, Test API, Build, Production Image + Browser Smoke,
Versioned Upgrade, CodeQL). Dependency Review runs on pull requests, not
on push to `master`.

```bash
git checkout master
git pull --ff-only origin master
```

If Production Image + Browser Smoke or Versioned Upgrade is red, stop.
Releases must come off a green `master`.

### 2. Open a release-prep PR

```bash
git switch -c codex/release-vX.Y.Z-channel
```

Edit `package.json` (root) to set the product version. Do not bulk-rewrite
workspace package versions: packages such as `@deft/app-kit` have their own
versioned contracts. Authoring instructions must use a package version from
the same release as the host.

Set `release/release-scope.json` in the same prep commit. Use `core` for a
standard Deft release with no Hermes compatibility claim. Use
`hermes-certified` only when the tag must carry the certified Hermes integration;
that scope requires the exact pinned-runtime, two-pass certificate and bundle.
The workflow rejects missing or unknown scope decisions and never falls back from
`hermes-certified` to `core` when certification evidence is absent.

Move the changes since the previous tag into a dated `CHANGELOG.md` entry in
the prep PR. Match the tag exactly without its leading `v`, for example
`## [0.3.0-preview.168] — 2026-12-11 (prerelease)`. Leave an empty
`## [Unreleased]` section above it. Review the entry body as the GitHub Release
notes, including any upgrade instructions. Omit changes that already shipped.

Keep public install commands pointed at the previous published image until
the release workflow succeeds and its assets are verified. Then update the
installation examples and comparison links in a small documentation PR.

Commit, push, open a PR titled `chore(release): vX.Y.Z-channel`, wait for
required CI (including Dependency Review), squash-merge.

### 3. Tag the release

After the prep PR lands on `master` and that merge commit's check-runs
are green:

```bash
git checkout master
git pull --ff-only origin master
git tag -a vX.Y.Z-channel -m "Deft vX.Y.Z-channel"
git push origin vX.Y.Z-channel
```

Use **annotated** tags (`-a`), never lightweight tags.

### 4. GitHub Actions publishes the image and Release

Pushing a `v*` tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml).
That workflow:

- reads and validates the release scope from the tagged commit
- for `hermes-certified`, provisions the exact manifest-pinned Hermes runtime and
  requires two consecutive clean-state employee gate passes from the release tag
- checks the tag against the checkout and root package version, then stops
  before image publication unless the tagged changelog has exactly one
  nonempty entry for that version
- builds and pushes the `linux/amd64` GHCR image
- publishes GitHub build provenance and keylessly signs the exact image digest
- verifies the Cosign workflow identity and provenance before continuing
- attaches the SPDX SBOM and corresponding source; `hermes-certified` releases
  also attach the certified Hermes integration archive and certificate
- writes the `deft.release.v2` `release-manifest.json` (`license: AGPL-3.0-only`) with the digest,
  signing identity, provenance type, and explicit release scope; certified
  manifests also record Hermes compatibility, tested runtime, and evidence digests
- creates the GitHub Release with the reviewed entry body as Markdown
  (`--notes-file`, prerelease when the version contains `-`). The temporary
  notes file stays outside the release assets.

**Do not run a second `gh release create`.** Verify that the published notes
match the reviewed entry in the tagged commit.

If packaging fails after the tag exists, **do not move the tag**. If the failed
run already completed image build, provenance attestation, and signing, fix the
workflow on `master`, dispatch it against the existing tag, and select
`reuse_existing_image`. Recovery then verifies and packages the original
tag-signed digest without rebuilding it. Do not select reuse when the original
image/signature steps did not complete. If the published image itself is
unusable, fix forward and cut the next preview tag.

Confirm every GitHub Release includes `LICENSE`, `NOTICE`,
`THIRD-PARTY-LICENSES.md`, `default.env.example`, the source archive, SBOM,
checksums, compose files, and `self-hosting.md`. For `hermes-certified`, also
confirm `hermes-employee-release-gate.json` and the versioned Hermes integration
archive are present. For `core`, confirm those Hermes artifacts and all `hermes_*`
manifest claims are absent. Confirm the image label
`org.opencontainers.image.licenses=AGPL-3.0-only` (the production
`Dockerfile` sets this; `release.yml` passes `VCS_REF` and `SOURCE_URL`).
For a certified release, verify the Hermes certificate reports the exact tag
commit and two clean-state passes, then compare its certificate and bundle digests
with `release-manifest.json` and `SHA256SUMS`.
Run the digest-first Cosign and `gh attestation verify` commands in
[`docs/self-hosting.md`](docs/self-hosting.md) against the published manifest.
If signing, signature verification, provenance publication, or provenance
verification fails, the workflow must stop before the GitHub Release is
created.

## Hotfix releases

For an urgent fix on a previously released minor version:

1. Branch off the released tag: `git switch -c hotfix/vX.Y.Z+1 vX.Y.Z-channel`
2. Cherry-pick or land the fix.
3. Bump the patch number, update `CHANGELOG.md`, tag `vX.Y.Z+1-channel`.
4. Push the tag and let `release.yml` package it.
5. Open a PR to merge the hotfix branch back into `master` so the fix
   isn't lost when the next minor goes out.

## License and source artifacts

Every current-line release is licensed under [GNU AGPL v3.0 only](LICENSE).
Historical tags through `v0.2.0-preview.4` retain BSL 1.1 as shipped.
Do not rewrite those tags. GitHub's source archive plus the repository's
build and installation scripts are the Corresponding Source offered with
the official image.

## Documentation gate

Complete [the documentation release checks](docs/documentation-maintenance.md#before-a-release) before publication. Keep the website and README on the same recommended installation path, and record install, restore, upgrade, MCP, and Module evidence for the release.
