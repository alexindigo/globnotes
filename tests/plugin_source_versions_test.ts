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
  StoredConfigConflict,
  StoredConfigDurabilityError,
} from "../server/config/file_store.ts";
import { PluginContractError } from "../server/plugins/contracts.ts";
import { OperationError } from "../server/plugins/errors.ts";
import { standingAuthority } from "../server/plugins/installation_policy.ts";
import { installedSource } from "../server/plugins/installed_source.ts";
import {
  type PluginPackage,
  VERSION_FILES,
} from "../server/plugins/source_versions.ts";
import { PluginSourceError } from "../server/plugins/sources/errors.ts";
import {
  directoryNames,
  directoryTreeFiles,
} from "./helpers/directory_names.ts";
import { observeDurability } from "./helpers/durability.ts";
import { pluginPackage } from "./helpers/plugin_package.ts";
import {
  holdFileCall,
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
      author: input.author,
      description: input.description,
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

Deno.test("plugin versions: a fingerprint does not depend on how the files were read", () =>
  withSourceVersions(async (f) => {
    const input = pluginPackage("nested-probe", "1.0.0", {
      files: {
        "README.md": "readme",
        "Zeta.js": "z",
        "alpha.js": "a",
        "Beta/one.js": "1",
        "beta-two.js": "2",
        "lib/a.js": "la",
        "lib/B.js": "lb",
        "lib/deep/C/x.js": "x",
        "lib/deep/c.js": "c",
        "lib.js": "l",
        "lib-x/a.js": "q",
        "a10.js": "10",
        "a9.js": "9",
        "_u.js": "u",
        "\u00e9t\u00e9.js": "e",
      },
    });
    const versions = f.open();
    const { fingerprint } = await versions.publish(f.admin(), input, null);
    // What globnotes computed before it read stored files asynchronously.
    assertEquals(
      fingerprint,
      "90bfceb6cf52247bd313864b4f040ed338a781ad1b97c16840661dcca76a0f71",
    );
    const entry = versions.reader.get("nested-probe", fingerprint);
    assert(entry?.manifest);
    assertEquals(installedSource(entry.dir).fingerprint, fingerprint);
  }));

Deno.test("plugin versions: code is on disk, folders last, before the record names it", () =>
  withSourceVersions(async (f) => {
    const calls: string[] = [];
    const short = (file: string) =>
      file.replace(/^.*\/\.plugin-versions/, "versions")
        .replace(/[a-f0-9-]{36}/, "new");
    const versions = f.open({
      ...VERSION_FILES,
      async createFile(file, bytes) {
        await VERSION_FILES.createFile(file, bytes);
        calls.push(`file ${short(file)}`);
      },
      async syncDirectory(dir) {
        await VERSION_FILES.syncDirectory(dir);
        calls.push(`sync ${short(dir)}`);
      },
      async readFile(file) {
        const bytes = await VERSION_FILES.readFile(file);
        calls.push(`read ${short(file)}`);
        return bytes;
      },
    });
    Deno.mkdirSync(f.folders);
    const rename = Deno.renameSync;
    try {
      Deno.renameSync = (from, to) => {
        rename(from, to);
        if (to === f.record) calls.push("record");
      };
      // The first record is linked into place, later ones are renamed.
      await versions.publish(f.admin(), pluginPackage("first", "1.0.0"), null);
      calls.length = 0;
      await versions.publish(
        f.admin(),
        pluginPackage(ID, "1.0.0", { files: { "lib/deep/x.js": "x" } }),
        null,
      );
    } finally {
      Deno.renameSync = rename;
    }
    const dir = `versions/new/${ID}`;
    assertEquals(calls, [
      `file ${dir}/manifest.json`,
      `file ${dir}/client.js`,
      `file ${dir}/lib/deep/x.js`,
      `sync ${dir}/lib/deep`,
      `sync ${dir}/lib`,
      `sync ${dir}`,
      "sync versions/new",
      "sync versions",
      `read ${dir}/client.js`,
      `read ${dir}/lib/deep/x.js`,
      `read ${dir}/manifest.json`,
      "record",
    ]);
  }));

Deno.test("plugin versions: one owner per instance; reopening confirms the record on disk", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    await versions.publish(f.admin(), one, null);
    assertThrows(
      () => f.open(),
      Error,
      "Instance already owns its plugin versions",
    );
    await versions.close();
    observeDurability((events, failSync) => {
      failSync(f.record, "file");
      assertThrows(
        () => f.open(),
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
      author: "globnotes",
      description: "A plugin of a test.",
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
          plugin([{ ...good, author: "" }]),
          plugin([{ ...good, description: undefined }]),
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
        () => f.open(),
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

/** The standing approval of a vault that wants updates of this plugin, until
 * `ends` is called. */
function standing(id = ID, sourceId = "official") {
  let wanted = true;
  const { authority } = standingAuthority({
    id,
    sourceId,
    assertWanted() {
      if (!wanted) {
        throw new PluginContractError(409, "not_wanted", "Not wanted.");
      }
    },
  });
  return { authority, end: () => void (wanted = false) };
}

Deno.test("plugin versions: a standing approval stores only a newer version of its own plugin, from the source that owns it", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    await versions.publish(f.admin(), one, null);
    await versions.publish(f.admin(), pluginPackage("other", "1.0.0"), null);
    const before = files(f.instancePath);
    const lab = pluginPackage(ID, "2.0.0", { sourceId: "lab" });
    const { authority } = standing();
    const ended = standing();
    ended.end();
    const attempts: Record<string, () => Promise<unknown>> = {
      // `first` is not stored, so no source owns it here.
      "a new plugin": () =>
        versions.publish(
          standing("first").authority,
          pluginPackage("first", "1.0.0"),
          null,
        ),
      "another plugin of its source": () =>
        versions.publish(authority, pluginPackage("other", "2.0.0"), "1.0.0"),
      "another source": () => versions.publish(authority, lab, "1.0.0"),
      "a plugin that another source owns": () =>
        versions.publish(standing(ID, "lab").authority, lab, "1.0.0"),
      "a copied authority": () =>
        versions.publish({ ...authority }, two, "1.0.0"),
      "a version that is not newer": () =>
        versions.publish(authority, one, "1.0.0"),
      "an approval that ended": () =>
        versions.publish(ended.authority, two, "1.0.0"),
    };
    const refused: [string, unknown][] = [];
    for (const [name, attempt] of Object.entries(attempts)) {
      const error = await assertRejects(attempt, Error);
      refused.push([name, Reflect.get(error, "code")]);
    }
    assertEquals(refused, [
      ["a new plugin", "operation_not_permitted"],
      ["another plugin of its source", "operation_not_permitted"],
      ["another source", "operation_not_permitted"],
      ["a plugin that another source owns", "plugin_source_mismatch"],
      ["a copied authority", "operation_not_permitted"],
      ["a version that is not newer", "plugin_version_not_newer"],
      ["an approval that ended", "not_wanted"],
    ]);
    assertEquals(files(f.instancePath), before);
    await versions.publish(authority, two, "1.0.0");
    assertEquals(numbers(versions), [
      ["other", "official", ["1.0.0"]],
      [ID, "official", ["1.0.0", "2.0.0"]],
    ]);
  }));

Deno.test("plugin versions: a standing approval does not repair a damaged version", () =>
  withSourceVersions(async (f) => {
    const before = f.open();
    const { fingerprint } = await before.publish(f.admin(), one, null);
    const { dir } = before.reader.get(ID, fingerprint)!;
    await before.close();
    Deno.writeTextFileSync(`${dir}/client.js`, "// x");
    const versions = f.open();
    const error = await assertRejects(
      () => versions.publish(standing().authority, one, "1.0.0"),
      AdmissionRefusal,
    );
    assertEquals(error.code, "operation_not_permitted");
    assertEquals(versions.reader.get(ID, fingerprint)?.manifest, undefined);
    await versions.publish(f.admin(), one, "1.0.0");
    assert(versions.reader.get(ID, fingerprint)?.manifest);
  }));

for (const call of ["createFile", "readFile"] as const) {
  for (
    const [name, { change, code }] of Object.entries({
      "no vault wants it any more": {
        change: (_f: VersionsFixture, end: () => void) => end(),
        code: "not_wanted",
      },
      "its source is not allowed any more": {
        change: (f: VersionsFixture) => void (f.sources.allowedsources = []),
        code: "not-allowed",
      },
    })
  ) {
    Deno.test(`plugin versions: a standing approval is refused when ${name} during ${call}`, () =>
      withSourceVersions(async (f) => {
        const before = f.open();
        await before.publish(f.admin(), one, null);
        await before.close();
        const held = holdFileCall(f.scope, call, "manifest.json");
        const versions = f.open(held.files);
        const [folders, record] = [
          directoryNames(f.folders),
          Deno.readTextFileSync(f.record),
        ];
        const { authority, end } = standing();
        const work = versions.publish(authority, two, "1.0.0");
        await bounded(held.entered, call);
        change(f, end);
        held.release();
        const error = await assertRejects(() => work, Error);
        assertEquals(
          Reflect.get(error, "code") ?? Reflect.get(error, "kind"),
          code,
        );
        assertEquals(
          [directoryNames(f.folders), Deno.readTextFileSync(f.record)],
          [folders, record],
        );
      }));
  }
}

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

/** Facts another publication cannot change, because it waits for its turn. */
const outside: typeof changes = {
  "another process changes the record": {
    first: one,
    change: (f) => Deno.writeTextFileSync(f.record, "{}"),
    refused: (work) => assertRejects(() => work, StoredConfigConflict),
    stored: [[ID, "official", ["1.0.0"]]],
  },
};
for (
  const [wait, call] of [
    ["a file is written", "createFile"],
    ["the last file is read back", "readFile"],
  ] as const
) {
  for (const [name, row] of Object.entries({ ...changes, ...outside })) {
    const { change, first, refused, stored } = row;
    if (!change) continue;
    Deno.test(`plugin versions: a publication is refused when ${name} while ${wait}`, () =>
      withSourceVersions(async (f) => {
        if (first) {
          const before = f.open();
          await before.publish(f.admin(), first, null);
          await before.close();
        }
        const held = holdFileCall(f.scope, call, "manifest.json");
        const versions = f.open(held.files);
        const before = first ? directoryNames(f.folders) : [];
        const work = versions.publish(
          f.admin(5),
          first ? two : one,
          first ? "1.0.0" : null,
        );
        await bounded(held.entered, wait);
        change(f);
        const record = first && Deno.readTextFileSync(f.record);
        held.release();
        await refused(work);
        assertEquals(numbers(versions), stored);
        assertEquals(directoryNames(f.folders), before);
        assertEquals(first && Deno.readTextFileSync(f.record), record);
        assertEquals(
          directoryNames(f.instancePath).includes("plugin-versions.json"),
          first !== undefined,
        );
      }));
  }
}

for (
  const [name, rival] of Object.entries({
    "another source": {
      input: pluginPackage(ID, "1.0.0", { sourceId: "lab" }),
      code: "plugin_source_mismatch",
    },
    "the same source": {
      input: pluginPackage(ID, "1.5.0"),
      code: "plugin_version_changed",
    },
  })
) {
  Deno.test(`plugin versions: a publication from ${name} waits until the files of the first are stored, and is refused`, () =>
    withSourceVersions(async (f) => {
      const held = holdFileCall(f.scope, "createFile", "client.js");
      const versions = f.open(held.files);
      const first = versions.publish(f.admin(), one, null);
      await bounded(held.entered, "the first file write");
      const second = refusal(versions.publish(f.admin(), rival.input, null));
      held.release();
      assertEquals((await first).state, "committed");
      assertEquals(await second, rival.code);
      assertEquals(numbers(versions), [[ID, "official", ["1.0.0"]]]);
      assertEquals(directoryNames(f.folders).length, 1);
    }));
}

for (const call of ["createFile", "readFile"] as const) {
  Deno.test(`plugin versions: what the source does not offer any more is refused, also when that changes during ${call}`, () =>
    withSourceVersions(async (f) => {
      const held = holdFileCall(f.scope, call, "manifest.json");
      const versions = f.open(held.files);
      let withdrawn = false;
      const assertSource = () => {
        if (withdrawn) {
          throw new PluginSourceError(
            "unknown-commit",
            "official",
            "Withdrawn.",
          );
        }
      };
      const work = versions.publish(f.admin(), one, null, assertSource);
      await bounded(held.entered, call);
      withdrawn = true;
      held.release();
      const error = await assertRejects(() => work, PluginSourceError);
      assertEquals(error.kind, "unknown-commit");
      assertEquals([versions.snapshot(), directoryNames(f.folders)], [[], []]);
    }));
}

Deno.test("plugin versions: a replaced folder is neither published nor deleted", () =>
  withSourceVersions(async (f) => {
    const held = holdFileCall(f.scope, "readFile", "manifest.json");
    const versions = f.open(held.files);
    const work = versions.publish(f.admin(), one, null);
    await bounded(held.entered, "the last read-back");
    const [folder] = directoryNames(f.folders);
    Deno.renameSync(`${f.folders}/${folder}`, `${f.instancePath}/moved`);
    Deno.mkdirSync(`${f.folders}/${folder}/${ID}`, { recursive: true });
    Deno.writeTextFileSync(`${f.folders}/${folder}/${ID}/client.js`, "// x");
    held.release();
    const error = await assertRejects(
      () => work,
      AggregateError,
      "Plugin publication failed and staging cleanup was incomplete",
    );
    assertEquals(
      error.errors.map((each) => each instanceof StoredConfigConflict),
      [true, true],
    );
    assertEquals(versions.snapshot(), []);
    assertEquals(directoryNames(`${f.folders}/${folder}/${ID}`), ["client.js"]);
  }));

for (
  const [damage, apply] of Object.entries({
    "other bytes": (dir: string) =>
      Deno.writeTextFileSync(`${dir}/client.js`, "// x"),
    "a file too many": (dir: string) =>
      Deno.writeTextFileSync(`${dir}/main.js`, "// x"),
    "a folder too many": (dir: string) => Deno.mkdirSync(`${dir}/endpoints`),
    "a file missing": (dir: string) => Deno.removeSync(`${dir}/client.js`),
    "a link instead of a file": (dir: string) => {
      Deno.renameSync(`${dir}/client.js`, `${dir}/../client.js`);
      Deno.symlinkSync("../client.js", `${dir}/client.js`);
    },
  })
) {
  Deno.test(`plugin versions: the read-back refuses ${damage}`, () =>
    withSourceVersions(async (f) => {
      const versions = f.open({
        ...VERSION_FILES,
        async syncDirectory(dir) {
          await VERSION_FILES.syncDirectory(dir);
          // The code folder is synced once, after its last file.
          if (basename(dir) === ID) apply(dir);
        },
      });
      await assertRejects(
        () => versions.publish(f.admin(), one, null),
        StoredConfigConflict,
      );
      assertEquals(versions.snapshot(), []);
      assertEquals(directoryNames(f.folders), []);
    }));
}

Deno.test("plugin versions: a file changed between read-back and first use is damaged, and can be repaired", () =>
  withSourceVersions(async (f) => {
    const held = holdFileCall(f.scope, "readFile", "manifest.json");
    const versions = f.open(held.files);
    const work = versions.publish(f.admin(), one, null);
    await bounded(held.entered, "the last read-back");
    const [folder] = directoryNames(f.folders);
    Deno.writeTextFileSync(`${f.folders}/${folder}/${ID}/client.js`, "// x");
    held.release();
    const { state, fingerprint } = await work;
    assertEquals(state, "committed");
    const entry = versions.reader.get(ID, fingerprint);
    assertEquals([entry?.manifest, entry?.fingerprint, entry?.diagnostic], [
      undefined,
      undefined,
      {
        code: "plugin_manifest_invalid",
        detail: "Installed code does not match its catalog fingerprint",
      },
    ]);
    await versions.publish(f.admin(), one, "1.0.0");
    assert(versions.reader.get(ID, fingerprint)?.manifest);
  }));

Deno.test("plugin versions: a held file write does not hold other requests", () =>
  withSourceVersions(async (f) => {
    const before = f.open();
    const { fingerprint } = await before.publish(f.admin(), one, null);
    await before.close();
    const held = holdFileCall(f.scope, "createFile", "client.js");
    const versions = f.open(held.files);
    const work = versions.publish(f.admin(), two, "1.0.0");
    await bounded(held.entered, "the second file write");
    // Nothing is waiting for the write: reads, and an access change.
    assert(versions.reader.get(ID, fingerprint)?.manifest);
    assertEquals(numbers(versions), [[ID, "official", ["1.0.0"]]]);
    f.level("edit");
    f.level("admin");
    held.release();
    await assertRejects(() => work, OperationError, "Access policy changed");
  }));

Deno.test("plugin versions: other work runs while the files are stored", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    const files = Object.fromEntries(
      Array.from({ length: 50 }, (_, at) => [`lib/${at}.js`, "export {};"]),
    );
    const order: string[] = [];
    const other = Deno.stat(f.instancePath).then(() => {
      order.push("other work");
    });
    await versions.publish(
      f.admin(),
      pluginPackage(ID, "1.0.0", { files }),
      null,
    );
    order.push("stored");
    await other;
    assertEquals(order, ["other work", "stored"]);
  }));

Deno.test("plugin versions: no file or folder of a version is opened synchronously while it is stored", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    const open = Deno.openSync;
    const opened: string[] = [];
    try {
      Deno.openSync = (file, options) => {
        if (String(file).startsWith(f.folders)) opened.push(String(file));
        return open(file, options);
      };
      await versions.publish(
        f.admin(),
        pluginPackage(ID, "1.0.0", { files: { "lib/deep/x.js": "x" } }),
        null,
      );
    } finally {
      Deno.openSync = open;
    }
    assertEquals(opened, []);
    assertEquals(numbers(versions), [[ID, "official", ["1.0.0"]]]);
  }));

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

Deno.test("plugin versions: Admin session expiry while the record is written refuses the publication", () =>
  withSourceVersions(async (f) => {
    const versions = f.open();
    const before = files(f.instancePath);
    await observeDurability(async (events) => {
      const open = Deno.openSync;
      try {
        Deno.openSync = (file, options) => {
          if (String(file).startsWith(`${f.instancePath}/.config-`)) {
            f.clock.now = 5;
          }
          return open(file, options);
        };
        const error = await assertRejects(
          () => versions.publish(f.admin(5), one, null),
          AdmissionRefusal,
          "HTTP 401",
        );
        assertEquals(error.code, "credentials_refused");
      } finally {
        Deno.openSync = open;
      }
      assertEquals(f.clock.now, 5);
      assertEquals(events.filter(({ file }) => file === f.record), []);
    });
    assertEquals(versions.snapshot(), []);
    assertEquals(files(f.instancePath), before);
    assertEquals(directoryNames(f.folders), []);
  }));

/** Ends a publication between two of its files. */
const ends: Record<string, {
  end(f: VersionsFixture, versions: Versions): Promise<void> | void;
  refused(work: Promise<unknown>): Promise<unknown>;
}> = {
  "the store closes": {
    end: (_f, versions) => versions.close(),
    refused: (work) => assertRejects(() => work, Error, "Owner is retired"),
  },
  "the caller's session ends": {
    end: (f) => void (f.clock.now = 5),
    refused: (work) => assertRejects(() => work, AdmissionRefusal, "HTTP 401"),
  },
};
for (const call of ["createFile", "readFile"] as const) {
  for (const [name, { end, refused }] of Object.entries(ends)) {
    Deno.test(`plugin versions: no further ${call} when ${name}`, () =>
      withSourceVersions(async (f) => {
        const held = holdFileCall(f.scope, call, "client.js");
        const calls: string[] = [];
        const versions = f.open({
          ...held.files,
          createFile(file, bytes) {
            calls.push(`createFile ${basename(file)}`);
            return held.files.createFile(file, bytes);
          },
          readFile(file) {
            calls.push(`readFile ${basename(file)}`);
            return held.files.readFile(file);
          },
        });
        const work = versions.publish(
          f.admin(5),
          pluginPackage(ID, "1.0.0", { files: { "late.js": "export {};" } }),
          null,
        );
        await bounded(held.entered, call);
        const before = [...calls];
        const ended = end(f, versions);
        held.release();
        await refused(work);
        await bounded(Promise.resolve(ended), name);
        assertEquals(calls, before);
        assertEquals(directoryNames(f.folders), []);
        await versions.close();
        assertEquals(f.open().snapshot(), []);
      }));
  }
}

Deno.test("plugin versions: the next start removes the folder of a server that ended during a write", () =>
  withSourceVersions(async (f) => {
    const held = holdFileCall(f.scope, "createFile", "client.js");
    const versions = f.open({
      ...held.files,
      // The process is gone before it can clean up.
      removeDirectory: () => Promise.reject(new Error("the server ended")),
    });
    const work = versions.publish(f.admin(), one, null);
    await bounded(held.entered, "the second file write");
    const closing = versions.close();
    held.release();
    await assertRejects(() => work, AggregateError);
    await bounded(closing, "plugin versions closed");
    assertEquals(directoryNames(f.folders).length, 1);
    const reopened = f.open();
    assertEquals(reopened.snapshot(), []);
    reopened.removeUnused(new Set());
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
    let interrupted: "preparation" | "cleanup" = "preparation";
    const versions = f.open({
      ...VERSION_FILES,
      async createDirectory(dir) {
        if (interrupted === "preparation" && dir === f.folders) {
          throw new Deno.errors.PermissionDenied("interrupted preparation");
        }
        await VERSION_FILES.createDirectory(dir);
      },
      async removeDirectory(dir) {
        if (interrupted === "cleanup") {
          throw new Deno.errors.PermissionDenied("interrupted cleanup");
        }
        await VERSION_FILES.removeDirectory(dir);
      },
    });
    await assertRejects(
      () => versions.publish(f.admin(), one, null),
      Deno.errors.PermissionDenied,
      "interrupted preparation",
    );
    interrupted = "cleanup";
    // Interrupt after the code was written and keep its folder, as a crash can.
    const open = Deno.openSync;
    try {
      Deno.openSync = (file, options) => {
        if (String(file).startsWith(`${f.instancePath}/.config-`)) {
          throw new Deno.errors.PermissionDenied("interrupted publication");
        }
        return open(file, options);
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
