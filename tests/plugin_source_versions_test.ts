// SPDX-License-Identifier: LGPL-3.0-only
/** Stored source plugin versions: what may be stored, and that a stored
 * version is complete on disk before anything names it. */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { basename, dirname } from "@std/path";
import { AdmissionRefusal } from "../server/auth/admission_refusal.ts";
import {
  PublicationRecoveryRequired,
  StoredConfigDurabilityError,
} from "../server/config/file_store.ts";
import { PluginContractError } from "../server/plugins/contracts.ts";
import { OperationError } from "../server/plugins/errors.ts";
import type { PluginPackage } from "../server/plugins/source_versions.ts";
import { PluginSourceError } from "../server/plugins/sources/errors.ts";
import {
  directoryNames,
  directoryTreeFiles,
} from "./helpers/directory_names.ts";
import { observeDurability } from "./helpers/durability.ts";
import { pluginPackage } from "./helpers/plugin_package.ts";
import {
  type VersionsFixture,
  withSourceVersions,
} from "./helpers/source_versions.ts";
import { bounded } from "./helpers/worker_liveness.ts";

type Versions = ReturnType<VersionsFixture["open"]>;
const ID = "shared-probe";
const one = pluginPackage(ID, "1.0.0");
const two = pluginPackage(ID, "2.0.0");

const numbers = (versions: Versions) =>
  versions.snapshot().map(({ id, sourceId, versions }) => [
    id,
    sourceId,
    versions.map(({ version }) => version),
  ]);

/** Every file of the instance with its text: a refusal leaves it unchanged. */
const files = (root: string) =>
  directoryTreeFiles(root).map(({ path }) => [
    path,
    Deno.readTextFileSync(path),
  ]);

async function refusal(work: Promise<unknown>): Promise<string> {
  return (await assertRejects(() => work, PluginContractError)).code;
}

Deno.test("plugin versions: a published version has exactly the package's bytes and survives reopening", () =>
  withSourceVersions(async (f) => {
    const input = pluginPackage(ID, "1.0.0", {
      manifest: { runtime: { server: "service.js" }, hooks: ["pre-save"] },
      files: {
        "service.js": "export const activate = () => {};",
        "endpoints/deep/get.ts": "export default () => 1;",
      },
    });
    const versions = f.open();
    const published = await versions.publish(f.admin(), input, null);
    assertEquals(
      [published.state, published.committed, published.notificationFailed],
      ["committed", true, false],
    );
    const entry = versions.reader.get(ID, published.fingerprint);
    assert(entry?.manifest);
    assertEquals(entry.origin, {
      kind: "source",
      stored: {
        sourceId: "official",
        version: "1.0.0",
        commit: input.commit,
      },
    });
    assertEquals(
      files(entry.dir),
      input.files.map(({ path, data }) => [
        `${entry.dir}/${path}`,
        new TextDecoder().decode(data),
      ]).sort(([a], [b]) => a < b ? -1 : 1),
    );
    const [{ versions: [stored] }] = versions.snapshot();
    assertEquals(stored, {
      version: "1.0.0",
      commit: input.commit,
      fingerprint: published.fingerprint,
      folder: basename(dirname(entry.dir)),
      guards: ["pre-save"],
    });
    const before = versions.snapshot();
    await versions.close();
    const reopened = f.open();
    assertEquals(reopened.snapshot(), before);
    assertEquals(
      reopened.reader.get(ID, published.fingerprint)?.manifest,
      entry.manifest,
    );
    assertEquals(reopened.reader.get(ID, "0".repeat(64)), undefined);
  }));

Deno.test("plugin versions: one owner per instance; reopening confirms the record on disk", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    await versions.publish(f.admin(), one, null);
    assertThrows(
      f.open,
      Error,
      "Instance already owns its plugin versions",
    );
    await versions.close();
    observeDurability((events, failSync) => {
      failSync(f.record, "file");
      assertThrows(
        f.open,
        StoredConfigDurabilityError,
        "Stored configuration directory durability could not be confirmed.",
      );
      assertEquals(events, [{ kind: "file", file: f.record }]);
    });
    assertEquals(numbers(f.open()), [[ID, "official", ["1.0.0"]]]);
  }));

Deno.test("plugin versions: an empty record is valid; a malformed one stops startup and is kept", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    await versions.publish(f.admin(), one, null);
    await versions.publish(f.admin(), two, "1.0.0");
    await versions.close();
    Deno.writeTextFileSync(f.record, '{"version":1,"plugins":[]}');
    const empty = f.open();
    assertEquals(empty.snapshot(), []);
    await empty.close();
    const good = {
      version: "1.0.0",
      commit: "c".repeat(40),
      fingerprint: "a".repeat(64),
      folder: "00000000-0000-4000-8000-00000000000a",
      guards: [],
    };
    const plugin = (versions: unknown[], more = {}) => ({
      version: 1,
      plugins: [{ id: ID, sourceId: "official", versions, ...more }],
    });
    const other = { ...good, folder: good.folder.replace(/a$/, "b") };
    for (
      const invalid of [
        "{",
        JSON.stringify({ version: 2, plugins: [] }),
        JSON.stringify({ version: 1 }),
        ...[
          plugin([]),
          plugin([good], { sourceId: "http://git.test" }),
          plugin([good], { id: "a/b" }),
          plugin([{ ...good, version: "1.0" }]),
          plugin([{ ...good, commit: "main" }]),
          plugin([{ ...good, folder: "../outside" }]),
          plugin([{ ...good, guards: ["on-save"] }]),
          plugin([{ ...good, extra: true }]),
          plugin([good, other]),
          plugin([{ ...good, version: "2.0.0" }, other]),
          plugin([good, { ...good, version: "2.0.0" }]),
          {
            version: 1,
            plugins: [good, other].map((row) => ({
              id: ID,
              sourceId: "official",
              versions: [row],
            })),
          },
        ].map((value) => JSON.stringify(value)),
      ]
    ) {
      Deno.writeTextFileSync(f.record, invalid);
      assertThrows(
        f.open,
        Error,
        "Invalid plugin versions record; original bytes retained",
      );
      assertEquals(Deno.readTextFileSync(f.record), invalid);
    }
  }));

Deno.test("plugin versions: files of the unreleased format 1 are neither read nor changed", () =>
  withSourceVersions((f) => {
    const generation = "00000000-0000-4000-8000-00000000000a";
    const old = `${f.instancePath}/.catalog-generations/${generation}/${ID}`;
    Deno.mkdirSync(old, { recursive: true });
    Deno.writeTextFileSync(`${old}/main.js`, "// old");
    Deno.writeTextFileSync(
      `${f.instancePath}/plugin-catalog.json`,
      JSON.stringify({
        version: 1,
        revision: 1,
        installed: [{
          id: ID,
          sourceId: "official",
          fingerprint: "a".repeat(64),
          generation,
          depot: "instance",
        }],
      }),
    );
    const before = files(f.instancePath);
    const versions = f.open();
    versions.removeUnused(new Set());
    assertEquals([versions.snapshot(), versions.reader.has(ID)], [[], false]);
    assertEquals(files(f.instancePath), before);
  }));

Deno.test("plugin versions: a package that is not one valid plugin is refused and nothing is written", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    const before = files(f.instancePath);
    const without = (name: string): PluginPackage => ({
      ...one,
      files: one.files.filter(({ path }) => path !== name),
    });
    for (
      const invalid of [
        without("manifest.json"),
        without("client.js"),
        pluginPackage("a/b", "1.0.0"),
        pluginPackage(ID, "1.0"),
        pluginPackage(ID, "01.0.0"),
        pluginPackage(ID, "1.0.0-beta"),
        pluginPackage(ID, "1.0.0", { commit: "main" }),
        pluginPackage(ID, "1.0.0", { manifest: { hooks: ["pre-save"] } }),
        ...["../outside.js", "/abs.js", "a//b.js", "./a.js", "a\\b.js"].map(
          (file) =>
            pluginPackage(ID, "1.0.0", { files: { [file]: "export {};" } }),
        ),
        { ...one, files: [...one.files, one.files[1]] },
      ]
    ) {
      assertEquals(
        await refusal(versions.publish(f.admin(), invalid, null)),
        "invalid_plugin_package",
      );
    }
    assertEquals(files(f.instancePath), before);
  }));

Deno.test("plugin versions: only a live Admin of this instance may publish", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    const before = files(f.instancePath);
    for (const [who, leaseOf] of Object.entries(f.refused())) {
      const error = await assertRejects(
        async () => await versions.publish(leaseOf(), one, null),
        AdmissionRefusal,
        "HTTP 403",
      );
      assertEquals([who, error.code], [who, "operation_not_permitted"]);
    }
    assertEquals(files(f.instancePath), before);
  }));

/** One fact that changes after a publication was admitted and while it waits
 * for its turn. `first` is stored beforehand; `ahead` has the turn before it. */
const changes: Record<string, {
  first?: PluginPackage;
  ahead?: [PluginPackage, string | null];
  change?(f: VersionsFixture): void;
  refused(work: Promise<unknown>): Promise<unknown>;
  stored: ReturnType<typeof numbers>;
}> = {
  "the account loses Admin": {
    change: (f) => f.level("edit"),
    refused: (work) =>
      assertRejects(() => work, OperationError, "Access policy changed"),
    stored: [],
  },
  "the session expires": {
    change: (f) => void (f.clock.now = 10),
    refused: (work) => assertRejects(() => work, AdmissionRefusal, "HTTP 401"),
    stored: [],
  },
  "the operator stops allowing the source": {
    change: (f) => void (f.sources.allowedsources = ["lab"]),
    refused: async (work) =>
      assertEquals(
        (await assertRejects(() => work, PluginSourceError)).kind,
        "not-allowed",
      ),
    stored: [],
  },
  "the source loses its address": {
    change: (f) => void (delete f.sources.sources.official),
    refused: async (work) =>
      assertEquals(
        (await assertRejects(() => work, PluginSourceError)).kind,
        "no-address",
      ),
    stored: [],
  },
  "another source installs the ID": {
    ahead: [pluginPackage(ID, "1.0.0", { sourceId: "lab" }), null],
    refused: async (work) =>
      assertEquals(await refusal(work), "plugin_source_mismatch"),
    stored: [[ID, "lab", ["1.0.0"]]],
  },
  "the operator places a folder": {
    first: one,
    change: (f) => f.addFolder(ID),
    refused: async (work) =>
      assertEquals(await refusal(work), "plugin_folder_exists"),
    stored: [[ID, "official", ["1.0.0"]]],
  },
  "the ID becomes built in": {
    change: (f) => f.addBuiltIn(ID),
    refused: async (work) =>
      assertEquals(await refusal(work), "plugin_built_in"),
    stored: [],
  },
  "the newest version is no longer the one the caller saw": {
    first: one,
    ahead: [pluginPackage(ID, "1.5.0"), "1.0.0"],
    refused: async (work) =>
      assertEquals(await refusal(work), "plugin_version_changed"),
    stored: [[ID, "official", ["1.0.0", "1.5.0"]]],
  },
};
for (const [name, row] of Object.entries(changes)) {
  Deno.test(`plugin versions: a waiting publication is refused when ${name}`, () =>
    withSourceVersions(async (f) => {
      const versions = f.open();
      if (row.first) await versions.publish(f.admin(), row.first, null);
      const before = directoryNames(f.instancePath);
      const ahead = row.ahead && versions.publish(f.admin(), ...row.ahead);
      const waiting = versions.publish(
        f.admin(5),
        row.first ? two : one,
        row.first ? "1.0.0" : null,
      );
      row.change?.(f);
      await Promise.all([ahead, row.refused(waiting)]);
      assertEquals(numbers(versions), row.stored);
      if (!row.ahead && !row.first) {
        assertEquals(
          directoryNames(f.instancePath).filter((name) =>
            !before.includes(name) && name !== "plugins"
          ),
          [],
        );
      }
      await versions.close();
      assertEquals(numbers(f.open()), row.stored);
    }));
}

Deno.test("plugin versions: a version must be newer than the newest stored one", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    await versions.publish(f.admin(), pluginPackage(ID, "1.9.0"), null);
    await versions.publish(f.admin(), pluginPackage(ID, "1.10.0"), "1.9.0");
    for (const version of ["1.9.0", "1.9.5", "1.10.0"]) {
      assertEquals(
        await refusal(
          versions.publish(f.admin(), pluginPackage(ID, version), "1.10.0"),
        ),
        "plugin_version_not_newer",
      );
    }
    assertEquals(numbers(versions), [[ID, "official", ["1.9.0", "1.10.0"]]]);
  }));

Deno.test("plugin versions: the source that owns an ID can update it after the ID became built in, another source cannot take it", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    await versions.publish(f.admin(), one, null);
    f.addBuiltIn(ID);
    assertEquals(
      await refusal(
        versions.publish(
          f.admin(),
          pluginPackage(ID, "2.0.0", { sourceId: "lab" }),
          "1.0.0",
        ),
      ),
      "plugin_source_mismatch",
    );
    await versions.publish(f.admin(), two, "1.0.0");
    assertEquals(numbers(versions), [[ID, "official", ["1.0.0", "2.0.0"]]]);
  }));

for (
  const [damage, apply] of Object.entries({
    damaged: (dir: string) =>
      Deno.writeTextFileSync(`${dir}/client.js`, "// x"),
    missing: (dir: string) =>
      Deno.removeSync(dirname(dir), { recursive: true }),
  })
) {
  Deno.test(`plugin versions: a ${damage} version is repaired only by the same bytes`, () =>
    withSourceVersions(async (f) => {
      const versions = f.open();
      await versions.publish(f.admin(), one, null);
      const { fingerprint } = await versions.publish(f.admin(), two, "1.0.0");
      const [{ versions: [oldest, newest] }] = versions.snapshot();
      const { dir } = versions.reader.get(ID, fingerprint)!;
      await versions.close();
      apply(dir);

      const reopened = f.open();
      const failed = reopened.reader.get(ID, fingerprint);
      assertEquals(
        [failed?.manifest, failed?.diagnostic?.code],
        [undefined, "plugin_manifest_invalid"],
      );
      assertEquals(
        await refusal(
          reopened.publish(
            f.admin(),
            pluginPackage(ID, "2.0.0", { files: { "client.js": "// other" } }),
            "2.0.0",
          ),
        ),
        "plugin_version_differs",
      );
      const repaired = await reopened.publish(f.admin(), two, "2.0.0");
      assertEquals(repaired.fingerprint, fingerprint);
      const entry = reopened.reader.get(ID, fingerprint);
      assert(entry?.manifest);
      assertEquals(reopened.snapshot(), [{
        id: ID,
        sourceId: "official",
        versions: [oldest, { ...newest, folder: basename(dirname(entry.dir)) }],
      }]);
      assertEquals(
        await refusal(reopened.publish(f.admin(), two, "2.0.0")),
        "plugin_version_not_newer",
      );
    }));
}

Deno.test("plugin versions: a stored version is read in full once, not on later reads", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    const { fingerprint } = await versions.publish(f.admin(), one, null);
    await versions.close();
    const reopened = f.open();
    const read = Deno.readFileSync;
    const reads: string[] = [];
    try {
      Deno.readFileSync = (file) => {
        reads.push(basename(String(file)));
        return read(file);
      };
      const first = reopened.reader.get(ID, fingerprint);
      assertEquals(reads.sort(), ["client.js", "manifest.json"]);
      assertStrictEquals(reopened.reader.get(ID, fingerprint), first);
      assertEquals(reads.length, 2);
    } finally {
      Deno.readFileSync = read;
    }
  }));

Deno.test("plugin versions: Admin session expiry during the final read-back refuses the publication", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    const before = files(f.instancePath);
    const read = Deno.readFileSync;
    await observeDurability(async (events) => {
      try {
        Deno.readFileSync = (file) => {
          const bytes = read(file);
          // Earlier read-backs run before the record candidate is on disk.
          if (
            String(file).startsWith(`${f.folders}/`) &&
            events.some(({ kind, file }) =>
              kind === "file" && file.startsWith(`${f.instancePath}/.config-`)
            )
          ) f.clock.now = 5;
          return bytes;
        };
        const error = await assertRejects(
          () => versions.publish(f.admin(5), one, null),
          AdmissionRefusal,
          "HTTP 401",
        );
        assertEquals(error.code, "credentials_refused");
      } finally {
        Deno.readFileSync = read;
      }
      assertEquals(f.clock.now, 5);
      assertEquals(events.filter(({ file }) => file === f.record), []);
    });
    assertEquals(versions.snapshot(), []);
    assertEquals(files(f.instancePath), before);
    assertEquals(directoryNames(f.folders), []);
  }));

Deno.test("plugin versions: closing refuses a waiting publication and releases the instance", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    const waiting = versions.publish(f.admin(), one, null);
    const closing = versions.close();
    await assertRejects(() => waiting, Error, "Owner is retired");
    await bounded(closing, "plugin versions closed");
    assertThrows(versions.snapshot, Error, "Owner is retired");
    assertThrows(
      () => versions.reader.get(ID, "a".repeat(64)),
      Error,
      "Owner is retired",
    );
    assertEquals(f.open().snapshot(), []);
  }));

Deno.test("plugin versions: an interrupted publication stores nothing and leaves only an unnamed folder", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    const mkdir = Deno.mkdirSync;
    try {
      Deno.mkdirSync = (file, options) => {
        if (String(file) === f.folders) {
          throw new Deno.errors.PermissionDenied("interrupted preparation");
        }
        mkdir(file, options);
      };
      await assertRejects(
        () => versions.publish(f.admin(), one, null),
        Deno.errors.PermissionDenied,
        "interrupted preparation",
      );
    } finally {
      Deno.mkdirSync = mkdir;
    }
    // Interrupt after the code was written and keep its folder, as a crash can.
    const open = Deno.openSync, remove = Deno.removeSync;
    try {
      Deno.openSync = (file, options) => {
        if (String(file).startsWith(`${f.instancePath}/.config-`)) {
          throw new Deno.errors.PermissionDenied("interrupted publication");
        }
        return open(file, options);
      };
      Deno.removeSync = (file, options) => {
        if (String(file).startsWith(`${f.folders}/`)) {
          throw new Deno.errors.PermissionDenied("interrupted cleanup");
        }
        remove(file, options);
      };
      const error = await assertRejects(
        () => versions.publish(f.admin(), one, null),
        AggregateError,
        "Plugin publication failed and staging cleanup was incomplete",
      );
      assertEquals(error.errors.map(({ message }) => message), [
        "interrupted publication",
        "interrupted cleanup",
      ]);
    } finally {
      Deno.openSync = open;
      Deno.removeSync = remove;
    }
    assertEquals(
      directoryTreeFiles(f.folders).map(({ path }) =>
        path.split("/").slice(-2).join("/")
      ),
      [`${ID}/client.js`, `${ID}/manifest.json`],
    );
    await versions.close();
    const reopened = f.open();
    assertEquals([reopened.snapshot(), reopened.reader.has(ID)], [[], false]);
    await reopened.publish(f.admin(), one, null);
    reopened.removeUnused(new Set());
    const [{ versions: [{ folder }] }] = reopened.snapshot();
    assertEquals(directoryNames(f.folders), [folder]);
  }));

Deno.test("plugin versions: recovery-required refuses publishing until restart; stored code stays readable", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    const first = await versions.publish(f.admin(), one, null);
    const entry = versions.reader.get(ID, first.fingerprint);
    const notices: string[] = [];
    versions.reader.subscribe((id) => void notices.push(id));
    const second = await observeDurability(async (events, failSync) => {
      failSync(f.record, "file");
      const outcome = await versions.publish(f.admin(), two, "1.0.0");
      assertEquals(
        events.filter(({ file }) => file === f.record).map(({ kind }) => kind),
        ["rename", "file"],
      );
      return outcome;
    });
    assertEquals([second.state, second.committed], ["recovery-required", true]);
    assertEquals(notices, []);
    for (const refused of [versions.snapshot, versions.reader.assertSettled]) {
      assertThrows(refused, PublicationRecoveryRequired);
    }
    await assertRejects(
      () => versions.publish(f.admin(), pluginPackage(ID, "3.0.0"), "1.0.0"),
      PublicationRecoveryRequired,
    );
    assertStrictEquals(versions.reader.get(ID, first.fingerprint), entry);
    await versions.close();
    assertEquals(numbers(f.open()), [[ID, "official", ["1.0.0", "2.0.0"]]]);
  }));

Deno.test("plugin versions: a failing notice is reported and does not stop the others or the publication", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    const notices: string[] = [];
    versions.reader.subscribe(() => {
      throw new Error("observer failed");
    });
    versions.reader.subscribe((id) => void notices.push(id));
    const outcome = await versions.publish(f.admin(), one, null);
    assertEquals(
      [outcome.state, outcome.committed, outcome.notificationFailed],
      ["committed", true, true],
    );
    assertEquals(notices, [ID]);
    await versions.publish(f.admin(), two, "1.0.0");
    assertEquals(notices, [ID, ID]);
  }));

Deno.test("plugin versions: cleanup keeps accepted and newest versions and writes the record before it deletes", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    const { fingerprint } = await versions.publish(f.admin(), one, null);
    await versions.publish(f.admin(), two, "1.0.0");
    await versions.publish(f.admin(), pluginPackage(ID, "3.0.0"), "2.0.0");
    const folderOf = Object.fromEntries(
      versions.snapshot()[0].versions.map((row) => [row.version, row.folder]),
    );
    observeDurability((events) => {
      versions.removeUnused(new Set([fingerprint]));
      assertEquals(
        events.filter(({ kind }) => kind === "rename" || kind === "unlink").map(
          ({ kind, file }) => [kind, file],
        ),
        [
          ["rename", f.record],
          ["unlink", `${f.folders}/${folderOf["2.0.0"]}`],
        ],
      );
    }, (file) => file.startsWith(`${f.folders}/`));
    assertEquals(numbers(versions), [[ID, "official", ["1.0.0", "3.0.0"]]]);
    assertEquals(
      directoryNames(f.folders),
      [folderOf["1.0.0"], folderOf["3.0.0"]].sort(),
    );
    assert(versions.reader.get(ID, fingerprint)?.manifest);
  }));

for (const step of ["deleting a folder", "syncing the folders"] as const) {
  Deno.test(`plugin versions: cleanup that fails while ${step} keeps the server usable and is finished by the next start`, () =>
    withSourceVersions(async (f) => {
      const versions = f.open();
      await versions.publish(f.admin(), one, null);
      await versions.publish(f.admin(), two, "1.0.0");
      const [oldest, newest] = versions.snapshot()[0].versions;
      const unused = `${f.folders}/${oldest.folder}`;
      const remove = Deno.removeSync;
      observeDurability((_events, failSync) => {
        if (step === "syncing the folders") failSync(f.folders);
        else {
          Deno.removeSync = (file, options) => {
            if (file === unused) {
              throw new Deno.errors.PermissionDenied("unused version");
            }
            remove(file, options);
          };
        }
        versions.removeUnused(new Set());
      });
      Deno.removeSync = remove;
      assertEquals(numbers(versions), [[ID, "official", ["2.0.0"]]]);
      await versions.close();
      const reopened = f.open();
      reopened.removeUnused(new Set());
      assertEquals(directoryNames(f.folders), [newest.folder]);
      assert(reopened.reader.get(ID, newest.fingerprint)?.manifest);
    }));
}
