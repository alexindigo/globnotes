// SPDX-License-Identifier: LGPL-3.0-only
import { directoryEntries } from "./helpers/directory_names.ts";

/**
 * Test-isolation contract (plans/test-isolation). `deno test --parallel`
 * runs test modules as concurrent workers of one OS process: the process
 * environment, cwd and loopback ports are shared by every module running at
 * the same time and inherited by every child they spawn. These rules keep
 * each test's external resources owned by the shared helpers, so a test
 * cannot reach another test's configuration, state or server — the scan makes
 * a bypass fail the gate instead of flaking later.
 */

import { assertEquals } from "@std/assert";
import * as path from "@std/path";
// The contracts gate discovers parser-negative controls by filename alongside
// this always-on contract (scripts/guard-modules.ts).
import {
  FIXTURE_OWNERSHIP,
  registeredOwnership,
} from "./helpers/ownership_rules.ts";
import {
  CHILD_OWNER,
  familyInventoryErrors,
  inventoryErrors,
  repositoryOwnership,
} from "./helpers/ownership_contract.ts";
import {
  LEGACY_OWNERSHIP,
  OWNERSHIP_FAMILIES,
} from "./helpers/ownership_legacy.ts";
import { SELECTION } from "../client/tests/e2e/legacy-native-suite.mjs";

const ROOT = path.fromFileUrl(new URL("../", import.meta.url));
const SELF = path.fromFileUrl(import.meta.url);

interface Rule {
  id: string;
  /** Files or source directories, relative to the repository root. */
  scopes: string[];
  pattern: RegExp;
  /** Files (relative to the repo root) that own the resource. */
  owners?: string[];
  /** Paths (files or directories, relative to the repo root) the rule does
   * not cover, each with its reason. */
  exempt?: { path: string; reason: string }[];
  /** Individual source lines (trimmed, exact) the rule tolerates, each with
   * its reason. An entry that no longer matches a line fails the rule. */
  allowed?: { file: string; line: string; reason: string }[];
  why: string;
}

/** Lines where a wall-clock bound is part of what the test asserts, or an
 * ambiguous loop kept as is (plans/commit-check notes/readiness-handoff.md). */
const READINESS_ALLOWED: NonNullable<Rule["allowed"]> = [
  {
    file: "client/tests/e2e/autosave-timer.mjs",
    line: "} while (Date.now() - start < timeout);",
    reason:
      "asserted timing: disk() fails when the autosave does not reach disk within its budget (5 s, 7 s for interval mode); the budget is the autosave behaviour under test",
  },
  {
    file: "client/tests/e2e/autosave-timer.mjs",
    line:
      'assert(mutations("readme").length === pauseCount + 1 && Date.now() - pauseStart < 5000, "Pause autosave did not complete once within 5s");',
    reason: "asserted timing: pause autosave completes exactly once within 5 s",
  },
  {
    file: "client/tests/e2e/autosave-timer.mjs",
    line: "while (Date.now() - continuousStart < 6000) {",
    reason:
      "asserted timing: the 6 s continuous-typing window in which pause mode must not write",
  },
  {
    file: "client/tests/e2e/autosave-timer.mjs",
    line: "while (Date.now() - intervalStart < 11500) {",
    reason:
      "asserted timing: the 11.5 s window in which interval mode must write its ticks",
  },
  {
    file: "client/tests/e2e/settings-pending-native.mjs",
    line: "const deadline = Date.now() + 15000;",
    reason:
      "ambiguous, kept as is: pollGate's bound must outlast the product's pending-response window it also waits through (`Date.now() - gate.response.at > 11000`)",
  },
  {
    file: "tests/hub_scanner_test.ts",
    line: "const deadline = Date.now() + 1500;",
    reason:
      "ambiguous, kept as is: the 1.5 s bound tells the 0.05 s fallback interval read at construction from the later 60 s value",
  },
  {
    file: "tests/hub_scanner_test.ts",
    line: "const deadline = Date.now() + 2500;",
    reason:
      "ambiguous, kept as is: the 2.5 s bound tells watcher delivery from the 60 s default periodic scan",
  },
];

/** Server lines that read a raw clock or arm a raw timer outside the
 * observed-time owner (plans/scheduling-tolerance): wall-clock properties and
 * pacing, none of which turns a scheduling stall into a failure. */
const RAW_CLOCK_ALLOWED: NonNullable<Rule["allowed"]> = [
  {
    file: "server/config/vault_binding.ts",
    line: "createdAt: new Date(Date.now()).toISOString(),",
    reason: "persisted binding creation timestamp, not a liveness budget",
  },
  {
    file: "server/auth/identity_sse.ts",
    line: "const timer = setInterval(() => mark(heartbeat), heartbeatMs);",
    reason: "keepalive cadence the server emits; nothing fails when it is late",
  },
  {
    file: "server/auth/identity_sse.ts",
    line: "const remaining = expiresAt - Date.now();",
    reason: "wall clock by design: the stream closes at credential expiry",
  },
  {
    file: "server/auth/identity_sse.ts",
    line: "else expiry = setTimeout(expire, Math.min(remaining, 2147483647));",
    reason: "wall clock by design: the stream closes at credential expiry",
  },
  {
    file: "server/plugins/identity_events.ts",
    line: '() => frame("heartbeat", { at: Date.now() }),',
    reason: "a timestamp in the event frame, not a budget",
  },
  {
    file: "server/plugins/identity_events.ts",
    line: ': frame("invalidate", { at: Date.now(), domain });',
    reason: "a timestamp in the event frame, not a budget",
  },
  {
    file: "server/plugins/lifecycle.ts",
    line: "this.managedWrites.set(filename, { deletedAt: Date.now() });",
    reason: "compared with filesystem mtimes, which are wall-clock times",
  },
  {
    file: "server/notes/file_system.ts",
    line: "const now = performance.now();",
    reason:
      "scan-cache freshness against outside edits; a stall only expires the cache",
  },
  {
    file: "server/search/fts5.ts",
    line:
      "const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));",
    reason: "index batch pacing; never a bound",
  },
  {
    file: "server/plugins/host.ts",
    line: "await new Promise((resolve) => setTimeout(resolve, 5));",
    reason: "disposal poll pacing; the disposal budget itself is observed time",
  },
  {
    file: "server/hub/hub.ts",
    line: "this.#timer = setInterval(() => this.#rescan(), this.#intervalMs);",
    reason: "periodic scan cadence; a late scan is still a scan",
  },
  {
    file: "server/hub/hub.ts",
    line: "this.#debounce = setTimeout(() => {",
    reason: "watcher debounce; pacing only",
  },
  {
    file: "server/plugins/update_checks.ts",
    line: "wall: () => Date.now(),",
    reason:
      "the date of the last daily check, kept over restarts; not a budget",
  },
  {
    file: "server/plugins/update_checks.ts",
    line: "else timer ??= clock.scheduler.setInterval(tick, ROUND_MS);",
    reason: "pacing of the daily check; a late one is still a check",
  },
];

/** Server lines that change files outside any vault: the canonical state
 * directory (excluded from the vault by the hub, docs/hub.md) or the client
 * build. Vault effects belong to server/hub/effects.ts. */
const STATE_WRITES_ALLOWED: NonNullable<Rule["allowed"]> = [
  {
    file: "server/config/file_store.ts",
    line:
      'import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";',
    reason:
      "the configuration filesystem owner uses a nonblocking, read-only descriptor for plugin control files; no write API is imported",
  },
  {
    file: "server/vaults/creation.ts",
    line: "Deno.mkdirSync(path, { mode: 0o700 });",
    reason:
      "Exclusive creation of the reserved, not-yet-registered vault folder; no notes or bundle state are written.",
  },
  {
    file: "server/auth/transaction.ts",
    line: "Deno.removeSync(this.#saved.binding.target);",
    reason:
      "Retire only the exact bound identity journal after the entire participant set installs; the shared publication owner writes every participant.",
  },
  {
    file: "server/hub/drivers/secrets.ts",
    line: "const file = Deno.openSync(this.filename, {",
    reason:
      "mode-0600 driver secret store in canonical host state (M5 sec. 3.7, answers 1 and 2)",
  },
  {
    file: "server/api/endpoints/_/api/brand/post.ts",
    line: "Deno.removeSync(path.join(dir, name));",
    reason: "branding uploads in <state>/brand (server/brand.ts brandDirPath)",
  },
  {
    file: "server/api/endpoints/_/api/brand/post.ts",
    line: "Deno.mkdirSync(dir, { recursive: true });",
    reason: "branding uploads in <state>/brand (server/brand.ts brandDirPath)",
  },
  {
    file: "server/api/endpoints/_/api/brand/post.ts",
    line: "Deno.writeFileSync(",
    reason: "branding uploads in <state>/brand (server/brand.ts brandDirPath)",
  },
  {
    file: "server/config/file_store.ts",
    line: "Deno.mkdirSync(node.location);",
    reason: "stored configuration in the state directory",
  },
  {
    file: "server/config/file_store.ts",
    line: "Deno.removeSync(node.location);",
    reason:
      "rollback only the verified new empty state-root entry when its parent sync fails",
  },
  {
    file: "server/config/file_store.ts",
    line: "if (identity) Deno.openSync(target, { write: true }).close();",
    reason: "stored configuration in the state directory",
  },
  {
    file: "server/config/file_store.ts",
    line: "custody.handle = Deno.openSync(temporary, {",
    reason:
      "exclusively create the stored configuration candidate with immediate store-owned cleanup custody",
  },
  {
    file: "server/config/file_store.ts",
    line: "Deno.writeTextFileSync(temporary, raw);",
    reason: "stored configuration in the state directory",
  },
  {
    file: "server/config/file_store.ts",
    line: "Deno.chownSync(temporary, identity.uid, identity.gid);",
    reason: "stored configuration in the state directory",
  },
  {
    file: "server/config/file_store.ts",
    line: "Deno.chmodSync(temporary, identity.mode & 0o7777);",
    reason: "stored configuration in the state directory",
  },
  {
    file: "server/config/file_store.ts",
    line: "Deno.renameSync(temporary, target);",
    reason: "stored configuration in the state directory",
  },
  {
    file: "server/config/file_store.ts",
    line: "Deno.linkSync(temporary, alias);",
    reason: "preserve the recovery candidate during an identity replacement",
  },
  {
    file: "server/config/file_store.ts",
    line: "Deno.renameSync(alias, target);",
    reason:
      "publish the prepared identity inode without consuming its recovery name",
  },
  {
    file: "server/config/file_store.ts",
    line: "Deno.linkSync(temporary, target);",
    reason: "no-clobber initial state publication in the bound state directory",
  },
  {
    file: "server/config/file_store.ts",
    line: "Deno.removeSync(path.join(location, name));",
    reason:
      "retire orphan candidates in reserved instance scratch under recovery ownership",
  },
  {
    file: "server/config/file_store.ts",
    line: "Deno.mkdirSync(directory, { mode: 0o700 });",
    reason:
      "create the private instance staging directory for identity records",
  },
  {
    file: "server/config/file_store.ts",
    line: "Deno.removeSync(temporary);",
    reason: "stored configuration in the state directory",
  },
  {
    file: "server/helpers.ts",
    line: "Deno.writeTextFileSync(htmlFile, html);",
    reason: "the client build's index.html (client/dist), not a vault",
  },
  {
    file: "server/plugins/source_versions.ts",
    line: "createDirectory: (dir: string) => Deno.mkdir(dir, { mode: 0o700 }),",
    reason:
      "create private stored-version directories in the bound instance metadata root",
  },
  {
    file: "server/plugins/source_versions.ts",
    line:
      "using out = await Deno.open(file, { createNew: true, write: true, mode });",
    reason:
      "exclusively write a plugin version's bytes in its private instance folder",
  },
  {
    file: "server/plugins/source_versions.ts",
    line:
      "removeDirectory: (dir: string) => Deno.remove(dir, { recursive: true }),",
    reason: "discard only the exact unpublished plugin version folder",
  },
  {
    file: "server/plugins/source_versions.ts",
    line: "Deno.removeSync(generation, { recursive: true });",
    reason:
      "delete plugin version folders no record names, before any vault opens",
  },
  {
    file: "server/plugins/data.ts",
    line: "await Deno.mkdir(path.dirname(file), { recursive: true });",
    reason: "plugin settings and private data in the state directory",
  },
  {
    file: "server/plugins/data.ts",
    line: "const temporary = await Deno.makeTempFile({",
    reason: "plugin settings and private data in the state directory",
  },
  {
    file: "server/plugins/data.ts",
    line: "const handle = await Deno.open(temporary, { write: true });",
    reason: "plugin settings and private data in the state directory",
  },
  {
    file: "server/plugins/data.ts",
    line: "Deno.renameSync(temporary, file);",
    reason: "plugin settings and private data in the state directory",
  },
  {
    file: "server/plugins/data.ts",
    line: "await Deno.remove(temporary);",
    reason: "plugin settings and private data in the state directory",
  },
  {
    file: "server/plugins/network_store.ts",
    line: "await Deno.mkdir(path.dirname(file), { recursive: true });",
    reason: "network approvals in <state>/plugin-network",
  },
  {
    file: "server/plugins/network_store.ts",
    line: "const temporary = await Deno.makeTempFile({",
    reason: "network approvals in <state>/plugin-network",
  },
  {
    file: "server/plugins/network_store.ts",
    line: "const handle = await Deno.open(temporary, { write: true });",
    reason: "network approvals in <state>/plugin-network",
  },
  {
    file: "server/plugins/network_store.ts",
    line: "Deno.renameSync(temporary, file);",
    reason: "network approvals in <state>/plugin-network",
  },
  {
    file: "server/plugins/network_store.ts",
    line: "await Deno.remove(temporary);",
    reason: "network approvals in <state>/plugin-network",
  },
  {
    file: "server/search/fts5.ts",
    line: "Deno.renameSync(rebuilt, this.#indexPath);",
    reason:
      "atomic publication of the one-time legacy search index rebuild (Remotely Save answer-3/4)",
  },
  {
    file: "server/search/fts5.ts",
    line: "Deno.removeSync(filename);",
    reason:
      "confined old/stale state-file cleanup for the one-time legacy search index rebuild (Remotely Save answer-3/4)",
  },
];

const RULES: Rule[] = [
  {
    id: "no-process-env-writes",
    scopes: ["tests"],
    pattern: /Deno\.env\.(set|delete)\s*\(/,
    why:
      "tests configure in-process objects with tests/helpers/environment.ts and children through the launcher, never the shared process environment",
  },
  {
    id: "scoped-plugin-manager",
    scopes: ["tests"],
    pattern: /new\s+PluginManager\s*\(/,
    owners: ["tests/helpers/plugin_manager.ts"],
    why:
      "test managers are created by tests/helpers/plugin_manager.ts, which supplies a scoped Environment instead of processEnvironment",
  },
  {
    id: "no-port-probing",
    scopes: ["tests"],
    pattern: /Deno\.listen\s*\(\s*\{[^}]*\bport:\s*0\b/,
    why:
      "a probed-and-released port can be taken before the child binds it; servers bind port 0 themselves and report the port (tests/helpers/boot.ts)",
  },
  {
    id: "single-port-owner",
    scopes: ["tests"],
    pattern: /GLOBNOTES__SERVER_PORT\b/,
    owners: ["tests/helpers/boot.ts"],
    why:
      "only the server launcher (tests/helpers/boot.ts) sets a server's port",
  },
  {
    id: "no-fixed-tmp-paths",
    scopes: ["tests"],
    pattern: /["'`]\/tmp\//,
    why:
      "fixed shared paths can carry another run's data; tests create owned temp dirs (servers also refuse a cwd inside the checkout, tests/helpers/boot.ts)",
  },
  {
    id: "unique-remote-module-urls",
    scopes: ["tests"],
    // Dynamic `import("http...")` and static `import ... from "http..."` /
    // `import "http..."` alike: both are resolved through the module cache.
    pattern:
      /(?:\bimport\s*\(\s*|\bfrom\s+|\bimport\s+)['"`]https?:\/\/(?![^'"`]*\$\{modules\})/,
    why:
      "remote modules, imported dynamically or statically, are cached by URL in the shared, persistent DENO_DIR; fixtures serve them under a per-fixture path (`${modules}`) so no run is answered from another run's cache",
  },
  {
    id: "single-process-env-owner",
    scopes: ["server"],
    pattern: /Deno\.env\b/,
    owners: ["server/environment.ts"],
    why:
      "server/environment.ts is the process-env owner; consumers and logger receive configuration inputs",
  },
  {
    id: "observed-time-owner",
    scopes: ["server"],
    pattern: /\b(?:Date|performance)\.now\(\)|\bset(?:Timeout|Interval)\s*\(/,
    owners: ["server/observed_time.ts"],
    exempt: [{
      path: "server/plugins/worker_entry.ts",
      reason:
        "worker side: the heartbeat producer and plugin-managed timers; the host decides liveness",
    }],
    allowed: RAW_CLOCK_ALLOWED,
    why:
      "liveness and deadline checks measure observed time through server/observed_time.ts (processClock / ObservedClock), so a stall of this process is not blamed on a plugin or an operation. A raw clock read or timer is a wall-clock property or pacing, listed in RAW_CLOCK_ALLOWED with its reason",
  },
  {
    id: "single-vault-writer",
    scopes: ["server"],
    pattern:
      /\bDeno\.(?:writeFile|writeTextFile|rename|remove|mkdir|copyFile|truncate|link|symlink|chmod|chown|utime|makeTempFile|makeTempDir|create)(?:Sync)?\s*\(|\bDeno\.open(?:Sync)?\s*\([^)]*?\b(?:write|append|create|createNew|truncate)\s*:\s*true|["']node:fs(?:\/promises)?["']/,
    owners: ["server/hub/effects.ts"],
    allowed: STATE_WRITES_ALLOWED,
    why:
      "every vault effect goes through the hub gate: server/hub/effects.ts performs it only under a gate pass (base checked, versioning offered, hub recorded). Lines elsewhere may write only the canonical state directory or the client build, listed in STATE_WRITES_ALLOWED with their reason",
  },
  {
    id: "single-vault-reader",
    scopes: [
      "server/notes/file_system.ts",
      "server/notes/operations.ts",
      "server/files/file_serving.ts",
      "server/search/fts5.ts",
      "server/metadata/projection.ts",
      "server/hub/scanner.ts",
      "server/hub/conflicts.ts",
      "server/hub/browser_changes.ts",
      "server/hub/drivers/paths.ts",
      "server/hub/subscribers.ts",
    ],
    pattern:
      /\bDeno\s*(?:\.\s*(?:readFile|readTextFile|readDir|stat|lstat|open|realPath)(?:Sync)?\b|\[\s*["'`](?:readFile|readTextFile|readDir|stat|lstat|open|realPath)(?:Sync)?["'`]\s*\])|["'`](?:jsr:)?@std\/fs(?:@[^/"'`]+)?(?:\/walk(?:\.ts)?)?["'`]/,
    allowed: [{
      file: "server/search/fts5.ts",
      line: "if (!Deno.statSync(stateDir).isDirectory) {",
      reason: "The search indexer owns its separate SQLite state directory.",
    }],
    why: "Vault content and tracked file reads use the owning VaultFs.",
  },
  {
    id: "single-gate-pass-owner",
    scopes: ["server", "tests"],
    pattern: /\bwithGatePass\s*\(/,
    owners: ["server/hub/gate.ts", "server/hub/effects.ts"],
    why:
      "only the hub gate (server/hub/gate.ts) opens effect passes, after the writer's base was checked; tests go through HubGate.apply too",
  },
  {
    id: "plugin-source-reader-callers",
    scopes: ["server"],
    pattern: /\b(?:readRegistry|readPluginReview|readPluginFiles)\b/,
    owners: [
      "server/plugins/sources/reader.ts",
      "server/plugins/vault_sources.ts",
      "server/plugins/update_checks.ts",
    ],
    allowed: [
      "function readRegistry(saved: StoredConfigSnapshot): RegistryState {",
      "state = readRegistry(saved);",
    ].map((line) => ({
      file: "server/vaults/registry.ts",
      line,
      reason: "the vault registry's own file, not a plugin source",
    })),
    why:
      "a plugin source is contacted only for an Admin's request (server/plugins/vault_sources.ts) or by the daily check of vaults that turned it on (server/plugins/update_checks.ts). A fresh install sends nothing by itself",
  },
  {
    id: "single-readiness-bound",
    scopes: ["tests", "client/tests/e2e"],
    // Deadline arithmetic (`deadline = Date.now() + n`, also inside
    // Math.min/max) and elapsed-time loop bounds (`Date.now() - start < n`).
    pattern:
      /[=:]\s*(?:Math\.(?:min|max)\([^;]*)?\b(?:Date|performance)\.now\(\)\s*\+|\b(?:Date|performance)\.now\(\)\s*-\s*\w+\s*<=?/,
    owners: ["tests/helpers/wait.ts"],
    exempt: [{
      path: "tests/timing",
      reason:
        "timing-budget tests: the bound is the asserted property (phase-1 decision row 6); they run serially",
    }],
    allowed: READINESS_ALLOWED,
    why:
      "readiness waits go through waitUntil (tests/helpers/wait.ts): one bound, terminal states fail at once, the last observed state is reported. A bound that is the asserted property lives in tests/timing/ or is listed in READINESS_ALLOWED with its reason",
  },
];

const SOURCE = /\.(ts|js|mjs)$/;

function* sources(dir: string): Generator<string> {
  for (const entry of directoryEntries(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory) {
      if (entry.name === "node_modules" || entry.name === "client") continue;
      yield* sources(full);
    } else if (entry.isFile && SOURCE.test(entry.name)) yield full;
  }
}

const within = (relative: string, prefix: string) =>
  relative === prefix || relative.startsWith(prefix + path.SEPARATOR);

/** Where `pattern` matches in a file's text, one entry per line a match
 * starts on. The pattern runs over the whole text, not line by line: a
 * construct the formatter (or a fixture's template string) splits across
 * lines, such as `import(\n  "http://..."\n)` or a multi-line
 * `Deno.listen({ ... })`, is still found. Each match is reported at, and
 * allowlisted by, the trimmed text of the line it starts on. */
function matches(
  pattern: RegExp,
  text: string,
): { line: number; text: string }[] {
  const lines = text.split("\n");
  const global = new RegExp(
    pattern.source,
    pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g",
  );
  const found = new Map<number, string>();
  for (const match of text.matchAll(global)) {
    const line = text.slice(0, match.index).split("\n").length;
    found.set(line, lines[line - 1].trim());
  }
  return [...found].map(([line, text]) => ({ line, text }));
}

/** The rule's violations, plus allowlist entries that matched nothing. */
async function scan(rule: Rule): Promise<string[]> {
  const violations: string[] = [];
  const used = new Set<number>();
  for (const scope of rule.scopes) {
    const target = path.join(ROOT, scope);
    for (const file of SOURCE.test(scope) ? [target] : sources(target)) {
      const relative = path.relative(ROOT, file);
      if (file === SELF || rule.owners?.includes(relative)) continue;
      if (rule.exempt?.some((entry) => within(relative, entry.path))) continue;
      const text = await Deno.readTextFile(file);
      for (const { line, text: start } of matches(rule.pattern, text)) {
        const allowed = rule.allowed?.findIndex((entry) =>
          entry.file === relative && entry.line === start
        ) ?? -1;
        if (allowed >= 0) {
          used.add(allowed);
        } else violations.push(`${relative}:${line}: ${start}`);
      }
    }
  }
  rule.allowed?.forEach((entry, index) => {
    if (!used.has(index)) {
      violations.push(`stale allowlist entry ${entry.file}: ${entry.line}`);
    }
  });
  return violations;
}

const rule = (id: string) => RULES.find((entry) => entry.id === id)!.pattern;

/** Only these reviewed HTTP/browser expressions may retain URL encoding. Every
 * other pathname access needs review, including aliases of file URLs. */
const URL_PATH_USES = [
  {
    name: "browser location paths",
    pattern: /\b(?:window\s*\.\s*)?location\s*\.\s*pathname\b/g,
  },
  {
    name: "HTTP request and captured network response paths",
    pattern:
      /\bnew\s+URL\(\s*(?:(?:\w+\.)*request\.(?:_raw\.)?url|row\.url)\s*\)\s*\.\s*pathname\b/g,
  },
  {
    name: "browser hyperlink and saved editor URL paths",
    pattern:
      /\bnew\s+URL\(\s*(?:location\.href|link\.href|window\.__gpsEditorUrl)\s*\)\s*\.\s*pathname\b/g,
  },
  {
    name: "named HTTP routing and remote-provider URL variables",
    files: [
      "server/main.ts",
      "server/vaults/routes.ts",
      "tests/remotely_save_providers_test.ts",
      "tests/helpers/remotely_save_remote.ts",
      "tests/helpers/memory_remote.ts",
      "tests/fixtures/plugins/globnotes-test-driver/driver.js",
      "tests/interop/remotely_save_reference.mjs",
      "client/tests/e2e/conflict-inbox-native.mjs",
      "client/tests/e2e/background-connections-native.mjs",
      "client/tests/e2e/settings-restart-fixture.mjs",
      "client/tests/e2e/plugin-review-repairs.mjs",
    ],
    pattern: /\burl\s*\.\s*pathname\b/g,
  },
  {
    name: "WebDAV HTTP base and response href paths",
    files: ["tests/interop/remotely_save_reference.mjs"],
    pattern: /\b(?:base|new\s+URL\(item\.href,\s*base\))\s*\.\s*pathname\b/g,
  },
  {
    name: "HTTP-origin validator result",
    files: ["client/tests/e2e/http-origin.test.js"],
    pattern: /assertHttpTestUrl\(`http[^\n]+?fake\(\)\)\s*\.\s*pathname\b/g,
  },
];

function filePathnameSites(file: string, text: string) {
  const lines = text.split("\n");
  for (const allowed of URL_PATH_USES) {
    if (allowed.files && !allowed.files.includes(file)) continue;
    // An exception owns the complete receiver, never a suffix of another
    // object's member (including whitespace and optional chaining).
    const complete = new RegExp(
      `(?<![\\w$]|\\.\\s*)(?:${allowed.pattern.source})`,
      allowed.pattern.flags,
    );
    // Mask only the named expression, not its whole line or file; keep lines.
    text = text.replace(
      complete,
      (expression) => expression.replace(/[^\n]/g, " "),
    );
  }
  return matches(/\.\s*pathname\b/, text).map((site) => ({
    line: site.line,
    text: lines[site.line - 1].trim(),
  }));
}

Deno.test("isolation contract: filesystem paths use fromFileUrl, not URL pathname", async () => {
  for (
    const sample of [
      'repositorySources(new URL("../", import.meta.url).pathname);',
      "const file = new URL(import.meta.url); read(file.pathname);",
      'read(new URL("file:///checkout%20space/VERSION").pathname);',
      "const url = new URL(import.meta.url); read(url.pathname);",
      "const holder = { location: new URL(import.meta.url) }; read(holder.location.pathname);",
      "read(holder.window.location.pathname);",
      "read(holder . location.pathname);",
      "read(holder . window . location.pathname);",
      "read(holder?.location.pathname);",
      "read($location.pathname);",
    ]
  ) {
    assertEquals(filePathnameSites("tests/bad.ts", sample), [
      { line: 1, text: sample },
    ]);
  }
  assertEquals(
    filePathnameSites(
      "tests/bad.ts",
      'read(new URL("../",\n import.meta.url)\n .pathname);',
    ),
    [{ line: 3, text: ".pathname);" }],
  );
  const besideHttp = "url.pathname; read(new URL(import.meta.url).pathname);";
  assertEquals(filePathnameSites("server/main.ts", besideHttp), [
    { line: 1, text: besideHttp },
  ]);
  for (
    const [file, sample] of [
      ["server/main.ts", "read(holder.url.pathname);"],
      [
        "tests/interop/remotely_save_reference.mjs",
        "read(holder.base.pathname);",
      ],
    ]
  ) {
    assertEquals(filePathnameSites(file, sample), [{ line: 1, text: sample }]);
  }
  assertEquals(
    filePathnameSites(
      "tests/good.ts",
      'read(fromFileUrl(new URL("../", import.meta.url)));',
    ),
    [],
  );
  assertEquals(
    filePathnameSites(
      "tests/good.ts",
      "new URL(request.url).pathname; location.pathname; window.location.pathname; window . location . pathname;",
    ),
    [],
  );
  const violations: string[] = [];
  for (const scope of ["server", "tests", "client/tests", "scripts"]) {
    for (const file of sources(path.join(ROOT, scope))) {
      if (file === SELF) continue;
      const relative = path.relative(ROOT, file);
      for (
        const site of filePathnameSites(relative, await Deno.readTextFile(file))
      ) {
        violations.push(`${relative}:${site.line}: ${site.text}`);
      }
    }
  }
  assertEquals(
    violations,
    [],
    "Use fromFileUrl for filesystem paths; name genuine HTTP/browser paths in URL_PATH_USES",
  );
});

Deno.test("isolation contract: rules see constructs split across lines", () => {
  const remote = rule("unique-remote-module-urls");
  const lines = (text: string) => matches(remote, text).map((m) => m.line);
  // A long dynamic import the formatter breaks after `import(`.
  assertEquals(lines('x;\nawait import(\n  "http://h:1/module.js",\n);'), [2]);
  // A static import whose `from` and URL are on separate lines.
  assertEquals(lines('import {\n  value,\n} from\n  "http://h:1/m.js";'), [3]);
  assertEquals(lines("import\n  'https://h:1/side-effect.js';"), [1]);
  // A per-fixture module path is still accepted when split.
  assertEquals(
    lines("await import(\n  `http://${authority}${modules}/module.js`,\n);"),
    [],
  );
  assertEquals(
    matches(
      rule("no-port-probing"),
      'Deno.listen({\n  hostname: "127.0.0.1",\n  port: 0,\n});',
    ),
    [{ line: 1, text: "Deno.listen({" }],
  );
});

Deno.test("isolation contract: single-vault-reader rejects raw reads and walk imports", () => {
  const bypass = [
    `import { walk } from "@std/fs/walk";`,
    "const read = Deno.readTextFileSync;",
    `const stat = Deno["lstatSync"];`,
    `const file = fs.readText("note.md", "content");`,
  ];
  assertEquals(matches(rule("single-vault-reader"), bypass.join("\n")), [
    { line: 1, text: bypass[0] },
    { line: 2, text: bypass[1] },
    { line: 3, text: bypass[2] },
  ]);
});

for (const rule of RULES) {
  Deno.test(`isolation contract: ${rule.id}`, async () => {
    assertEquals(await scan(rule), [], `${rule.id}: ${rule.why}`);
  });
}

Deno.test("isolation contract: parsed single-child-launcher and finite legacy inventory", async () => {
  const { sources, coverage } = await repositoryOwnership(
    ROOT,
    FIXTURE_OWNERSHIP,
  );
  const files = new Set(sources.map((source) => source.file));
  const sites = registeredOwnership(sources);
  assertEquals(sources.map((source) => source.file), coverage.files);
  assertEquals(
    sources.some((source) => source.file === CHILD_OWNER),
    true,
    "declared launcher must be covered",
  );
  assertEquals(
    sites.filter((site) => site.file === CHILD_OWNER),
    [],
    "owner may acquire only its registered direct capabilities",
  );
  assertEquals(
    sources.some((source) => source.file.startsWith("client/tests/e2e/")),
    true,
    "native tree must be parsed",
  );
  assertEquals(inventoryErrors(sites, LEGACY_OWNERSHIP, files), []);
  const nativeCases = new Set(
    SELECTION.map(([name]) => `client/tests/e2e/${name}.mjs`),
  );
  // Consumers stay after sites migrate. Native manifest entries name runnable
  // registry families, never a helper masquerading as an executable case.
  assertEquals(
    familyInventoryErrors(
      LEGACY_OWNERSHIP,
      OWNERSHIP_FAMILIES,
      files,
      nativeCases,
    ),
    [],
  );
});
