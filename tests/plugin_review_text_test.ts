// SPDX-License-Identifier: LGPL-3.0-only
/** What the review page says, for what the server really sends: the client's
 * texts can't drift apart from the server's access kinds and failures. */
import { assertEquals } from "@std/assert";
import {
  reviewView,
  startingTicks,
  UNDESCRIBED,
} from "../client/pluginReviewText.js";
import { scopeCovers } from "../client/pluginScopes.js";
import { failureText, lastCheckText } from "../client/pluginSourceText.js";
import { type Access, moreAccess } from "../server/plugins/access.ts";
import { HOOK_NAMES } from "../server/plugins/contracts.ts";
import {
  type PluginManifest,
  readManifest,
} from "../server/plugins/manifest.ts";
import {
  type PermissionDeclaration,
  type Scope,
  scopeCovers as serverCovers,
} from "../server/plugins/network_contracts.ts";
import type { PluginSourceErrorKind } from "../server/plugins/sources/errors.ts";
import { reviewManifest } from "../server/plugins/sources/review.ts";
import { connectionRows } from "../server/plugins/vault_sources.ts";
import { driverDeclaration } from "./helpers/driver_fixture.ts";

interface Version {
  manifest?: Record<string, unknown>;
  files?: string[];
}
const SERVICE = { runtime: { server: "service.js" } };
const QUIET = { network: false, imports: false, read: [], write: [] };
/** Service code without any access, unless the version says otherwise. */
function read({ manifest = {}, files = [] }: Version): PluginManifest {
  const { capabilities = {}, ...rest } = manifest;
  return readManifest("probe", {
    manifestText: JSON.stringify({
      id: "probe",
      version: "1.0.0",
      ...SERVICE,
      capabilities: { ...QUIET, ...capabilities as Record<string, unknown> },
      ...rest,
    }),
    files: new Set(["manifest.json", "service.js", ...files]),
    directories: new Set(
      files.flatMap((file) => file.includes("/") ? [file.split("/")[0]] : []),
    ),
  });
}
const caps = (capabilities: Record<string, unknown>): Version => ({
  manifest: { capabilities },
});
const host = (authority: string): Scope => ({ type: "host", authority });
const driver = { ...driverDeclaration, secrets: [] };
const setting = { settings: { page: "main", key: "to" } };
const settings = [{
  id: "main",
  label: "Main",
  renderer: { kind: "declarative-v1", version: 1 },
  fields: [{ key: "to", label: "To", type: "folder", default: "Images" }],
}];

const nothing: PermissionDeclaration = { network: [], imports: [] };
interface Present {
  /** Missing or damaged code has no manifest. */
  broken?: "missing" | "damaged";
  allowed?: PermissionDeclaration;
}
/** The review as `vault_sources.ts` puts it together. */
function review(
  before: Version | undefined,
  after: Version,
  { broken, allowed = nothing }: Present = {},
) {
  const present = before && !broken ? read(before) : undefined;
  const next = read(after);
  const shown = { allowNetwork: true, ...allowed };
  return {
    review: {
      id: "probe",
      name: "Probe",
      version: "2.0.0",
      author: "Someone",
      description: "A test.",
      source: "official",
      commit: "c",
      fingerprint: "next",
      runs: before && broken !== "missing" ? "1.0.0" : null,
      enabled: !!before,
      facts: reviewManifest(next),
      more: moreAccess(present, next),
      connections: connectionRows(
        next,
        present,
        { now: shown, allowed: present ? allowed : nothing },
        false,
      ),
      expected: "2.0.0",
      accepted: before ? "present" : null,
      shown,
      policy: { revision: 1, signature: "s" },
    },
    present: {
      broken: broken ?? null,
      version: broken === "missing" ? null : "1.0.0",
      works: present ? allowed : nothing,
    },
  };
}
type Item = { text: string; detail?: string; tick?: { on: boolean } };
type Group = { title: string; items: Item[] };
function groups(...input: Parameters<typeof review>): Group[] {
  const asked = review(...input);
  return reviewView({ ...asked, ticks: startingTicks(asked.review) }).groups;
}
const texts = (...input: Parameters<typeof review>) =>
  Object.fromEntries(
    groups(...input).map(({ title, items }) => [
      title,
      items.map(({ text }) => text),
    ]),
  );
const ADDED = "New access in 2.0.0", SAME = "Same access as in 1.0.0";
const ONLY = "What it can do", ENDED = "No longer allowed";
const SERVER = "Run on the server";

const everything: Version = {
  manifest: {
    hooks: [...HOOK_NAMES],
    runtime: { server: "service.js", client: "app.js" },
    driver,
    versioning: {},
    settings,
    capabilities: {
      network: ["one.test"],
      imports: ["one.test"],
      read: ["Journal"],
      write: ["Journal"],
      filesystem: { read: [setting], write: [setting] },
    },
  },
  files: [
    "app.js",
    "client.js",
    "main.js",
    "styles.css",
    "driver.js",
    "endpoints/get.ts",
  ],
};

Deno.test("plugin review text: every line, in its order, with nothing to compare", () => {
  const lines = [
    "Read files in the Journal folder",
    "Read files in the folder chosen in its settings",
    "Create, change and delete files in the Journal folder",
    "Create, change and delete files in the folder chosen in its settings",
    "See the names and times of changed files",
    "Stop a note from being created, saved, renamed or deleted",
    "Stop a file from being uploaded or changed",
    "Stop links from being updated after a rename",
    "Connect to one.test and run code from it",
    "Run in the browser",
    "Change how globnotes looks",
    SERVER,
    "Sync this vault with another place",
    "Keep older versions of files",
  ];
  assertEquals(texts(undefined, everything), { [ONLY]: lines });
  for (const broken of ["missing", "damaged"] as const) {
    assertEquals(texts(everything, everything, { broken }), { [ONLY]: lines });
  }
  assertEquals(texts(everything, everything), { [SAME]: lines });
  assertEquals(texts({}, everything), {
    [ADDED]: lines.flatMap((line) =>
      // Only the service was there before.
      line === SERVER
        ? [
          "Change how notes are shown, on the server",
          "Answer web requests on the server",
        ]
        : [line]
    ),
  });
});

Deno.test("plugin review text: each access that can be new has a line, or is known to need none", () => {
  const all = review(undefined, everything);
  const kinds: Record<Access["kind"], true> = {
    "network": true,
    "imports": true,
    "files": true,
    "hook": true,
    "browser-code": true,
    "server-code": true,
    "sync": true,
    "keeps-versions": true,
  };
  assertEquals(
    [...new Set(all.review.more.map(({ kind }) => kind))].sort(),
    Object.keys(kinds).sort(),
  );
  const silent: Access[] = [];
  for (const access of all.review.more) {
    const view = reviewView({
      review: { ...all.review, runs: "1.0.0", more: [access] },
      present: { ...all.present, broken: null },
      ticks: [],
    });
    const added = view.groups.find(({ title }: Group) => title === ADDED);
    if (!added) silent.push(access);
    else {
      assertEquals(added.items.length, 1);
      assertEquals(added.items[0].text === UNDESCRIBED, false);
    }
  }
  assertEquals(silent, [{ kind: "hook", hook: "on-settings-change" }]);
  const unknown = { ...all.review, more: [{ kind: "telepathy" }] };
  const [only] =
    reviewView({ review: unknown, present: all.present, ticks: [] }).groups;
  assertEquals(
    only.items.map(({ text }: Item) => text).slice(-1),
    [UNDESCRIBED],
  );
});

const changes: [
  string,
  Version | undefined,
  Version,
  Record<string, string[]>,
][] = [
  ["events, for a plugin that reads the whole vault", {}, {
    manifest: { hooks: ["on-save"], capabilities: { read: ["vault"] } },
  }, { [ADDED]: ["Read everything in this vault"], [SAME]: [SERVER] }],
  ["the plugin's own settings", {}, {
    manifest: { hooks: ["on-settings-change"] },
  }, { [SAME]: [SERVER] }],
  ["one action more", { manifest: { hooks: ["pre-create"] } }, {
    manifest: { hooks: ["pre-create", "pre-rename", "pre-delete"] },
  }, {
    [ADDED]: ["Stop a note from being renamed or deleted"],
    [SAME]: ["Stop a note from being created", SERVER],
  }],
  ["a driver for a plugin with server code", {}, {
    manifest: { driver },
    files: ["driver.js"],
  }, { [ADDED]: ["Sync this vault with another place"] }],
  ["a driver for a plugin without server code", {
    manifest: { runtime: {} },
    files: ["client.js"],
  }, {
    manifest: { runtime: {}, driver },
    files: ["client.js", "driver.js"],
  }, {
    [ADDED]: ["Sync this vault with another place"],
    [SAME]: ["Run in the browser"],
  }],
  ["editor code", {}, { files: ["client.js"] }, {
    [ADDED]: ["Run in the editor"],
    [SAME]: [SERVER],
  }],
  ["app code beside editor code", { files: ["client.js"] }, {
    manifest: { runtime: { server: "service.js", client: "app.js" } },
    files: ["client.js", "app.js"],
  }, {
    [ADDED]: ["Run in the browser all the time"],
    [SAME]: [SERVER],
  }],
  ["all browser code", {}, {
    manifest: { runtime: { server: "service.js", client: "app.js" } },
    files: ["client.js", "app.js"],
  }, { [ADDED]: ["Run in the browser"], [SAME]: [SERVER] }],
  ["a service", { manifest: { runtime: {} }, files: ["main.js"] }, {
    files: ["main.js"],
  }, { [ADDED]: ["Run on the server all the time"] }],
];
for (const [name, before, after, expected] of changes) {
  Deno.test(`plugin review text: ${name}`, () =>
    assertEquals(texts(before, after), expected));
}

Deno.test("plugin review text: where a path leads", () => {
  const places = [
    [".", "Read everything in this vault"],
    ["a/..", "Read everything in this vault"],
    ["./Journal/", "Read files in the Journal folder"],
    ["Journal/2026", "Read files in the Journal/2026 folder"],
    [".obsidian", "Read files in the .obsidian folder"],
    ["v1.2", "Read files in the v1.2 folder"],
    ["a.md", "Read the file a.md"],
    ["Cooking/../Recipes.md", "Read the file Recipes.md"],
    ["../x", "Read files in ../x on the server, outside this vault"],
    ["a/../../x", "Read files in ../x on the server, outside this vault"],
    ["/x", "Read files in /x on the server, outside this vault"],
    [
      "/srv/a/../list.md",
      "Read the file /srv/list.md on the server, outside this vault",
    ],
  ];
  assertEquals(
    places.map(([grant]) => [
      grant,
      texts(undefined, caps({ read: [grant] }))[ONLY][0],
    ]),
    places,
  );
  assertEquals(
    texts(undefined, caps({ read: ["Journal", "."], write: ["vault"] })),
    {
      [ONLY]: [
        "Read everything in this vault",
        "Read files in the Journal folder",
        "Create, change and delete files everywhere in this vault",
        SERVER,
      ],
    },
  );
});

Deno.test("plugin review text: connections as the server compares them", () => {
  const before = caps({
    network: ["now.test", "old.test", "part.test"],
    imports: ["now.test", "part.test"],
  });
  const after = caps({
    network: ["now.test", "new.test", "part.test"],
    imports: ["now.test", "part.test"],
  });
  const allowed = {
    network: [host("now.test"), host("old.test"), host("part.test")],
    imports: [host("now.test")],
  };
  const shown = groups(before, after, { allowed }).map(({ title, items }) => [
    title,
    ...items.map(({ text, detail, tick }) => [text, tick?.on ?? null, detail]),
  ]);
  assertEquals(shown, [
    [ADDED, [
      "Connect to new.test",
      false,
      "If you leave it unticked, the connection stays blocked.",
    ]],
    [
      SAME,
      [
        "Connect to now.test and run code from it",
        true,
        "Allowed now. If you untick it, the connection is blocked.",
      ],
      [
        "Connect to part.test and run code from it",
        false,
        "Partly allowed now. If you leave it unticked, the connection is blocked.",
      ],
      [SERVER, null, undefined],
    ],
    [ENDED, [
      "Connect to old.test",
      null,
      "Blocked until the plugin asks again.",
    ]],
  ]);
});

Deno.test("plugin review text: an address covers the same ones here as on the server", () => {
  const scopes: Scope[] = [
    { type: "all" },
    ...[
      "example.com",
      "example.com:443",
      "example.com:80",
      "www.example.com",
      "[::1]",
      "[::1]:8080",
      "10.0.0.1",
    ].map(host),
  ];
  for (const cover of scopes) {
    for (const scope of scopes) {
      assertEquals(
        [cover, scope, scopeCovers(cover, scope)],
        [cover, scope, serverCovers(cover, scope)],
      );
    }
  }
});

Deno.test("plugin source text: every failure of a source has its own text", () => {
  const then: Record<PluginSourceErrorKind, string> = {
    "not-allowed": "end",
    "no-address": "end",
    "unknown-commit": "list",
    "unreachable": "stay",
    "invalid": "end",
    "needs-newer-app": "end",
    "refused": "end",
  };
  for (const [code, next] of Object.entries(then)) {
    const said = failureText({
      code,
      detail: "why",
      file: null,
      source: "official",
    });
    assertEquals([code, said.then], [code, next]);
    // An unknown code shows the detail alone.
    assertEquals([code, said.text === "why."], [code, false]);
    // The record of the daily check has the code alone.
    const check = (failure: string) =>
      lastCheckText("official", { when: "12/30/2026, 6:30:00 PM", failure });
    assertEquals([code, check(code) === check("telepathy")], [code, false]);
  }
});
