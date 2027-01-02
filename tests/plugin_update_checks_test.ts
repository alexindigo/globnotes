// SPDX-License-Identifier: LGPL-3.0-only
/** The daily check of plugin sources, against real git. Time is the test's. */
import { assertEquals } from "@std/assert";
import type { VaultServices } from "../server/vaults/services.ts";
import { directoryNames } from "./helpers/directory_names.ts";
import { observeDurability } from "./helpers/durability.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import { fixtureScope } from "./helpers/fixture_scope.ts";
import { gitHttpServer, type GitServer } from "./helpers/git_http_server.ts";
import {
  commitFiles,
  emptyRepository,
  type Files,
  repositoriesRoot,
} from "./helpers/git_repositories.ts";
import { pluginPackage } from "./helpers/plugin_package.ts";
import {
  installPlugin,
  type ServerStart,
  setEnabled,
  type StartVaults,
  until,
  withServerStarts,
} from "./helpers/plugin_start.ts";
import { DAY, HOUR, MINUTE, UpdateClock } from "./helpers/update_clock.ts";
import { bounded } from "./helpers/worker_liveness.ts";

const ROUND = 15 * MINUTE;
const RECORD = "plugin-source-checks.json";

interface Version {
  version: string;
  listed?: Record<string, unknown>;
  manifest?: Record<string, unknown>;
  files?: Files;
}
type Listing = Record<string, string | Version>;
/** A source that lists these plugins, which have browser code only. */
function sourceOf(listing: Listing): Files {
  const rows = Object.entries(listing).map(([id, row]) => ({
    id,
    ...typeof row === "string" ? { version: row } : row,
  }));
  return {
    "registry.json": JSON.stringify({
      version: 1,
      plugins: rows.map(({ id, version, listed }) => ({
        id,
        name: id,
        version,
        author: "Tomas",
        description: "A plugin of a test.",
        ...listed,
      })),
    }),
    ...Object.fromEntries(
      rows.flatMap(({ id, version, manifest, files }) =>
        Object.entries({
          "manifest.json": JSON.stringify({ id, version, ...manifest }),
          "client.js": `export const version = ${JSON.stringify(version)};`,
          ...files,
        }).map(([file, text]) => [`${id}/${file}`, text])
      ),
    ),
  };
}

interface Checks extends StartVaults {
  clock: UpdateClock;
  git: GitServer;
  push(listing: Listing, source?: string): Promise<string>;
}
type CheckStart = (f: Checks) => Promise<void>;
/** Several starts of one server whose sources are real repositories. `gone`
 * is a source without a repository. */
function withChecks(
  sources: Record<string, Listing>,
  starts: (
    | CheckStart
    | Omit<ServerStart, "run"> & { clock?: UpdateClock; run: CheckStart }
  )[],
  names = ["alpha", "beta"],
): Promise<void> {
  return fixtureScope(async (scope) => {
    const root = await repositoriesRoot(scope);
    const directories = new Map<string, string>();
    const push: Checks["push"] = (listing, source = "official") =>
      commitFiles(directories.get(source)!, sourceOf(listing));
    for (const [name, listing] of Object.entries(sources)) {
      directories.set(name, await emptyRepository(root, `${name}.git`));
      await push(listing, name);
    }
    const git = await gitHttpServer(scope, root);
    const env = {
      GLOBNOTES__PLUGINS_ALLOWEDSOURCES: [...directories.keys()].join(","),
      ...Object.fromEntries(
        [...directories.keys()].map((name) => [
          `GLOBNOTES__PLUGINS_SOURCES_${name.toUpperCase()}_URL`,
          git.url(`${name}.git`),
        ]),
      ),
    };
    await withServerStarts(
      names,
      starts.map((given) => {
        const start = typeof given === "function" ? { run: given } : given;
        const clock = start.clock ?? new UpdateClock();
        return {
          ...start,
          env: (root) => ({ ...env, ...start.env?.(root) }),
          updateClock: clock,
          run: (f) => start.run({ ...f, clock, git, push }),
        };
      }),
    );
  });
}

const none = { network: [], imports: [] };
/** What an Admin's buttons do: browse, review and install. */
async function install(
  f: Checks,
  bundle: VaultServices,
  id: string,
  source = "official",
) {
  const { pluginSources } = bundle, { signal } = new AbortController();
  const { commit } = await pluginSources.browse(source, signal);
  const { expected, shown } = await pluginSources.reviewDownload(
    { source, commit, id },
    signal,
  );
  return await pluginSources.install(
    f.admin(bundle),
    { source, commit, id, expected, accepted: null, allow: none, shown },
    signal,
  );
}
/** Turn a plugin on, and install it before if no vault did. */
async function use(
  f: Checks,
  bundle: VaultServices,
  id: string,
  source?: string,
) {
  const before = f.services.sourceVersions.snapshot()
    .find((plugin) => plugin.id === id)?.versions.at(-1);
  const { fingerprint } = before ?? await install(f, bundle, id, source);
  await f.accept(bundle, id, fingerprint);
}
/** An Admin's switch. Returns once the vault has followed it. */
async function automatic({ plugins }: VaultServices, on = true) {
  const { policy } = plugins;
  await policy.setAutoUpdate(on, policy.selection().metadata, () => {});
  await settled({ plugins });
}
const settled = ({ plugins }: Pick<VaultServices, "plugins">) =>
  plugins.changeVersion(() => Promise.resolve());
const stored = ({ services }: StartVaults) =>
  Object.fromEntries(
    services.sourceVersions.snapshot().map(({ id, versions }) => [
      id,
      versions.map(({ version }) => version),
    ]),
  );
const runs = ({ plugins }: VaultServices, id: string) =>
  plugins.installed.plugin(id)?.manifest?.version;
/** The repositories asked since `from`, without repeats in a row. */
const asked = ({ git }: Checks, from = 0) =>
  git.requests.slice(from).map((request) => request.split("/")[1])
    .filter((name, at, all) => name !== all[at - 1])
    .map((name) => name.replace(".git", ""));
const recordFile = ({ instancePath }: StartVaults) =>
  `${instancePath}/${RECORD}`;
const attempts = (f: StartVaults) =>
  JSON.parse(Deno.readTextFileSync(recordFile(f))).sources;
const warnings = ({ starts }: StartVaults) =>
  starts.lines.filter((line) => /plugin source/i.test(line));
const sourcesOf = async ({ plugins }: VaultServices) =>
  (await plugins.catalog()).sources;

Deno.test("daily check: while no vault turned it on, there is no timer and no request", () =>
  withChecks({ official: { first: "1.0.0", second: "1.0.0" } }, [
    async (f) => {
      const { bundles: [alpha, beta], clock, git } = f;
      await f.activate();
      await clock.pass(2 * DAY);
      assertEquals(git.requests, []);
      await use(f, alpha, "first");
      await use(f, beta, "first");
      const installing = git.requests.length;
      await clock.pass(2 * DAY);
      await f.push({ first: "2.0.0", second: "1.0.0" });
      // Turned off is off too.
      await automatic(alpha, false);
      await f.services.closeVault(f.ids[0]);
      await clock.pass(2 * DAY);
      await f.services.open(f.ids[0]);
      await f.services.activate(f.ids[0]);
      await clock.pass(2 * DAY);
      assertEquals(git.requests.length, installing);
      // Only what this button asks for, and nothing after it.
      await install(f, beta, "second");
      const again = git.requests.length;
      await install(f, beta, "first");
      const perInstall = git.requests.length - again;
      assertEquals(again - installing, perInstall);
      await clock.pass(2 * DAY);
      assertEquals(git.requests.length, again + perInstall);
      assertEquals(clock.created, 0);
      assertEquals(directoryNames(f.instancePath).includes(RECORD), false);
      assertEquals(await sourcesOf(alpha), [{ id: "official", usable: true }]);
    },
    async (f) => {
      const before = f.git.requests.length;
      await f.activate();
      await f.clock.pass(2 * DAY);
      assertEquals(f.git.requests.length, before);
      assertEquals(f.clock.created, 0);
      assertEquals(directoryNames(f.instancePath).includes(RECORD), false);
    },
  ]));

/** What takes the last wanted plugin away, and what brings it back. */
const unwanted: Record<string, {
  end(f: Checks): unknown;
  again?(f: Checks): unknown;
}> = {
  "the setting is turned off": {
    end: ({ bundles: [alpha] }) => automatic(alpha, false),
    again: ({ bundles: [alpha] }) => automatic(alpha),
  },
  "the plugin is turned off": {
    end: ({ bundles: [alpha] }) => setEnabled(alpha, "first", false),
    again: ({ bundles: [alpha] }) => setEnabled(alpha, "first", true),
  },
  "a folder hides the plugin": {
    end({ instancePath, bundles: [{ plugins }] }) {
      installPlugin(instancePath, "first", {}, { "client.js": "export {};" });
      plugins.installed.refresh();
    },
    again({ instancePath, bundles: [{ plugins }] }) {
      Deno.removeSync(`${instancePath}/plugins/first`, { recursive: true });
      plugins.installed.refresh();
    },
  },
  "the vault closes": {
    end: ({ services, ids: [alpha] }) => services.closeVault(alpha),
    async again({ services, ids: [alpha] }) {
      await services.open(alpha);
      await services.activate(alpha);
    },
  },
};
for (const [name, { end, again }] of Object.entries(unwanted)) {
  Deno.test(`daily check: the timer ends when ${name}, and comes back with it`, () =>
    withChecks({ official: { first: "1.0.0" } }, [async (f) => {
      const { bundles: [alpha], clock } = f;
      await f.activate();
      await automatic(alpha);
      assertEquals(clock.timers.size, 0);
      await use(f, alpha, "first");
      await settled(alpha);
      assertEquals([clock.timers.size, clock.created], [1, 1]);
      const before = f.git.requests.length;
      await end(f);
      await until(() => clock.timers.size === 0, name);
      await clock.pass(2 * DAY);
      assertEquals(f.git.requests.length, before);
      await again!(f);
      await until(() => clock.timers.size === 1, `the end of: ${name}`);
      await clock.pass(ROUND);
      assertEquals(asked(f, before), ["official"]);
    }]));
}

for (
  const [name, env] of Object.entries({
    "is not allowed any more": { GLOBNOTES__PLUGINS_ALLOWEDSOURCES: "lab" },
    "has no address any more": {
      GLOBNOTES__PLUGINS_SOURCES_OFFICIAL_URL: undefined,
    },
  })
) {
  Deno.test(`daily check: a source that ${name} is never asked`, () =>
    withChecks({ official: { first: "1.0.0" } }, [async (f) => {
      await f.activate();
      await use(f, f.bundles[0], "first");
      await automatic(f.bundles[0]);
    }, {
      env: () => env,
      async run(f) {
        const before = f.git.requests.length;
        await f.activate();
        await settled(f.bundles[0]);
        await f.clock.pass(2 * DAY);
        assertEquals(
          [f.git.requests.length, f.clock.created],
          [before, 0],
        );
        for (const source of await sourcesOf(f.bundles[0])) {
          assertEquals([source.usable, "lastCheck" in source], [false, false]);
        }
      },
    }]));
}

Deno.test("daily check: stores what is newer and wanted, and the vault that wants it takes it", () =>
  withChecks({
    official: {
      first: "1.0.0",
      second: "1.0.0",
      third: "1.0.0",
      same: "1.0.0",
    },
  }, [async (f) => {
    const { bundles: [alpha, beta], clock, git } = f;
    await f.activate();
    for (const id of ["first", "third", "same"]) await use(f, alpha, id);
    for (const id of ["first", "second"]) await use(f, beta, id);
    await automatic(alpha);
    assertEquals(await sourcesOf(alpha), [
      { id: "official", usable: true, lastCheck: null },
    ]);
    await f.push({
      first: "2.0.0",
      // Nobody who wants updates uses it.
      second: "2.0.0",
      third: { version: "2.0.0", listed: { minAppVersion: "999.0.0" } },
      same: "1.0.0",
      fourth: "1.0.0",
    });
    const before = git.requests.length;
    await clock.pass(ROUND);
    const checked = git.requests.length - before;
    await settled(alpha);
    assertEquals(stored(f), {
      first: ["1.0.0", "2.0.0"],
      second: ["1.0.0"],
      third: ["1.0.0"],
      same: ["1.0.0"],
    });
    assertEquals([runs(alpha, "first"), runs(beta, "first")], [
      "2.0.0",
      "1.0.0",
    ]);
    const at = "2027-01-10T08:15:00.000Z";
    assertEquals([await sourcesOf(alpha), await sourcesOf(beta)], [
      [{ id: "official", usable: true, lastCheck: { at, failure: null } }],
      [{ id: "official", usable: true }],
    ]);
    // With nothing new, only the registry is read.
    await clock.pass(DAY);
    const again = git.requests.length - before - checked;
    await alpha.pluginSources.browse("official", new AbortController().signal);
    assertEquals(git.requests.length - before - checked - again, again);
    assertEquals(warnings(f), []);
  }]));

Deno.test("daily check: a version that wants more is stored, not run, and reviewed without a download", () =>
  withChecks({ official: { first: "1.0.0" } }, [async (f) => {
    const { bundles: [alpha], clock, git } = f;
    await f.activate();
    await use(f, alpha, "first");
    await automatic(alpha);
    await f.push({
      first: { version: "2.0.0", files: { "styles.css": "a {}" } },
    });
    await clock.pass(ROUND);
    await settled(alpha);
    const before = git.requests.length;
    const row = (await alpha.plugins.catalog()).plugins
      .find(({ id }) => id === "first")!;
    const { fingerprint } = row.source!.review!;
    assertEquals([row.version, row.source!.review], [
      "1.0.0",
      { version: "2.0.0", fingerprint },
    ]);
    const review = await alpha.pluginSources.reviewStored({
      id: "first",
      fingerprint,
    });
    assertEquals([review.version, review.more], ["2.0.0", [
      { kind: "browser-code", part: "styles" },
    ]]);
    assertEquals(git.requests.length, before);
  }]));

/** Two sources with a plugin each, that one vault updates by itself. */
async function twoSources(f: Checks) {
  const [alpha] = f.bundles;
  await f.activate();
  await use(f, alpha, "first", "official");
  await use(f, alpha, "second", "lab");
  await automatic(alpha);
}
const TWO = { official: { first: "1.0.0" }, lab: { second: "1.0.0" } };

Deno.test("daily check: nothing in the first 15 minutes after a start, then one source after the other", () =>
  withChecks(TWO, [twoSources, async (f) => {
    const { clock, git } = f;
    await f.activate();
    await settled(f.bundles[0]);
    const before = git.requests.length;
    await clock.pass(ROUND - 1);
    assertEquals(git.requests.length, before);
    const first = git.hold(before);
    const passed = clock.pass(1);
    await bounded(first.reached, "the first request");
    assertEquals(git.requests.length, before + 1);
    first.release();
    await bounded(passed, "the first round");
    assertEquals(asked(f, before), ["official", "lab"]);
  }]));

Deno.test("daily check: a source that fails does not stop another, and is named once without its text", () =>
  withChecks({
    broken: { first: "1.0.0", other: "1.0.0" },
    gone: { second: "1.0.0" },
    lab: { third: "1.0.0" },
  }, [async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    for (const id of ["first", "other"]) await use(f, alpha, id, "broken");
    await use(f, alpha, "second", "gone");
    await use(f, alpha, "third", "lab");
    await automatic(alpha);
  }, {
    env: () => ({
      GLOBNOTES__PLUGINS_SOURCES_GONE_URL: "http://127.0.0.1:1/gone.git",
    }),
    async run(f) {
      const { bundles: [alpha], clock } = f;
      await f.activate();
      await settled(alpha);
      await f.push({
        first: {
          version: "2.0.0",
          manifest: { version: "text of the source" },
        },
        other: "2.0.0",
      }, "broken");
      await f.push({ third: "2.0.0" }, "lab");
      await clock.pass(ROUND);
      await settled(alpha);
      assertEquals(stored(f), {
        first: ["1.0.0"],
        other: ["1.0.0", "2.0.0"],
        second: ["1.0.0"],
        third: ["1.0.0", "2.0.0"],
      });
      assertEquals(warnings(f), [
        "The daily check of plugin source 'broken' failed for plugin 'first': invalid",
        "The daily check of plugin source 'gone' failed: unreachable",
      ]);
      const at = "2027-01-10T08:15:00.000Z";
      assertEquals(await sourcesOf(alpha), [
        {
          id: "broken",
          usable: true,
          lastCheck: { at, failure: "invalid" },
        },
        {
          id: "gone",
          usable: true,
          lastCheck: { at, failure: "unreachable" },
        },
        { id: "lab", usable: true, lastCheck: { at, failure: null } },
      ]);
      const before = f.git.requests.length;
      await clock.pass(DAY - 1);
      assertEquals([f.git.requests.length, warnings(f).length], [before, 2]);
    },
  }]));

Deno.test("daily check: a version that an Admin stores during the check is not downloaded again", () =>
  withChecks({ official: { first: "1.0.0" } }, [async (f) => {
    const { bundles: [alpha, beta], clock, git } = f;
    await f.activate();
    await use(f, alpha, "first");
    await automatic(alpha);
    await f.push({ first: "2.0.0" });
    const before = git.requests.length;
    await alpha.pluginSources.browse("official", new AbortController().signal);
    const perRegistry = git.requests.length - before;
    const held = git.hold(before + perRegistry);
    const passed = clock.pass(ROUND);
    await bounded(held.reached, "the registry");
    await f.publish(beta, pluginPackage("first", "2.0.0"), "1.0.0");
    held.release();
    await bounded(passed, "the round");
    assertEquals(git.requests.length, before + 2 * perRegistry);
    assertEquals(stored(f), { first: ["1.0.0", "2.0.0"] });
    assertEquals(attempts(f)[0].failure, null);
    assertEquals(warnings(f), []);
  }]));

Deno.test("daily check: a vault whose choices cannot be read wants nothing, and the others still do", () =>
  withChecks({ official: { first: "1.0.0" } }, [async (f) => {
    const { bundles: [alpha, beta], clock, git } = f;
    await f.activate();
    await use(f, alpha, "first");
    await use(f, beta, "first");
    await automatic(beta);
    Deno.writeTextFileSync(`${alpha.config.statePath}/plugins.json`, "{");
    const before = git.requests.length;
    await clock.pass(ROUND);
    assertEquals(asked(f, before), ["official"]);
  }]));

Deno.test("daily check: a version that is not confirmed on disk is a failure, and nothing more is asked until a restart", () =>
  withChecks({ official: { first: "1.0.0", second: "1.0.0" } }, [async (f) => {
    const { bundles: [alpha], clock, git } = f;
    await f.activate();
    await use(f, alpha, "first");
    await use(f, alpha, "second");
    await automatic(alpha);
    await f.push({ first: "2.0.0", second: "2.0.0" });
    await observeDurability(async (_events, failSync) => {
      failSync(
        `${Deno.realPathSync(f.instancePath)}/plugin-versions.json`,
        "file",
      );
      await clock.pass(ROUND);
    });
    assertEquals(
      (await sourcesOf(alpha))[0].lastCheck?.failure,
      "recovery-required",
    );
    // The second one could not be stored either, so it was not asked for.
    assertEquals(warnings(f), [
      "The daily check of plugin source 'official' failed for plugin 'first': recovery-required",
    ]);
    const before = git.requests.length;
    await clock.pass(2 * DAY);
    assertEquals(git.requests.length, before);
  }]));

/** From one attempt to the next. */
const waits: Record<string, {
  /** What happens right after the first attempt. */
  between?(f: Checks): unknown;
  /** The first attempt fails. */
  failing?: true;
  /** How long nothing is sent, and when something is at the latest. */
  quiet: number;
  due: number;
}> = {
  "nothing else happens": { quiet: DAY - 1, due: ROUND },
  "the attempt failed": { failing: true, quiet: DAY - 1, due: ROUND },
  "the setting is turned off and on": {
    async between({ bundles: [alpha] }) {
      await automatic(alpha, false);
      await automatic(alpha);
    },
    quiet: DAY - 1,
    due: ROUND,
  },
  "the clock jumps 30 hours ahead": {
    between: ({ clock }) => void (clock.date += 30 * HOUR),
    quiet: DAY - 1,
    due: ROUND,
  },
  "the clock is set back by ten days": {
    between: ({ clock }) => void (clock.date -= 10 * DAY),
    // The round that sees it starts the day again.
    quiet: ROUND + DAY - 1,
    due: ROUND,
  },
  "the record becomes unreadable": {
    between: (f) => Deno.writeTextFileSync(recordFile(f), "{"),
    quiet: ROUND + DAY - 1,
    due: ROUND,
  },
};
for (const [name, { between, failing, quiet, due }] of Object.entries(waits)) {
  Deno.test(`daily check: a source is tried once in 24 hours when ${name}`, () =>
    withChecks({ official: { first: "1.0.0" } }, [async (f) => {
      const { bundles: [alpha], clock, git } = f;
      await f.activate();
      await use(f, alpha, "first");
      await automatic(alpha);
      if (failing) await f.push({ first: { version: "no number" } });
      const before = git.requests.length;
      await clock.pass(ROUND);
      const each = git.requests.length - before;
      assertEquals(asked(f, before), ["official"]);
      await between?.(f);
      await clock.pass(quiet);
      assertEquals(git.requests.length, before + each);
      await clock.pass(due);
      assertEquals(git.requests.length, before + 2 * each);
    }]));
}

/** The record as a start finds it, made from the one the last start left. */
const restarts: Record<string, {
  record?(sources: { at: number }[]): string;
  /** The day starts again at the first round. */
  postponed?: true;
}> = {
  "as it was left": {},
  "with a time in the future": {
    record: (sources) =>
      JSON.stringify({
        version: 1,
        sources: sources.map((row) => ({ ...row, at: row.at + 400 * DAY })),
      }),
    postponed: true,
  },
  "unreadable": { record: () => "not JSON", postponed: true },
  "with another form": {
    record: () => JSON.stringify({ version: 1, sources: [{ id: "official" }] }),
    postponed: true,
  },
};
for (const [name, { record, postponed }] of Object.entries(restarts)) {
  Deno.test(`daily check: a source is tried once in 24 hours over a restart that finds the record ${name}`, () => {
    const clock = new UpdateClock();
    const later = new UpdateClock(clock.date + ROUND + HOUR);
    return withChecks({ official: { first: "1.0.0" } }, [{
      clock,
      async run(f) {
        await f.activate();
        await use(f, f.bundles[0], "first");
        await automatic(f.bundles[0]);
        await clock.pass(ROUND);
        assertEquals(attempts(f), [
          { id: "official", at: clock.date, failure: null },
        ]);
      },
    }, {
      clock: later,
      before(root) {
        const file = `${root}/.globnotes/${RECORD}`;
        const { sources } = JSON.parse(Deno.readTextFileSync(file));
        if (record) Deno.writeTextFileSync(file, record(sources));
      },
      async run(f) {
        const before = f.git.requests.length;
        await f.activate();
        await settled(f.bundles[0]);
        await later.pass(ROUND);
        if (postponed) {
          assertEquals(attempts(f), [
            { id: "official", at: later.date, failure: "postponed" },
          ]);
        }
        // An hour of the day has passed before this start.
        await later.pass(postponed ? DAY - 1 : DAY - HOUR - ROUND - 1);
        assertEquals(f.git.requests.length, before);
        await later.pass(ROUND);
        assertEquals(asked(f, before), ["official"]);
      },
    }]);
  });
}

Deno.test("daily check: the attempt is saved before the request, so a crash does not repeat it", () => {
  let crashed = "";
  const clock = new UpdateClock();
  const later = new UpdateClock(clock.date + ROUND);
  return withChecks({ official: { first: "1.0.0" } }, [{
    clock,
    async run(f) {
      await f.activate();
      await use(f, f.bundles[0], "first");
      await automatic(f.bundles[0]);
      const held = f.git.hold(f.git.requests.length);
      const passed = clock.pass(ROUND);
      await bounded(held.reached, "the request");
      crashed = Deno.readTextFileSync(recordFile(f));
      held.release();
      await passed;
    },
  }, {
    clock: later,
    before: (root) =>
      Deno.writeTextFileSync(`${root}/.globnotes/${RECORD}`, crashed),
    async run(f) {
      const before = f.git.requests.length;
      await f.activate();
      await settled(f.bundles[0]);
      await later.pass(DAY - 1);
      assertEquals(f.git.requests.length, before);
      await later.pass(ROUND);
      assertEquals(asked(f, before), ["official"]);
    },
  }]);
});

/** Ways in which the time of an attempt can't be saved. */
const unsaved: Record<
  string,
  (f: Checks, work: () => Promise<void>) => Promise<void>
> = {
  "its file cannot be written": async (f, work) => {
    Deno.mkdirSync(recordFile(f));
    await work();
  },
  "it is not confirmed on disk": (f, work) =>
    observeDurability(async (_events, failSync) => {
      failSync(Deno.realPathSync(f.instancePath) + `/${RECORD}`, "file");
      await work();
    }),
};
for (const [name, fail] of Object.entries(unsaved)) {
  Deno.test(`daily check: no request when ${name}`, () =>
    withChecks({ official: { first: "1.0.0" } }, [async (f) => {
      const { bundles: [alpha], clock, git } = f;
      await f.activate();
      await use(f, alpha, "first");
      await automatic(alpha);
      const before = git.requests.length;
      await fail(f, () => clock.pass(DAY));
      assertEquals(git.requests.length, before);
      assertEquals(
        warnings(f).map((line) => line.split(":")[0]),
        ["Plugin sources are not checked"],
      );
    }]));
}

Deno.test("daily check: once the time can be saved again, the source is asked", () =>
  withChecks({ official: { first: "1.0.0" } }, [async (f) => {
    const { bundles: [alpha], clock, git } = f;
    await f.activate();
    await use(f, alpha, "first");
    await automatic(alpha);
    const before = git.requests.length;
    Deno.mkdirSync(recordFile(f));
    await clock.pass(2 * ROUND);
    Deno.removeSync(recordFile(f));
    assertEquals(git.requests.length, before);
    await clock.pass(ROUND);
    assertEquals(asked(f, before), ["official"]);
  }]));

/** Where a check is when nobody wants it any more. */
const moments: Record<
  string,
  (f: Checks, perRegistry: number) => {
    reached: Promise<void>;
    release(): void;
    /** A request gets no answer; a file call ends by itself. */
    answers: boolean;
  }
> = {
  "the registry is read": ({ git }) => ({
    ...git.hold(git.requests.length),
    answers: false,
  }),
  "the plugin is read": ({ git }, perRegistry) => ({
    ...git.hold(git.requests.length + perRegistry),
    answers: false,
  }),
  "the files are stored": (f) => {
    const entered = fixtureGate(f.scope), released = fixtureGate(f.scope);
    const open = Deno.open;
    f.scope.defer(() => void (Deno.open = open));
    Deno.open = async (file, options) => {
      if (String(file).endsWith("/first/client.js")) {
        Deno.open = open;
        entered.resolve();
        await released.promise;
      }
      return await open(file, options);
    };
    return {
      reached: entered.promise,
      release: released.resolve,
      answers: true,
    };
  },
};
const ends: Record<string, (f: Checks) => Promise<unknown>> = {
  "the setting is turned off": ({ bundles: [alpha] }) =>
    automatic(alpha, false),
  "the vault closes": ({ services, ids: [alpha] }) =>
    services.closeVault(alpha),
  "the server stops": ({ services }) => services.close(),
};
for (const [moment, hold] of Object.entries(moments)) {
  for (const [name, end] of Object.entries(ends)) {
    Deno.test(`daily check: when ${name} while ${moment}, it is cancelled and nothing is stored`, () =>
      withChecks({ official: { first: "1.0.0" } }, [async (f) => {
        const { bundles: [alpha], clock, git } = f;
        await f.activate();
        await use(f, alpha, "first");
        await automatic(alpha);
        await f.push({ first: "2.0.0" });
        const before = git.requests.length;
        await alpha.pluginSources.browse(
          "official",
          new AbortController().signal,
        );
        const held = hold(f, git.requests.length - before);
        const versions = Deno.readTextFileSync(
          `${f.instancePath}/plugin-versions.json`,
        );
        const passed = clock.pass(ROUND);
        await bounded(held.reached, moment);
        const requests = git.requests.length;
        const ended = end(f);
        // A cancelled request is not waited for; a file that is being written is.
        if (held.answers) held.release();
        await bounded(ended, name);
        await bounded(passed, "the cancelled check");
        held.release();
        assertEquals(
          [
            Deno.readTextFileSync(`${f.instancePath}/plugin-versions.json`),
            directoryNames(`${f.instancePath}/.plugin-versions`).length,
            git.requests.length,
            attempts(f).map(({ failure }: { failure: unknown }) => failure),
            warnings(f),
            clock.timers.size,
          ],
          [versions, 1, requests, [null], [], 0],
        );
      }]));
  }
}
