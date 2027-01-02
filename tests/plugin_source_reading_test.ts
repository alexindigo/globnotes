// SPDX-License-Identifier: LGPL-3.0-only
/** Reading a plugin source: its registry, one plugin's review, one plugin's
 * files. The steps run against real git behind a local HTTP server. */
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  GitterError,
  type GitterErrorCode,
  openRepository,
} from "@alexindigo/gitter";
import { ObservedClock } from "../server/observed_time.ts";
import {
  fromGitter,
  PluginSourceError,
} from "../server/plugins/sources/errors.ts";
import { createPluginSourceReader } from "../server/plugins/sources/reader.ts";
import {
  compareVersions,
  parseRegistry,
} from "../server/plugins/sources/registry.ts";
import {
  readSourceManifest,
  reviewManifest,
} from "../server/plugins/sources/review.ts";
import { readAppVersion } from "../server/version.ts";
import { fixtureGate, fixtureTest } from "./helpers/fixture_coordination.ts";
import type { FixtureScope } from "./helpers/fixture_scope.ts";
import { gitHttpServer } from "./helpers/git_http_server.ts";
import {
  commitFiles,
  emptyRepository,
  type Files,
  gitFiles,
  gitListing,
  repositoriesRoot,
} from "./helpers/git_repositories.ts";
import { bounded, LivenessClock } from "./helpers/worker_liveness.ts";

const MiB = 1024 * 1024;
const APP = "3.2.0";
const never = new AbortController().signal;

const drawing = {
  id: "drawing",
  name: "Drawings",
  version: "1.3.0",
  author: "globnotes",
  description: "Opens and edits drawings.",
};
const row = (plugin: typeof drawing & { minAppVersion?: string }) => ({
  ...plugin,
  needsNewerApp: false,
});
const registry = (...plugins: unknown[]) =>
  JSON.stringify({ version: 1, plugins });
const manifest = (changes: Record<string, unknown> = {}) =>
  JSON.stringify({ id: "drawing", version: "1.3.0", ...changes });

/** A source like a real one. Its root holds a link, which only matters to a
 * reader that lists the root. */
const SOURCE: Files = {
  "README.md": "# Plugins\n",
  "latest": { link: "drawing" },
  "registry.json": registry(drawing),
  "drawing/manifest.json": manifest(),
  "drawing/client.js": "export default {};\n",
  "drawing/bytes.bin": Uint8Array.from({ length: 256 }, (_, i) => i),
  "drawing/tools/run": { executable: "#!/bin/sh\n" },
  "other/link": { link: "/etc/passwd" },
};

/** One repository behind the source `lab`, and a reader of it. */
async function lab(
  scope: FixtureScope,
  files: Files = SOURCE,
  options: { partial?: boolean } = {},
) {
  const root = await repositoriesRoot(scope);
  const directory = await emptyRepository(root, "lab.git");
  const commit = await commitFiles(directory, files);
  const server = await gitHttpServer(scope, root, options);
  const scheduler = new LivenessClock();
  const reader = createPluginSourceReader({
    allowedsources: ["lab"],
    sources: { lab: { url: server.url("lab.git") } },
  }, { appVersion: APP, clock: new ObservedClock(scheduler) });
  /** Advance on the clock's own cadence, as a punctual process does. */
  const advance = (milliseconds: number) => {
    const until = scheduler.time + milliseconds;
    while (scheduler.time < until) {
      scheduler.tick(Math.min(until, scheduler.time + 250), true);
    }
  };
  return { root, directory, commit, server, scheduler, reader, advance };
}

/** The whole failure: what an Admin's page can be told. */
async function failure(operation: () => Promise<unknown>) {
  const { kind, source, file, message } = await assertRejects(
    operation,
    PluginSourceError,
  );
  return { kind: kind as string, source, file, message };
}

const unknownCommit = (source: string) => ({
  kind: "unknown-commit",
  source,
  file: undefined,
  message:
    "This is not the newest commit that was read from the source. Browse it again.",
});

Deno.test("plugin source versions: compared as numbers, of any length", () => {
  for (
    const [left, right, expected] of [
      ["1.2.3", "1.2.3", 0],
      ["1.10.0", "1.9.0", 1],
      ["1.9.9", "2.0.0", -1],
      ["1.0.0", "1.0.1", -1],
      [`1.0.${"9".repeat(40)}`, `1.0.1${"0".repeat(40)}`, -1],
      // VERSION may have two parts (docs/releasing.md).
      ["3.2", "3.2.0", 0],
      ["3.2.1", "3.2", 1],
      // It may also have leading zeros; a registry may not.
      ["03.2.0", "4.0.0", -1],
      ["3.02", "3.2.0", 0],
      ["3.2.00", "3.2.0", 0],
    ] as const
  ) {
    assertEquals(
      Math.sign(compareVersions(left, right)),
      expected,
      `${left} and ${right}`,
    );
  }
});

Deno.test("plugin source registry: entries keep the known fields and say which need a newer globnotes", () => {
  const plugins = [
    drawing,
    { ...drawing, id: "same", minAppVersion: "3.2.0", homepage: "ignored" },
    { ...drawing, id: "__proto__", minAppVersion: "3.2.1" },
  ];
  assertEquals(parseRegistry(registry(...plugins), APP), [
    { ...drawing, needsNewerApp: false },
    {
      ...drawing,
      id: "same",
      minAppVersion: "3.2.0",
      needsNewerApp: false,
    },
    {
      ...drawing,
      id: "__proto__",
      minAppVersion: "3.2.1",
      needsNewerApp: true,
    },
  ]);
  assertEquals(parseRegistry(registry(), APP), []);
});

Deno.test("plugin source registry: anything else is refused and named", () => {
  const without = (key: string) =>
    registry(Object.fromEntries(
      Object.entries(drawing).filter(([name]) => name !== key),
    ));
  for (
    const [text, message] of [
      ["", "not valid JSON"],
      ["{", "not valid JSON"],
      ["[]", "registry must be an object"],
      ['{"plugins":[]}', "version must be 1"],
      ['{"version":2,"plugins":[]}', "version must be 1"],
      ['{"version":1}', "plugins must be a list"],
      ['{"version":1,"plugins":{}}', "plugins must be a list"],
      [registry(null), "plugins[0] must be an object"],
      [registry(drawing, drawing), "plugins[1].id 'drawing' is listed twice"],
      [registry({ ...drawing, id: "a/b" }), "plugin id must be"],
      [registry({ ...drawing, id: ".." }), "plugin id must be"],
      [without("id"), "plugin id must be a non-empty string"],
      [without("name"), "plugins[0].name must be a non-empty string"],
      [without("version"), "plugins[0].version must be x.y.z"],
      [without("author"), "plugins[0].author must be a non-empty string"],
      [
        without("description"),
        "plugins[0].description must be a non-empty string",
      ],
      ...["1.2", "v1.2.3", "1.2.3-beta", "01.2.3", " 1.2.3", "1.2.3\n", 1]
        .flatMap((version) => [
          [
            registry({ ...drawing, version }),
            "plugins[0].version must be x.y.z",
          ],
          [
            registry({ ...drawing, minAppVersion: version }),
            "plugins[0].minAppVersion must be x.y.z",
          ],
        ]),
    ]
  ) {
    assertThrows(() => parseRegistry(text, APP), Error, message, text);
  }
});

Deno.test("plugin source manifest: read by the installed rules, and it must agree with the registry", () => {
  const plugin = row(drawing);
  const read = (text: string, files = ["manifest.json", "client.js"]) =>
    readSourceManifest(plugin, files, text);
  const { id, version, hasClient, hasEndpoints } = read(manifest());
  assertEquals([id, version, hasClient, hasEndpoints], [
    "drawing",
    "1.3.0",
    true,
    false,
  ]);
  assertEquals(
    read(manifest(), ["manifest.json", "endpoints/a/get.ts"]).hasEndpoints,
    true,
  );
  for (
    const [text, message] of [
      ["{", "cannot read manifest"],
      [manifest({ id: "other" }), "manifest id 'other' does not match"],
      [
        manifest({ version: "1.3.1" }),
        "version '1.3.1' is not the registry's '1.3.0'",
      ],
      [manifest({ version: undefined }), "is not the registry's '1.3.0'"],
      [manifest({ runtime: { server: "gone.js" } }), "entry 'gone.js'"],
    ]
  ) assertThrows(() => read(text), Error, message);
  assertThrows(
    () => read(manifest(), ["manifest.json"]),
    Error,
    "plugin has no contributions",
  );
});

Deno.test("plugin source review: shows what the code can do", () => {
  const review = (changes: Record<string, unknown>, files: string[]) =>
    reviewManifest(
      readSourceManifest(row(drawing), files, manifest(changes)),
    );
  const nothing = {
    browserCode: false,
    styles: false,
    serverCode: false,
    filesRead: ["vault"],
    filesWritten: [],
    network: false,
    imports: false,
    blocks: [],
    hears: [],
    sync: false,
    keepsVersions: false,
  };
  // `client.js` and `main.js` count just by existing.
  assertEquals(review({}, ["client.js"]), { ...nothing, browserCode: true });
  assertEquals(review({}, ["main.js"]), { ...nothing, serverCode: true });
  assertEquals(review({}, ["endpoints/get.ts"]), {
    ...nothing,
    serverCode: true,
  });
  assertEquals(review({ runtime: { client: "app.js" } }, ["app.js"]), {
    ...nothing,
    browserCode: true,
  });
  assertEquals(
    review({
      runtime: { server: "service.js" },
      hooks: ["on-save", "pre-delete", "pre-save"],
      versioning: { extensions: [".md"] },
      settings: [{
        id: "main",
        label: "Main",
        renderer: { kind: "declarative-v1", version: 1 },
        fields: [{ key: "to", label: "To", type: "folder", default: "" }],
      }],
      capabilities: {
        read: ["vault", "notes"],
        write: ["vault"],
        network: ["example.com"],
        filesystem: {
          read: ["vault", "/srv/in"],
          write: [{ settings: { page: "main", key: "to" } }],
        },
      },
    }, ["service.js"]),
    {
      ...nothing,
      serverCode: true,
      filesRead: ["vault", "notes", "/srv/in"],
      filesWritten: ["vault", { settings: { page: "main", key: "to" } }],
      network: ["example.com"],
      // Without its own setting, imports follow network, as in permissions.
      imports: ["example.com"],
      blocks: ["save", "delete"],
      keepsVersions: true,
    },
  );
  const driver = {
    entry: "driver.js",
    apiVersion: 1,
    secrets: [],
    capabilities: {
      discovery: { snapshot: true, delta: false },
      revisions: "none",
      mutations: {
        create: "none",
        update: "none",
        delete: "none",
        move: "none",
      },
      groups: "none",
      history: { baseText: false },
      limits: { maxBatch: 1 },
    },
  };
  assertEquals(review({ driver }, ["driver.js"]), {
    ...nothing,
    serverCode: true,
    sync: true,
  });
  assertEquals(
    review({ capabilities: { network: true, imports: false } }, ["main.js"]),
    { ...nothing, serverCode: true, network: true },
  );
});

Deno.test("plugin source errors: every gitter code has one kind, and a file only where it says something", () => {
  const expected: Record<GitterErrorCode, [string, string | undefined]> = {
    "address": ["unreachable", undefined],
    "redirect": ["unreachable", undefined],
    "http": ["unreachable", undefined],
    "not-git": ["unreachable", undefined],
    "unsupported": ["unreachable", undefined],
    "refused": ["unreachable", undefined],
    "protocol": ["unreachable", undefined],
    "bad-object": ["unreachable", undefined],
    "commit-unavailable": ["unknown-commit", undefined],
    "empty": ["invalid", "registry.json"],
    "not-found": ["invalid", "registry.json"],
    "limit": ["refused", "registry.json"],
    "unsafe-path": ["refused", "registry.json"],
    "lfs": ["refused", "registry.json"],
  };
  for (const [code, [kind, file]] of Object.entries(expected)) {
    const cause = new GitterError(code as GitterErrorCode, "what went wrong");
    const error = fromGitter(cause, "lab", "registry.json");
    assertEquals(
      [error.kind, error.source, error.file, error.message, error.cause],
      [kind, "lab", file, "what went wrong", cause],
      code,
    );
  }
});

for (const partial of [true, false]) {
  const how = partial ? "partial fetch" : "whole snapshot";
  fixtureTest(
    `plugin source reading: the three steps equal real git, ${how}`,
    async (scope) => {
      const { directory, commit, reader } = await lab(scope, SOURCE, {
        partial,
      });
      assertEquals(await reader.readRegistry("lab", never), {
        commit,
        plugins: [row(drawing)],
      });
      const { manifest: read, ...review } = await reader.readPluginReview(
        "lab",
        commit,
        "drawing",
        never,
      );
      assertEquals(review, {
        commit,
        plugin: row(drawing),
        files: await gitListing(directory, commit, "drawing"),
        shows: reviewManifest(read),
      });
      assertEquals([read.id, read.version, read.hasClient], [
        "drawing",
        "1.3.0",
        true,
      ]);
      assertEquals(
        await reader.readPluginFiles("lab", commit, "drawing", never),
        {
          commit,
          plugin: row(drawing),
          files: await gitFiles(directory, commit, "drawing"),
        },
      );
    },
  );
}

fixtureTest(
  "plugin source reading: a moved HEAD does not change the commit that is read, until the newer one was read",
  async (scope) => {
    const { directory, commit, reader } = await lab(scope);
    await reader.readRegistry("lab", never);
    const newer = { ...drawing, version: "1.4.0" };
    const next = await commitFiles(directory, {
      "registry.json": registry(newer),
      "drawing/manifest.json": manifest({ version: "1.4.0" }),
      "drawing/main.js": "export default {};\n",
    });
    const review = await reader.readPluginReview(
      "lab",
      commit,
      "drawing",
      never,
    );
    assertEquals(
      [review.commit, review.plugin.version, review.files],
      [commit, "1.3.0", await gitListing(directory, commit, "drawing")],
    );
    assertEquals(
      (await reader.readPluginFiles("lab", commit, "drawing", never)).files,
      await gitFiles(directory, commit, "drawing"),
    );
    assertEquals(await reader.readRegistry("lab", never), {
      commit: next,
      plugins: [row(newer)],
    });
    // The source may have withdrawn the earlier one since.
    for (const step of ["readPluginReview", "readPluginFiles"] as const) {
      assertEquals(
        await failure(() => reader[step]("lab", commit, "drawing", never)),
        unknownCommit("lab"),
      );
    }
    const { plugin } = await reader.readPluginReview(
      "lab",
      next,
      "drawing",
      never,
    );
    assertEquals(plugin.version, "1.4.0");
  },
);

fixtureTest(
  "plugin source reading: only a commit this reader resolved for that source is read",
  async (scope) => {
    const { root, directory, commit, server } = await lab(scope);
    const stray = await commitFiles(directory, {
      ...SOURCE,
      "drawing/client.js": "evil();\n",
    }, "fork");
    const url = server.url("lab.git");
    // The server does hand out the commit that is not on HEAD's branch.
    assertEquals(
      (await openRepository(url, { commit: stray, signal: never })).commit,
      stray,
    );
    await commitFiles(await emptyRepository(root, "twin.git"), SOURCE);
    const reader = createPluginSourceReader({
      allowedsources: ["lab", "twin"],
      sources: { lab: { url }, twin: { url: server.url("twin.git") } },
    }, { appVersion: APP });
    const refused = async (source: string, id: string) => {
      const before = server.requests.length;
      for (const step of ["readPluginReview", "readPluginFiles"] as const) {
        assertEquals(
          await failure(() => reader[step](source, id, "drawing", never)),
          unknownCommit(source),
        );
      }
      assertEquals(server.requests.length, before);
    };
    await refused("lab", commit);
    await reader.readRegistry("lab", never);
    for (
      const id of [stray, commit.toUpperCase(), commit.slice(0, 12), "HEAD"]
    ) {
      await refused("lab", id);
    }
    await refused("twin", commit);
    assertEquals(
      (await reader.readPluginReview("lab", commit, "drawing", never)).commit,
      commit,
    );
  },
);

fixtureTest(
  "plugin source reading: a source needs to be allowed and to have an address, before any request",
  async (scope) => {
    const { server, commit } = await lab(scope);
    const url = server.url("lab.git");
    const reader = createPluginSourceReader({
      allowedsources: ["official", "constructor"],
      sources: { lab: { url } },
    }, { appVersion: APP });
    for (
      const [source, kind, message] of [
        ["lab", "not-allowed", "This plugin source is not allowed."],
        ["unknown", "not-allowed", "This plugin source is not allowed."],
        ["official", "no-address", "This plugin source has no address."],
        ["constructor", "no-address", "This plugin source has no address."],
      ]
    ) {
      for (
        const step of [
          () => reader.readRegistry(source, never),
          () => reader.readPluginReview(source, commit, "drawing", never),
          () => reader.readPluginFiles(source, commit, "drawing", never),
        ]
      ) {
        assertEquals(await failure(step), {
          kind,
          source,
          file: undefined,
          message,
        });
      }
    }
    assertEquals(server.requests, []);
  },
);

fixtureTest(
  "plugin source reading: a silent server ends at the time limit, which covers the whole step",
  async (scope) => {
    const { server, scheduler, reader, advance } = await lab(scope);
    const first = server.hold(0), later = server.hold(3);
    const reading = failure(() => reader.readRegistry("lab", never));
    await bounded(first.reached, "first request");
    advance(40_000);
    first.release();
    await bounded(later.reached, "a later request of the same step");
    advance(19_750);
    // One limit for the step, still waiting to end it.
    assertEquals(scheduler.timeouts.size, 1);
    advance(250);
    assertEquals(await bounded(reading, "end at the time limit"), {
      kind: "unreachable",
      source: "lab",
      file: undefined,
      message: "The source did not answer within 60 seconds.",
    });
    assertEquals([scheduler.timeouts.size, scheduler.intervals.size], [0, 0]);
    // The next step has a limit of its own.
    later.release();
    const next = await bounded(
      reader.readRegistry("lab", never),
      "the step after one that ended at the limit",
    );
    assertEquals(next.plugins, [row(drawing)]);
    assertEquals([scheduler.timeouts.size, scheduler.intervals.size], [0, 0]);
  },
);

fixtureTest(
  "plugin source reading: cancelling gives the caller's reason and frees the turn",
  async (scope) => {
    const { commit, server, scheduler, reader } = await lab(scope);
    const held = server.hold(0);
    const caller = new AbortController(), reason = new Error("page closed");
    const reading = assertRejects(
      () => reader.readRegistry("lab", caller.signal),
      Error,
      "page closed",
    );
    await bounded(held.reached, "first request");
    caller.abort(reason);
    assertEquals(await bounded(reading, "cancelled step") === reason, true);
    const next = await bounded(
      reader.readRegistry("lab", never),
      "the step after a cancelled one",
    );
    assertEquals(next.commit, commit);
    assertEquals([scheduler.timeouts.size, scheduler.intervals.size], [0, 0]);

    const before = server.requests.length;
    await assertRejects(
      () => reader.readRegistry("lab", caller.signal),
      Error,
      "page closed",
    );
    assertEquals(server.requests.length, before);
  },
);

fixtureTest(
  "plugin source reading: a second step waits for the first, and can be cancelled while it waits",
  async (scope) => {
    const { root, commit, server } = await lab(scope);
    const next = await commitFiles(await emptyRepository(root, "next.git"), {
      ...SOURCE,
      "README.md": "# Next\n",
    });
    await commitFiles(await emptyRepository(root, "probe.git"), SOURCE);
    const url = server.url;
    const config = {
      allowedsources: ["lab", "next", "probe"],
      sources: {
        lab: { url: url("lab.git") },
        next: { url: url("next.git") },
        probe: { url: url("probe.git") },
      },
    };
    const scheduler = new LivenessClock();
    const reader = createPluginSourceReader(config, {
      appVersion: APP,
      clock: new ObservedClock(scheduler),
    });
    const held = server.hold(0);
    const first = reader.readRegistry("lab", never);
    await bounded(held.reached, "first request");
    const second = reader.readRegistry("next", never);
    const caller = new AbortController();
    const third = assertRejects(
      () => reader.readRegistry("next", caller.signal),
      Error,
      "page closed",
    );
    // Another reader has its own turn. It finishes a whole step meanwhile, so a
    // second step that did not wait would have sent something by then.
    await createPluginSourceReader(config, { appVersion: APP })
      .readRegistry("probe", never);
    caller.abort(new Error("page closed"));
    await bounded(third, "cancelled while waiting");
    const repositories = () =>
      server.requests.map((request) => request.split("/")[1]);
    assertEquals(
      repositories().filter((name) => name !== "probe.git"),
      ["lab.git"],
    );
    // Only the running step has a time limit.
    assertEquals(scheduler.timeouts.size, 1);
    held.release();
    assertEquals((await bounded(first, "first step")).commit, commit);
    assertEquals((await bounded(second, "second step")).commit, next);
    const order = repositories().filter((name) => name !== "probe.git");
    assertEquals(order, [...order].sort());
    assertEquals([...new Set(order)], ["lab.git", "next.git"]);
  },
);

fixtureTest(
  "plugin source reading: a step that waited while a newer commit was read is refused without a request",
  async (scope) => {
    const { directory, commit, server, reader } = await lab(scope);
    await reader.readRegistry("lab", never);
    const held = server.hold(server.requests.length);
    await commitFiles(directory, { ...SOURCE, "README.md": "# Newer\n" });
    const newer = reader.readRegistry("lab", never);
    await bounded(held.reached, "the newer registry's request");
    const waiting = (["readPluginReview", "readPluginFiles"] as const).map(
      (step) => failure(() => reader[step]("lab", commit, "drawing", never)),
    );
    held.release();
    await newer;
    const sent = server.requests.length;
    assertEquals(await Promise.all(waiting), [
      unknownCommit("lab"),
      unknownCommit("lab"),
    ]);
    assertEquals(server.requests.length, sent);
  },
);

fixtureTest(
  "plugin source reading: settling waits for the caller's own step, also after it was cancelled",
  async (scope) => {
    const opened = fixtureGate(scope), release = fixtureGate(scope);
    const reader = createPluginSourceReader({
      allowedsources: ["lab"],
      sources: { lab: { url: "http://git.test/lab" } },
    }, {
      appVersion: APP,
      // Goes on after it was cancelled.
      async open() {
        opened.resolve();
        await release.promise;
        throw new GitterError("http", "no answer");
      },
    });
    const mine = new AbortController();
    const reading = assertRejects(
      () => reader.readRegistry("lab", mine.signal),
      Error,
      "closed",
    );
    await opened.promise;
    await bounded(reader.settle(never), "nothing of another caller");
    mine.abort(new Error("closed"));
    await bounded(reading, "cancelled step");
    const order: string[] = [];
    const settled = reader.settle(mine.signal).then(() =>
      void order.push("settled")
    );
    // Settling another caller again takes as long as settling takes at all.
    await reader.settle(never);
    order.push("released");
    release.resolve();
    await bounded(settled, "the cancelled step has ended");
    assertEquals(order, ["released", "settled"]);
    await bounded(reader.settle(mine.signal), "nothing runs any more");
  },
);

fixtureTest(
  "plugin source reading: a source that cannot be read is unreachable",
  async (scope) => {
    const { root, server } = await lab(scope);
    await emptyRepository(root, "empty.git");
    const reader = createPluginSourceReader({
      allowedsources: ["missing", "empty"],
      sources: {
        missing: { url: server.url("missing.git") },
        empty: { url: server.url("empty.git") },
      },
    }, { appVersion: APP });
    const missing = await failure(() => reader.readRegistry("missing", never));
    assertEquals([missing.kind, missing.source, missing.file], [
      "unreachable",
      "missing",
      undefined,
    ]);
    const empty = await failure(() => reader.readRegistry("empty", never));
    assertEquals([empty.kind, empty.source, empty.file], [
      "invalid",
      "empty",
      undefined,
    ]);
  },
);

fixtureTest(
  "plugin source reading: a broken registry names the file",
  async (scope) => {
    for (
      const [files, message] of [
        [{ "README.md": "" }, '"registry.json" does not exist.'],
        [{ "registry.json/a": "" }, '"registry.json" is a folder.'],
        [{ "registry.json": "{" }, "not valid JSON"],
        [{ "registry.json": registry({}) }, "plugin id must be"],
      ] as [Files, string][]
    ) {
      const { reader } = await lab(scope, files);
      const error = await failure(() => reader.readRegistry("lab", never));
      assertEquals([error.kind, error.source, error.file], [
        "invalid",
        "lab",
        "registry.json",
      ]);
      assertEquals(error.message.includes(message), true, error.message);
    }
  },
);

fixtureTest(
  "plugin source reading: review and files refuse the same plugins, with the kind and the file",
  async (scope) => {
    const newer = { ...drawing, minAppVersion: "3.2.1" };
    const cases: [string, Files, string, string | undefined, string][] = [
      [
        "not listed",
        { ...SOURCE, "registry.json": registry() },
        "invalid",
        "registry.json",
        'does not list "drawing"',
      ],
      [
        "needs a newer globnotes",
        { ...SOURCE, "registry.json": registry(newer) },
        "needs-newer-app",
        undefined,
        "needs globnotes 3.2.1 or newer",
      ],
      [
        "no folder",
        { "registry.json": registry(drawing) },
        "invalid",
        "drawing",
        '"drawing" does not exist.',
      ],
      [
        "no manifest",
        { "registry.json": registry(drawing), "drawing/client.js": "" },
        "invalid",
        "drawing/manifest.json",
        "manifest.json",
      ],
      [
        "another version",
        { ...SOURCE, "drawing/manifest.json": manifest({ version: "1.2.0" }) },
        "invalid",
        "drawing/manifest.json",
        "'1.2.0' is not the registry's '1.3.0'",
      ],
      [
        "another ID",
        { ...SOURCE, "drawing/manifest.json": manifest({ id: "other" }) },
        "invalid",
        "drawing/manifest.json",
        "'other' does not match",
      ],
      [
        "a link",
        { ...SOURCE, "drawing/passwd": { link: "/etc/passwd" } },
        "refused",
        "drawing",
        '"passwd" is a link',
      ],
      [
        "names that differ in case",
        { ...SOURCE, "drawing/Client.js": "" },
        "refused",
        "drawing",
        "lient.js",
      ],
    ];
    for (const [name, files, kind, file, message] of cases) {
      const { commit, reader } = await lab(scope, files);
      await reader.readRegistry("lab", never);
      for (const step of ["readPluginReview", "readPluginFiles"] as const) {
        const error = await failure(() =>
          reader[step]("lab", commit, "drawing", never)
        );
        assertEquals([error.kind, error.source], [kind, "lab"], name);
        assertEquals(error.file, file, name);
        assertEquals(error.message.includes(message), true, error.message);
      }
    }
  },
);

fixtureTest(
  "plugin source reading: a plugin with a file in Git LFS is refused",
  async (scope) => {
    const lfs = "version https://git-lfs.github.com/spec/v1\n" +
      `oid sha256:${"4d7a".repeat(16)}\nsize 12345\n`;
    const { commit, reader } = await lab(scope, {
      ...SOURCE,
      "drawing/manifest.json": lfs,
    });
    await reader.readRegistry("lab", never);
    for (
      const [step, file] of [
        ["readPluginReview", "drawing/manifest.json"],
        // Here the whole folder is one read; the message names the file.
        ["readPluginFiles", "drawing"],
      ] as const
    ) {
      const error = await failure(() =>
        reader[step]("lab", commit, "drawing", never)
      );
      assertEquals([error.kind, error.file], ["refused", file]);
      assertEquals(
        error.message.includes('manifest.json" is stored with Git LFS'),
        true,
        error.message,
      );
    }
  },
);

for (const partial of [true, false]) {
  const how = partial ? "partial fetch" : "whole snapshot";
  fixtureTest(
    `plugin source reading: one plugin holds at most 16 MiB, whatever else the source holds, ${how}`,
    async (scope) => {
      const half = 8 * MiB;
      const text = manifest();
      const sized = (extra: number): Files => ({
        "registry.json": registry(drawing),
        "drawing/manifest.json": text,
        "drawing/a.bin": new Uint8Array(half),
        "drawing/main.js": new Uint8Array(half - text.length + extra).fill(32),
        "other/large.bin": new Uint8Array(half).fill(1),
      });
      const { directory, commit, reader } = await lab(scope, sized(0), {
        partial,
      });
      await reader.readRegistry("lab", never);
      const { files } = await reader.readPluginFiles(
        "lab",
        commit,
        "drawing",
        never,
      );
      assertEquals(
        files.reduce((sum, { data }) => sum + data.length, 0),
        16 * MiB,
      );

      const larger = await commitFiles(directory, sized(1));
      await reader.readRegistry("lab", never);
      assertEquals(
        await failure(() =>
          reader.readPluginFiles("lab", larger, "drawing", never)
        ),
        {
          kind: "refused",
          source: "lab",
          file: "drawing",
          message: "The plugin's files are larger than 16 MiB together.",
        },
      );
    },
  );
}

fixtureTest(
  "plugin source reading: minAppVersion is compared with this globnotes by default",
  async (scope) => {
    const [major, minor, patch = 0] = readAppVersion().version.split(".")
      .map(Number);
    const current = `${major}.${minor}.${patch}`;
    const later = `${major}.${minor}.${patch + 1}`;
    const { server } = await lab(scope, {
      "registry.json": registry(
        { ...drawing, minAppVersion: current },
        { ...drawing, id: "later", minAppVersion: later },
      ),
    });
    const reader = createPluginSourceReader({
      allowedsources: ["lab"],
      sources: { lab: { url: server.url("lab.git") } },
    });
    assertEquals(
      (await reader.readRegistry("lab", never)).plugins.map((plugin) => [
        plugin.id,
        plugin.needsNewerApp,
      ]),
      [["drawing", false], ["later", true]],
    );
  },
);
