# Testing
Writing tests: see [the short guide](writing-tests.md).

Every test and browser check runs inside the project's devcontainer,
started by `.devcontainer/run.sh`. Nothing runs Deno, Chromium or the test
suites directly on the host. Pre-commit provides fast feedback: whole-tree
static checks and related tests, including explicitly mapped ownership consumers.
GitHub CI is the full gate, including the
browser suite, client build and cold-load (`scripts/gates.sh --all --browser`),
plus the serial timing tests.

## The devcontainer

Layered configuration and account startup acceptance use the existing server and
native test owners:

```sh
GLOBNOTES_CONTAINER_ENGINE=podman .devcontainer/run.sh -- deno test --unstable-worker-options --allow-read --allow-write --allow-env --allow-run --allow-net tests/config_acceptance_test.ts tests/identity_instance_startup_test.ts
GLOBNOTES_CONTAINER_ENGINE=podman .devcontainer/run.sh --browser -- bash -c 'set -euo pipefail; deno task build:client; GLOBNOTES_E2E_CASES=layered-config-native,identity-session-native GLOBNOTES_E2E_ARTIFACTS=/artifacts/native bash client/tests/e2e/run.sh'
```

Inspect `native/suite.json`, child `.exit.json` records and the layered case's
`consumers/result.json`. It records the actual local-domain HTTP origin and
`isSecureContext: false`, native save/reload/restart, per-field pins, an editable
sibling, explicit empty overrides and the plugin settings consumer. Logs or
printed success words alone do not establish browser acceptance.

Multi-vault acceptance covers isolation and restart recovery on the server and
creation, adoption, and vault-scoped browser navigation over ordinary HTTP:

```sh
GLOBNOTES_CONTAINER_ENGINE=podman .devcontainer/run.sh -- deno test --allow-all --unstable-worker-options tests/vault_acceptance_test.ts tests/vault_races_test.ts
GLOBNOTES_CONTAINER_ENGINE=podman GLOBNOTES_CHROMIUM_NO_SANDBOX=0 .devcontainer/run.sh --browser -- bash -c 'set -euo pipefail; deno task build:client; GLOBNOTES_E2E_CASES=vault-creation-native,multi-vault-native,vault-picker-native GLOBNOTES_E2E_ARTIFACTS=/artifacts/native bash client/tests/e2e/run.sh'
```

Inspect the suite and child exit records, then the case directories under
`artifacts/native/`. `vault-creation-native/result.json` records the automatic
handoff to `/work/` and the desktop light, desktop dark, and narrow phone
geometry measurements. Its PNGs are working captures for visual review.
`multi-vault-native/result.json` records path-prefix routing, hidden-vault
refusals, per-vault persistence, Back/Forward, and held-response outcomes.
`vault-picker-native/result.json` records the account and guest picker,
last-vault redirects, Home and navbar switchers, note saves, and Settings
vault scope handoff. Geometry and working PNGs cover desktop light, desktop
dark, and phone layouts over ordinary HTTP.

| # | Part | What it is |
|---|---|---|
| 1 | Dev image | `.devcontainer/Dockerfile`: Deno 2.9.6 (the root `Dockerfile`'s version) and git, user `dev` (uid/gid 1000). Tagged `localhost/globnotes-dev:<first 16 hex of the Dockerfile's SHA-256>` and built only when that tag is missing |
| 2 | Browser image | `.devcontainer/chromium/Dockerfile`: headless Chromium, user `chromium`, CDP on `127.0.0.1:9335`. Started only with `--browser`, in the dev container's network namespace |
| 3 | Resource caps | Dev container: 8 GB memory = memory+swap, 2048 PIDs (threads count; a test server with all plugins uses about 250), 4 CPUs (`DEV_CAPS` in `run.sh`, equal to `runArgs` in `devcontainer.json`; `tests/devcontainer_caps_test.ts` keeps them equal). Chromium: 2 GB, 512 PIDs, 2 CPUs, 1 GB shared memory |
| 4 | Network | Own network `globnotes-test`; no published ports. The dev container's hostname is `globnotes.test` |
| 5 | Mounts | `/workspace` = the source directory, `/run-tmp` (`TMPDIR`), `/run-logs`, `/artifacts` = the run directory's `tmp`, `logs`, `artifacts`; `/deno-dir` = the dependency cache (row 6) |
| 6 | Engine | Rootless Podman when installed, else Docker; `GLOBNOTES_CONTAINER_ENGINE=podman\|docker` chooses. Podman maps the host user to `dev` (`--userns=keep-id`) and uses the cache volume `globnotes-deno-cache`; Docker runs as the host user with the cache in `~/.cache/globnotes-run/deno-dir` (see CI) |

`devcontainer.json` uses the same image and caps for an editor session.

## Running commands: `.devcontainer/run.sh`

```sh
.devcontainer/run.sh [--browser] [--source DIR] [--run-dir DIR] -- COMMAND [ARG...]
```

`COMMAND` runs in `/workspace`. `--source` defaults to the checkout; pass a
fresh export to check an exact tree. `--run-dir` (default: a new directory
under `~/.cache/globnotes-run/`) receives the container's scratch space, logs
and artifacts, and the launcher's own logs (image builds, container inspects).
Host `/tmp` is refused as a workspace. Examples:

```sh
.devcontainer/run.sh -- deno task test
.devcontainer/run.sh -- bash scripts/gates.sh --all
.devcontainer/run.sh --browser -- bash scripts/gates.sh --all --browser
```

Checkout-derived test copies use the named source sets in
`tests/helpers/repository_sources.ts`, not a walk of the working tree. `run.sh`
supplies `/run-logs/files.z` from the Git index; for a Git-less export, provide
that export's NUL-delimited tracked paths in the run directory's `logs/files.z`,
as the commit hook already does. The copy uses current file bytes, so local
edits and deliberate control mutations survive. Build output and installed
dependencies are not source inputs; fixtures still own them separately.

The launcher creates its disk-backed scratch and logs before querying the engine.
For rootless Podman, `prepare-engine` first runs `podman info --format json` to
initialize first-use engine/storage state, retaining `logs/engine-info.json` and
reporting failures as that preparation step. This new step has a 1200-second
bound, shared with mapped-layer preparation, because cold storage initialization
is preparation work rather than a short property check. No existing limit is
raised. The subsequent `check-rootless` query retains its 20-second bound and
separates a reported `false`, timeout and engine error, printing the command and
preserving nonzero exit status and stderr (`rootless.txt`, `rootless.stderr.log`).
Unexpected successful output is reported verbatim rather than called non-rootless.
Docker does not run these Podman-specific steps.

Mapped-image preparation includes `prepare-dev-image` and,
with `--browser`, `prepare-chromium-image`. Each creates a never-started,
network-isolated container from the runtime image with the same UID/GID mapping
and user, then inspects and removes it. This materializes cold ID-mapped image
layers before launch, with the same 1200-second bound as image builds.
The mapped layers remain cached with the image; warm runs use the same path.
Docker needs no mapping preparation. Both detached process starts retain their
30-second bounds, resource caps and single-shot behavior.

Preparation logs (`prepare-<kind>.log`), never-started container inspections
(`prepared-<kind>.json`), removal logs and `preparation-timings.jsonl` are retained
in `logs/`. Preparation, inspection and removal failures name their own step,
preserve the failing status and stop before any workload launch; exit cleanup
also attempts removal of an unfinished preparation container.

## The gates: `scripts/gates.sh`

CI runs `--checks` and `--timing` once, alongside a three-entry native matrix:
`--native --shard 1/3`, `--native --shard 2/3` and `--native --shard 3/3`. Each native job builds its own
assets and runs only its partition at concurrency 2. The existing 1800-second
gate bound and 90-minute job limits are unchanged. The final `test` job requires
all three native jobs and the checks job to succeed, or verifies their explicit
skip when the existing exact-SHA PR-proof lookup reuses a successful run.
The proof lookup runs once before those jobs; failure falls back to testing.

`legacy-native-suite.mjs` owns the complete case/argument selection, explicit
helper inventory and partition. `CASE_DURATION_MS` uses successful child
`durationMs` records from CI run `43620052763`, rounded up. Cases not reached
before that run failed use the previous local measurement x1.5; prefix leaves
use observed CI fixture spans plus estimated startup/closure. These estimates
are allocation inputs, not claims that an unobserved CI case passed. Longest weighted cases
are assigned first to the lighter shard, ties by original order then shard 1.
Exclusive cases count twice because they occupy both CI slots. Each partition
groups exclusive cases first, then runs parallel cases longest-first. This
retains exclusive admission without repeatedly draining a half-empty pool or
leaving a large final child. Unsharded runs retain inventory order.
Tests require exact-once coverage of every variant, including shared controls.
Exit records now also retain measured `durationMs` for future rebalancing.

The standalone prefix/auth selection retains `plugin-prefix-auth` as its first
fixture and adds seven explicit `--variant` leaves. Each keeps the unchanged
120-second leaf deadline and owns fresh fixture/browser/artifact resources.
Filtering `plugin-prefix-auth` or changing its fixture selects all eight leaves.
Direct CLI runs without `--variant` still run the complete eight-fixture matrix,
including the generic production aggregate's acceptance evidence.

The review-repair driver follows the same leaf admission: five independent
fixtures retain all seven repair groups, including the three coupled browser
ownership groups in their one fixture. Direct CLI runs still execute the full
matrix. Both drivers share matrix argument/selection admission, and every leaf
keeps the unchanged 120-second bound. Review leaf duration inputs are estimates
from the observed partial one-CPU matrix run, not successful CI measurements.

Settings UI (16 fixtures), Access (15 fixtures) and permissions (three coupled
leaves, eight outcome groups) use the canonical fixture inventory in
`native-fixture-cases.mjs`. Filtering a base driver selects all its leaves;
direct CLI execution without `--variant` still runs its complete matrix.
Permissions keeps normal-parent flows together and retains dirty-note plus
guard-interruption as one FIFO proof. The isolated-import leaf verifies its
actual import consumers even though it has no numbered outcome marker.

`read-retry-native` stops the real server while a request of the open note is on
its way, starts it again and expects the note in the same page, without a reload.
The browser keeps one address through a plain TCP pipe, so a stopped server is a
lost connection, not a reply made up by a proxy.

`list-retry-native` loses single replies of a healthy server and expects the lists
of notes to say so and to come back in the same page; one scenario stops the
server while Home and the sidebar are loading. Its `texts` leaf checks that
each text is complete at desktop and phone width in both themes, and saves full
working captures. It uses the server and page of `unsaved-outage-native`.

`plugin-sources-native` covers plugins from a source in Settings: browsing,
installing, turning on, updating, two Admins, lost replies, a server restart,
automatic updates, the daily check and the layout. Its sources are real git
repositories on a local server that records every request, so the case can prove
that a step sent none. The `auto-update`, `last-check`, `layout` and
`browse-layout` leaves save full working captures of each state.

`unsaved-outage-native` covers what stays open while the server gives no answer:
it stops a real server, loses single replies of a healthy one, or answers one
with a proxy's 503. Each scenario has its own server and browser, so one failure
hides no other; `result.json` lists them all.

`first-page-native` loads a document whose first checks are lost, or whose server
stops once the page was sent, and logs out with the server down: the message, then
the right page in the same document. Its `code` leaf takes the code of a page
away. It uses the server and page of
`unsaved-outage-native`; its `texts` leaf saves full working captures.

The generic production aggregate executes the same Settings, prefix and
Access leaves. Its 300000ms child and 900000ms overall bounds are unchanged.
Each leaf retains distinct logs and diagnostics before the aggregate combines
their complete outcome projection at the original reader path. Fixture paths
and create-new ownership evidence are unchanged. The native registry and its
directory inventory check define the exact-once union of the three shards.
New Settings/Access weights use observed one-CPU fixture intervals plus startup
overhead; permissions and generic startup overhead remain labeled estimates.

Backup's full production selection also uses independent retention values
1..10 and its nine other fixtures. Each restart/interruption/retarget sequence
remains coupled, while order/preimage and all healthy/broken controls remain
unchanged. Direct backup CLI execution still runs the complete original matrix;
the native suite schedules its shared registry leaves under the unchanged 900s
backup bound instead of accumulating them behind one deadline.

The exhaustive native selection includes the result, native-consumer,
entrypoint and unit-consumer controls, so CI does not invoke those again as
separate gates. `--checks` runs the remaining non-native gates. Local `--all`
and `--all --browser` retain their existing behavior; running the native runner
without `--shard` still selects everything (default local concurrency 3).

```sh
.devcontainer/run.sh --browser -- env GLOBNOTES_E2E_CONCURRENCY=2 bash scripts/gates.sh --native --shard 1/3
.devcontainer/run.sh --browser -- env GLOBNOTES_E2E_CONCURRENCY=2 bash scripts/gates.sh --native --shard 2/3
.devcontainer/run.sh --browser -- env GLOBNOTES_E2E_CONCURRENCY=2 bash scripts/gates.sh --native --shard 3/3
```

One gate list serves the hook and full runs. Each gate logs to
`/run-logs/<gate>.log` and appends its exit status and seconds to
`/run-logs/timings.jsonl`; the first failing gate stops the run.
`/run-logs/summary.txt` gets one line per run.

| # | Mode | Runs |
|---|---|---|
| 1 | `--all` | Every non-browser gate below, the server suite in parallel |
| 2 | `--all --browser` | Also the browser gates (needs `run.sh --browser`) |
| 3 | `--timing` | The timing-budget tests in `tests/timing/`, serially |
| 4 | `--plan STAGED FILES` | The commit check's selection (`scripts/select-checks.ts`), written to `/run-logs/selection.json` |
| 5 | `--select SELECTION` | The gates and tests a selection names |

`--serial` runs the server tests without `--parallel`.

| # | Gate | Command (in `/workspace`) |
|---|---|---|
| 1 | install | `deno install` in full runs; `deno install --frozen` in pre-commit, using the persistent dependency cache |
| 2 | lint | `deno lint server/ tests/` |
| 3 | check | `deno check server/main.ts tests/**/*.ts` (all test files, with `globstar`); Deno's incremental type-check cache lives in the persistent `DENO_DIR` |
| 4 | format | `deno fmt --check server/ tests/` |
| 5 | worker | `deno check` of `server/plugins/worker_entry.ts` |
| 6 | handlers | `deno check` of every `server/api/endpoints/**/*.ts`, which main loads only at run time; pre-commit batches the same endpoints into one cached check, full runs check each endpoint separately |
| 7 | shell | `bash -n` / `sh -n` of every `*.sh` file and `.githooks/*` |
| 8 | e2e-modules | `deno bundle` (esbuild) of every `client/tests/e2e/*.mjs` and `*.js` into a scratch directory: links each module graph without running it, so a duplicate binding, a missing module or a missing named export fails even in a script the native suite doesn't select |
| 9 | contracts | `tests/test_isolation_contract_test.ts`, `tests/devcontainer_caps_test.ts`, discovered `tests/**/*_guard_test.ts` and the existing `tests/ownership_coverage_test.ts` |
| 10 | server | `deno test --parallel` (`DENO_JOBS=4`) of the server tests, not `tests/timing/` |
| 11 | timing | `deno test` of `tests/timing/`, serially |
| 12 | client | Vitest with `VITEST_MAX_WORKERS=4`: the whole suite, or `vitest related` of changed files |
| 13 | build | `deno task build:client` |
| 14 | cold-load | `scripts/cold-load.mjs`: the built server answers health, index, assets and a note |
| 15 | unit-controls | `unit-consumer-controls.mjs`: broken keymap, Tab and hydration producers in fresh source copies are rejected by their actual client tests |
| 16 | native | The native browser suite, `client/tests/e2e/run.sh`; `GLOBNOTES_E2E_CASES=<case,…>` restricts it to named cases |
| 17 | native-results | `native-result-controls.mjs`: real nonzero children with misleading success output, missing startup, timeout with zero exit, a completed child |
| 18 | native-controls | `native-consumer-controls.mjs`: wrong clipboard/token/image/link/identity/tag/palette/visibility/geometry consumers fail, equivalent CSS passes; follows `GLOBNOTES_E2E_CASES` for case-owned controls |
| 19 | entrypoint-results | `runner-entrypoint-controls.mjs`: the shell entrypoint with a misleading nonzero child and a completed zero-exit child |

Gates 16-19 need the Chromium sidecar; a full `--browser` run checks
the CDP endpoint first. The native suite records each child's actual exit and
timeout state; printed PASS/OK words cannot grant success.

The native suite defaults to three children locally. CI's shared 4-vCPU runner
uses two, passed inside the container workload command as
`env GLOBNOTES_E2E_CONCURRENCY=2`. A job-level host variable alone does not cross
the launcher's explicit environment boundary. Loaded peer-group measurements
reduced worst initial viewer readiness from 12.42 s at three to 9.07 s at two,
increasing headroom below the unchanged 15 s bound from 1.21x to 1.65x. This reserves
capacity rather than extending waits; runner variation still requires CI evidence.
`GLOBNOTES_E2E_CONCURRENCY=1` restores serial admission; any positive integer
sets the pool size. Each child owns its artifact subtree, fixture, port-0
server and private client-build working directory, plus its browser context.
Completed child output prints as one stdout/stderr block; `suite.json` retains
selection order regardless of completion order. A failure stops new admission,
waits for in-flight children and rejects the suite. Child timeouts and actual
exit records remain authoritative.

`ctrl-f-search` records initial viewer latency, requests and navigation in its
case artifact subtree. Failures capture DOM/console/request state before page
teardown, plus a working screenshot. JSON and `failure.png` are included in CI
diagnostics.

`finalizeNativeCase` owns report/cleanup sequencing: each requested cleanup runs
even when reporting or an earlier close fails. Report/cleanup failures still fail
the case and retain any original case error. Drivers supply their own retention
decisions, including probes that deliberately preserve failed dirty pages.

`client/tests/e2e/fixture-ownership.mjs` re-exports P03's public `fixtureScope`
verbatim for native Deno cases. Acquire bindings and pages before effects; keep
owned values in their `.value` envelopes. Scope exit cancels before draining,
reports before releasing and preserves primary plus cleanup failures. `admit`
co-admits work with issued TS or native scopes, including borrowed roots.
The A/B ownership control is the bounded browser-resource pilot: nested A closes
while B and the pre-existing page still render the fixture note, then the final
explicitly acquired target and context identities are absent, with the original
fixture page and context retained. The control projects each browser snapshot
onto those issued identities, not a before/after difference of the global roster:
Chrome manages extension workers and UI targets on its own lifecycle, and other
owners' targets do not become this scope's resources merely by appearing during
it. Exact page/context leak controls retain the cleanup proof. Legacy case/result
owners and native scheduling remain unchanged.

The legacy case's close port owns each admitted native callback scope through
P03's child-scope links. SIGTERM therefore cancels and joins A/B finalization
before closing the retained page and server or exiting the case process. Native
scenarios borrow that custody through `ownScope`; they do not acquire the private
construction/finalization owner. Native guard rules use resolved filesystem
module identities, including the std filesystem root and copy subpath.

`tests/helpers/boot.ts` gives SIGTERM five seconds, then sends SIGKILL only
to its owned child; it drains output and releases the private cwd after exit.
An unexpected prior exit still rejects close with diagnostics. If native plugin
readiness already failed, cleanup errors are logged separately and the original
readiness failure remains the reported error.

`settings-restart-fixture.mjs` keeps one browser address while a case restarts its
server. A proxied request has no time limit: it ends with the browser, the server
process or the fixture. In the case's artifact folder, `proxy-replies.jsonl` lists
every reply the proxy made up, in order (method, path, reason), and
`backend-output-N.log` holds the output of each server.

`SERIAL_CASES` in `legacy-native-suite.mjs` records exclusive cases and reasons:
clipboard copy and TOTP use browser-global clipboard state, ownership-control
observes explicit ownership in the target/context rosters, background-connections changes activation,
and autosave-timer asserts real-time input/timer budgets. Each drains the pool
and runs alone. The same reasons appear in `suite.json`.

The account acceptance selection is `identity-session-native,identity-account-native,identity-access-native`.
It follows setup and sign-in on ordinary HTTP, personal settings before sign-in,
credential changes, Access and temporary passwords to rendered and persisted
outcomes. The Account case joins the existing serial clipboard lane. The cases
own each fixture with the P03 callback facade, share the verifier clock and
native input owners, and serve an issued P15 completed build. Check each
`consumers/result.json` and the suite's child exit records, not stdout alone.

Native click admission also checks the actual event-time owner. Layout can move
after a CDP geometry sample, even in serial runs. A missed press is suppressed
before reaching the page and fails closed. No input is replayed.
Release follows the same element through press-induced reflow. A CDP binding
observes the trusted click before link navigation retires the old document;
the live document's trusted-event fact also proves completion when that observer
notification is delayed. Native controls force reflow and delayed-notification
boundaries, checking rejected stale input, one admitted click and zero decoy events.

The Sync native fixture waits for the rendered mutation controls after each
write/sync. A cleared PUT busy flag alone precedes the owning snapshot; restoring
Add/Remove rows can still move lower inputs. The positive controls-ready marker
keeps the next native gesture after that snapshot's actual UI result.

Conflict content regions expose their controller's invalidated read lifetime through
`aria-busy`, including coalesced invalidations. This covers source links, the merge
editor and actions that move together; explicit review remains outside the pending
region. Source text can remain visible
while a reread temporarily removes Keep/Edit actions and displays a review notice;
it is not action readiness. The resolution native case holds a real replay-driven
reread across geometry sampling, then observes one Postpone with unchanged files.

Sidebar-dependent native navigation uses `showSidebar` from
`sidebar-navigation-native.mjs`. It waits for SidebarPanel's interactive opener
or visible Settings gear in one DOM observation, opens the collapsed sidebar
once if necessary, then waits for its interactive gear. Document load completion
and an absent opener do not establish that the sidebar has rendered. Sync's
CI-selected Settings case holds the real config response until navigation starts,
proving that a late-mounted, initially collapsed sidebar still opens Settings.

Native read-only DOM snapshots use `session.read(requiredSelectors, expression)`.
Required nodes and the synchronous snapshot are observed in one page task through
the shared readiness helper; a separate presence poll followed by evaluate leaves
a replacement race. False, zero and null snapshot values remain data, and probe
exceptions fail immediately. Named-item predicates may return a guarded snapshot
from `poll` itself. Keep mutations single-shot in native actions/evaluate; keep
absence, focus and dirty-owner retention assertions immediate and null-safe so
waiting cannot hide a temporary loss. The manual audit includes standalone cases
outside the default selection. There is no broad static DOM-read classifier:
nullable aliases, guarded optional regions and action callbacks need semantic
review, and a noisy heuristic would reject valid invariants or miss real reads.

TOTP browser fixtures share `native-totp-fixture.mjs`. Its preload controls
`Date.now()` only in the owned server subprocess. Before selecting login input,
`loginCode(secret, consumed, authenticate)` checks up to four future steps using
the independent RFC 6238 reference, publishes the first unspent step and invokes
the required authentication callback with its current code.
Ordinarily this advances one step; exhausting all four leaves time unchanged.
The callback includes input, submission and the actual authenticated consumer.
It shares one owned queue with every login and explicit advance; an advance waits
until authentication settles, including rejection. Thus input and verification
use the same step without request interception or crossing receipts.
Current-credential proofs use a fresh current step without spending a later
login's code. Targeted tests reproduce the old expired previous-code boundary
failure and compare selected codes with the actual child verifier's frozen step.
Browser input checks observe the filled code; every TOTP login must then use
the stored session token to reach `auth-check` with status 200, not just leave
the login screen. This covers Access conflict review, in-place enrolment, password
change, authenticator replacement, the current-authenticator geometry fixture's
initial login, and first-run desktop enrolment. No product verifier, window,
request, readiness bound or wall-clock sleep is substituted or extended.

Fixture owners resolve child-facing vault, metadata, preload and clock-file
paths before launch, so relative `--artifacts` works across the child's private
working directory. Native repair captures publish each PNG destination and
geometry independently; font or geometry failure cannot suppress a captured
failure PNG. Server log streams and Access failure reports also use the shared
finalizer so one artifact's publication error cannot skip its sibling.

## Browser tests: a local HTTP domain

Browser tests open the application only through an ordinary local HTTP
hostname, never `localhost` or a loopback address: plain HTTP on a local domain
is a first-class deployment (Axiom 1), and browsers treat loopback as a secure
context.

| # | Item | Convention |
|---|---|---|
| 1 | Hostname | `globnotes.test`, the dev container's hostname. It resolves to the container's own non-loopback address, in the dev and the Chromium container alike (shared network namespace) |
| 2 | Variable | `run.sh` sets `GLOBNOTES_TEST_HOST=globnotes.test`; test servers and proxies bind to its address |
| 3 | Page check | Every application `goto()` rejects any URL other than `http://$GLOBNOTES_TEST_HOST:<port>`, then requires the loaded origin and `isSecureContext === false`, logging an `application-origin` record. An unset, loopback or foreign name fails before navigation |
| 4 | Browser security | Chromium runs with its sandbox and normal security settings |
| 5 | Loopback stays for | CDP (`127.0.0.1:9335`, browser control), server tests (`tests/helpers/boot.ts`), server-side network-egress fixtures and the cold-load probe (a server check, not a browser test) |

Plain HTTP has no `navigator.clipboard`. `client/tests/e2e/native-clipboard.mjs`
observes the real clipboard with page APIs only, through a test-owned witness
page on the same domain in its own browser context. It reads with the trusted
`paste` event of a native Ctrl+V, and writes or restores every exposed type with
`execCommand("copy")` and a `copy` handler under a CDP user gesture, so the
application page keeps focus. Open the witness (`prepareClipboardWitness`)
before a focus-sensitive flow.

## Commit check: `.githooks/pre-commit`

Activate the tracked hooks once per checkout. In a repository with several
worktrees, worktree-scoped configuration needs the `worktreeConfig` extension:

```sh
git config extensions.worktreeConfig true   # once per repository
git config --worktree core.hooksPath .githooks
```

(A single checkout can use `git config core.hooksPath .githooks`.)

On `git commit` the hook:

1. writes the index as a tree, refusing unmerged paths, symlinks and
   submodules;
2. creates the run directory
   `~/TemporaryFiles/globnotes/validation/<UTC yyyymmddThhmmssZ>-pre-commit-<tree12>/`
   (`GLOBNOTES_VALIDATION_DIR` moves its parent) and exports the tree into
   `source/` with `git archive`, checking that every tracked file arrived;
3. writes the staged paths (`git diff --cached --name-status -M -z`) and the
   tree's file list into `run/logs/`;
4. runs `gates.sh --plan` in the container, which selects the checks into
   `run/logs/selection.json`, then `gates.sh --select`. Explicit ownership-native
   selections request Chromium through the existing browser-required flag.
   Both use the snapshot's own `run.sh` and scripts;
5. prints one line: PASS/FAIL, wall time, the gates run (and the failing one),
   the run directory; and a warning above the 300-second budget;
6. keeps logs, selection and timings. On PASS it deletes `source/`, the
   scratch space and every artifact except JSON results; on FAIL it keeps
   everything.

The host side is git plumbing, `tar` and the launcher; the selection and every
check run in the container. `GLOBNOTES_CHECK_BASE=<commit-or-tree>` makes the
hook select against that base instead of `HEAD`, for example to check a
temporary index (`GIT_INDEX_FILE`) or to re-run a commit's check:

```sh
GLOBNOTES_CHECK_BASE=HEAD~1 git hook run pre-commit   # the change HEAD~1..index
```

`GLOBNOTES_CHECK_LAUNCHER=<program>` runs both steps somewhere else, for example
on a cloud machine when this one is busy. The program takes the same arguments as
`run.sh` (`[--browser] --source DIR --run-dir DIR -- COMMAND...`), runs the
command with the snapshot's own `run.sh`, brings `logs/` and `artifacts/` back
into the run directory, and exits with the command's status, or non-zero if it
lost contact. The snapshot, the selection, the gates and their limits stay the
same.

### What a change selects

The selection (`scripts/select-checks.ts`) reads the snapshot. Every choice is
recorded with its reason in `selection.json`. The warm-cache target is under
60 seconds per trial; the first cold-cache run can take longer. This is fast
feedback, not a substitute for CI's full gate.

| # | Changed path | Selected |
|---|---|---|
| 1 | Any change | Whole-tree static gates 1-9: cached install, lint, incremental cached type checks (including worker and handlers), format check, shell syntax, e2e module-load gate and contract tests |
| 2 | Server tests | Direct importers and changed tests, plus the explicit ownership contract/consumer mapping below; `deno test --parallel`, `DENO_JOBS=4` |
| 3 | `client/**`, `shared/**` (including browser-suite helpers) | `vitest related --run --passWithNoTests` on the changed files, `VITEST_MAX_WORKERS=4` |
| 4 | Ownership inputs with mapped native consumers | Build completes before the named native families; their suite retains ownership/input/result/entrypoint/unit controls. Other browser workloads and cold-load remain CI-owned |
| 5 | Shared inputs: `deno.json`, `deno.lock`, `vite.config.js`, `vitest.config.mjs`, `.devcontainer/**`, `scripts/gates.sh`, `scripts/select-checks.ts`, `scripts/guard-modules.ts`, `entrypoint.sh`, `Dockerfile` | Static gates with frozen install; the three selection/discovery scripts additionally select selector/gate/discovery regression tests |
| 6 | `tests/timing/**` | Only changed, surviving timing test files, serially; helper changes and deletions do not select timing tests |
| 7 | Docs: `*.md`, `docs/**` | Row 1 |
| 8 | Unknown paths | Static gates plus direct server-test importers and `vitest related` of the changed paths; never silently skipped |
| 9 | Renames and deletions | Classify both old and new paths using the same direct-import and related-test rules; no whole-suite expansion |

Deno resolves the test imports (`deno info --json`); selection retains only
the edges directly out of each test file. It never follows transitive edges
or scans string literals, fixture directories or launcher arguments. In
particular, server-boot tests do not inherit `server/main.ts`'s graph. Timing
tests are excluded from that matching and stay CI-only unless the timing test
file itself changed. Explicit ownership mapping supplements, rather than walks,
that graph; docs/shared inputs otherwise retain their existing selection.

`OWNERSHIP_SELECTION` in `scripts/select-checks.ts` names the P02 core/native
finalizer, P03 fixture scope, P04 bound operations, P11 records, P12 child/boot,
P13 driver startup, P14 clock, P15 layout/build and P16 contenders. Core/scope
changes select their downstream mapped pilot contracts too. Each row lists server
contracts/consumers, client unit inputs and exact native registry families.
Missing consumers fail selection, including after removal/rename. Duplicate selections
are combined. Independent selector expectations catch removed mapping entries.

P02/P03/P04/P11/P12/P13/P14/P15/P16 are required mappings on this integrated line.
Relevant changes select their contracts even if an owner file is absent from the
inventory, preserving deletion/rename coverage instead of silently clipping it.
No mapping is conditional. P13, P14 and P16 files must all exist. Product owners
P05-P10 retain their separate mapping follow-up; P05's presence on main does not
expand this fixture/native pilot.

The root-reference restack also maps private engine files, the schema/values
facades and `tests/helpers/ownership_rules.ts`. Changing a registered owner or
its rules selects its dedicated root/import guard contract as well as runtime
contracts and consumers. Source policies are explicit registrations, not value
flow tracking; no ownership row is skipped for a missing owner.

Always-on guard registration comes from `scripts/guard-modules.ts`, not an
isolation-contract import list or these ownership rows. Every selection includes
the discovered guards in its contracts gate. Changes to the discovery module
also select its discovery and selector/gate regression tests.

The phased-close line also maps cancellation-aware fixture coordination, the
legacy/root/record/child guard inventories, the Sync status native adapter and
the native server adapter. Exact independent selector expectations compare the
complete contract, client-input and native-family selections, including required
controls, without import edges. Each owner's mapped contract/consumer also has an
ordinary missing-file rejection test.

The reviewed P11 publication protocol (`tests/helpers/record_publication.ts`)
selects record/channel and catalogue-audit contracts, affected child/layout
consumers, and the backup native family alongside Sync driver/status. The backup
fixture copies that portable protocol into its restricted plugin; this edge is
explicit rather than inferred from its source-path literal. P04 bound-operation
changes also select boot/layout consumers. P13 includes its preload, schema,
protocol, launcher, supervisor and driver acceptance/native-acceptance families;
P14 also maps its clock policy, bootstrap epoch, explicit/live TOTP references,
driver clock, native authentication adapters and repair lifetime. Its consumers
include the clock/native-TOTP and authentication contracts plus setup TOTP,
Access, Sync driver and repair native families. Publication/cleanup failures and
authentication/advance serialization therefore retain their reviewed contracts.

A selection error (including failed import analysis, malformed JSON or a
failed field read) fails the hook. The selection validator also rejects
inconsistent native/build/browser fields and missing mandatory native controls.
`gates.sh --all`, `--checks`, `--native` and CI's full-gate behavior are unchanged.

## Push check: `.githooks/pre-push`

`scripts/check-push-dates.py` reads git metadata only and runs no tests. For
each pushed ref it takes the new commits (remote tip..local, or for a new
branch everything not on that remote's branches) and rejects the push when an
author or committer date is on a weekday from 09:00 (inclusive) to 18:00
(exclusive) America/Los_Angeles, or when a committer date is earlier than the
previous commit's committer date in the flattened traversal (starting from
the published base). Author dates have no ordering requirement, including
against the published base, so rebases may keep older author dates. It also
rejects updates that do not contain the remote tip. Annotated tags are peeled
to commits. Deletions pass.

## CI: `.github/workflows/ci.yml`

GitHub CI runs everything it can, in the same devcontainer, with rootless
Podman (`GLOBNOTES_CONTAINER_ENGINE=podman`), matching the ark commit check,
so a commit whose hook was skipped is still checked. Podman is preinstalled
on the [GitHub-hosted Ubuntu runner](https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2604-Readme.md):

```sh
export GLOBNOTES_CONTAINER_ENGINE=podman
.devcontainer/run.sh --browser --run-dir "$RUNNER_TEMP/globnotes/all" -- env GLOBNOTES_E2E_CONCURRENCY=2 bash scripts/gates.sh --all --browser
.devcontainer/run.sh --run-dir "$RUNNER_TEMP/globnotes/timing" -- bash scripts/gates.sh --timing
```

The first runs every gate, including the browser suite with its Chromium
sidecar; the second the timing tests, serially. Chromium's sandbox stays
enabled. CI uses Podman because Docker's default isolation on the hosted
runner blocks the namespace creation Chromium needs for its sandbox.
The `docker-build` job builds the production image.

CI selects harness self-controls from the PR base/head diff or push before/head
range. `scripts/select-checks.ts` owns the mapping and records reasons in
`control-selection.json`: native consumer harness inputs select native-controls,
suite/result inputs select native-results, shell entrypoint inputs select
entrypoint-results, and the named unit producers/consumers select unit-controls.
Shared execution/toolchain inputs select all four. A missing or malformed diff,
selector failure, or a v2 release-tag push runs every control. CI also runs for
all `v*` tags and supports `workflow_call`. This only changes harness
self-controls: ordinary test/build/native gates still run fully. Local `--all`
remains exhaustive unless explicitly passed
`--ci-changes FILE --ci-ref REF`.

On main/v2 branch pushes, `scripts/ci-pr-proof.sh` queries this CI workflow's
Actions runs with the workflow token (`actions: read`). Only a completed,
successful pull-request run for the exact head SHA, targeting the pushed branch
(`main` or `v2`), with a successful `test` job can replace the duplicate workload.
PR association comes from the paginated commit-to-PR API, which retains merged
PRs even when a workflow run's `pull_requests` list becomes empty after merge.
The PR head SHA must match the run and push, its base must target the pushed
branch, and the run/head/base repository identities must all match this repo;
fork-origin and unknown identities fail closed. A repository's own `fork` flag
does not identify a cross-repository PR. One compare request also requires the
reported PR base SHA to be an ancestor of the head. The job remains successful
and its summary links the PR evidence. Missing proof, malformed results and API
errors run tests.
PRs and release tags always run. Docker's `verify` job calls the local CI workflow
at the same commit, and `publish` requires its success. Every source checkout in
both workflows explicitly uses the caller's `github.sha`; a moving tag cannot
substitute another tree. Verification receives only contents/Actions read access,
without inherited registry secrets. The final `test` aggregator still requires
checks and all native shards (or explicit valid branch reuse); the independent
CI Docker build check must also succeed. Publication has no success-bypass flag.
`tests/release_workflow_test.ts` parses the actual YAML to check the publication
dependency. `tests/ci_pr_proof_test.ts` executes the actual aggregator body and
checks tag refusal of PR reuse and exact-context branch proof. Local fixtures do
not prove a live Actions run or publication.

Pull-request runs test a merge commit, not the head in isolation. Run/check-suite
metadata reports the head SHA/tree, not an immutable tested merge SHA; the current
PR merge ref may have moved and is not used as proof. Merge-tree equivalence
therefore relies on this repository's fast-forward-only branch updates: the
target's base at test time must be an ancestor of any head later fast-forwarded
onto that branch, making the merge tree equal to the head tree. The recorded-base
compare check fails closed for divergence; it does not replace that assumption.

The server lifecycle overflow test drives only the hanging observer's captured
`processClock.deadline` callback. Startup guard-readiness tests capture their
`deadlineAt` admission, assert the requested operation/per-plugin budget and
pending-before-expiry state, then observe the real guard rejection, blocking
catalogue and unchanged disk. These use the existing clock seam, restoring it
before other work; they do not fake worker heartbeats or lower production bounds.
Deliberate real-time checks remain in `tests/timing/`. Endpoint handler checking
in the `handlers` gate is type checking, not handler runtime waiting.

The Podman launcher requires rootless operation and maps the invoking user
to container UID/GID 1000 with `--userns=keep-id:uid=1000,gid=1000` (Podman
4.3 or newer). It uses a named bridge network and shares the dev container's
network namespace with Chromium, keeping CDP internal. Image builds use
`--memory=4g`; rootless memory limits require cgroups v2. There is no
version-specific fallback or automatic relaxation of sandbox settings.

Contributors can still select `GLOBNOTES_CONTAINER_ENGINE=docker`. Under
Docker the launcher runs the containers as the invoking user, with a cache
directory and `HOME` that user owns, and caps image builds with `--memory`
or BuildKit's `--resource`, whichever the engine offers
(`run/logs/build-caps.txt`).

On failure, the launcher names the failing step and prints log tails. CI
also uploads `test-failure-diagnostics`, containing the all/timing run
directories' `logs/` and JSON artifacts.

## Work counts instead of machine-speed budgets

Algorithmic cost checks use the index owner's existing `readText` and
`openDatabase` adapters, not elapsed time on a shared runner. The SQL probe in
`tests/helpers/index_work.ts` counts actual statement executions, returned rows,
note reads and outer write transactions. It does not add a production API.

| # | Former timing test | Deterministic assertion in the ordinary server suite |
|---|---|---|
| 1 | `timing/index_sync_scale_test.ts` | `index_sync_work_test.ts`: 3,000 notes are read once initially, additions share configured batches, restart reads indexed mtimes in one query, unchanged notes cause zero content reads and zero row-writing statements, three changed notes cause exactly three reads/replacements and updated search results |
| 2 | `timing/search_paging_scale_test.ts` | `search_paging_scale_test.ts`: first and deep pages over 10,000 notes return only 20 SQL rows and, for matching queries, 20 snippets; scoped totals and returned pages remain correct |
| 3 | `timing/hub_versioning_test.ts` | `hub_versioning_independence_test.ts`: save reaches disk while its versioning cohort is still pending; a held handler completes only after explicit release and an unreleased handler remains pending |
| 4 | `readiness_wait_test.ts` elapsed-time check | A terminal failure rejects after one probe, with the original reason/state rather than a readiness-expiry error |

The remaining actual timing assertions were audited across `tests/` and
`client/tests/`. They are not proxies for algorithmic cost:

| # | Site | Why time remains |
|---|---|---|
| 1 | `timing/hub_conflict_invalidation_test.ts` | Real OS watcher deletion must publish resolved metadata within 3 seconds; tests live watcher delivery, not inventory work |
| 2 | `timing/plugin_stall_test.ts` | Real SIGSTOP gaps and heartbeat timeout detection exercise observed-time liveness, including its 3-second silence bound |
| 3 | `timing/product_settlement_stall_test.ts`, `helpers/catalog_work_stall.mjs` | Whole-process suspension must exceed readiness while actual product work remains inside its unchanged observed-time deadline |
| 4 | `timing/plugin_stream_expiry_test.ts`, native `plugin-prefix-auth.mjs` | Real signed-token expiry must close a live stream before heartbeat or further invalidations |
| 5 | Native `autosave-timer.mjs` | Configured pause/interval autosave timing under continuous real input is the behavior being asserted |
| 6 | Native `note-save-owner-guards.mjs` | The first committed WYSIWYG edit must protect unload before the debounce; native responsiveness, not work proportional to input size. Synchronous snapshot ordering is separately covered by component tests |
| 7 | Native `background-connections-native.mjs`, `settings-pending-native.mjs` | Hidden grace and the pending-response window are deliberate product intervals |

Other clock uses are readiness/fixture containment (including lifecycle/scanner
polls), virtual/observed clock deadline tests, timestamp/expiry fixtures or
diagnostic-only timing (`metadata_read_cost_test.ts`, worker startup and native
runner reports). Metadata read cost already asserts I/O counts, not milliseconds.

## Published fixture clocks

`helpers/fixture_clock.ts` owns one typed P11 clock record and a local snapshot.
`await clock.advance(milliseconds)` serializes advances, publishes first and only
then assigns the local time at the successful rename, before staging cleanup.
A distinct `RecordPostCommitError` reports later notification/cleanup failure
without rolling back committed time. A failed stage or rename leaves both unchanged;
the next call derives from the last committed value. Close the clock after its
child has stopped. The read-only child closure rejects absent/malformed records;
it never falls back to live time. This is fixture time, not a production clock.

The clock retains its own P03 scope. Its owner exit resolves in `onCancel`, and
queued advances are admitted before waiting for prior publication. Close cancels
publication, drains admitted work, then releases the record directory. Pass an
issued plugin fixture rather than its path when borrowing that fixture's root;
P11 co-admits effects and links clock cancellation to that root's lifetime.

Native clock and driver composition reserve P03 custody before constructing
their clock, server or browser resources. Failed preparation closes admitted
resources while preserving the original error; successful close attempts every
release. Native repair failures retain files and report before closing live
children and browser targets, rather than parking those resources indefinitely.
Entry gates race their actual publication through `workMilestone`, so an early
failure or completion cannot leave a wait for an entry that will never occur.

Native TOTP uses this record only in the server subprocess's `Date.now` preload;
the parent/browser retain their own clocks. The RFC reference takes explicit time
and stays independent of otplib. Login input selection skips consumed/equal codes
within the existing four candidates and publishes the chosen step before running
the required authentication callback in the same queue. Exhaustion publishes
nothing. Driver retry fixtures use the same
publisher/reader at `processClock.now`, without overriding wall time.

The always-selected guard composes explicit Date/performance root rules and
resolved private-module rules with P01. It rejects acquisition at the root or
import, not at a later alias call. The public RFC facade requires explicit numeric
time in both TypeScript and unchecked JavaScript; it has no live fallback. The
old live conveniences live in private `totp_live.ts`, with three existing import
sites inventoried for A09. One private bootstrap sampler supplies the native
clock's initial epoch. Other existing clock/diagnostic roots remain exact A09/A11
migrations, with no permanent allowances or claim that those families are closed.

## Product settlement versus readiness

An in-process wait for admitted plugin work uses the existing owner, not a
second wall-clock verdict. `PluginHost.settlement()` captures only work already
admitted in the selected lanes; `settleWork()` awaits that cohort under its
unchanged product deadlines. Later admissions do not extend it. Ordinary,
versioning, guard and startup lanes remain independent. A callback's normal
rejection settles its work while retaining the existing runtime diagnostics.
Host-driven termination, an included queued deadline, retirement or replacement
rejects the wait, even when a surviving render pool replaces the failed replica.
Settlement does not promise callback success or durable effects; tests
still assert the final bytes, counters and diagnostics.

`pluginSettled()`, `pluginReady()` and `hostInitialized()` follow bounded Worker initialization
through the host/runtime's internal observation. Only policy/admission/publication
phases without an admitted bounded cohort retain `waitUntil()`. Status-only sources
retain their existing readiness behavior. The public catalogue separately projects
value-free service `work`; no SDK/Worker message, production deadline or general
readiness constant changes.
`pluginReady()` also waits for enablement admission before an owner exists;
`pluginSettled()` retains its terminal-state assertion. Intermediate observations
of an admitted, deliberately held call use `duringWork()`: read the consumer until
the expected marker or that captured call's actual settlement/deadline, never a
new work cohort or an independent timer. The operation itself is never retried.
`workMilestone()` races a native RPC/descriptor marker against its known call;
`pluginMilestone()` first separates unbounded admission from bounded initialization.
Neither adds a timer around admitted work.

### Held operations

`helpers/owned_operation.ts` also exposes `boundOperation({ signal, dispose },
start)` for transport observations that must release admission on cancellation
even when injected I/O ignores its signal. It binds one actual start to its
captured completion and the caller's existing cancellation lifetime. Every
received result is passed to its captured disposer, including late results;
asynchronous disposal rejection is observed without awaiting disposal. This
does not assert that cancellation-ignoring I/O has stopped. Disposal belongs to
the returned transport result, not to resources already released by the caller.
Boot's health admission uses this surface with response-body cancellation;
its existing readiness deadline and child-exit barriers remain the owners of
startup timing and process liveness.

`helpers/owned_operation.ts` binds a held boundary to the operation that starts
it. Use `heldOperation(options, start, use)`: `start(hold, signal)` installs the
injected boundary and starts the real request; the callback uses `reached()`,
`release()` and `result()`. `result()` releases before awaiting
the original result. No bare entry promise or unrelated completion is exposed.
Cleanup is registered before `start`, always releases before draining, and the
common resource core preserves the callback failure plus any distinct drain
failure. An explicitly asserted operation rejection is not reported twice.
`isProductRejection(reason)` checks the existing recorded terminal failure by
identity without claiming it; it is false for a readiness observation failure,
even if the original operation later fulfills. The query retains the handle's
normal current-owner and lifetime guards.
The adapter keeps its own fixture scope: `onCancel` releases the hold and the
scope's signal cancels cooperative I/O before ordinary cleanup drains it.
Effects on another fixture's resources enter through that fixture's `admit`
port; the schema pilot owns construction, runtime cleanup and state restoration
inside `withPluginFixture`. Read admitted results and acquired resources through
their `.value` envelopes, not by resolving the owned value itself.
Pass that admitted resource's cancellation `signal` in the held-operation
options. It releases the hold and reaches cooperative additional I/O even while
the caller's scope is waiting for admitted work to drain. A pre-aborted resource
never captures an owner or starts work. Label, progress, signal and owner-getter
ports are captured once; current ownership is checked on success and failure.
The original request is subscribed once, recording its outcome in that first
callback; later observations and cleanup use the captured completion.

Name the actual request/resource/generation through `owner`; replacement rejects
without recapturing work, while cleanup still drains the original operation.
Choose `progress: { kind: "product" }` only for an actual automatically bounded
operation. Its milestone reuses `workMilestone`, never a competing readiness
clock. Deliberately controlled external or manually clocked work uses
`{ kind: "controlled", clock: "external" | "manual" }`, retaining `waitUntil`'s
existing fixture containment. Additional I/O must honor release or the supplied
abort signal; this adapter cannot force an arbitrary promise to terminate.
Settlement still is not success or durability: assert the actual consumer.
The adapter does not accept arbitrary probes or downstream completion promises;
the existing domain observers keep their own separate completion contracts.

The schema-lease held-request family is the initial pilot. Startup still uses
`plugin_ready.ts`; auxiliary startup and other held families are separate
adoptions. The always-selected isolation contract composes explicit Promise,
timer-root and timer-module rules with P01's process/resource registrations.
Bare/computed roots, constructors and private timer imports reject at acquisition,
not at later alias calls. Exact direct members identify the low-level owners;
direct Promise constructor/type references also name their precise P02/P03/P11/P12
engine and contract-test owners. Those registrations do not authorize computed
members, raw scenario gates or unrelated operation-test constructors.
The adapter has no public Deno surface. Its schema pilot explicitly permits
only test registration and text-file read/write ports; unlisted future APIs
remain rejected instead of being added to an expanding deny list.
Existing occurrences remain an exact, shrinking inventory with named
consumer coverage, not a helper-directory exemption or a claim of full closure.

### Named contenders

`helpers/owned_contenders.ts` layers only group ordering over held operations:
`ownedContenders({ repeated, independent }, "independent")`. Each named entry has
its own `owner`, `progress` and `start(hold, signal)`; the injected hold belongs
inside that operation's actual admission. There is no caller-supplied entry or
completion promise. Numeric positions, array inputs and unknown names reject.
Inherited contender definitions reject before any definition getter or start;
own non-enumerable definitions and null-prototype maps remain supported.

All contenders must reach admission before release. The named `completeFirst`
operation is released and awaited to actual settlement before the remaining
operations are released. It must be able to finish while peers remain held.
Failure before entry rejects the exercise; cleanup releases every held peer
before P04 drains them. Post-entry failures are named rejected outcomes, not
inferred winners. Results are a frozen keyed object of `PromiseSettledResult`
values with the original value/error identities, never a positional winner array.
The registry borrows each handle only inside its P04 callback and removes it
before that scope retires; outer cleanup never reuses a closed peer. P04 retains
its cancellation-before-drain scope. Resources used by contenders remain in
their P03 owner/borrower admission, whose result is read through `.value`.
Definition ports and nested progress mode are captured before any sibling starts;
owner/start methods retain their original receiver. Each optional `signal` reaches
P04. Failed admission, revoked results and failed release cancel the live group
before nested drain, so dependent peer IO cannot remain behind an unopened gate.
Only P04-recorded product rejections become keyed outcomes. Observation failures
cancel the group and reject with the original error; authority failures also
reject the exercise, retaining distinct guard failures. A product may itself
reject with a readiness-shaped error: identity, not error type, distinguishes
that outcome. The adapter has no Deno APIs, and its runtime/guard contracts permit
only `Deno.test`, through the same explicit ownership registration as other pilots.

The contract pilot exercises both completion orders and reversed submission,
including a duplicate caller's identical receipt or correlated conflict and one
effect/receipt. Do not infer fulfillment counts from submission or callback order.
The always-selected isolation gate runs this exercise and parsed bypass controls;
neither adapter nor pilot acquires raw gates/timers. Real provisioning adoption
is separate and must retain its product consumer assertions.

### Existing settlement and admission families

| # | Sites | Treatment |
|---|---|---|
| 1 | `helpers/backup_fixture.ts`, `hub_versioning_test.ts` idle/hung waits | Captured ordinary/versioning cohort, then one final consumer assertion; hung work rejects through its real deadline |
| 2 | `helpers/plugin_operations_fixture.ts`, inline service startup in authority, data, schema-lease, render-lifecycle, endpoint-transport, driver-supervisor tests | Shared owner-aware startup helpers; existing callers in runtime, lifecycle, changes, settings, permissions and metadata tests inherit this behavior |
| 3 | `plugin_worker_liveness_test.ts`, `helpers/plugin_worker_liveness_child.ts`, `plugin_runtime_readiness_test.ts` | Await production-clock startup, disposal and invocation promises directly where they already own termination; a replacement with a live product clock uses `hostInitialized()`. Keep fixture containment when a manually advanced clock deliberately disables automatic termination |
| 4 | `hub_driver_runtime_test.ts`, `hub_driver_native_acceptance_test.ts`, hanging observer in `plugin_lifecycle_test.ts` | Await the actual open/cycle or captured owner cohort; inspect the failed consumer state afterward |
| 5 | Native RPC entry in `plugin_invocation_context_test.ts`, native initialization/heartbeat markers and pre-crash RPCs in liveness/readiness/render tests | Known calls or admitted initialization cohorts bound the existing markers. The hung-child heartbeat count is inspected after its actual invocation deadline, not through another readiness poll |
| 6 | Scanner/watcher admission and namespace propagation | Readiness remains: no deadline for the complete external event-to-scan pipeline |
| 7 | Index rebuild, metadata projection/query/watch convergence, log cursor catch-up | Classified separately from a single callback: parsing, scheduling, multiple packets and retries have no whole-work completion deadline; readiness remains |
| 8 | Action receipts, permission reloads and composite settings/driver replacement | Readiness remains for the complete coordinator: lock/policy/source I/O and later publication are not bounded by one Worker call |
| 9 | Manually advanced clocks, background work and whole manager/policy barriers | Fixture containment remains where automatic product deadline progression is disabled or no whole-work bound exists; known native call milestones are converted separately |
| 10 | Real filesystem `fs_deadline` | Unchanged: an actual product failure, not a competing readiness verdict |
| 11 | Browser DOM and external process/transport readiness | Existing readiness remains |
| 12 | Native backup idle in `client/tests/e2e/backup-plugin.mjs` | The shared backup observer waits on one generation-qualified ordinary/versioning fence, checks expected work and private status, and only then records its next failure baseline. Cases still assert exact backup bytes and other consumer outcomes. |
| 13 | `helpers/plugin_ready.ts` catalogue-only startup and native `harness-helpers.mjs` | Shared HTTP observer follows admitted startup under its own product deadline; only unbounded admission/publication retains readiness |

`product_settlement_test.ts` covers fixed cohorts, independent lanes, normal
callback errors, the unchanged hung-call deadline, queued expiry, retirement,
replica replacement, synchronous admission failure and a missing intermediate
consumer outcome. The serial timing regression
`timing/product_settlement_stall_test.ts` stops only its owned backup child at the
first staging cleanup of capture 63. The controller runs the original count test
before resuming it, requiring a measured wall stall longer than 15 seconds and
less than 30 seconds of product observed time. It records the first idle verdict,
same-generation completion, exact backup bytes and journal removal. The baseline
fails at readiness while the corrected owner wait can observe that same capture
finish; neither capture nor idle observation is retried.

`helpers/catalog_work.ts` opens the existing event stream before reading, keeps a
fixed generation/fence and conservatively rejects changes in cumulative lane or
delivery failures. Failure counts survive diagnostic eviction. The shared native
backup observer declares exact failure deltas before waiting, never samples a
baseline from readiness or a save acknowledgement, and rejects a baseline if
newer selected work is still pending. A broken recovery must report its named
startup job's family conflict and still fail the ring-cleanup assertion. Aliases
and retarget must each settle the first successful capture, then observe the
second capture's exact error and prove the settings and physical slots. The
deliberately interrupted captures and alien-slot fixture use the same observer.
None retries the operation or waits for a new cohort.

Retarget holds one marker RPC in its owned server at the second capture's
publication boundary. The fixture observes that capture pending, changes the
alias, and atomically publishes release. The server watches that record; the
Worker does not launch repeated asynchronous filesystem reads while held.

`plugin_work_summary_test.ts` and `catalog_work_test.ts` cover the additive public
shape, startup separation, independent/contiguous lanes, overflow/queued expiry,
diagnostic eviction, real HTTP invalidation, unchanged hung-job deadline and
generation replacement. The browser-dependent scheduling proof runs separately:

```sh
# Inside run.sh --browser, in /workspace with disk-backed TMPDIR:
deno run --cached-only --frozen --unstable-worker-options --allow-all \
  tests/helpers/catalog_work_stall.mjs /artifacts/proof
```

It runs the actual native count-9 consumer and pauses only its server at the last
capture's first staging cleanup. The original count test supplies a real >15 s
scheduling gap. The proof records the first native verdict, existing observed
budget, unchanged generation, exact physical slots and journal/stage removal.
An exact main export with the same test-only seam supplies the red receipt; main's
blocked status HTTP request has its own 30-second wall-clock abort, while the new
catalogue/event observer adds no second timer. This is not a claim that the old
600-attempt loop was a strict 15-second wall-clock deadline.

## Evidence

### Bounded log follower foundation

`plugin_changes_store_test.ts` proves v4-to-v5 identity/cursor migration,
per-vault/plugin CAS isolation, preserved default replay, UTF-8 byte/count
bounds, fitting batch packing and stable multipart offsets. Existing store and
conflict tests cover earlier schema migrations and physical deletion scrubbing.
`plugin_changes_follower_test.ts` drives the shared observed-clock seam to check
gap-before-snapshot acknowledgements, watermark catch-up, forged replies,
backoff, retirement, independent progress, current containment checks and
retention/expiry during recovery. No sleep benchmark or browser is involved.

```sh
timeout 180 .devcontainer/run.sh --run-dir "$RUNS/log-foundation" -- deno test --unstable-worker-options --allow-read --allow-write --allow-env --allow-run --allow-net tests/plugin_changes_store_test.ts tests/plugin_changes_follower_test.ts tests/hub_store_test.ts tests/hub_driver_store_test.ts tests/hub_conflicts_test.ts tests/test_isolation_contract_test.ts
```

Use a fresh disk-backed run directory. These tests prove the follower foundation;
plugin Worker and current-metadata consumers have separate acceptance coverage.

### Plugin log consumers

`plugin_changes_runtime_test.ts` uses real Workers to reject undeclared, narrow,
duplicate and missing subscriptions and malformed acknowledgements. It observes
durable cursors, disable/resume/uninstall, setup fencing and read-only observation
without plugin write authority. `plugin_changes_transport_test.ts` holds the actual
ordinary FIFO, deletes queued replay/snapshot members and inspects the Worker's
received values. It also loses an ack after private persistence, then proves
deduplicated replay, multipart staging across Worker replacement and retention
reset against final private JSON state.

`plugin_changes_acceptance_test.ts` installs only the test-owned log example in a
real server and connects the M5 HTTP memory remote. It checks persisted keyed
state and exact disk/read versions for local folder, editor, plugin and driver
origins, rename/delete, disabled backlog and server restart. Anonymous deletes
remove names/bodies from the example's current-state record. These checks do not
claim historical bytes or exactly-once external effects.

```sh
timeout 600 .devcontainer/run.sh --run-dir "$RUNS/log-consumers" -- bash -lc 'timeout 480 deno test --unstable-worker-options --allow-read --allow-write --allow-env --allow-run --allow-net tests/plugin_changes_*_test.ts tests/plugin_runtime_test.ts tests/plugin_authority_test.ts tests/hub_versioning_test.ts tests/backup_plugin_test.ts tests/backup_plugin_controls_test.ts tests/test_isolation_contract_test.ts'
```

Use fresh disk-backed evidence directories and the authorized rootless engine.
CI owns the full browser and serial timing gates; this is targeted server evidence.

### Current metadata consumers

`metadata_parse_test.ts` observes ordered scalar/list/raw frontmatter, reference and
wiki links/embeds, nested task paragraphs, duplicate inline fields, code/raw-HTML
exclusion, escapes, BOM/CRLF, unfinished frontmatter and multiline source positions.
`metadata_projection_test.ts` holds asynchronous parsing across rename/delete,
checks immediate invalidation, explicit read/UTF-8/size/parser failures, current-byte
re-planning, retention rebuild and atomic snapshot/multipart group publication.
Directory-only NFC collision tests create and remove empty parent aliases while
asserting unchanged file sequence/publications and correct get/query outcomes.
They also cover unrelated concurrent file changes, a held old parse, and the real
directory watcher. Hub namespace tests preserve unchanged-scan suppression, managed
empty-directory effects and the nonempty file-subscription contract.

`metadata_runtime_test.ts` drives actual service Workers through scoped get/query/
watch without log declarations, granted counts/filters/pagination, invalid input,
16-watch admission, byte windows/oversized records, failure/backoff, disposal and
retirement. A held actual FIFO proves deletion/grant narrowing rebuilds queued
results, rather than sending previously parsed values. It also checks canonical grants
at the actual RPC post boundary (including an intervening-microtask negative
control) and a combined byte window containing its full grant-qualified revision.
`metadata_acceptance_test.ts` boots the real server, connects the M5 HTTP memory
remote and observes properties,
headings, links, tasks, fields and raw-byte versions at Worker get/query/watch
consumers for all four write origins, changes, rename/delete and startup rebuild.

```sh
timeout 1800 .devcontainer/run.sh --run-dir "$RUNS/m7-targeted" -- bash -lc 'timeout 1600 deno test --unstable-worker-options --allow-read --allow-write --allow-env --allow-run --allow-net tests/plugin_changes_*_test.ts tests/metadata_*_test.ts tests/hub_store_test.ts tests/hub_changes_test.ts tests/hub_driver_native_acceptance_test.ts tests/plugin_runtime_test.ts tests/plugin_authority_test.ts tests/hub_versioning_test.ts tests/backup_plugin_test.ts tests/backup_plugin_controls_test.ts tests/test_isolation_contract_test.ts'
timeout 300 .devcontainer/run.sh --run-dir "$RUNS/m7-cold" -- bash -lc 'timeout 120 deno task build:client && timeout 90 deno run --allow-all scripts/cold-load.mjs /workspace m7-log-facts'
```

Use fresh disk-backed evidence directories through the authorized rootless engine.
The build/cold-load command proves build and startup only. CI owns the full browser
and serial timing gates; these commands are targeted milestone acceptance.

`metadata_read_cost_test.ts` observes actual directory enumeration, route stats,
canonical resolution and hub inventory calls. Warm get is a direct lookup; a
narrow prefix classifies only its candidates, and filesystem work stays bounded
by the requested window, including when an entire directory becomes unsafe.
Durations are logged measurements, not widened timing assertions. A 10,000-note
real-filesystem fixture pauses parser scheduling to isolate read ownership from
cold parsing; normal Worker acceptance separately covers ready parsed records.

```sh
timeout 900 .devcontainer/run.sh --run-dir "$RUNS/metadata-read-cost" -- env GLOBNOTES_METADATA_COST_NOTES=10000 deno test --unstable-worker-options --allow-read --allow-write --allow-env --allow-run --allow-net tests/metadata_read_cost_test.ts
```

### Driver contract and SDK

`hub_driver_sdk_test.ts` checks native/emulated conditions, exact ETag reads,
paging, typed failures and partial receipts. `hub_driver_contract_test.ts` also
rejects malformed error advice and errors attached to complete/known results.
`hub_driver_runtime_test.ts` verifies the narrow real Worker context, instance
isolation and refusal of providers weaker than their static manifest promises.

`hub_driver_acceptance_test.ts` boots actual servers and installs only the
test-owned `globnotes-test-driver` fixture. Its SDK provider talks to the real
authenticated HTTP `memory_remote.ts`: random write ETags, pages, conditions,
faults, held reads and commit-then-lost replies. It observes disk, API consumers,
endpoint objects and metadata across convergence, five-cycle no-echo, locked and
incomplete discovery, empty/held decisions, conditional conflicts, epoch reset,
process restart during reads, permissions, plugin disable, bounds
and secret privacy. No fixture driver ships under `plugins/`.

`hub_driver_native_acceptance_test.ts` composes the actual supervisor, Workers,
SDK reads, HTTP remote and NoteOperations with deterministic scheduling. The
test-only native fixture adds deltas and atomic apply receipts. It verifies
13-file attachment-first group visibility to subscribers and the browser stream,
failed member acquisition, conflict members, pruned-log recovery, actual editor
rename/attachment export units, native deletes and unknown cursor safety,
malformed/oversized/unsafe messages, isolated heartbeat failure, 256-file/64-MiB
unit splits and smaller maxBatch export packets. Native atomicity is not claimed
for the ordinary storage provider API.

`storageServerFixture.restart()` returns the transport-ready server and its
captured `initialDriver(id, "active" | "paused")` observer. HTTP readiness is
not driver readiness. The observer binds the actual child and first
reconciliation cycle at restart, rejects replacement/failure and requires
completed work with the explicit expected state. Only pre-admission uses the
readiness bound; admitted work keeps its real Worker/RPC deadline. The preload
does not await or delay production startup. P11 owns typed atomic snapshots,
watcher cancellation and the final exit read. P03 owns preparation and cleanup
before any new handle escapes. `driver_phase_ownership_test.ts` holds discovery
while HTTP serves Starting, then checks the same cycle's Active state and
imported bytes. Isolated tests cover missing or wrong terminal states,
replacement, exit/cancel and the native heartbeat deadline. Visitor access
does not control whether production sync is Active or Off.

Overlapping restarts queue the complete close/boot/bind sequence; each caller
gets its own serialized replacement. Records carry a per-child sequence so a
missed first record cannot admit a later supervisor. Each generation-scoped
observer captures synchronous supervisor status snapshots with opaque slot and
cycle identities; each queued follow-up pass gets its own cycle identity without
changing the drain's shared completion. Snapshots carry a pass result captured at
settlement separately from live Worker status. An observer retains that result
immutably, so neither a later pass nor a later Worker crash can rewrite the first
pass's outcome. It copies terminal state in the original work's settlement
callback, without a later async HTTP view, and always disposes its subscription,
even if collection fails. Superseded callbacks cannot collect, publish or report
for the replacement. Observation/publication faults travel through the child's
captured stderr pipe and cancel the fixture observation even when filesystem
writes fail; original reconcile promises and throws remain unchanged. HTTP calls
own their body reader before reading and cancel through that lock on retirement,
without waiting for an uncooperative read or cancellation promise. Child
construction admits the initial record identity before binding; read failures
wait for the independent parsed pipe verdict under the existing readiness bound.
A rejected acquired child is shut down before the restart queue advances. A bare
`UnexpectedServerExitError` from the launcher certifies that a prior self-exit
also completed resource cleanup. After that exact verdict is reported once, the
queue may recover and fixture disposal need not repeat it. Cleanup failures,
including aggregates containing that exit verdict, stay visible through later
restarts and disposal; process exit alone never certifies resource release.
Pre-handoff candidate preparation closes its constructed child on failure while
preserving the preparation error. Failure
frames are written in full, advancing by the actual byte count and rejecting
zero-progress transport writes.

Run the targeted server acceptance through the authorized container launcher:

```sh
timeout 1800 .devcontainer/run.sh --run-dir "$RUNS/drivers" -- deno test --unstable-worker-options --allow-read --allow-write --allow-env --allow-run --allow-net tests/hub_driver_sdk_test.ts tests/hub_driver_contract_test.ts tests/hub_driver_runtime_test.ts tests/hub_driver_acceptance_test.ts tests/hub_driver_native_acceptance_test.ts tests/hub_driver_session_test.ts tests/hub_driver_supervisor_test.ts
```

Use a new disk-backed RUNS directory. This targeted command does not replace the
final full browser and separate serial timing gates below.

`driver-settings-controller.test.js` exercises CAS, retained drafts, schema
changes, coalesced invalidations, late/unknown wires and explicit read-before-retry,
write-only inputs, session fencing and departure. `sync-settings-page.test.js`
covers declarative field identity, password semantics, state/attention rendering
and intent wiring. The transport tests check three independent cursor domains on
one SSE/poll connection; `hub_changes_test.ts` observes driver snapshots and
subscription cleanup at policy/disconnect boundaries.

Native `sync-settings-native` and `sync-driver-native` install only the fixture
driver and talk to the actual authenticated HTTP memory remote. Native input
adds/configures an instance, enters keys over insecure-context local HTTP, observes
lock/unlock, disk/list imports, editor export and clean editor reload, inbox
collision/resolution propagation, held/remote-empty decisions and removal/privacy.
Geometry and keyboard probes accompany desktop/narrow/dark working captures. Build
the current client first with `deno task build:client` inside the launcher, then run
them through `run.sh --browser` with `GLOBNOTES_E2E_CASES=sync-settings-native,sync-driver-native`;
the suite's ordinary result/timeout gates still apply.

`vault-note-projections.test.js` observes imported/reset facts at Home, search,
sidebar and full-index consumers, including disposal. This closes the browser-only
fact gap discovered by native import acceptance; read tickets prevent older list
responses from replacing later snapshots. The driver runtime test also dispatches
a sync fact while inventory reconciliation is suspended: the runtime publishes a
complete roster before awaiting cleanup, so driver-only inventories cannot expose
a partially populated observer registry.

### Remotely Save interoperability

The production plugin is exercised by `remotely_save_format_test.ts`,
`remotely_save_providers_test.ts` and `remotely_save_acceptance_test.ts`.
Checked-in upstream-generated vectors cover both encrypted formats and old
OpenSSL base32 names. Deterministic HTTP peers cover protocol failures and actual
restricted Worker/SDK/hub/disk consumers; they do not replace real storage proof.

```sh
timeout 1800 .devcontainer/run.sh --run-dir "$RUNS/remotely-protocol" -- deno test --unstable-worker-options --allow-read --allow-write --allow-env --allow-run --allow-net tests/remotely_save_format_test.ts tests/remotely_save_providers_test.ts tests/remotely_save_acceptance_test.ts
timeout 1800 .devcontainer/run.sh --run-dir "$RUNS/remotely-vectors" -- deno run --allow-read --allow-write --allow-net --allow-env tests/interop/generate-remotely-save.mjs --revision 34db181af002f8d71ea0a87e7965abc57b294914 --check tests/fixtures/remotely-save
```

The additional targeted real-service runner uses the feature-owned
`tests/interop/remotely-save.sh` on ark with rootless Podman. It composes the
unchanged launcher, pins official SeaweedFS 4.50 and Apache mod_dav images by
digest, and retains ownership receipts, logs and disk-backed data. Service caps
are 1 GB memory=memory+swap, 128 PIDs and one CPU each. Unique aliases, including
the actual S3 bucket virtual host, stay on the private `globnotes-test` network.
No ports are published, no host networking or engine socket is used. Readiness,
bucket setup and every probe run inside the dev workload. Exact owned CIDs are
removed on exit; unrelated containers and all evidence are retained.

```sh
GLOBNOTES_CONTAINER_ENGINE=podman timeout 1800 bash tests/interop/remotely-save.sh --browser --run-dir "$RUNS/remotely-real" -- deno run --unstable-worker-options --allow-read --allow-write --allow-env --allow-run --allow-net tests/interop/remotely_save_real.ts
```

Use a fresh disk-backed run directory whose parent already exists. The default
matrix runs all three codecs with S3 path/virtual-host addressing and DAV
anonymous/Basic/Digest authentication (15 cases), plus actual Apache native-name
boundaries. `--case=<backend>-<codec>-<variant>` after the runner filename selects
one case for diagnosis and reports the actual completed count. It never grants
full-matrix acceptance. MinIO's former community image is unavailable; this test
uses a maintained S3-compatible server, not a MinIO source build.

The default matrix also records `incremental-traffic.json`: all six backend/codec
combinations use the production mapping/SDK and a forwarding HTTP observer against
the real services. Independent upstream codecs seed and verify the complete tree.
It asserts cold validation, zero warm body GETs, one changed-body GET, fresh
explicit reads and zero unchanged seed-body GETs across 16 creates. DAV's required
upload verification and any weak-validator transition reads are counted separately;
after validators settle, a warm scan again reads zero bodies. Deterministic provider
tests additionally cover weak/missing ETags, omission/deletion pruning and failed
read/uncertain-mutation receipt invalidation.

Independent HTTP/SigV4/Digest clients and downloaded pinned upstream crypto
exports read the complete remote trees and metadata. The unchanged pinned v3
planner consumes real observations with prevSync, a skewed local clock and rapid
equal-size writes; its decisions are applied to another client's plaintext tree.
Original sources, import/runtime shims and hashes remain in artifacts, not the
product. Native-condition probes cover pagination, user metadata and stale/create
conditions. The plugin's conservative emulation declaration remains in force.
Apache can upgrade a recent weak ETag to strong without changing bytes; validator
adoption and pending-conflict recovery must produce no echo or extra conflict.

`--browser` additionally builds the current client and runs all six
`remotely-save-native` argument variants against the same real services. It uses
independent upstream codecs and HTTP clients to seed and read remote bytes. Omitting
`--browser` runs only the server matrix. Neither mode silently skips a selected
consumer on failure.

The ordinary native case uses deterministic protocol peers and the unmodified
production plugin, with six backend/codec configurations. Native input enables
the plugin, explicitly approves its requested network scope and separate master,
selects settings, and enters/clears write-only keys. It observes live list/editor
imports, editor exports at the remote, clean editor reload, and conflict inbox
resolution propagated back to storage. Desktop/narrow/dark geometry and keyboard
probes accompany working full screenshots. These are UI-consumer checks; the
independent vectors and real-service consumers establish format interoperability.

```sh
timeout 600 .devcontainer/run.sh --browser --run-dir "$RUNS/remotely-native" -- bash -lc 'timeout 120 deno task build:client && timeout 360 env GLOBNOTES_E2E_CASES=remotely-save-native-s3-none,remotely-save-native-s3-openssl-base64,remotely-save-native-s3-rclone-base64,remotely-save-native-webdav-none,remotely-save-native-webdav-openssl-base64,remotely-save-native-webdav-rclone-base64,sync-settings-native,sync-driver-native,conflict-review-native bash client/tests/e2e/run.sh'
```

Native app origins are ordinary local-domain HTTP with secure=false. The existing
suite records every selected child's actual exit and timeout state, including
shared native controls. Each backend/codec variant owns its fixture and retains
the existing 120-second child bound. The shared finalizer attempts each owned
cleanup even when diagnostics fail, preserving the original case error.

These are targeted local checks. CI owns the full browser/static/server/client/
build/cold-load and serial timing gates; a local targeted run does not claim them.

Native round trips keep remote visibility and host acknowledgement as separate
observations. After checking the automatic editor export at the real remote
consumer, `driver-export-owner.mjs` reads the fixture's hub database read-only and
waits for the matching current file version and this peer's settled native receipt.
Only then does the case start another external edit. A sent version marked
`uncertain` is not acknowledgement, even when its bytes are already visible.
Both Remotely Save and the generic sync-driver native case share that observer.

`driver_export_owner_test.ts` checks this phase boundary, peer/version binding,
absence and asynchronous HTTP gating. The opt-in WebDAV-none control holds its
post-PUT verification GET; the original early external write produces a stale-base
conflict, while the owner-qualified case completes a clean import/editor reload.
The control retains `export-control.json` with value-free ownership/version facts
and fixture change/conflict metadata, without the vault HMAC secret.

```sh
timeout 600 .devcontainer/run.sh --browser --run-dir "$RUNS/remotely-export-owner" -- bash -lc 'timeout 120 deno task build:client && timeout 360 env RS_NATIVE_EXPORT_CONTROL=1 GLOBNOTES_E2E_CONCURRENCY=2 GLOBNOTES_E2E_ARTIFACTS=/artifacts/native GLOBNOTES_E2E_CASES=sync-driver-native,remotely-save-native-s3-rclone-base64,remotely-save-native-webdav-none,remotely-save-native-webdav-openssl-base64 bash client/tests/e2e/run.sh'
```

### Conflict inbox

Conflict lifecycle/read coverage lives in `tests/hub_conflicts_test.ts` and
`tests/hub_conflict_api_test.ts`: automatic schema migration, persistent revisions,
conditional closure, pre-batch member renames, deletion scrubbing, vault scoping,
read filtering and exact raw-byte comparison/preview bounds. `hub_changes_test.ts`
checks metadata-only invalidations, polling and shared stream cleanup. Client
`vault-changes.test.js` and `vault-changes-transport.test.js` cover independent
metadata cursors, reconnect/reset snapshots and SSE/poll translation. Run these
through `.devcontainer/run.sh`; browser acceptance uses the HTTP domain above.

The poll-owner/transport tests also prove unchanged revisions cause no repeated
healthy list/detail reads, lower revisions invalidate, real reconnects and page
lifetime resumes refresh, and failed consumer reads recover without a revision
change. `read-retry.test.js` covers bounded backoff, hidden-page pauses,
retirement, and which failures are passing ones as `api.js` reports them; comparison tests retain draft/review
authority during recovery. The inbox native case counts actual HTTP list/detail
requests over three unchanged polls with a comparison open, then observes
metadata-only closure in the comparison and inbox.

`client/tests/conflict-inbox.test.js` covers the shared list/badge lifetime,
subscription-before-read, coalesced invalidations, file-before-record order,
retired accounts and stale/error counts. `conflict-resolution-controller.test.js`
covers URL-selected paired reads, late replies, explicit review and outside
closure. `conflict-navigation.test.js` checks copy lookup and prefixed file URLs;
`conflict-views.test.js` covers escaped source, shared panels, status labels and
badge rendering. The note controller test preserves dirty-editor departure when
Review conflict chooses a route.

`tests/hub_conflict_resolution_test.ts` drives all four resolution effects on
real files, both required bases, stale keeper/loser/rename, concurrent decisions,
guard cancellation and authority waits, hidden/foreign records, exact binary and
large bodies, partial replacement/removal/reconciliation, index/cache/facts and
asynchronous displacement admission. `hub_conflict_api_test.ts` also checks the
real HTTP routes through disk and ordinary note consumers. The writer registry
lists the operation and endpoint as pair-of-version-bases writers with stale
refusal; every action's missing/stale base coverage lives in the resolution test.

`conflict-resolution-actions.test.js` drives captured pair bases, destructive
confirmations, single-wire ownership, stale review, unknown/partial/malformed
responses, observation deadlines, late receipts, exact authentication retry,
recovered drafts and shared departure/session decisions. It also exercises
closure-before-receipt and read-before-ack ordering. `conflict-drafts.test.js`
checks namespacing, local/session selection and ownership-safe acknowledgement.
`unload-guard.test.js` checks that retiring one claim cannot clear another owner.

The native suite selects `conflict-inbox-native`, `conflict-resolution-native`
and `conflict-review-native`. These use actual overlapping saves and disk changes,
native input, both rendered source consumers, ordinary note reads and real file
effects. They cover the editor Review link, dirty departure, every choice,
metadata-only polling, prefix/direct routes, read-only comparison, stale versions,
another browser's closure and a lost reply after actual server effects. Working
captures and geometry remain in the run artifacts, not in the repository.
Native Back/Forward and Logout cancellation retain URL, credentials and merge
text. Desktop/narrow/pinned layouts measure shared header boundaries, icon gaps,
source foreground equality, long-path titles and action containment.
Outside-deletion browser latency is recorded with shared-bound readiness, rather
than an ad hoc deadline. `tests/timing/hub_conflict_invalidation_test.ts` separately
asserts the 3-second watcher-to-closed-metadata publication budget using the
existing hub fixture; it does not claim to time browser rendering.

Final acceptance uses the same full browser and separate serial timing modes as
CI, from the source checkout through the launcher on the authorized execution
target:

```sh
timeout 3600 .devcontainer/run.sh --browser --run-dir "$RUNS/final-gate" -- bash scripts/gates.sh --all --browser
timeout 1800 .devcontainer/run.sh --run-dir "$RUNS/final-timing" -- bash scripts/gates.sh --timing
```

Set `RUNS` to a fresh disk-backed project evidence directory outside the repository.
These commands launch all runtimes and captures in the container, never directly
on the host. Inspect actual child exits and timeout flags, not printed success
words. Browser app origins remain ordinary local HTTP with secure=false.

| # | Run | Where |
|---|---|---|
| 1 | Commit check | `~/TemporaryFiles/globnotes/validation/<stamp>-pre-commit-<tree12>/`: `tree.txt`, `base.txt`, `run/logs/` (`staged.z`, `files.z`, `selection.json`, gate logs, `timings.jsonl`, `summary.txt`, launcher logs) and JSON results under `run/artifacts/` |
| 2 | Manual `run.sh` | The `--run-dir` (default `~/.cache/globnotes-run/run.*`) |
| 3 | CI | The job log: every gate's output and its `== gate` header, the summary line |
