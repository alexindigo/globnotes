// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  FileNotFoundError,
  FileServing,
} from "../server/files/file_serving.ts";
import { VaultEffects } from "../server/hub/effects.ts";
import { VaultHub } from "../server/hub/hub.ts";
import { subscribeIndex } from "../server/hub/subscribers.ts";
import { driverTarget } from "../server/hub/drivers/paths.ts";
import { MetadataProjection } from "../server/metadata/projection.ts";
import { FileSystemNotes } from "../server/notes/file_system.ts";
import { Fts5Indexer } from "../server/search/fts5.ts";
import {
  deniedPath,
  observeRoot,
  ownedPath,
  unknownPath,
  VaultInspectionError,
  VaultRootError,
  vaultRootPolicy,
  VaultTopology,
} from "../server/vaults/roots.ts";
import { identityFixture, VAULT_A, VAULT_B } from "./helpers/identity.ts";
import { assertFsCode, auxiliaryFixture } from "./helpers/auxiliary_fixture.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import { bounded } from "./helpers/worker_liveness.ts";
import { directoryNames } from "./helpers/directory_names.ts";

function entry(
  id: string,
  notes: string,
  metadata = `${notes}/.globnotes`,
  canonical = notes,
) {
  return {
    id,
    notes: { configured: notes, canonical },
    metadata: { configured: metadata, canonical: metadata },
  };
}

Deno.test("PR168-R4: a committed effect with unknown ownership is not acknowledged as recorded", () =>
  identityFixture((root, scope) => {
    const notes = `${root}/notes`, state = `${root}/state`;
    Deno.mkdirSync(notes);
    Deno.mkdirSync(state);
    const file = `${notes}/note.md`;
    const topology = new VaultTopology(1, `${root}/instance`, [
      entry(VAULT_A, notes, state),
    ], false);
    const hub = new VaultHub(notes, state, { scanIntervalMs: 60000 }, {
      ownership: vaultRootPolicy(VAULT_A, () => topology),
    });
    scope.defer(() => hub.stop());
    const pass = hub.expect([file]);
    Deno.writeTextFileSync(file, "effect happened");
    const lstat = Deno.lstatSync;
    const acks: unknown[] = [];
    try {
      Deno.lstatSync = (at) => {
        if (at === file) {
          throw new Deno.errors.PermissionDenied("inspection fixture");
        }
        return lstat(at);
      };
      assertThrows(
        () =>
          hub.record(
            pass,
            [{ kind: "write", path: file }],
            "api",
            "globnotes",
            (entries) => acks.push(entries),
          ),
        VaultInspectionError,
        "Vault path ownership could not be inspected.",
      );
      assertEquals(acks, []);
      assertEquals(hub.sequence(), 0);
    } finally {
      Deno.lstatSync = lstat;
    }
    assertEquals(Deno.readTextFileSync(file), "effect happened");
    hub.scanNow();
    assertEquals(
      hub.changesSince(0).entries.map(({ path, peer }) => [path, peer]),
      [["note.md", "local"]],
    );
  }));

Deno.test("PR168 roots: a missing component before dot-dot is reserved but not readable", () =>
  identityFixture((root) => {
    const parent = `${root}/parent`, child = `${parent}/notes`;
    const alias = `${parent}/alias`, dangling = `${parent}/dangling`;
    Deno.mkdirSync(child, { recursive: true });
    Deno.symlinkSync("missing/../notes", alias);
    Deno.symlinkSync("absent", dangling);
    const inspect = (at: string) => {
      const { canonical, readable } = observeRoot(at);
      return { canonical, readable };
    };
    assertEquals(inspect(alias), { canonical: child, readable: false });
    assertEquals(inspect(dangling), {
      canonical: `${parent}/absent`,
      readable: false,
    });
    const topology = new VaultTopology(1, `${root}/state/_`, [
      entry(VAULT_A, parent, `${root}/state/parent`),
      entry(VAULT_B, alias, `${root}/state/child`, child),
    ], false);
    assertEquals(
      topology.inspect(VAULT_A, `${child}/note.md`),
      ownedPath(`${child}/note.md`),
    );
    assertEquals(topology.inspect(VAULT_B, `${child}/note.md`), unknownPath);
    Deno.mkdirSync(`${parent}/missing`);
    assertEquals(inspect(alias), { canonical: child, readable: true });
  }));

Deno.test("PR168 roots: compare device and inode without folding path spellings", () =>
  identityFixture((root) => {
    const upper = `${root}/first-notes`, lower = `${root}/second-notes`;
    assertEquals(upper.toLowerCase() === lower.toLowerCase(), false);
    Deno.mkdirSync(upper);
    Deno.mkdirSync(lower);
    const a = entry(VAULT_A, upper, `${root}/state/upper`);
    const b = entry(VAULT_B, lower, `${root}/state/lower`);
    const construct = (other = b) =>
      new VaultTopology(1, `${root}/state/_`, [a, other], false);
    assertEquals(
      construct().inspect(VAULT_B, `${lower}/local.md`),
      ownedPath(`${lower}/local.md`),
    );

    const lstat = Deno.lstatSync;
    const upperInfo = lstat(upper);
    let dev = upperInfo.dev;
    // Model a filesystem reporting the same directory identity for two spellings,
    // without requiring a case-insensitive mount on the test host.
    try {
      Deno.lstatSync = (filename) =>
        filename === lower ? { ...upperInfo, dev } : lstat(filename);
      assertThrows(() => construct(), VaultRootError);
      assertThrows(
        () => construct(entry(VAULT_B, `${root}/other`, lower)),
        VaultRootError,
      );
      assertThrows(() =>
        new VaultTopology(1, `${root}/state/_`, [
          entry(VAULT_A, `${root}/first`, upper),
          entry(VAULT_B, `${root}/second`, lower),
        ], false), VaultRootError);
      dev++;
      assertEquals(
        construct().inspect(VAULT_B, `${lower}/local.md`),
        ownedPath(`${lower}/local.md`),
      );
    } finally {
      Deno.lstatSync = lstat;
    }
  }));

Deno.test("PR168-R2: physical metadata aliases are excluded from parent inventory", () =>
  identityFixture((root) => {
    const parent = `${root}/parent`, child = `${parent}/child`;
    const actual = `${child}/.globnotes`, alternate = `${parent}/alternate`;
    const metadata = `${alternate}/.globnotes`;
    Deno.mkdirSync(actual, { recursive: true });
    Deno.mkdirSync(metadata, { recursive: true });
    Deno.writeTextFileSync(`${actual}/private.md`, "state");
    Deno.writeTextFileSync(`${child}/note.md`, "content");
    const lstat = Deno.lstatSync;
    try {
      Deno.lstatSync = (at) => at === metadata ? lstat(actual) : lstat(at);
      const topology = new VaultTopology(1, `${root}/instance`, [
        entry(VAULT_A, parent),
        entry(VAULT_B, alternate),
      ], true);
      const owner = vaultRootPolicy(VAULT_A, () => topology);
      const notes = new FileSystemNotes(
        parent,
        {},
        { scanCacheTtlMs: 0 },
        new VaultEffects(parent, owner),
      );
      assertEquals(notes.listAllNoteFilenames(), ["child/note.md"]);
    } finally {
      Deno.lstatSync = lstat;
    }
  }));

for (const consumer of ["scanner", "search", "background index"] as const) {
  Deno.test(`PR168-R2: unavailable root and file observations retain ${consumer} state`, () =>
    identityFixture((root, scope) => {
      const parent = `${root}/parent`,
        state = `${root}/state`,
        note = `${parent}/note.md`;
      Deno.mkdirSync(parent);
      Deno.mkdirSync(state);
      Deno.writeTextFileSync(
        note,
        "---\naliases: [known-alias]\n---\nknownword #known",
      );
      const topology = new VaultTopology(1, `${root}/instance`, [
        entry(VAULT_A, parent, state),
      ], false);
      const ownership = vaultRootPolicy(VAULT_A, () => topology);
      const notes = new FileSystemNotes(
        parent,
        {},
        { scanCacheTtlMs: 0 },
        new VaultEffects(parent, ownership),
      );
      const hub = new VaultHub(parent, state, { scanIntervalMs: 60000 }, {
        ownership,
      });
      scope.defer(() => hub.stop());
      const index = new Fts5Indexer(state, { batchSize: 10, batchDelayMs: 0 }, {
        openDatabase(path) {
          const db = new DatabaseSync(path);
          scope.defer(() => db.close());
          return db;
        },
      }, {
        notesPath: parent,
        ownership,
        listAllNoteFilenames: (complete) =>
          notes.listAllNoteFilenames(complete),
      });
      hub.scanNow();
      const known = hub.store.files();
      index.reindexNote("note");
      const result = index.searchPage("knownword");
      assertEquals(result.results.map(({ path }) => path), ["note"]);
      const lstat = Deno.lstatSync;
      for (const target of [parent, note]) {
        try {
          Deno.lstatSync = (at) => {
            if (at === target) {
              throw new Deno.errors.PermissionDenied("unavailable fixture");
            }
            return lstat(at);
          };
          if (consumer === "scanner") {
            hub.scanNow();
            assertEquals(hub.files(), []);
            assertEquals(hub.store.files(), known);
          } else if (consumer === "search") {
            assertEquals(index.searchPage("knownword"), {
              total: 0,
              results: [],
            });
            assertEquals(index.getTags(), []);
            assertEquals(index.resolveAlias("known-alias"), null);
            assertEquals(index.titlesFor(["note.md"]), {});
            assertEquals(index.noteMetaFor(["note"]), {});
          } else index.startBackgroundSync();
        } finally {
          Deno.lstatSync = lstat;
        }
        assertEquals(hub.store.files(), known);
        assertEquals(index.searchPage("knownword"), result);
        assertEquals(index.resolveAlias("known-alias"), "note");
      }
    }));
}

function createReplacementDirectory(notes: string, name: string): boolean {
  try {
    Deno.mkdirSync(`${notes}/${name}`);
    return directoryNames(notes).includes(name);
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    return false;
  }
}

Deno.test("PR168-R3: same-key fixture declines a folded directory spelling", () =>
  identityFixture((root) => {
    const previous = "cafe\u0301", replacement = "caf\u00e9";
    Deno.mkdirSync(`${root}/${previous}`);
    const mkdir = Deno.mkdirSync;
    try {
      Deno.mkdirSync = (at, options) =>
        mkdir(
          at === `${root}/${replacement}` ? `${root}/${previous}` : at,
          options,
        );
      assertEquals(createReplacementDirectory(root, replacement), false);
    } finally {
      Deno.mkdirSync = mkdir;
    }
    assertEquals(directoryNames(root).length, 1);
  }));

Deno.test("PR168-R2: replacing a protected previous spelling publishes the safe same-key path", (t) =>
  identityFixture(async (root, scope) => {
    const notes = `${root}/notes`,
      state = `${root}/state`,
      previous = `cafe\u0301`,
      replacement = "caf\u00e9";
    Deno.mkdirSync(`${notes}/${previous}`, { recursive: true });
    if (!createReplacementDirectory(notes, replacement)) {
      await t.step({
        name: "fixture volume folds the two NFC-equivalent spellings",
        ignore: true,
        fn() {},
      });
      return;
    }
    assertEquals(directoryNames(notes).sort(), [previous, replacement].sort());
    Deno.mkdirSync(`${notes}/${previous}/.globnotes`);
    Deno.mkdirSync(state);
    Deno.writeTextFileSync(
      `${notes}/${previous}/.globnotes/note.md`,
      "previous",
    );
    const main = entry(VAULT_A, notes, state),
      child = entry(VAULT_B, `${notes}/${previous}`);
    let topology = new VaultTopology(1, `${root}/instance`, [main], false);
    const ownership = vaultRootPolicy(VAULT_A, () => topology);
    const hub = new VaultHub(notes, state, { scanIntervalMs: 60000 }, {
      ownership,
    });
    scope.defer(() => hub.stop());
    hub.scanNow();
    const before = hub.sequence();
    const received: unknown[] = [];
    scope.defer(
      hub.subscribe((entries) =>
        received.push(...entries.map(({ path, oldPath }) => [path, oldPath]))
      ),
    );
    Deno.mkdirSync(`${notes}/${replacement}/.globnotes`, { recursive: true });
    Deno.writeTextFileSync(
      `${notes}/${replacement}/.globnotes/note.md`,
      "replacement",
    );
    topology = new VaultTopology(2, `${root}/instance`, [main, child], false);
    hub.scanNow();
    assertEquals(received, [[`${replacement}/.globnotes/note.md`, null]]);
    assertEquals(hub.files().map(({ diskPath }) => diskPath), [
      `${replacement}/.globnotes/note.md`,
    ]);
    assertEquals(
      hub.changesSince(before).entries.map((
        { path, oldPath },
      ) => [path, oldPath]).filter(([path]) => path !== null),
      received,
    );
  }));

Deno.test("PR168-R3: physical directory ancestry applies to own paths and external grants", () =>
  identityFixture((root) => {
    const own = `${root}/own`, ownAlias = `${root}/alias-own`;
    const container = `${root}/container`,
      containerAlias = `${root}/alias-container`;
    const foreign = `${container}/notes`,
      foreignAlias = `${containerAlias}/notes`;
    for (const at of [own, ownAlias, foreign, foreignAlias]) {
      Deno.mkdirSync(at, { recursive: true });
    }
    const lstat = Deno.lstatSync;
    try {
      Deno.lstatSync = (at) =>
        lstat(
          at === ownAlias
            ? own
            : at === foreignAlias
            ? foreign
            : at === containerAlias
            ? container
            : at,
        );
      const topology = new VaultTopology(1, `${root}/instance`, [
        entry(VAULT_A, own, `${root}/own-state`),
        entry(VAULT_B, foreign, `${root}/foreign-state`),
      ], false);
      assertEquals([
        topology.inspect(VAULT_A, `${ownAlias}/note.md`),
        topology.inspect(VAULT_A, `${foreignAlias}/note.md`, true),
        topology.inspect(VAULT_A, containerAlias, true, true),
        topology.inspect(VAULT_A, containerAlias, true),
      ], [
        ownedPath(`${ownAlias}/note.md`),
        deniedPath,
        deniedPath,
        ownedPath(containerAlias),
      ]);
      const effects = new VaultEffects(
        own,
        vaultRootPolicy(VAULT_A, () => topology),
      );
      assertEquals(effects.inVault(`${ownAlias}/note.md`), true);
    } finally {
      Deno.lstatSync = lstat;
    }
  }));

Deno.test("PR168-R3: namespace wakes even when a committed file change is not disclosable", () =>
  identityFixture((root, scope) => {
    const notes = `${root}/notes`,
      state = `${root}/state`,
      file = `${notes}/note.md`;
    Deno.mkdirSync(notes);
    Deno.mkdirSync(state);
    const topology = new VaultTopology(1, `${root}/instance`, [
      entry(VAULT_A, notes, state),
    ], false);
    const policy = vaultRootPolicy(VAULT_A, () => topology);
    let unavailable = false;
    const hub = new VaultHub(notes, state, { scanIntervalMs: 60000 }, {
      ownership: {
        ...policy,
        inspect: (at, external, subtree) =>
          unavailable ? unknownPath : policy.inspect(at, external, subtree),
      },
    });
    scope.defer(() => hub.stop());
    Deno.writeTextFileSync(file, "old");
    hub.scanNow();
    const wakes: boolean[][] = [], events: unknown[] = [];
    scope.defer(
      hub.subscribeNamespace((committed, changed) =>
        wakes.push([committed, changed])
      ),
    );
    scope.defer(hub.subscribe((batch) => events.push(batch)));
    const pass = hub.expect([file]);
    Deno.writeTextFileSync(file, "changed");
    try {
      hub.record(
        pass,
        [{ kind: "write", path: file }],
        "api",
        "globnotes",
        () => {
          unavailable = true;
        },
      );
      assertEquals(wakes, [[true, false]]);
      assertEquals(events, []);
    } finally {
      unavailable = false;
    }
    assertEquals(hub.changesSince(1).entries.map(({ path }) => path), [
      "note.md",
    ]);
  }));

Deno.test("PR168-R3: a clean scan reconciles the search index after a suppressed live batch", () =>
  identityFixture((root, scope) => {
    const notes = `${root}/notes`,
      state = `${root}/state`,
      file = `${notes}/note.md`;
    Deno.mkdirSync(notes);
    Deno.mkdirSync(state);
    const topology = new VaultTopology(1, `${root}/instance`, [
      entry(VAULT_A, notes, state),
    ], false);
    const policy = vaultRootPolicy(VAULT_A, () => topology);
    let unavailable = false;
    const ownership = {
      ...policy,
      inspect: (at: string, external?: boolean, subtree?: boolean) =>
        unavailable && at === file
          ? unknownPath
          : policy.inspect(at, external, subtree),
    };
    const hub = new VaultHub(notes, state, { scanIntervalMs: 60000 }, {
      ownership,
    });
    scope.defer(() => hub.stop());
    const storage = new FileSystemNotes(
      notes,
      {},
      { scanCacheTtlMs: 0 },
      new VaultEffects(notes, ownership),
    );
    const index = new Fts5Indexer(state, { batchSize: 10, batchDelayMs: 0 }, {
      openDatabase(path) {
        const db = new DatabaseSync(path);
        scope.defer(() => db.close());
        return db;
      },
    }, {
      notesPath: notes,
      ownership,
      listAllNoteFilenames: (complete) =>
        storage.listAllNoteFilenames(complete),
    });
    scope.defer(subscribeIndex(hub, index));
    Deno.writeTextFileSync(file, "oldword");
    hub.scanNow();
    assertEquals(index.searchPage("oldword").total, 1);
    const pass = hub.expect([file]);
    const mtime = Deno.statSync(file).mtime!;
    Deno.writeTextFileSync(file, "newword");
    Deno.utimeSync(file, mtime, mtime);
    hub.record(
      pass,
      [{ kind: "write", path: file }],
      "api",
      "globnotes",
      () => {
        unavailable = true;
      },
    );
    const committed = hub.sequence();
    hub.scanNow();
    assertEquals(index.searchPage("newword").total, 0);
    unavailable = false;
    hub.scanNow();
    assertEquals(hub.sequence(), committed);
    assertEquals(index.searchPage("newword").total, 1);
    assertEquals(index.searchPage("oldword").total, 0);
  }));

Deno.test("PR168 roots: an invalid metadata root stays protected without breaking inventory", () =>
  identityFixture((root) => {
    const parent = `${root}/parent`, child = `${parent}/child`;
    const state = `${root}/state`, foreignState = `${state}/child`;
    Deno.mkdirSync(parent);
    Deno.mkdirSync(state);
    Deno.writeTextFileSync(`${parent}/public.md`, "owned");
    const topology = new VaultTopology(1, `${state}/_`, [
      entry(VAULT_A, parent, `${state}/parent`),
      entry(VAULT_B, child, foreignState),
    ], false);
    const owner = vaultRootPolicy(VAULT_A, () => topology);
    const notes = new FileSystemNotes(
      parent,
      {},
      { scanCacheTtlMs: 0 },
      new VaultEffects(parent, owner),
    );
    Deno.writeTextFileSync(foreignState, "not a directory");
    assertEquals(notes.listAllNoteFilenames(), ["public.md"]);
    assertEquals(owner.inspect(foreignState, true), deniedPath);
    Deno.removeSync(foreignState);
    Deno.symlinkSync(`${parent}/public.md`, foreignState);
    assertEquals(notes.listAllNoteFilenames(), ["public.md"]);
    assertEquals(owner.inspect(foreignState, true), deniedPath);
    assertThrows(() => topology.assertUnchanged());
  }));

Deno.test("worker filesystem grants keep nested notes and external paths but exclude nested metadata", async () => {
  const externalGrant = { settings: { page: "preferences", key: "base" } };
  let topology: VaultTopology;
  const fixture = await auxiliaryFixture({
    read: ["vault", externalGrant],
    write: [externalGrant],
    ownership({ root, vault, statePath }) {
      topology = new VaultTopology(1, `${root}/instance`, [
        entry(VAULT_A, vault, statePath),
      ], false);
      return vaultRootPolicy(VAULT_A, () => topology);
    },
  });
  try {
    const child = `${fixture.vault}/child`, backup = `${fixture.root}/backup`;
    Deno.mkdirSync(child);
    Deno.mkdirSync(backup);
    Deno.mkdirSync(`${child}/.globnotes`);
    Deno.writeFileSync(`${child}/.globnotes/state.bin`, new Uint8Array([6]));
    Deno.writeFileSync(`${child}/data.bin`, new Uint8Array([7]));
    Deno.writeFileSync(`${backup}/allowed.bin`, new Uint8Array([8]));
    const before = await fixture.settings();
    await fixture.data.forPlugin(fixture.id).savePage(
      fixture.page,
      { base: backup, count: 2 },
      before.revision,
      before.sourceKey,
    );
    const { sourceKey } = await fixture.settings();
    assertEquals(
      await fixture.call("readFile", "child/data.bin", { sourceKey }),
      {
        value: new Uint8Array([7]),
      },
    );
    topology = new VaultTopology(2, `${fixture.root}/instance`, [
      entry(VAULT_A, fixture.vault, fixture.statePath),
      entry(VAULT_B, child),
    ], false);
    assertEquals(
      await fixture.call("readFile", "child/data.bin", { sourceKey }),
      { value: new Uint8Array([7]) },
    );
    await assertFsCode(
      fixture.call("readFile", "child/.globnotes/state.bin", { sourceKey }),
      "fs_denied",
    );
    assertEquals(
      await fixture.call("readFile", `${backup}/allowed.bin`, { sourceKey }),
      {
        value: new Uint8Array([8]),
      },
    );
    await fixture.call(
      "writeFile",
      `${backup}/created.bin`,
      new Uint8Array([9]),
      { expect: { kind: "absent" }, sourceKey },
    );
    assertEquals(
      Deno.readFileSync(`${backup}/created.bin`),
      new Uint8Array([9]),
    );
    assertEquals(
      Deno.readFileSync(`${child}/data.bin`),
      new Uint8Array([7]),
    );
  } finally {
    await fixture.close();
  }
});

Deno.test("nested vaults: both vaults list, read, search and serve the same note without exposing either metadata root", () =>
  identityFixture((root, scope) => {
    const parent = `${root}/parent`,
      child = `${parent}/child`,
      meta = `${parent}/.globnotes`;
    const childMeta = `${child}/.globnotes`;
    Deno.mkdirSync(childMeta, { recursive: true });
    Deno.mkdirSync(meta);
    Deno.writeTextFileSync(
      `${child}/nested.md`,
      "---\naliases: [child-alias]\n---\nchildword #nested",
    );
    Deno.writeTextFileSync(`${parent}/public.md`, "parentword #shared");
    Deno.writeTextFileSync(`${meta}/internal.md`, "internalword");
    Deno.writeTextFileSync(
      `${childMeta}/internal.md`,
      "internalword #metadata",
    );
    Deno.symlinkSync(`${meta}/internal.md`, `${parent}/alias.md`);
    Deno.symlinkSync(`${childMeta}/internal.md`, `${child}/alias.md`);
    const instance = `${root}/.globnotes`;
    const a = entry(VAULT_A, parent), b = entry(VAULT_B, child);
    let topology = new VaultTopology(1, instance, [a], true);
    function openVault(id: string, notesPath: string, statePath: string) {
      const ownership = vaultRootPolicy(id, () => topology);
      const effects = new VaultEffects(notesPath, ownership);
      const notes = new FileSystemNotes(notesPath, {}, {
        scanCacheTtlMs: 10000,
      }, effects);
      const files = new FileServing(notesPath, effects);
      const hub = new VaultHub(
        notesPath,
        statePath,
        { scanIntervalMs: 60000 },
        { ownership },
      );
      scope.defer(() => hub.stop());
      const projection = new MetadataProjection(hub);
      scope.defer(() => projection.stop());
      const index = new Fts5Indexer(statePath, {
        batchSize: 20,
        batchDelayMs: 0,
      }, {
        openDatabase(path) {
          const db = new DatabaseSync(path);
          scope.defer(() => db.close());
          return db;
        },
      }, {
        notesPath,
        ownership,
        listAllNoteFilenames: (complete) =>
          notes.listAllNoteFilenames(complete),
      });
      return { notes, files, hub, projection, index };
    }
    const outer = openVault(VAULT_A, parent, meta);
    assertEquals(outer.notes.getPaths().sort(), [
      "child/.globnotes/internal",
      "child/alias",
      "child/nested",
      "public",
    ]);
    outer.hub.scanNow();
    outer.index.reindexNote("child/nested");
    outer.index.reindexNote("public");
    // Prime an old row while the directory is not yet registered as metadata.
    outer.index.reindexNote("child/.globnotes/internal");
    assertEquals(outer.index.search("internalword").map(({ path }) => path), [
      "child/.globnotes/internal",
    ]);
    assertEquals(outer.index.search("childword").map(({ path }) => path), [
      "child/nested",
    ]);
    topology = new VaultTopology(2, instance, [a, b], true);
    assertEquals([
      topology.inspect(VAULT_A, child),
      topology.inspect(VAULT_A, child, false, true),
      topology.inspect(VAULT_B, child, false, true),
    ], [ownedPath(child), deniedPath, deniedPath]); // Both vaults must leave the child's metadata in place.
    const inner = openVault(VAULT_B, child, childMeta);
    inner.hub.scanNow();
    inner.index.reindexNote("nested");
    const expectedBytes = Deno.readFileSync(`${child}/nested.md`);
    for (
      const [view, shared, paths, metadata] of [
        [outer, "child/nested", ["child/nested", "public"], [
          ".globnotes/internal",
          "child/.globnotes/internal",
        ]],
        [inner, "nested", ["nested"], [".globnotes/internal"]],
      ] as const
    ) {
      assertEquals(view.notes.getPaths().sort(), [...paths]);
      assertEquals(
        view.notes.get(shared).content,
        new TextDecoder().decode(expectedBytes),
      );
      assertEquals(view.files.get(`${shared}.md`).body, expectedBytes);
      assertEquals(
        view.index.searchPage("childword").results.map(({ path }) => path),
        [shared],
      );
      assertEquals(view.index.resolveAlias("child-alias"), shared);
      assertEquals(view.index.searchPage("internalword"), {
        total: 0,
        results: [],
      });
      assertEquals(view.index.noteMetaFor([...metadata]), {});
      assertEquals(
        view.hub.files().map(({ diskPath }) => diskPath),
        paths.map((at) => `${at}.md`),
      );
      assertEquals(
        view.projection.records().map(({ path }) => path),
        paths.map((at) => `${at}.md`),
      );
      assertEquals(
        driverTarget(view.hub, `${shared}.md`),
        `${child}/nested.md`,
      );
      for (const at of metadata) {
        assertThrows(
          () => view.files.get(`${at}.md`),
          FileNotFoundError,
          "not found",
        );
        assertThrows(
          () => driverTarget(view.hub, `${at}.md`),
          TypeError,
          "invalid_path",
        );
        assertThrows(
          () => view.index.reindexNote(at),
          VaultRootError,
          "outside its current ownership",
        );
      }
      assertThrows(
        () => view.files.get("alias.md"),
        FileNotFoundError,
        "not found",
      );
    }
    assertEquals(outer.notes.listLevel(), {
      folders: [{ name: "child", path: "child" }],
      notes: ["public"],
    });
    assertEquals(outer.index.getTags(), ["nested", "shared"]);
    assertEquals(inner.index.getTags(), ["nested"]);
    assertEquals(outer.hub.changesSince(0).gap, true); // The old metadata entry is not replayable.
    assertEquals(outer.hub.scanNow(["child"]).files, 2);
  }));

Deno.test("nested vaults: an indexing pass continues across child registration between batches", () =>
  identityFixture(async (root, scope) => {
    const parent = `${root}/parent`,
      child = `${parent}/child`,
      instance = `${root}/state/_`;
    const a = entry(VAULT_A, parent, `${root}/state/parent`);
    const b = entry(VAULT_B, child, `${root}/state/child`);
    Deno.mkdirSync(child, { recursive: true });
    Deno.mkdirSync(a.metadata.canonical, { recursive: true });
    Deno.writeTextFileSync(`${parent}/first.md`, "firstword");
    Deno.writeTextFileSync(`${child}/second.md`, "secondword");
    let topology = new VaultTopology(1, instance, [a], false);
    const ownership = vaultRootPolicy(VAULT_A, () => topology);
    const notes = new FileSystemNotes(
      parent,
      {},
      { scanCacheTtlMs: 0 },
      new VaultEffects(parent, ownership),
    );
    const pause = fixtureGate(scope);
    const batches = fixtureGate(scope);
    let published = 0;
    const index = new Fts5Indexer(a.metadata.canonical, {
      batchSize: 1,
      batchDelayMs: 1,
    }, {
      openDatabase(path) {
        const db = new DatabaseSync(path);
        scope.defer(() => db.close());
        return db;
      },
      async pace() {
        if (++published === 1) await pause.promise;
        else batches.resolve();
      },
    }, {
      notesPath: parent,
      ownership,
      listAllNoteFilenames: (complete) => notes.listAllNoteFilenames(complete),
    });
    index.startBackgroundSync();
    try {
      assertEquals(published, 1);
      assertEquals(index.search("firstword").map(({ path }) => path), [
        "first",
      ]);
      assertEquals(index.search("secondword"), []);
      topology = new VaultTopology(2, instance, [a, b], false);
    } finally {
      pause.resolve();
    }
    await bounded(batches.promise, "nested note index batch");
    assertEquals(index.search("secondword").map(({ path }) => path), [
      "child/second",
    ]);
  }));

Deno.test("nested vaults: an absent child does not reserve parent content, and metadata and outside grants stay bounded", () =>
  identityFixture((root) => {
    const parent = `${root}/parent`,
      child = `${parent}/child`,
      alias = `${parent}/alias`,
      external = `${root}/external`,
      instance = `${root}/state/_`;
    Deno.mkdirSync(parent);
    Deno.mkdirSync(external);
    Deno.symlinkSync(child, alias);
    const a = entry(VAULT_A, parent, `${root}/state/parent`),
      b = entry(VAULT_B, alias, `${root}/state/child`, child);
    const topology = new VaultTopology(1, instance, [a, b], false);
    const owner = vaultRootPolicy(VAULT_A, () => topology);
    assertEquals(
      topology.inspect(VAULT_B, `${parent}/sibling.md`),
      unknownPath,
    );
    assertEquals([
      owner.inspect(`${child}/before.md`),
      owner.inspect(`${alias}/before.md`),
      owner.inspect(`${external}/backup`, true),
      owner.inspect(`${root}/state/child/private`, true),
      owner.inspect(parent, false, true),
      topology.inspect(VAULT_B, `${child}/before.md`),
    ], [
      ownedPath(`${child}/before.md`),
      ownedPath(`${alias}/before.md`),
      ownedPath(`${external}/backup`),
      deniedPath,
      ownedPath(parent),
      unknownPath,
    ]);
    Deno.removeSync(alias);
    Deno.symlinkSync(external, alias);
    assertEquals([
      owner.inspect(`${child}/after.md`),
      owner.inspect(`${alias}/after.md`),
      owner.inspect(`${external}/backup`, true),
      owner.inspect(`${parent}/other.md`),
    ], [
      ownedPath(`${child}/after.md`),
      deniedPath,
      deniedPath,
      ownedPath(`${parent}/other.md`),
    ]);
    assertThrows(
      () => topology.assertUnchanged(),
      VaultRootError,
      "outside its current ownership",
    );
    assertThrows(
      () =>
        new VaultTopology(2, instance, [
          a,
          entry(VAULT_B, external, `${parent}/vault-state`),
        ], false),
      VaultRootError,
      "outside its current ownership",
    );
  }));
