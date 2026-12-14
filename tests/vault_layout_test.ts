// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  assertNotProtectingSubtree,
  ProtectedVaultRootError,
  type StorageEffect,
  VaultEffects,
} from "../server/hub/effects.ts";
import { HubGate } from "../server/hub/gate.ts";
import {
  containsDirectoryPath,
  directoryRelative,
  matchesObservedRoot,
  observeRoot,
  VaultLayout,
  VaultRootError,
} from "../server/vaults/layout.ts";
import { directoryNames } from "./helpers/directory_names.ts";
import { withPluginFixture } from "./helpers/plugin_fixture.ts";

const conflict = "Conflicting or changed vault filesystem roots.";
const protectedRoot =
  "Cannot move or remove a directory containing a protected vault or metadata root";
const binding = (at: string) => ({ configured: at, canonical: at });
const entry = (
  id: string,
  notes: string,
  metadata = `${notes}/.globnotes`,
) => ({
  id,
  notes: binding(notes),
  metadata: binding(metadata),
});

Deno.test("observeRoot reserves a dangling link destination without marking it readable", () =>
  withPluginFixture(({ root }) => {
    const notes = `${root}/notes`, alias = `${root}/alias`;
    Deno.mkdirSync(notes);
    Deno.symlinkSync("missing/../notes", alias);
    const observed = observeRoot(alias);
    assertEquals({
      configured: observed.configured,
      canonical: observed.canonical,
      crossedMissing: observed.binding?.crossedMissing,
      readable: observed.readable,
      identity: observed.identity,
    }, {
      configured: alias,
      canonical: notes,
      crossedMissing: true,
      readable: false,
      identity: null,
    });
    Deno.mkdirSync(`${root}/missing`);
    assertEquals(observeRoot(alias).readable, true);
  }));

Deno.test("matchesObservedRoot rejects a symlink replacing the saved canonical path", () =>
  withPluginFixture(({ root }) => {
    const original = `${root}/original`, moved = `${root}/moved`;
    Deno.mkdirSync(original);
    const saved = observeRoot(original);
    assertEquals(matchesObservedRoot(original, saved), true);
    Deno.renameSync(original, moved);
    Deno.symlinkSync(moved, original);
    const observed = observeRoot(original);
    assertEquals(observed.canonical, moved);
    assertEquals(matchesObservedRoot(original, observed), false);
    assertEquals(matchesObservedRoot(original, saved), false);
  }));

Deno.test("saved canonical and containment checks compare physical directory identities", () =>
  withPluginFixture(({ root }) => {
    const spelling = `${root}/Notes`, alternate = `${root}/notes`;
    Deno.mkdirSync(spelling);
    Deno.mkdirSync(`${alternate}/child`, { recursive: true });
    const lstat = Deno.lstatSync;
    assertEquals(directoryRelative(spelling, `${alternate}/child`), null);
    assertEquals(matchesObservedRoot(spelling, observeRoot(alternate)), false);
    Deno.lstatSync = (name) => lstat(name === alternate ? spelling : name);
    try {
      assertEquals([
        matchesObservedRoot(spelling, observeRoot(alternate)),
        directoryRelative(spelling, alternate, true),
        directoryRelative(spelling, `${alternate}/child`),
        directoryRelative(spelling, `${alternate}/child`, true),
        containsDirectoryPath(spelling, `${alternate}/child`),
      ], [true, "", "child", null, true]);
      assertThrows(
        () =>
          new VaultLayout(1, `${root}/instance`, null, [
            entry("first", spelling),
            entry("second", alternate),
          ]),
        VaultRootError,
        conflict,
      );
    } finally {
      Deno.lstatSync = lstat;
    }
  }));

Deno.test("VaultLayout rejects duplicate notes by path, but accepts nested default layouts", () =>
  withPluginFixture(({ root }) => {
    const instance = `${root}/.globnotes`, parent = `${root}/parent`;
    const child = `${parent}/nested/child`;
    Deno.mkdirSync(instance);
    Deno.mkdirSync(`${parent}/.globnotes`, { recursive: true });
    Deno.mkdirSync(`${child}/.globnotes`, { recursive: true });
    assertThrows(
      () =>
        new VaultLayout(1, instance, null, [
          entry("a", parent),
          entry("b", parent),
        ]),
      VaultRootError,
      conflict,
    );
    const layout = new VaultLayout(1, instance, null, [
      entry("parent", parent),
      entry("child", child),
    ]);
    const reserved = layout.reservedRoots();
    assertEquals(
      [
        `${instance}/accounts.json`,
        `${parent}/.globnotes/config.toml`,
        `${child}/.globnotes/access.json`,
        `${parent}/note.md`,
        `${child}/note.md`,
      ].map((at) => reserved.containsCanonical(at)),
      [true, true, true, false, false],
    );
    assertEquals(layout.protectedRootsFor("parent"), [
      instance,
      `${parent}/.globnotes`,
      child,
      `${child}/.globnotes`,
    ]);
    assertEquals(layout.protectedRootsFor("child"), [
      instance,
      parent,
      `${parent}/.globnotes`,
      `${child}/.globnotes`,
    ]);
    layout.assertUnchanged();
    Deno.mkdirSync(`${root}/replacement`);
    Deno.renameSync(child, `${root}/detached`);
    Deno.symlinkSync(`${root}/replacement`, child);
    assertThrows(() => layout.assertUnchanged(), VaultRootError, conflict);
  }));

Deno.test("VaultLayout rejects a relocated metadata base anywhere inside, equal to, or above notes", () =>
  withPluginFixture(({ root }) => {
    const notes = `${root}/parent/notes`;
    Deno.mkdirSync(notes, { recursive: true });
    for (
      const metadataBase of [`${notes}/.globnotes`, notes, `${root}/parent`]
    ) {
      assertThrows(
        () =>
          new VaultLayout(1, `${metadataBase}/_`, metadataBase, [
            entry("a", notes, `${metadataBase}/a`),
          ]),
        VaultRootError,
        conflict,
      );
    }
    const metadataBase = `${root}/state`;
    const inactive = {
      ...entry("inactive", `${metadataBase}/prior`, `${root}/saved`),
      state: "inactive" as const,
    };
    assertThrows(
      () => new VaultLayout(1, `${metadataBase}/_`, metadataBase, [inactive]),
      VaultRootError,
      conflict,
    );
  }));

Deno.test("VaultLayout rejects shared instance metadata and a default metadata symlink outside its vault", () =>
  withPluginFixture(({ root }) => {
    const instance = `${root}/.globnotes`, notes = `${root}/notes`;
    const foreign = `${root}/foreign`;
    Deno.mkdirSync(notes);
    Deno.mkdirSync(foreign);
    assertThrows(
      () => new VaultLayout(1, instance, null, [entry("a", root)]),
      VaultRootError,
      conflict,
    );
    Deno.symlinkSync(foreign, `${notes}/.globnotes`);
    const state = observeRoot(`${notes}/.globnotes`);
    assertEquals(state.canonical, foreign);
    assertThrows(
      () =>
        new VaultLayout(1, instance, null, [{
          ...entry("a", notes),
          metadata: state,
        }]),
      VaultRootError,
      conflict,
    );
  }));

Deno.test("VaultLayout keeps inactive metadata reserved and disjoint when its root cannot be inspected", () =>
  withPluginFixture(({ root }) => {
    const instance = `${root}/.globnotes`, retired = `${root}/offline`;
    const configured = `${retired}/state`, saved = `${root}/previous`;
    const inactive = {
      ...entry("inactive", `${root}/retired-notes`, configured),
      metadata: { configured, canonical: saved },
      state: "inactive" as const,
    };
    const lstat = Deno.lstatSync;
    Deno.lstatSync = (name) => {
      if (name === retired) throw new Deno.errors.PermissionDenied();
      return lstat(name);
    };
    try {
      assertEquals(observeRoot(retired), {
        configured: retired,
        canonical: retired,
        readable: false,
        binding: null,
        identity: null,
      });
      const layout = new VaultLayout(1, instance, null, [inactive]);
      const reserved = layout.reservedRoots();
      assertEquals([
        reserved.containsCanonical(`${configured}/private.md`),
        reserved.containsCanonical(`${saved}/private.md`),
        reserved.containsCanonical(`${root}/retired-notes/note.md`),
      ], [true, true, false]);
      assertEquals(layout.protectedRootsFor("another"), [
        instance,
        configured,
        saved,
      ]);
      assertThrows(
        () =>
          new VaultLayout(1, instance, null, [
            inactive,
            entry("other", `${root}/notes`, `${saved}/other-state`),
          ]),
        VaultRootError,
        conflict,
      );
    } finally {
      Deno.lstatSync = lstat;
    }
  }));

Deno.test("VaultLayout reserves observed inactive metadata by directory identity", () =>
  withPluginFixture(({ root }) => {
    const configured = `${root}/metadata`, previous = `${root}/previous`;
    const current = `${root}/current`;
    Deno.mkdirSync(previous);
    Deno.mkdirSync(current);
    Deno.symlinkSync(current, configured);
    const reserved = new VaultLayout(1, `${root}/instance`, null, [{
      ...entry("inactive", `${root}/retired-notes`, configured),
      metadata: { configured, canonical: previous },
      state: "inactive",
    }]).reservedRoots();
    assertEquals([
      reserved.matchesIdentity(Deno.statSync(current)),
      reserved.matchesIdentity(Deno.statSync(previous)),
      reserved.containsCanonical(`${configured}/access.json`),
      reserved.containsCanonical(`${previous}/access.json`),
    ], [true, false, true, true]);
  }));

Deno.test("assertNotProtectingSubtree recognizes a physical ancestor alias and reserved name", () =>
  withPluginFixture(({ root }) => {
    const tree = `${root}/tree`, alias = `${root}/alias`;
    Deno.mkdirSync(`${tree}/child`, { recursive: true });
    Deno.symlinkSync(tree, alias);
    for (
      const [target, roots] of [
        [alias, [`${tree}/child`]],
        [`${tree}/child`, [`${tree}/child`]],
        [`${tree}/.GlobNotes/scratch`, []],
      ] as const
    ) {
      assertThrows(
        () => assertNotProtectingSubtree(target, roots, [tree]),
        ProtectedVaultRootError,
        protectedRoot,
      );
    }
    assertNotProtectingSubtree(`${root}/attachments`, [`${tree}/child`], [
      tree,
    ]);
  }));

Deno.test("VaultEffects checks protected sources and replacement destinations before mutation", () =>
  withPluginFixture(({ root, vault }) => {
    const nested = `${vault}/nested`, child = `${nested}/child`;
    const stateFolder = `${vault}/state`, state = `${stateFolder}/metadata`;
    const ordinary = `${vault}/attachments`, to = `${vault}/moved`;
    for (const at of [child, state, ordinary]) {
      Deno.mkdirSync(at, { recursive: true });
    }
    Deno.writeTextFileSync(`${child}/note.md`, "child");
    Deno.writeTextFileSync(`${state}/access.json`, "metadata");
    Deno.writeTextFileSync(`${ordinary}/image.png`, "attachment");
    const layout = new VaultLayout(1, `${root}/instance`, null, [
      entry("parent", vault),
      entry("child", child),
    ]);
    const gate = new HubGate();
    const journal: StorageEffect[] = [];
    const effects = new VaultEffects(vault, {
      protectedRoots: () => [...layout.protectedRootsFor("parent"), state],
    });
    for (
      const effect of [
        () => effects.move(nested, to),
        () => effects.move(stateFolder, to),
        () => effects.replaceByMove(nested, to),
        () => effects.replaceByMove(ordinary, stateFolder),
        () => effects.remove(stateFolder),
        () => effects.removeEmptyDirectory(stateFolder),
      ]
    ) {
      assertThrows(
        () => gate.apply([vault], "test", journal, effect),
        ProtectedVaultRootError,
        protectedRoot,
      );
    }
    assertEquals(journal, []);
    assertEquals([
      Deno.readTextFileSync(`${child}/note.md`),
      Deno.readTextFileSync(`${state}/access.json`),
      directoryNames(ordinary),
    ], ["child", "metadata", ["image.png"]]);
    gate.apply([vault], "test", journal, () => effects.move(ordinary, to));
    assertEquals(journal, [{ kind: "rename", path: to, oldPath: ordinary }]);
    assertEquals(Deno.readTextFileSync(`${to}/image.png`), "attachment");
    const unconfigured = new VaultEffects(vault);
    gate.apply([vault], "test", [], () => unconfigured.move(nested, ordinary));
    assertEquals(Deno.readTextFileSync(`${ordinary}/child/note.md`), "child");
  }));

Deno.test("VaultEffects reserves .globnotes below the vault, and protects nested vaults", () =>
  withPluginFixture(({ root }) => {
    const vault = `${root}/.globnotes/vaults/main`;
    const ordinary = `${vault}/attachments`, moved = `${vault}/moved`;
    const metadata = `${vault}/.globnotes`;
    const nested = `${vault}/projects`, child = `${nested}/child-vault`;
    for (const at of [ordinary, metadata, child]) {
      Deno.mkdirSync(at, { recursive: true });
    }
    Deno.writeTextFileSync(`${ordinary}/image.png`, "attachment");
    Deno.writeTextFileSync(`${metadata}/private.txt`, "metadata");
    Deno.writeTextFileSync(`${child}/note.md`, "nested note");

    const gate = new HubGate();
    const effects = new VaultEffects(vault, { protectedRoots: () => [child] });
    const journal: StorageEffect[] = [];
    gate.apply([vault], "test", journal, () => effects.move(ordinary, moved));
    assertEquals(Deno.readTextFileSync(`${moved}/image.png`), "attachment");
    gate.apply([vault], "test", journal, () => {
      effects.remove(`${moved}/image.png`);
      effects.removeEmptyDirectory(moved);
    });
    for (const source of [metadata, nested]) {
      assertThrows(
        () =>
          gate.apply(
            [vault],
            "test",
            journal,
            () => effects.move(source, moved),
          ),
        ProtectedVaultRootError,
        protectedRoot,
      );
    }
    assertEquals(journal, [
      { kind: "rename", path: moved, oldPath: ordinary },
      { kind: "remove", path: `${moved}/image.png` },
      { kind: "remove", path: moved },
    ]);
    assertEquals(directoryNames(vault), [".globnotes", "projects"]);
    assertEquals(Deno.readTextFileSync(`${metadata}/private.txt`), "metadata");
    assertEquals(Deno.readTextFileSync(`${child}/note.md`), "nested note");
  }));

Deno.test("VaultEffects refuses protected move destinations and allows ordinary nested-vault notes", () =>
  withPluginFixture(({ root, vault }) => {
    const metadata = `${vault}/.globnotes`, child = `${vault}/child`;
    const source = `${vault}/note.md`, destination = `${child}/notes/note.md`;
    Deno.mkdirSync(metadata);
    Deno.mkdirSync(`${child}/notes`, { recursive: true });
    Deno.writeTextFileSync(source, "moving note");
    const layout = new VaultLayout(1, `${root}/instance`, null, [
      entry("parent", vault),
      entry("child", child),
    ]);
    const effects = new VaultEffects(vault, {
      protectedRoots: () => layout.protectedRootsFor("parent"),
    });
    const gate = new HubGate();
    const journal: StorageEffect[] = [];
    for (const protectedTo of [`${metadata}/note.md`, child]) {
      assertThrows(
        () =>
          gate.apply(
            [vault],
            "test",
            journal,
            () => effects.move(source, protectedTo),
          ),
        ProtectedVaultRootError,
        protectedRoot,
      );
    }
    assertEquals(journal, []);
    assertEquals(directoryNames(metadata), []);
    assertEquals(Deno.readTextFileSync(source), "moving note");
    gate.apply(
      [vault],
      "test",
      journal,
      () => effects.move(source, destination),
    );
    assertEquals(journal, [{
      kind: "rename",
      path: destination,
      oldPath: source,
    }]);
    assertEquals(directoryNames(vault), [".globnotes", "child"]);
    assertEquals(Deno.readTextFileSync(destination), "moving note");
  }));

Deno.test("VaultEffects preserves inaccessible metadata without blocking unrelated mutations", () =>
  withPluginFixture(({ root, vault }) => {
    const locked = `${root}/locked`, metadata = `${locked}/state`;
    const alias = `${root}/locked-alias`;
    const ordinary = `${vault}/attachments`, moved = `${vault}/moved`;
    Deno.mkdirSync(metadata, { recursive: true });
    Deno.symlinkSync(locked, alias);
    Deno.mkdirSync(ordinary);
    Deno.writeTextFileSync(`${ordinary}/image.png`, "attachment");
    Deno.writeTextFileSync(`${metadata}/access.json`, "metadata");
    const lstat = Deno.lstatSync;
    Deno.chmodSync(locked, 0o000);
    try {
      try {
        lstat(metadata);
        // Privileged test runners can bypass chmod; use the same scoped denial.
        Deno.lstatSync = (at) => {
          if (at === metadata) throw new Deno.errors.PermissionDenied();
          return lstat(at);
        };
      } catch (error) {
        if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
      }
      assertEquals(observeRoot(metadata).binding, null);
      const inactive = {
        ...entry("inactive", `${root}/retired-notes`, metadata),
        state: "inactive" as const,
      };
      const layout = new VaultLayout(1, `${root}/instance`, null, [
        entry("active", vault),
        inactive,
      ]);
      const effects = new VaultEffects(vault, {
        protectedRoots: () => layout.protectedRootsFor("active"),
      });
      const gate = new HubGate();
      const journal: StorageEffect[] = [];
      gate.apply([vault], "test", journal, () => effects.move(ordinary, moved));
      assertEquals(Deno.readTextFileSync(`${moved}/image.png`), "attachment");
      gate.apply(
        [vault],
        "test",
        journal,
        () => effects.remove(`${moved}/image.png`),
      );
      for (const source of [metadata, alias]) {
        assertThrows(
          () =>
            gate.apply(
              [vault],
              "test",
              journal,
              () => effects.move(source, `${vault}/rejected`),
            ),
          ProtectedVaultRootError,
          protectedRoot,
        );
      }
      assertEquals(journal, [
        { kind: "rename", path: moved, oldPath: ordinary },
        { kind: "remove", path: `${moved}/image.png` },
      ]);
    } finally {
      Deno.lstatSync = lstat;
      Deno.chmodSync(locked, 0o700);
    }
    assertEquals(Deno.readTextFileSync(`${metadata}/access.json`), "metadata");
    assertEquals(directoryNames(vault), ["moved"]);
  }));
