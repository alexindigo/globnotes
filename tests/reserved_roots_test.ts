// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import * as path from "@std/path";
import {
  asReservedRoots,
  captureDirectoryIdentity,
  hasReservedSegment,
  isForeignVaultTarget,
  isReservedSegment,
  matchesDirectoryIdentity,
  ReservedRoots,
} from "../server/hub/reserved_roots.ts";
import { planDirectoryWatches, VaultHub } from "../server/hub/hub.ts";
import { driverTarget } from "../server/hub/drivers/paths.ts";
import {
  FileNotFoundError,
  FileServing,
  ValueError,
} from "../server/files/file_serving.ts";
import { FileSystemNotes } from "../server/notes/file_system.ts";
import { InvalidPathError, NoteNotFoundError } from "../server/notes/models.ts";
import { VaultStorageIoError } from "../server/hub/vault_fs.ts";
import { AuxiliaryFilesystem } from "../server/plugins/auxiliary_fs.ts";
import { FsError } from "../server/plugins/contracts.ts";
import type { RpcAuthority } from "../server/plugins/host.ts";
import {
  classifyWriteTarget,
  readGrantCovers,
} from "../server/plugins/lifecycle.ts";
import { readManifest } from "../server/plugins/manifest.ts";
import { VaultLayout } from "../server/vaults/layout.ts";
import { observeFile, verifyHealthyRoot } from "../server/hub/scanner.ts";
import { readableVaultPath } from "../server/hub/browser_changes.ts";
import { withPluginFixture } from "./helpers/plugin_fixture.ts";
import {
  directoryNames,
  observeDirectoryReads,
} from "./helpers/directory_names.ts";
import { testEnvironment, testServices } from "./helpers/environment.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";

Deno.test("foreign vault targets use canonical containment, missing paths and directory identities", () =>
  withPluginFixture(({ root, vault }) => {
    const child = `${vault}/child`;
    const foreign = `${root}/other`;
    const alias = `${vault}/other-alias`;
    const moved = `${root}/moved`;
    const offline = `${root}/offline`;
    Deno.mkdirSync(child);
    Deno.mkdirSync(foreign);
    Deno.symlinkSync(foreign, alias);
    const own = captureDirectoryIdentity(vault);
    const nested = captureDirectoryIdentity(child);
    const other = captureDirectoryIdentity(foreign);
    const missing = captureDirectoryIdentity(offline);
    assertEquals([
      isForeignVaultTarget(vault, [], `${foreign}/future.md`),
      isForeignVaultTarget(vault, [nested], `${child}/future.md`),
      isForeignVaultTarget(child, [own], `${child}/future.md`),
      isForeignVaultTarget(child, [own], `${vault}/sibling.md`),
      isForeignVaultTarget(vault, [other], `${alias}/future.md`),
      isForeignVaultTarget(vault, [other], `${foreign}-backup/future.md`),
      isForeignVaultTarget(vault, [missing], `${offline}/future.md`),
    ], [false, false, false, true, true, false, true]);
    Deno.renameSync(foreign, moved);
    assertEquals([
      isForeignVaultTarget(vault, [other], `${moved}/future.md`),
      isForeignVaultTarget(vault, [other], `${moved}/future.md`, [{
        path: moved,
        dev: other.dev,
        ino: other.ino,
      }], `${moved}/future.md`),
    ], [true, true]);
  }));

Deno.test("foreign vault roots retain inactive declarations and their observed directory identities", () =>
  withPluginFixture(({ root, vault }) => {
    const inactive = `${root}/inactive`;
    const absent = `${root}/absent`;
    Deno.mkdirSync(inactive);
    const layout = new VaultLayout(
      0,
      `${root}/instance`,
      null,
      [vault, inactive, absent].map((notes, i) => ({
        id: String(i),
        notes: { configured: notes, canonical: notes },
        metadata: {
          configured: `${notes}/.globnotes`,
          canonical: `${notes}/.globnotes`,
        },
        state: i === 0 ? "active" : "inactive",
      })),
    );
    assertEquals(layout.foreignVaultRootsFor("0"), [
      captureDirectoryIdentity(inactive),
      captureDirectoryIdentity(absent),
    ]);
  }));

Deno.test("reserved roots: exact case-insensitive segments, with either path separator", () => {
  const spellings = [
    ".globnotes",
    ".GlobNotes",
    ".GLOBNOTES",
    ".globnote\u017f",
    ".globnotes-backup",
    ".obsidian",
    ".gl\u00f3bnotes",
    ".glo\u0301bnotes",
  ];
  const expected = [true, true, true, true, false, false, false, false];
  assertEquals(spellings.map(isReservedSegment), expected);
  assertEquals(
    spellings.map((name) => hasReservedSegment(`a/${name}\\b`)),
    expected,
  );
  const reserved = ReservedRoots.fromStatePath("");
  assertEquals(
    spellings.map((name) => reserved.isReservedName(name)),
    expected,
  );
  assertStrictEquals(asReservedRoots(reserved), reserved);
});

Deno.test("reserved roots: capture present and missing identities through an alias", () =>
  withPluginFixture(({ root }) => {
    const target = path.join(root, "target");
    const alias = path.join(root, "alias");
    Deno.mkdirSync(target);
    Deno.symlinkSync(target, alias);
    const info = Deno.statSync(target);
    const actual = captureDirectoryIdentity(alias);
    assertEquals(actual, {
      configured: alias,
      canonical: Deno.realPathSync(target),
      dev: info.dev,
      ino: info.ino,
    });
    assertEquals(matchesDirectoryIdentity(info, actual), true);
    assertEquals(
      matchesDirectoryIdentity(Deno.lstatSync(alias), actual),
      false,
    );
    const missing = captureDirectoryIdentity(path.join(alias, "future"));
    assertEquals(missing, {
      configured: path.join(alias, "future"),
      canonical: path.join(actual.canonical, "future"),
      dev: null,
      ino: null,
    });
    assertEquals(matchesDirectoryIdentity(info, missing), false);
  }));

Deno.test("review round 4: identity capture uses the resolved directory when the configured link changes", () =>
  withPluginFixture(({ root }) => {
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    const alias = path.join(root, "alias");
    const replacement = path.join(root, "replacement");
    Deno.mkdirSync(first);
    Deno.mkdirSync(second);
    Deno.symlinkSync(first, alias);
    Deno.symlinkSync(second, replacement);
    const { dev, ino } = Deno.statSync(first);
    const realPath = Deno.realPathSync;
    Deno.realPathSync = (name) => {
      const resolved = realPath(name);
      if (name === alias) Deno.renameSync(replacement, alias);
      return resolved;
    };
    try {
      const captured = captureDirectoryIdentity(alias);
      assertEquals(realPath(alias), realPath(second));
      assertEquals(captured, {
        configured: alias,
        canonical: realPath(first),
        dev,
        ino,
      });
    } finally {
      Deno.realPathSync = realPath;
    }
  }));

Deno.test("reserved roots: configured, canonical, and observed ancestor identities", () =>
  withPluginFixture(({ vault }) => {
    const metadata = path.join(vault, "settings");
    const renamed = path.join(vault, "moved");
    const another = path.join(vault, "other");
    Deno.mkdirSync(metadata);
    Deno.mkdirSync(another);
    const reserved = asReservedRoots(metadata);
    assertStrictEquals(reserved.withAdditional(metadata), reserved);
    const extended = reserved.withAdditional(another);
    assertEquals([
      reserved.containsCanonical(path.join(another, "file")),
      extended.containsCanonical(path.join(another, "file")),
    ], [false, true]);
    const oldInfo = Deno.statSync(metadata);
    Deno.renameSync(metadata, renamed);
    Deno.mkdirSync(metadata);
    assertEquals([
      reserved.containsCanonical(path.join(metadata, "file")),
      reserved.containsCanonical(path.join(renamed, "file")),
      reserved.matchesIdentity(Deno.statSync(renamed)),
      reserved.matchesIdentity(Deno.statSync(metadata)),
      reserved.isReservedRelative(vault, "moved/future/file"),
      reserved.isReservedRelative(vault, "child/.GlobNotes/file"),
      reserved.isReservedRelative(vault, "child/.globnotes-backup/file"),
      reserved.isReservedAbsolute(path.join(renamed, "future", "file")),
      reserved.isReservedAbsolute(path.join(another, "file"), [{
        path: another,
        dev: oldInfo.dev,
        ino: oldInfo.ino,
      }]),
      reserved.isReservedAbsolute(path.join(another, "file"), [{
        path: metadata,
        dev: null,
        ino: null,
      }]),
      reserved.isReservedAbsolute(path.join(another, "file")),
    ], [true, false, true, false, true, true, false, true, true, true, false]);
  }));

Deno.test("reserved roots: pre-observed entries retain their paths and identities without inspecting storage", () =>
  withPluginFixture(({ root }) => {
    const observed = `${root}/observed`, configured = `${root}/offline/state`;
    const canonical = `${root}/saved`, metadataBase = `${root}/external`;
    Deno.mkdirSync(observed);
    const info = Deno.statSync(observed);
    const realPath = Deno.realPathSync, stat = Deno.statSync;
    const denied = () => {
      throw new Deno.errors.PermissionDenied();
    };
    Deno.realPathSync = denied;
    Deno.statSync = denied;
    let reserved: ReservedRoots;
    try {
      reserved = new ReservedRoots({
        stateRoots: [
          {
            configured: `${configured}/.`,
            canonical: `${canonical}/.`,
            dev: null,
            ino: null,
          },
          {
            configured: observed,
            canonical: observed,
            dev: info.dev,
            ino: info.ino,
          },
        ],
        metadataBase: {
          configured: metadataBase,
          canonical: metadataBase,
          dev: null,
          ino: null,
        },
      });
    } finally {
      Deno.realPathSync = realPath;
      Deno.statSync = stat;
    }
    const returned = `${root}/returned`;
    Deno.mkdirSync(returned);
    Deno.mkdirSync(path.dirname(configured), { recursive: true });
    Deno.symlinkSync(returned, configured);
    assertEquals(reserved.statePath, configured);
    assertEquals([
      reserved.matchesIdentity(Deno.statSync(returned)),
      reserved.containsCanonical(`${configured}/access.json`),
      reserved.containsCanonical(`${canonical}/access.json`),
      reserved.containsCanonical(`${metadataBase}/accounts.json`),
      reserved.containsCanonical(`${root}/notes/note.md`),
      reserved.matchesIdentity(info),
      reserved.matchesIdentity({ dev: null, ino: null }),
    ], [false, true, true, true, false, true, false]);
  }));

Deno.test("reserved roots: single-vault composition preserves notes under the relocated parent", () => {
  const metadataBase = Deno.makeTempDirSync();
  try {
    const stateRoots = ["globnotes", "_"].map((dir) =>
      path.join(metadataBase, dir)
    );
    for (
      const dir of [
        ...stateRoots,
        path.join(metadataBase, "notes", "child", ".globnotes"),
      ]
    ) {
      Deno.mkdirSync(dir, { recursive: true });
    }
    const paths = [
      "notes/hello.md",
      "_/accounts.json",
      "globnotes/access.json",
      "notes/child/.globnotes/hub.sqlite",
    ].map((name) => path.join(metadataBase, name));
    const singleVault = new ReservedRoots({ stateRoots });
    const wholeBase = new ReservedRoots({ stateRoots, metadataBase });
    assertEquals(paths.map((name) => singleVault.isReservedAbsolute(name)), [
      false,
      true,
      true,
      true,
    ]);
    assertEquals(paths.map((name) => wholeBase.isReservedAbsolute(name)), [
      true,
      true,
      true,
      true,
    ]);
  } finally {
    Deno.removeSync(metadataBase, { recursive: true });
  }
});

Deno.test("review round 3: a configured-path match binds a late root before it moves", () =>
  withPluginFixture(({ vault }) => {
    const configured = path.join(vault, "late");
    const moved = path.join(vault, "moved");
    const reserved = ReservedRoots.fromStatePath(configured);
    Deno.mkdirSync(configured);
    assertEquals(
      reserved.containsCanonical(path.join(configured, "file")),
      true,
    );
    Deno.renameSync(configured, moved);
    const target = path.join(moved, "file");
    assertEquals({
      pathMatch: reserved.containsCanonical(target),
      reserved: reserved.isReservedAbsolute(target),
    }, { pathMatch: false, reserved: true });
  }));

Deno.test("review round 4: a canonical-path match binds a late root before it moves", () =>
  withPluginFixture(({ vault }) => {
    const parent = path.join(vault, "actual");
    const alias = path.join(vault, "alias");
    const canonical = path.join(parent, "late");
    const moved = path.join(vault, "moved");
    Deno.mkdirSync(parent);
    Deno.symlinkSync(parent, alias);
    const reserved = ReservedRoots.fromStatePath(path.join(alias, "late"));
    Deno.mkdirSync(canonical);
    assertEquals(
      reserved.containsCanonical(path.join(canonical, "file")),
      true,
    );
    Deno.renameSync(canonical, moved);
    const target = path.join(moved, "file");
    assertEquals({
      pathMatch: reserved.containsCanonical(target),
      reserved: reserved.isReservedAbsolute(target),
    }, { pathMatch: false, reserved: true });
  }));

Deno.test("reserved roots: plan watches only recurse where the subtree is inspectable and free of metadata", () =>
  withPluginFixture(({ vault }) => {
    for (const name of ["child/sub", "ordinary/deep"]) {
      Deno.mkdirSync(path.join(vault, name), { recursive: true });
    }
    const reserved = ReservedRoots.fromStatePath(
      path.join(vault, ".globnotes"),
    );
    const top = directoryNames(vault).filter((name) => !name.startsWith("."));
    assertEquals(
      planDirectoryWatches(vault, reserved),
      new Map(
        top.map((name) => [name, true]),
      ),
    );
    Deno.mkdirSync(path.join(vault, "child", ".globnotes"));
    assertEquals(
      planDirectoryWatches(vault, reserved),
      new Map([
        ["child", false],
        [path.join("child", "sub"), true],
        ["ordinary", true],
      ]),
    );
    const restore = observeDirectoryReads({
      beforeRead(name) {
        if (name === path.join(vault, "ordinary", "deep")) {
          throw new Deno.errors.PermissionDenied();
        }
      },
    });
    try {
      assertEquals(
        planDirectoryWatches(vault, reserved),
        new Map([
          ["child", false],
          [path.join("child", "sub"), true],
          ["ordinary", false],
          [path.join("ordinary", "deep"), false],
        ]),
      );
    } finally {
      restore();
    }
  }));

Deno.test("reserved roots: direct file observation excludes metadata before hashing", () =>
  withPluginFixture(({ vault }) => {
    Deno.mkdirSync(path.join(vault, "child", ".globnotes"), {
      recursive: true,
    });
    Deno.writeTextFileSync(
      path.join(vault, "child", ".globnotes", "note.md"),
      "private",
    );
    Deno.writeTextFileSync(path.join(vault, "child", "note.md"), "ordinary");
    assertEquals(observeFile(vault, "child/.globnotes/note.md"), null);
    assertEquals(
      observeFile(vault, "child/note.md")?.diskPath,
      "child/note.md",
    );
    const reserved = ReservedRoots.fromStatePath(path.join(vault, "child"));
    assertEquals(observeFile(vault, "child/note.md", reserved), null);
  }));

Deno.test("reserved roots: browser path projection rejects current and missing metadata members", () =>
  withPluginFixture(({ vault }) => {
    const instance = path.join(vault, "instance");
    Deno.mkdirSync(instance);
    Deno.writeTextFileSync(path.join(instance, "private.md"), "private");
    Deno.writeTextFileSync(path.join(vault, "ordinary.md"), "ordinary");
    const reserved = ReservedRoots.fromStatePath(instance);
    assertEquals(
      [
        "instance/private.md",
        "instance/missing.md",
        "child/.globnotes/missing.md",
        "ordinary.md",
      ]
        .map((name) => readableVaultPath(vault, reserved, name)),
      [null, null, null, path.join(vault, "ordinary.md")],
    );
  }));

Deno.test("reserved roots: root check distinguishes healthy directory, replacement, and non-directory", () =>
  withPluginFixture(({ vault }) => {
    const { dev, ino } = Deno.statSync(vault);
    const identity = { dev, ino };
    assertEquals(verifyHealthyRoot(vault, identity), { ok: true, identity });
    const file = path.join(vault, "file");
    Deno.writeTextFileSync(file, "not a directory");
    assertEquals(verifyHealthyRoot(file, null), {
      ok: false,
      reason: "Vault root is not a directory",
    });
    assertEquals(verifyHealthyRoot(vault, { dev, ino: (ino ?? 0) + 1 }), {
      ok: false,
      reason: "Vault root identity changed",
    });
  }));

Deno.test("review fixes: a driver path below a file is a per-item kind error", () =>
  withPluginFixture(({ vault, statePath }, scope) => {
    Deno.writeTextFileSync(path.join(vault, "note.md"), "ordinary");
    const hub = new VaultHub(
      vault,
      statePath,
      testServices(testEnvironment()).hub,
    );
    scope.defer(() => hub.stop());
    assertThrows(
      () => driverTarget(hub, "note.md/child.md"),
      TypeError,
      "invalid_kind",
    );
    assertEquals(
      hub.reserved.containsCanonical(path.join(vault, "note.md", "child.md")),
      false,
    );
    assertEquals(
      driverTarget(hub, "ordinary.md"),
      path.join(hub.root, "ordinary.md"),
    );
  }));

Deno.test("review fixes: .globnotes above a vault is outside its namespace", () =>
  withPluginFixture(async (fixture, scope) => {
    const vault = path.join(fixture.root, ".globnotes", "vaults", "main");
    const external = path.join(fixture.root, ".globnotes", "external");
    const recorded = path.join(vault, "instance-meta");
    const hidden = [
      ".globnotes/host.md",
      "child/.globnotes/host.md",
      "instance-meta/host.md",
    ];
    const ordinary = "child/ordinary.md";
    for (const name of [...hidden, ordinary]) {
      const absolute = path.join(vault, name);
      Deno.mkdirSync(path.dirname(absolute), { recursive: true });
      Deno.writeTextFileSync(absolute, "![picture](/old.png)");
    }
    const externalFile = path.join(external, "allowed.bin");
    const externalState = path.join(external, ".globnotes", "private.bin");
    Deno.mkdirSync(path.dirname(externalState), { recursive: true });
    Deno.writeTextFileSync(externalFile, "external");
    Deno.writeTextFileSync(externalState, "private");
    const services = testServices(testEnvironment());
    const reserved = new ReservedRoots({
      stateRoots: [fixture.statePath, recorded],
    });
    const hub = new VaultHub(vault, fixture.statePath, services.hub, {
      reservedRoots: reserved,
    });
    scope.defer(() => hub.stop());
    const manifest = readManifest(
      await fixture.install("ancestor-review", {
        runtime: { server: "service.js" },
        capabilities: {
          read: ["vault", external],
          write: ["vault"],
          filesystem: { read: ["vault", external] },
        },
      }, { "service.js": "export function activate() {}" }),
    );
    hub.scanNow();
    assertEquals(hub.store.files().map((file) => file.diskPath), [ordinary]);
    assertEquals(
      readableVaultPath(hub.root, reserved, ordinary),
      path.join(hub.root, ordinary),
    );
    assertEquals(driverTarget(hub, ordinary), path.join(hub.root, ordinary));
    assertEquals(
      readGrantCovers(manifest, vault, reserved, path.join(vault, ordinary)),
      true,
    );
    assertEquals(
      classifyWriteTarget(manifest, vault, reserved, ordinary).kind,
      "note",
    );
    for (const name of hidden) {
      assertEquals(readableVaultPath(hub.root, reserved, name), null);
      assertEquals(readGrantCovers(manifest, vault, reserved, name), false);
      assertThrows(() => driverTarget(hub, name), TypeError, "invalid_path");
    }
    const notes = new FileSystemNotes(
      vault,
      {},
      services.notes,
      undefined,
      reserved,
    );
    const rewrites = await notes.prepareRefsRewrite("old.png", "new.png");
    assertEquals(rewrites.map((item) => item.path), [
      path.join(vault, ordinary),
    ]);
    assertEquals(
      readGrantCovers(manifest, vault, reserved, externalFile),
      true,
    );
    assertEquals(
      readGrantCovers(manifest, vault, reserved, externalState),
      false,
    );
    const source = {
      key: "fixture",
      codeFingerprint: "fixture",
      revision: 0,
      settingsRevision: 0,
    };
    const auxiliary = new AuxiliaryFilesystem({
      vaultPath: vault,
      statePath: fixture.statePath,
      reservedRoots: reserved,
      operational: () => true,
      writable: () => false,
      settings: () => ({
        sourceKey: source.key,
        codeFingerprint: source.codeFingerprint,
        values: {},
        assertCurrent() {},
      }),
      commit: async (effect) => await effect(),
    });
    const retire = fixtureGate(scope);
    const authority: RpcAuthority = {
      role: "service",
      pre: false,
      generation: "fixture",
      current: () => true,
      generationCurrent: () => true,
      generationRetired: retire.promise,
      release: Promise.resolve({ status: "settled" }),
      source,
    };
    try {
      const allowed = [path.join(vault, ordinary), externalFile];
      const bytes = [];
      for (const name of allowed) {
        bytes.push(
          new TextDecoder().decode(
            await auxiliary.rpc(
              manifest,
              "fs.readFile",
              [name],
              authority,
            ) as Uint8Array,
          ),
        );
      }
      assertEquals(bytes, ["![picture](/old.png)", "external"]);
      for (
        const name of [
          ...hidden.map((name) => path.join(vault, name)),
          externalState,
        ]
      ) {
        await assertRejects(
          () => auxiliary.rpc(manifest, "fs.readFile", [name], authority),
          FsError,
          "fs_denied",
        );
      }
    } finally {
      retire.resolve();
      await retire.promise;
    }
  }));

Deno.test("review fixes: identities bind when missing metadata roots appear and stay bound after moves", () =>
  withPluginFixture(({ vault }) => {
    const configured = ["vault-state", "instance-state"].map((name) =>
      path.join(vault, name)
    );
    const reserved = new ReservedRoots({ stateRoots: configured });
    for (const directory of configured) Deno.mkdirSync(directory);
    const stat = Deno.statSync;
    const first = stat(configured[0]);
    Deno.statSync = (target) => {
      if (target === configured[0]) throw new Deno.errors.PermissionDenied();
      return stat(target);
    };
    try {
      assertEquals(reserved.matchesIdentity(first), false);
    } finally {
      Deno.statSync = stat;
    }
    for (const directory of configured) {
      assertEquals(reserved.matchesIdentity(Deno.statSync(directory)), true);
    }
    let rootStats = 0;
    Deno.statSync = (target) => {
      rootStats++;
      return stat(target);
    };
    try {
      for (const [index, directory] of configured.entries()) {
        const moved = path.join(vault, `moved-${index}`);
        const alias = path.join(vault, `alias-${index}`);
        Deno.renameSync(directory, moved);
        Deno.symlinkSync(moved, alias);
        const target = path.join(moved, "missing.md");
        assertEquals(reserved.containsCanonical(target), false);
        assertEquals(reserved.matchesIdentity(stat(alias)), true);
        assertEquals(reserved.isReservedAbsolute(target), true);
        assertEquals(
          reserved.isReservedAbsolute(path.join(alias, "missing.md")),
          true,
        );
      }
      assertEquals(rootStats, 0);
    } finally {
      Deno.statSync = stat;
    }
  }));

Deno.test("review round 2: resolved content paths protect recorded metadata for both reads and writes", () =>
  withPluginFixture(({ vault }) => {
    const metadata = path.join(vault, "state");
    const privateFile = path.join(metadata, "hidden.md");
    Deno.mkdirSync(metadata);
    Deno.writeTextFileSync(privateFile, "# private");
    const reserved = ReservedRoots.fromStatePath(metadata);
    Deno.symlinkSync(metadata, path.join(vault, "alias"));
    const files = new FileServing(vault, undefined, reserved);
    const notes = new FileSystemNotes(
      vault,
      {},
      testServices(testEnvironment()).notes,
      undefined,
      reserved,
    );
    assertThrows(
      () => files.get("alias/hidden.md"),
      FileNotFoundError,
      "'alias/hidden.md' not found.",
    );
    assertThrows(
      () => files.prepareCreate("alias", "new.bin"),
      ValueError,
      "Invalid upload path.",
    );
    assertThrows(
      () => notes.get("alias/hidden"),
      NoteNotFoundError,
      "The specified note cannot be found.",
    );
    assertThrows(
      () => notes.prepareCreate({ path: "alias/new", content: "new" }),
      InvalidPathError,
      "Vault route contains a symlink",
    );
    assertEquals(directoryNames(metadata), ["hidden.md"]);
  }));

Deno.test("reserved path lookup preserves storage errors for notes, file reads and uploads", () =>
  withPluginFixture(({ vault, statePath }) => {
    const blocked = path.join(vault, "blocked");
    Deno.mkdirSync(blocked);
    Deno.writeTextFileSync(path.join(blocked, "note.md"), "# fixture");
    const reserved = ReservedRoots.fromStatePath(statePath);
    const notes = new FileSystemNotes(
      vault,
      {},
      testServices(testEnvironment()).notes,
      undefined,
      reserved,
    );
    const files = new FileServing(vault, undefined, reserved);
    const denied = new Deno.errors.PermissionDenied("fixture storage failure");
    const lstat = Deno.lstatSync;
    Deno.lstatSync = (target) => {
      if (target === blocked) throw denied;
      return lstat(target);
    };
    try {
      for (
        const operation of [
          () => notes.get("blocked/note"),
          () => files.get("blocked/note.md"),
          () => files.prepareCreate("blocked", "new.bin"),
        ]
      ) {
        assertStrictEquals(
          assertThrows(
            operation,
            VaultStorageIoError,
            "Could not inspect vault path",
          ).cause,
          denied,
        );
      }
    } finally {
      Deno.lstatSync = lstat;
    }
  }));
