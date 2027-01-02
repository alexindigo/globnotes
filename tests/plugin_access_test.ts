// SPDX-License-Identifier: LGPL-3.0-only
/** Which access a new version of a plugin has that the present one has not. */
import { assertEquals } from "@std/assert";
import {
  type Access,
  approvalsWith,
  moreAccess,
} from "../server/plugins/access.ts";
import {
  type PluginManifest,
  readManifest,
} from "../server/plugins/manifest.ts";
import type { Scope } from "../server/plugins/network_contracts.ts";
import { reviewManifest } from "../server/plugins/sources/review.ts";
import { connectionRows } from "../server/plugins/vault_sources.ts";
import { driverDeclaration } from "./helpers/driver_fixture.ts";

interface Version {
  manifest?: Record<string, unknown>;
  /** Besides `manifest.json` and `service.js`. */
  files?: string[];
}
const read = ({ manifest = {}, files = [] }: Version): PluginManifest =>
  readManifest("probe", {
    manifestText: JSON.stringify({
      id: "probe",
      runtime: { server: "service.js" },
      ...manifest,
    }),
    files: new Set(["manifest.json", "service.js", ...files]),
    directories: new Set(
      files.flatMap((file) => file.includes("/") ? [file.split("/")[0]] : []),
    ),
  });
const caps = (capabilities: Record<string, unknown>): Version => ({
  manifest: { capabilities },
});
const host = (authority: string) => ({ type: "host" as const, authority });
const folder = { settings: { page: "main", key: "to" } };
const throughSetting = (field: Record<string, unknown>, list = "write") => ({
  manifest: {
    settings: [{
      id: "main",
      label: "Main",
      renderer: { kind: "declarative-v1", version: 1 },
      fields: [
        { key: "to", label: "To", type: "folder", default: "Images", ...field },
        { key: "other", label: "Other", type: "text", default: "" },
      ],
    }],
    capabilities: { filesystem: { [list]: [folder] } },
  },
});
const files = (
  list: "read" | "write",
  grant: string | typeof folder,
  mediated = false,
): Access => ({ kind: "files", list, mediated, grant });
const driver = { ...driverDeclaration, secrets: [] };

/** What `next` has more than `present`, and what it has less going back. */
const cases: Record<string, {
  present: Version;
  next: Version;
  more: Access[];
  back?: Access[];
}> = {
  "a new network address, which also counts for imports": {
    present: caps({ network: ["one.test"] }),
    next: caps({ network: ["one.test", "two.test"] }),
    more: [
      { kind: "network", scope: host("two.test") },
      { kind: "imports", scope: host("two.test") },
    ],
  },
  "an address that only imports had": {
    present: caps({ network: false, imports: ["one.test"] }),
    next: caps({ network: ["one.test"], imports: ["one.test"] }),
    more: [{ kind: "network", scope: host("one.test") }],
  },
  "imports that leave the network addresses": {
    present: caps({ network: ["one.test"] }),
    next: caps({ network: ["one.test"], imports: ["two.test"] }),
    more: [{ kind: "imports", scope: host("two.test") }],
    back: [{ kind: "imports", scope: host("one.test") }],
  },
  "one port becomes every port": {
    present: caps({ network: ["one.test:8443"], imports: false }),
    next: caps({ network: ["one.test"], imports: false }),
    more: [{ kind: "network", scope: host("one.test") }],
  },
  "any address": {
    present: caps({ network: ["one.test"], imports: false }),
    next: caps({ network: true, imports: false }),
    more: [{ kind: "network", scope: { type: "all" } }],
  },
  "another folder to read": {
    present: caps({ read: ["notes"] }),
    next: caps({ read: ["notes", "vault"] }),
    more: [files("read", "vault")],
  },
  "a folder to write that was only read": {
    present: caps({ read: ["vault"] }),
    next: caps({ read: ["vault"], write: ["vault"] }),
    more: [files("write", "vault")],
  },
  "a direct instead of a mediated grant": {
    present: caps({ read: [], filesystem: { read: ["/srv/in"] } }),
    next: caps({ read: ["/srv/in"] }),
    more: [files("read", "/srv/in")],
    back: [files("read", "/srv/in", true)],
  },
  "a grant through a setting": {
    present: {
      manifest: {
        settings: throughSetting({}).manifest.settings,
        capabilities: {},
      },
    },
    next: throughSetting({}),
    more: [files("write", folder, true)],
  },
  "the changed default of a folder setting": {
    present: throughSetting({}),
    next: throughSetting({ default: "Drawings" }),
    more: [files("write", folder, true)],
    back: [files("write", folder, true)],
  },
  "a blocking hook": {
    present: { manifest: { hooks: ["pre-save"] } },
    next: { manifest: { hooks: ["pre-save", "pre-delete"] } },
    more: [{ kind: "hook", hook: "pre-delete" }],
  },
  "a hook that hears of events, without the whole vault": {
    present: caps({ read: ["notes"] }),
    next: {
      manifest: { hooks: ["on-save"], capabilities: { read: ["notes"] } },
    },
    more: [{ kind: "hook", hook: "on-save" }],
  },
  "a hook that hears of events, with the whole vault only mediated": {
    present: caps({ read: [], filesystem: { read: ["vault"] } }),
    next: {
      manifest: {
        hooks: ["on-save"],
        capabilities: { read: [], filesystem: { read: ["vault"] } },
      },
    },
    more: [{ kind: "hook", hook: "on-save" }],
  },
  "a hook that hears of events, with the whole vault": {
    present: {},
    next: { manifest: { hooks: ["on-save"] } },
    more: [],
  },
  "editor code": {
    present: {},
    next: { files: ["client.js"] },
    more: [{ kind: "browser-code", part: "editor" }],
  },
  "app code": {
    present: { files: ["client.js"] },
    next: {
      manifest: { runtime: { server: "service.js", client: "app.js" } },
      files: ["client.js", "app.js"],
    },
    more: [{ kind: "browser-code", part: "app" }],
  },
  "a style sheet": {
    present: { files: ["client.js"] },
    next: { files: ["client.js", "styles.css"] },
    more: [{ kind: "browser-code", part: "styles" }],
  },
  "rendering code": {
    present: {},
    next: { files: ["main.js"] },
    more: [{ kind: "server-code", part: "rendering" }],
  },
  "a service": {
    present: { manifest: { runtime: {} }, files: ["main.js"] },
    next: { files: ["main.js"] },
    more: [{ kind: "server-code", part: "service" }],
  },
  "endpoints": {
    present: {},
    next: { files: ["endpoints/get.ts"] },
    more: [{ kind: "server-code", part: "endpoints" }],
  },
  "sync": {
    present: {},
    next: { manifest: { driver }, files: ["driver.js"] },
    more: [{ kind: "sync" }],
  },
  "sync with other capabilities": {
    present: { manifest: { driver }, files: ["driver.js"] },
    next: {
      manifest: {
        driver: {
          ...driver,
          capabilities: { ...driver.capabilities, limits: { maxBatch: 7 } },
        },
      },
      files: ["driver.js"],
    },
    more: [{ kind: "sync" }],
    back: [{ kind: "sync" }],
  },
  "keeping versions": {
    present: {},
    next: { manifest: { versioning: { extensions: [".md"] } } },
    more: [{ kind: "keeps-versions", extensions: [".md"] }],
  },
  "keeping versions of more file types": {
    present: { manifest: { versioning: { extensions: [".md"] } } },
    next: { manifest: { versioning: { extensions: [".md", ".png"] } } },
    more: [{ kind: "keeps-versions", extensions: [".png"] }],
  },
  "keeping versions of every file": {
    present: { manifest: { versioning: { extensions: [".md"] } } },
    next: { manifest: { versioning: {} } },
    more: [{ kind: "keeps-versions", extensions: true }],
  },
  "what is not access": {
    present: {},
    next: {
      manifest: {
        name: "Renamed",
        version: "9.0.0",
        author: "Someone",
        source: "elsewhere",
        license: "MIT",
        runtime: { server: "other.js", restartSafe: true },
        changes: { apiVersion: 1 },
        settings: throughSetting({}).manifest.settings,
      },
      files: ["other.js"],
    },
    more: [],
  },
};
for (
  const [name, { present, next, more, back = [] }] of Object.entries(cases)
) {
  Deno.test(`plugin access: ${name}`, () => {
    const before = read(present), after = read(next);
    assertEquals(moreAccess(before, after), more);
    assertEquals(moreAccess(after, before), back);
    assertEquals(moreAccess(after, after), []);
  });
}

Deno.test("plugin access: without a readable present version everything is more", () => {
  const next = read({
    manifest: {
      hooks: ["pre-save", "on-save"],
      runtime: { server: "service.js", client: "app.js" },
      driver,
      versioning: {},
      capabilities: {
        network: ["one.test"],
        imports: false,
        write: ["Drawings"],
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
  });
  const order = (rows: readonly Access[]) =>
    rows.map((row) => JSON.stringify(row)).sort();
  const expected: Access[] = [
    { kind: "network", scope: host("one.test") },
    files("read", "vault"),
    files("write", "Drawings"),
    { kind: "hook", hook: "pre-save" },
    { kind: "hook", hook: "on-save" },
    { kind: "browser-code", part: "editor" },
    { kind: "browser-code", part: "app" },
    { kind: "browser-code", part: "styles" },
    { kind: "server-code", part: "rendering" },
    { kind: "server-code", part: "service" },
    { kind: "server-code", part: "endpoints" },
    { kind: "sync" },
    { kind: "keeps-versions", extensions: true },
  ];
  assertEquals(order(moreAccess(undefined, next)), order(expected));
});

Deno.test("plugin review: shows a style sheet, and the events a plugin hears of unless it reads the whole vault", () => {
  const shown = (version: Version) => {
    const { styles, hears } = reviewManifest(read(version));
    return [styles, hears];
  };
  const hooks = ["pre-save", "on-save", "on-sync"];
  const reading = (capabilities: Record<string, unknown>) => ({
    manifest: { hooks, capabilities },
  });
  assertEquals(shown({ files: ["styles.css"] }), [true, []]);
  assertEquals(shown(reading({ read: ["vault"] })), [false, []]);
  for (const filesystem of [undefined, { read: ["vault"] }]) {
    assertEquals(shown(reading({ read: ["notes"], filesystem })), [
      false,
      ["on-save", "on-sync"],
    ]);
  }
});

Deno.test("plugin access: an Admin's ticks change only the addresses in the manifest, and an unticked one is blocked", () => {
  const manifest = read(
    caps({ network: ["one.test:443", "two.test"], imports: ["two.test"] }),
  );
  const list = (...names: string[]) => names.map(host);
  const all = { type: "all" as const };
  for (
    const { now, allow, expected } of [
      {
        // One address of two, with both kinds.
        now: [false, list(), list()],
        allow: [list("two.test"), list("two.test")],
        expected: [true, list("two.test"), list("two.test")],
      },
      {
        // Asked for while running: kept.
        now: [true, list("one.test:443", "other.test"), list("more.test")],
        allow: [list("two.test"), list()],
        expected: [true, list("other.test", "two.test"), list("more.test")],
      },
      {
        // Every port would include the one that was not ticked.
        now: [true, list("one.test"), list()],
        allow: [list("two.test"), list()],
        expected: [true, list("two.test"), list()],
      },
      {
        now: [true, [all], list()],
        allow: [list("one.test:443", "two.test"), list()],
        expected: [true, [all, ...list("one.test:443", "two.test")], list()],
      },
      {
        // Nothing ticked leaves the master switch alone.
        now: [false, list("other.test"), list()],
        allow: [list(), list()],
        expected: [false, list("other.test"), list()],
      },
    ] as {
      now: [boolean, Scope[], Scope[]];
      allow: [Scope[], Scope[]];
      expected: [boolean, Scope[], Scope[]];
    }[]
  ) {
    const [allowNetwork, network, imports] = now;
    const next = approvalsWith(
      { allowNetwork, network, imports },
      { network: allow[0], imports: allow[1] },
      manifest,
    );
    assertEquals([next.allowNetwork, next.network, next.imports], expected);
  }
});

Deno.test("plugin access: each address of a review says what it may do now, and what ends with the old code", () => {
  const present = read(
    caps({ network: ["one.test", "two.test"], imports: false }),
  );
  const next = read(
    caps({
      network: ["one.test", "two.test", "new.test"],
      imports: ["one.test"],
    }),
  );
  const list = (...names: string[]) => names.map(host);
  const given = {
    now: {
      allowNetwork: true,
      network: list("one.test", "asked.test", "idle.test"),
      imports: [],
    },
    allowed: { network: list("one.test", "asked.test"), imports: [] },
  };
  const both = ["network", "imports"], one = ["network"];
  const named = [
    // Its imports are new, so it is not simply allowed.
    { scope: host("one.test"), kinds: both, now: "new" },
    { scope: host("two.test"), kinds: one, now: "blocked" },
  ];
  const order = (rows: readonly unknown[]) =>
    rows.map((row) => JSON.stringify(row)).sort();
  assertEquals(
    order(connectionRows(next, present, given, false)),
    order([
      ...named,
      { scope: host("new.test"), kinds: one, now: "new" },
      {
        scope: host("asked.test"),
        kinds: one,
        now: "allowed",
        after: "blocked-until-asked",
      },
    ]),
  );
  // The same code again keeps what it asked for while it was running.
  assertEquals(
    order(connectionRows(present, present, given, true)),
    order([
      { scope: host("one.test"), kinds: one, now: "allowed" },
      { scope: host("two.test"), kinds: one, now: "blocked" },
      { scope: host("asked.test"), kinds: one, now: "allowed", after: "kept" },
      { scope: host("idle.test"), kinds: one, now: "blocked", after: "kept" },
    ]),
  );
});

Deno.test("plugin access: where the manifest asks for any address, an approved host is one the Admin decides on", () => {
  const manifest = read(caps({ network: true, imports: false }));
  const approved = {
    allowNetwork: true,
    network: [host("old.test")],
    imports: [],
  };
  const allowing = (...names: string[]) =>
    approvalsWith(
      approved,
      { network: names.map(host), imports: [] },
      manifest,
    ).network;
  assertEquals(
    [allowing("new.test"), allowing("old.test"), allowing()],
    [[host("new.test")], [host("old.test")], []],
  );
  const given = {
    now: approved,
    allowed: { network: approved.network, imports: [] },
  };
  for (const sameCode of [true, false]) {
    assertEquals(connectionRows(manifest, manifest, given, sameCode), [
      { scope: { type: "all" }, kinds: ["network"], now: "blocked" },
      { scope: host("old.test"), kinds: ["network"], now: "allowed" },
    ]);
  }
});
