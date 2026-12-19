# Releasing

## Release identity

The tracked root `VERSION` file is the release version: `MAJOR.MINOR` or
`MAJOR.MINOR.PATCH` digits, for example `2.3.2`.
Docker releases use the three-part `MAJOR.MINOR.PATCH` form (`vX.Y.Z` tags).

1. Bump `VERSION` in the release's changelog commit, **before** tagging.
2. Tag that commit `v` + the contents of `VERSION` (for example `v2.3.2`).

Development commits keep the last release's value. Git tags and commit counts
never choose or increment the version.

The Docker release workflow runs `scripts/check-release-version.sh <tag>` before
building and refuses to publish a tag that does not equal `v` + `VERSION`. It
builds the images with `GLOBNOTES_REVISION` set to the tagged commit.

Every `v*` tag invokes CI both directly and as Docker's required `verify` job.
Docker calls `./.github/workflows/ci.yml` from the same commit, and CI and
publication check out the caller's exact `github.sha`, not a moving branch or
tag. Tag runs always execute checks, serial timing tests and all three native
shards; they cannot reuse branch PR proof. The called workflow's Docker build
check must also succeed before `publish` can start. Failed, cancelled or missing
required evidence prevents publication. Verification has read-only contents and
Actions permissions; registry credentials and write permissions stay in `publish`.

The local release-workflow fixtures parse these workflow files and exercise the
actual test aggregator and PR-proof script. They check the dependency contract;
they do not establish a successful live Actions run or image publication.

For a `v2.3.3` release, both Docker Hub (`alexindigo/globnotes`) and GHCR
(`ghcr.io/alexindigo/globnotes`) publish the exact `2.3.3` tag and update these
moving tags to the same image:

| # | Tag | Tracks |
|---|---|---|
| 1 | `2`, `v2` | Latest release in major version 2 |
| 2 | `2.3` | Latest release in minor version 2.3 |
| 3 | `latest` | Releases in the highest released major only |

Every release publishes its exact version, minor and major tags, including the
`v<major>` alias (`v2`, `v3`, and so on). The workflow fetches all repository tags
and runs `scripts/docker-latest-tag.sh <tag>` to decide whether to publish
`latest`: the released tag's major must equal the highest major among stable
`vX.Y.Z` tags, compared numerically. Other tags, including prereleases and old
two-part version tags, do not count. Automatic `latest` tagging is disabled.
Release publications are serialized so the `latest` decision and image push happen in order;
pending release runs queue (up to GitHub's limit of 100) instead of replacing each other.

Once `v3.0.0` exists, v3 releases update `latest`; a later v2.x maintenance
release still updates `2` and `v2` but cannot move `latest` back to v2. Use `v2`
(or `2`) to stay on the v2 line, or an exact version to pin one release.

## What the running app shows

The server reads `VERSION` once at startup; a missing or invalid file stops
startup with an error naming the file. It logs the version before the
"listening" line, returns it from `/_/api/config`, and the Settings window shows
it beside its title.

The commit is shown next to the version when the build supplies it through
`GLOBNOTES_REVISION` (7–40 lowercase hex characters):

| Build | Shown as |
|---|---|
| With a revision (release images) | `v2.3.2 (85dbf7a)` |
| Without one (source runs, local images) | `v2.3.2-dev` |

Local images can supply one with
`docker build --build-arg GLOBNOTES_REVISION=$(git rev-parse HEAD) .`.
