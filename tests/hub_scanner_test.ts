import { testMetadata, testServices } from "./helpers/environment.ts";
// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { planDirectoryWatches, VaultHub } from "../server/hub/hub.ts";
import { contentVersion } from "../server/hub/merge.ts";
import { ReservedRoots } from "../server/hub/reserved_roots.ts";
import { VaultFs, VaultRoot } from "../server/hub/vault_fs.ts";
import { readableTrackedPath } from "../server/hub/browser_changes.ts";
import type { ChangeEntry } from "../server/hub/types.ts";
import {
  directoryNames,
  observeDirectoryReads,
} from "./helpers/directory_names.ts";
import {
  type FixtureEnvironment,
  testEnvironment,
} from "./helpers/environment.ts";

function fixture(
  env: FixtureEnvironment = testEnvironment(),
  externalState = false,
  options?: ConstructorParameters<typeof VaultHub>[3],
) {
  const root = Deno.makeTempDirSync();
  Deno.mkdirSync(`${root}/vault`);
  const hub = new VaultHub(
    `${root}/vault`,
    testMetadata(externalState ? `${root}/state` : `${root}/vault/.globnotes`),
    testServices(env).hub,
    options,
  );
  const batches: ChangeEntry[][] = [];
  hub.subscribe((entries) => batches.push(entries));
  return {
    root,
    vault: `${root}/vault`,
    hub,
    batches,
    close() {
      hub.stop();
      Deno.removeSync(root, { recursive: true });
    },
  };
}

Deno.test("hub scans: completion includes unchanged scans, follows projection and retires", () => {
  const f = fixture();
  const events: string[] = [];
  try {
    f.hub.subscribe(() => events.push("projection"));
    const dispose = f.hub.subscribeScanCompleted(() => events.push("scan"));
    Deno.writeTextFileSync(`${f.vault}/Note.md`, "note");
    f.hub.scanNow();
    f.hub.scanNow();
    assertEquals(events, ["projection", "scan", "scan"]);
    dispose();
    f.hub.scanNow();
    assertEquals(events, ["projection", "scan", "scan"]);
  } finally {
    f.close();
  }
});

Deno.test("hub scans: failed inventory never publishes successful completion", () => {
  const f = fixture();
  const events: string[] = [];
  const apply = f.hub.store.apply.bind(f.hub.store);
  try {
    f.hub.subscribeScanCompleted(() => events.push("scan"));
    f.hub.store.apply = () => {
      throw new Error("injected scan commit failure");
    };
    assertThrows(() => f.hub.scanNow(), Error, "injected scan commit failure");
    assertEquals(events, []);
    f.hub.store.apply = apply;
    f.hub.scanNow();
    assertEquals(events, ["scan"]);
  } finally {
    f.hub.store.apply = apply;
    f.close();
  }
});

/** Real chmod denial for ordinary users; privileged readers exercise the same
 * error boundary with a scoped fault, without skipping the contract assertions
 * or requiring the extra allow-sys permission that Deno.uid() needs. */
function lockDirectory(directory: string): () => void {
  Deno.chmodSync(directory, 0);
  let privileged = false;
  try {
    directoryNames(directory);
    privileged = true;
  } catch (error) {
    if (!(error instanceof Deno.errors.PermissionDenied)) {
      Deno.chmodSync(directory, 0o700);
      throw error;
    }
  }
  const restoreRead = privileged
    ? observeDirectoryReads({
      beforeRead(name) {
        if (name === directory) {
          throw new Deno.errors.PermissionDenied(
            "scoped directory-read fault for privileged reader",
          );
        }
      },
    })
    : undefined;
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    restoreRead?.();
    Deno.chmodSync(directory, 0o700);
  };
}

Deno.test("hub scanner: external create/modify/delete/rename, stat-only skip, hidden files and state exclusion", () => {
  const f = fixture();
  try {
    Deno.mkdirSync(`${f.vault}/.hidden`);
    Deno.writeTextFileSync(`${f.vault}/.hidden/note.md`, "secret content");
    Deno.writeTextFileSync(`${f.vault}/.globnotes/private.md`, "host state");
    assertEquals(f.hub.scanNow().hashed, 1);
    assertEquals(f.batches[0][0].kind, "created");
    assertEquals(f.hub.fileState(".globnotes/private.md"), null);
    assertEquals(f.hub.scanNow().hashed, 0);
    Deno.utimeSync(`${f.vault}/.hidden/note.md`, 1000, 1000);
    assertEquals(f.hub.scanNow().hashed, 1);
    assertEquals(
      f.batches.length,
      1,
      "mtime change without content is not a change",
    );
    assertEquals(
      f.hub.scanNow().hashed,
      0,
      "stat hints refreshed after identical hash",
    );
    Deno.writeTextFileSync(`${f.vault}/.hidden/note.md`, "modified content");
    f.hub.scanNow();
    assertEquals(f.batches.at(-1)![0].kind, "modified");
    Deno.renameSync(`${f.vault}/.hidden/note.md`, `${f.vault}/renamed.md`);
    f.hub.scanNow();
    assertEquals(f.batches.at(-1)![0].kind, "renamed");
    assertEquals(f.batches.at(-1)![0].oldPath, ".hidden/note.md");
    assertEquals(f.hub.fileState("renamed.md")?.vector, { local: 3 });
    Deno.removeSync(`${f.vault}/renamed.md`);
    f.hub.scanNow();
    assertEquals(f.batches.at(-1)![0].kind, "deleted");
    assert(f.batches.flat().every((e) => e.peer === "local"));
  } finally {
    f.close();
  }
});
Deno.test("hub scanner: equal size+mtime coalesces writes; either changed stat hint observes current bytes", () => {
  const f = fixture();
  const file = `${f.vault}/note.md`;
  try {
    Deno.writeTextFileSync(file, "first");
    Deno.utimeSync(file, 1000, 1000);
    assertEquals(f.hub.scanNow().hashed, 1);
    assertEquals(f.hub.sequence(), 1);

    Deno.writeTextFileSync(file, "other");
    Deno.utimeSync(file, 1000, 1000);
    assertEquals(f.hub.scanNow().hashed, 0);
    assertEquals(f.hub.sequence(), 1);
    assertEquals(f.hub.fileState("note.md")!.hash, contentVersion("first"));

    Deno.utimeSync(file, 1000, 1001);
    assertEquals(f.hub.scanNow().hashed, 1);
    assertEquals(f.hub.sequence(), 2);
    assertEquals(f.hub.fileState("note.md")!.hash, contentVersion("other"));

    Deno.writeTextFileSync(file, "longer");
    Deno.utimeSync(file, 1000, 1001);
    assertEquals(f.hub.scanNow().hashed, 1);
    assertEquals(f.hub.sequence(), 3);
    assertEquals(f.hub.fileState("note.md")!.hash, contentVersion("longer"));
    assertEquals(f.batches.flat().map((entry) => entry.kind), [
      "created",
      "modified",
      "modified",
    ]);
    assertEquals(f.hub.scanNow().hashed, 0);
  } finally {
    f.close();
  }
});

Deno.test("hub scanner: tracked path components use slash separators, including managed changes", () => {
  const f = fixture();
  try {
    const name = "notes\\.globnotes\\draft.md";
    const reserved = "notes/.globnotes/draft.md";
    Deno.mkdirSync(`${f.vault}/notes/.globnotes`, { recursive: true });
    Deno.writeTextFileSync(`${f.vault}/${reserved}`, "private");
    Deno.writeTextFileSync(`${f.vault}/${name}`, "first");
    assertEquals(f.hub.scanNow().hashed, 1);
    const original = f.hub.fileState(name)!;
    assertEquals([original.diskPath, original.hash], [
      name,
      contentVersion("first"),
    ]);
    assertEquals(f.hub.scanNow([name, reserved]).hashed, 0);
    Deno.writeTextFileSync(`${f.vault}/${name}`, "second version");
    assertEquals(f.hub.scanNow([name]).hashed, 1);
    assertEquals(f.hub.fileState(name)?.hash, contentVersion("second version"));
    assertEquals(f.hub.fileState(reserved), null);
    const token = f.hub.expect([
      `${f.vault}/${name}`,
      `${f.vault}/${reserved}`,
    ]);
    Deno.writeTextFileSync(`${f.vault}/${name}`, "managed version");
    f.hub.record(token, [
      { kind: "write", path: `${f.vault}/${name}` },
      { kind: "write", path: `${f.vault}/${reserved}` },
    ], "api");
    assertEquals(
      f.hub.fileState(name)?.hash,
      contentVersion("managed version"),
    );
    assertEquals(readableTrackedPath(f.hub.fs, name), null);
    assertEquals(
      f.batches.flat().map(({ path, kind, peer }) => [path, kind, peer]),
      [
        [name, "created", "local"],
        [name, "modified", "local"],
        [name, "modified", "globnotes"],
      ],
    );
  } finally {
    f.close();
  }
});

Deno.test("hub scanner: a supplied VaultRoot also reserves the HubStore path before scanning or watching", () => {
  const root = Deno.makeTempDirSync();
  const vault = `${root}/vault`;
  const state = `${vault}/work/metadata`;
  let hub: VaultHub | undefined;
  try {
    Deno.mkdirSync(state, { recursive: true });
    Deno.writeTextFileSync(`${vault}/work/ordinary.md`, "visible");
    Deno.writeTextFileSync(`${state}/private.md`, "private");
    const reserved = new ReservedRoots({ stateRoots: [] });
    const binding = new VaultRoot(vault, reserved);
    assertThrows(
      () => new VaultHub(new VaultFs(binding), state, testServices().hub),
      Error,
      "Vault reader does not reserve the hub store path",
    );
    assertEquals(directoryNames(state), ["private.md"]);
    hub = new VaultHub(binding, state, testServices().hub);
    assert(hub.reserved.containsCanonical(`${state}/hub.sqlite`));
    assert(hub.fs.root.reserved === hub.reserved);
    assertEquals(hub.fs.root.verifyHealthy(), binding.verifyHealthy());
    assertEquals(hub.scanNow().files, 1);
    assertEquals(hub.store.files().map(({ diskPath }) => diskPath), [
      "work/ordinary.md",
    ]);
    assertEquals(planDirectoryWatches(hub.fs), new Map([["work", false]]));
  } finally {
    try {
      hub?.stop();
    } finally {
      Deno.removeSync(root, { recursive: true });
    }
  }
});

for (const site of ["direct file", "renamed directory"] as const) {
  Deno.test(`hub journal: ${site} disappearing at open preserves sibling observations`, () => {
    const f = fixture();
    const originalOpen = Deno.openSync;
    const inDirectory = site === "renamed directory";
    const oldName = inDirectory ? "from/gone.md" : "gone.md";
    const name = inDirectory ? "to/gone.md" : oldName;
    const destination = `${Deno.realPathSync(f.vault)}/${name}`;
    let disappeared = false;
    try {
      if (inDirectory) {
        Deno.mkdirSync(`${f.vault}/from`);
        Deno.writeTextFileSync(`${f.vault}/from/stays.md`, "move this too");
      }
      Deno.writeTextFileSync(`${f.vault}/${oldName}`, "currently tracked");
      f.hub.scanNow();
      const token = f.hub.expect([f.vault]);
      Deno.writeTextFileSync(`${f.vault}/first.md`, "observed before the race");
      Deno.writeTextFileSync(`${f.vault}/last.md`, "observed after the race");
      if (inDirectory) Deno.renameSync(`${f.vault}/from`, `${f.vault}/to`);
      Deno.openSync = (target, options) => {
        if (target === destination && !disappeared) {
          Deno.removeSync(destination);
          disappeared = true;
        }
        return originalOpen(target, options);
      };
      f.hub.record(token, [
        { kind: "write", path: `${f.vault}/first.md` },
        inDirectory
          ? {
            kind: "rename",
            oldPath: `${f.vault}/from`,
            path: `${f.vault}/to`,
          }
          : { kind: "write", path: destination },
        { kind: "write", path: `${f.vault}/last.md` },
      ], "api");
      assert(
        disappeared,
        "the file was present until the observation opened it",
      );
      assertEquals(
        f.batches.at(-1)?.map(({ path, oldPath, kind, peer }) => [
          path,
          oldPath,
          kind,
          peer,
        ]),
        [
          ["first.md", null, "created", "globnotes"],
          [oldName, null, "deleted", "globnotes"],
          ...(inDirectory
            ? [["to/stays.md", "from/stays.md", "renamed", "globnotes"]]
            : []),
          ["last.md", null, "created", "globnotes"],
        ],
      );
      assertEquals(f.hub.fileState(oldName), null);
      assertEquals(f.hub.fileState(name), null);
    } finally {
      Deno.openSync = originalOpen;
      f.close();
    }
  });
}

Deno.test("hub journal: a replaced conflict member is recorded immediately and follows the next rename", () => {
  const f = fixture();
  const open = Deno.openSync;
  const from = `${f.hub.root}/from`;
  const middle = `${f.hub.root}/middle`;
  const to = `${f.hub.root}/to`;
  const replacement = "edited copy";
  try {
    Deno.mkdirSync(from);
    Deno.writeTextFileSync(`${from}/copy.md`, "initial copy");
    Deno.writeTextFileSync(`${f.vault}/original.md`, "original");
    f.hub.scanNow();
    f.hub.recordConflict({
      id: "pair",
      path: "original.md",
      copyPath: "from/copy.md",
      peer: "import-peer",
      reason: "concurrent",
      state: "open",
      createdAt: "now",
      resolvedAt: null,
    });
    const first = f.hub.expect([from, middle]);
    Deno.renameSync(from, middle);
    let opens = 0;
    Deno.openSync = (target, options) => {
      if (target === `${middle}/copy.md` && ++opens === 1) {
        Deno.renameSync(`${middle}/copy.md`, `${f.root}/displaced`);
        Deno.writeTextFileSync(`${middle}/copy.md`, replacement);
      }
      return open(target, options);
    };
    const acknowledged: Array<readonly ChangeEntry[]> = [];
    const batches = f.batches.length;
    f.hub.record(
      first,
      [{ kind: "rename", oldPath: from, path: middle }],
      "api",
      "import-peer",
      (entries) => acknowledged.push(entries),
    );
    Deno.openSync = open;
    assertEquals(opens, 1);
    assertEquals(acknowledged, [f.batches[batches]]);
    assertEquals(f.hub.conflict("pair")?.copyPath, "middle/copy.md");
    assertEquals(
      f.hub.fileState("middle/copy.md")?.hash,
      contentVersion(replacement),
    );

    const second = f.hub.expect([middle, to]);
    Deno.renameSync(middle, to);
    f.hub.record(
      second,
      [{ kind: "rename", oldPath: middle, path: to }],
      "api",
    );
    Deno.mkdirSync(from);
    Deno.writeTextFileSync(`${from}/copy.md`, "new source file");
    f.hub.scanNow();
    const conflict = f.hub.conflict("pair")!;
    assertEquals([conflict.state, conflict.path, conflict.copyPath], [
      "open",
      "original.md",
      "to/copy.md",
    ]);
    assertEquals(
      f.batches.slice(batches).map((entries) =>
        entries.map(({ kind, path, oldPath }) => [kind, path, oldPath])
      ),
      [
        [["renamed", "middle/copy.md", "from/copy.md"]],
        [["renamed", "to/copy.md", "middle/copy.md"]],
        [["created", "from/copy.md", null]],
      ],
    );
    assertEquals(
      f.hub.fileState("to/copy.md")?.hash,
      contentVersion(replacement),
    );
    assertEquals(f.hub.fileState("from/copy.md")?.vector, { local: 1 });
  } finally {
    Deno.openSync = open;
    f.close();
  }
});

Deno.test("hub scanner: a sustained in-place edit is unknown and does not block a sibling", () => {
  const f = fixture();
  const open = Deno.openSync;
  const racing = `${f.hub.root}/racing.md`;
  try {
    Deno.writeTextFileSync(racing, "previous");
    f.hub.scanNow();
    const previous = f.hub.fileState("racing.md");
    assert(previous);
    let body = "new contents";
    Deno.writeTextFileSync(racing, body);
    Deno.writeTextFileSync(`${f.vault}/sibling.md`, "new sibling");
    let reads = 0;
    Deno.openSync = (target, options) => {
      const handle = open(target, options);
      if (target !== racing) return handle;
      const nativeRead = handle.readSync.bind(handle);
      let edited = false;
      handle.readSync = (buffer) => {
        const length = nativeRead(buffer);
        if (!edited && length !== null) {
          edited = true;
          reads++;
          body += "x";
          Deno.writeTextFileSync(racing, body);
        }
        return length;
      };
      return handle;
    };
    assertEquals(f.hub.scanNow().unknown, ["racing.md"]);
    assertEquals(reads, 3);
    assertEquals(f.hub.fileState("racing.md"), previous);
    assertEquals(
      f.batches.at(-1)?.map(({ kind, path }) => [kind, path]),
      [["created", "sibling.md"]],
    );
    Deno.openSync = open;
    assertEquals(f.hub.scanNow().unknown, []);
    assertEquals(f.hub.fileState("racing.md")?.hash, contentVersion(body));
  } finally {
    Deno.openSync = open;
    f.close();
  }
});

Deno.test("hub scanner: full and scoped scans agree on an unchanged symlink", () => {
  const f = fixture();
  try {
    Deno.mkdirSync(`${f.vault}/dir`);
    Deno.writeTextFileSync(`${f.vault}/dir/note.md`, "tracked");
    Deno.symlinkSync(`${f.vault}/dir`, `${f.vault}/alias`);
    assertEquals(f.hub.scanNow().symlinks, 1);
    const invalidations: boolean[][] = [];
    const dispose = f.hub.subscribeNamespace((files, structure) =>
      invalidations.push([files, structure])
    );
    try {
      assertEquals(f.hub.scanNow(["alias"]).symlinks, 1);
      assertEquals(f.hub.scanNow().symlinks, 1);
      assertEquals(invalidations, []);
      const full = f.hub.fs.walk().entries.filter(({ relative }) =>
        relative === "alias"
      );
      assertEquals(full.length, 1);
      assertEquals(f.hub.fs.walk(["alias"]).entries, full);
      assertEquals(f.hub.fs.walk(["alias/note.md"]).entries, []);
    } finally {
      dispose();
    }
  } finally {
    f.close();
  }
});

Deno.test("reserved roots: scanner never traverses or hashes nested metadata", () => {
  const f = fixture();
  const files = [
    "child/.globnotes/driver-secrets.sqlite",
    "other/.GLOBNOTES/hub.sqlite",
    "child/note.md",
    "child/.obsidian/app.json",
    "other/.globnotes-backup/readme.md",
  ];
  const directories: string[] = [];
  const restore = observeDirectoryReads({
    beforeRead: (name) => directories.push(String(name)),
  });
  try {
    for (const name of files) {
      Deno.mkdirSync(`${f.vault}/${name.slice(0, name.lastIndexOf("/"))}`, {
        recursive: true,
      });
      Deno.writeTextFileSync(`${f.vault}/${name}`, name);
    }
    const { hashed, files: count } = f.hub.scanNow();
    assertEquals({
      hashed,
      count,
      inventory: f.hub.store.files().map((file) => file.diskPath).sort(),
      metadataReads: directories.filter((name) =>
        name.endsWith("/.globnotes") || name.endsWith("/.GLOBNOTES")
      ),
    }, {
      hashed: 3,
      count: 3,
      inventory: files.slice(2).sort(),
      metadataReads: [],
    });
  } finally {
    restore();
    f.close();
  }
});

for (const outage of ["replaced", "missing", "mid-scan"] as const) {
  Deno.test(`reserved roots: scanner preserves inventory when vault root is ${outage}`, () => {
    const f = fixture(testEnvironment(), true);
    const displaced = `${f.root}/displaced`;
    let restoreRead = () => {};
    let displacedRoot = false;
    function displaceRoot() {
      Deno.renameSync(f.vault, displaced);
      displacedRoot = true;
      if (outage !== "missing") Deno.mkdirSync(f.vault);
    }
    try {
      Deno.writeTextFileSync(`${f.vault}/known.md`, "known");
      f.hub.scanNow();
      const inventory = f.hub.store.files();
      const sequence = f.hub.sequence();
      assertEquals(inventory.map((file) => file.diskPath), ["known.md"]);
      if (outage === "mid-scan") {
        Deno.removeSync(`${f.vault}/known.md`);
        Deno.mkdirSync(`${f.vault}/trigger`);
        restoreRead = observeDirectoryReads({
          onEntry() {
            if (!displacedRoot) displaceRoot();
          },
        });
      } else displaceRoot();
      const stats = f.hub.scanNow();
      assertEquals(displacedRoot, true);
      assertEquals({
        unknown: stats.unknown,
        sequence: f.hub.sequence(),
        inventory: f.hub.store.files(),
        publications: f.batches.flat().map((entry) => entry.kind),
      }, {
        unknown: [""],
        sequence,
        inventory,
        publications: ["created"],
      });
    } finally {
      restoreRead();
      f.close();
    }
  });
}

for (const ErrorType of [Deno.errors.NotFound, Deno.errors.PermissionDenied]) {
  Deno.test(`reserved roots: ${ErrorType.name} opening the root is an unknown scan`, () => {
    const f = fixture(testEnvironment(), true);
    let restoreRead = () => {};
    try {
      Deno.writeTextFileSync(`${f.vault}/known.md`, "known");
      f.hub.scanNow();
      const inventory = f.hub.store.files();
      let triedRoot = false;
      restoreRead = observeDirectoryReads({
        beforeRead(name) {
          if (name === f.vault) {
            triedRoot = true;
            throw new ErrorType("root enumeration fault");
          }
        },
      });
      assertEquals(f.hub.scanNow().unknown, [""]);
      assertEquals(triedRoot, true);
      assertEquals(f.hub.store.files(), inventory);
      assertEquals(f.batches.flat().map((entry) => entry.kind), ["created"]);
    } finally {
      restoreRead();
      f.close();
    }
  });
}
Deno.test("hub scanner: unreadable subtree is unknown, readable sibling still changes", () => {
  const f = fixture();
  let unlock = () => {};
  try {
    Deno.mkdirSync(`${f.vault}/locked`);
    Deno.writeTextFileSync(`${f.vault}/locked/keep.md`, "keep");
    Deno.writeTextFileSync(`${f.vault}/sibling.md`, "remove");
    f.hub.scanNow();
    unlock = lockDirectory(`${f.vault}/locked`);
    Deno.removeSync(`${f.vault}/sibling.md`);
    const stats = f.hub.scanNow();
    assertEquals(stats.unknown, ["locked"]);
    assert(f.hub.fileState("locked/keep.md"));
    assertEquals(f.hub.fileState("sibling.md"), null);
    unlock();
    Deno.removeSync(`${f.vault}/locked/keep.md`);
    f.hub.scanNow();
    assertEquals(f.hub.fileState("locked/keep.md"), null);
  } finally {
    unlock();
    f.close();
  }
});
Deno.test("hub scanner: NFC collisions reported without merging, case counts, symlinks skipped", () => {
  const f = fixture();
  try {
    const nfc = "café.md", nfd = "cafe\u0301.md";
    Deno.writeTextFileSync(`${f.vault}/${nfd}`, "first");
    f.hub.scanNow();
    Deno.writeTextFileSync(`${f.vault}/${nfc}`, "other");
    Deno.writeTextFileSync(`${f.vault}/Case.md`, "upper");
    Deno.writeTextFileSync(`${f.vault}/case.md`, "lower");
    Deno.symlinkSync(`${f.vault}/Case.md`, `${f.vault}/link.md`);
    Deno.symlinkSync(f.vault, `${f.vault}/loop`);
    const stats = f.hub.scanNow();
    assertEquals(stats.symlinks, 2);
    assertEquals(f.hub.fileState(nfc)?.diskPath, nfd);
    assertEquals(f.hub.collisions(), [{ key: nfc, paths: [nfd, nfc] }]);
    assertEquals(Deno.readTextFileSync(`${f.vault}/${nfd}`), "first");
    assertEquals(Deno.readTextFileSync(`${f.vault}/${nfc}`), "other");
    assertEquals(f.hub.fileState("link.md"), null);
    assert(f.hub.fileState("Case.md"));
    assert(f.hub.fileState("case.md"));
  } finally {
    f.close();
  }
});
Deno.test("hub scanner: ambiguous same-hash moves stay delete/create", () => {
  const f = fixture();
  try {
    for (const name of ["a", "b"]) {
      Deno.writeTextFileSync(`${f.vault}/${name}`, "same");
    }
    f.hub.scanNow();
    Deno.renameSync(`${f.vault}/a`, `${f.vault}/c`);
    Deno.renameSync(`${f.vault}/b`, `${f.vault}/d`);
    f.hub.scanNow();
    assertEquals(f.batches.at(-1)!.map((e) => e.kind).sort(), [
      "created",
      "created",
      "deleted",
      "deleted",
    ]);
  } finally {
    f.close();
  }
});

Deno.test("hub scanner: NFC directory aliases cannot replace the first file owner", () => {
  const f = fixture();
  try {
    const first = "café/note.md", second = "cafe\u0301/note.md";
    Deno.mkdirSync(`${f.vault}/café`);
    Deno.writeTextFileSync(`${f.vault}/${first}`, "first owner");
    f.hub.scanNow();
    Deno.mkdirSync(`${f.vault}/cafe\u0301`);
    Deno.writeTextFileSync(`${f.vault}/${second}`, "colliding other bytes");
    f.hub.scanNow();
    assertEquals(f.hub.fileState(first)?.diskPath, first);
    assertEquals(f.batches.length, 1);
    f.hub.scanNow(["cafe\u0301"]);
    assertEquals(f.hub.fileState(first)?.diskPath, first);
    assertEquals(f.batches.length, 1);
    assertEquals(f.hub.collisions()[0].key, first);
    assertEquals(
      new Set(f.hub.collisions()[0].paths),
      new Set([first, second]),
    );
  } finally {
    f.close();
  }
});

Deno.test("hub scanner: periodic fallback survives unavailable watcher and reads interval once", async () => {
  const watch = Deno.watchFs;
  // A live (mutable) environment: the later change proves the hub read the
  // interval once, at construction.
  const values = new Map([["GLOBNOTES__HUB_SCANINTERVAL", "0.05"]]);
  const f = fixture({
    values: Object.fromEntries(values),
    get: (key) => values.get(key),
  });
  try {
    Deno.watchFs = () => {
      throw new Error("watcher unavailable fixture");
    };
    f.hub.start();
    Deno.watchFs = watch;
    values.set("GLOBNOTES__HUB_SCANINTERVAL", "60");
    Deno.writeTextFileSync(`${f.vault}/periodic.md`, "periodic");
    const deadline = Date.now() + 1500;
    while (!f.hub.fileState("periodic.md") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert(f.hub.fileState("periodic.md"));
  } finally {
    Deno.watchFs = watch;
    f.close();
  }
});
Deno.test("hub namespace: scans and managed empty-directory effects invalidate without inventing file entries", () => {
  const f = fixture();
  f.hub.scanNow();
  const observed: { files: boolean; seq: number }[] = [];
  const dispose = f.hub.subscribeNamespace((files) =>
    observed.push({ files, seq: f.hub.sequence() })
  );
  try {
    f.hub.scanNow();
    assertEquals(observed, []);
    Deno.mkdirSync(`${f.vault}/empty`);
    f.hub.scanNow([""]);
    assertEquals(observed, [{ files: false, seq: 0 }]);
    f.hub.scanNow(["empty"]);
    assertEquals(observed.length, 1);
    Deno.removeSync(`${f.vault}/empty`);
    f.hub.scanNow(["empty"]);
    assertEquals(observed.length, 2);
    assertEquals(f.batches, []);
    const create = f.hub.expect([`${f.vault}/managed`]);
    Deno.mkdirSync(`${f.vault}/managed`);
    f.hub.record(
      create,
      [{ kind: "mkdir", path: `${f.vault}/managed` }],
      "api",
    );
    assertEquals(observed.length, 3);
    assertEquals(observed.at(-1), { files: false, seq: 0 });
    const remove = f.hub.expect([`${f.vault}/managed`]),
      before = observed.length;
    Deno.removeSync(`${f.vault}/managed`);
    f.hub.record(
      remove,
      [{ kind: "remove", path: `${f.vault}/managed` }],
      "api",
    );
    assertEquals(observed.length, before + 1);
    assertEquals(f.batches, []);
    Deno.writeTextFileSync(`${f.vault}/caf\u00e9.md`, "# note");
    f.hub.scanNow();
    assertEquals(observed.at(-1), { files: true, seq: 1 });
    assertEquals(f.batches.length, 1);
    const collisionBefore = observed.length;
    Deno.writeTextFileSync(`${f.vault}/cafe\u0301.md`, "# collision");
    f.hub.scanNow();
    assertEquals(observed.length, collisionBefore + 1);
    assertEquals(observed.at(-1), { files: false, seq: 1 });
    assertEquals(f.batches.length, 1);
    f.hub.scanNow();
    assertEquals(observed.length, collisionBefore + 1);
    Deno.removeSync(`${f.vault}/cafe\u0301.md`);
    f.hub.scanNow();
    assertEquals(observed.length, collisionBefore + 2);
    assertEquals(f.batches.length, 1);
    const count = observed.length;
    dispose();
    Deno.mkdirSync(`${f.vault}/after`);
    f.hub.scanNow();
    assertEquals(observed.length, count);
  } finally {
    dispose();
    f.close();
  }
});

Deno.test("hub scanner: expectations shield in-progress paths; subscribers run after commit and are isolated", () => {
  const f = fixture();
  try {
    Deno.writeTextFileSync(`${f.vault}/own.md`, "initial");
    f.hub.scanNow();
    const token = f.hub.expect([`${f.vault}/own.md`]);
    Deno.removeSync(`${f.vault}/own.md`);
    f.hub.scanNow();
    assert(f.hub.fileState("own.md"));
    f.hub.subscribe(() => {
      throw new Error("subscriber failure fixture");
    });
    let committed = false;
    const dispose = f.hub.subscribe((entries) => {
      committed = entries[0].peer === "globnotes" &&
        f.hub.fileState("own.md") === null;
    });
    f.hub.record(token, [{ kind: "remove", path: `${f.vault}/own.md` }], "api");
    assert(committed);
    dispose();
    const count = f.batches.length;
    f.hub.scanNow();
    assertEquals(f.batches.length, count);
  } finally {
    f.close();
  }
});
Deno.test("hub scanner: watcher notices nested writes without explicit scan", async () => {
  const f = fixture();
  try {
    f.hub.start();
    Deno.mkdirSync(`${f.vault}/nested`);
    Deno.writeTextFileSync(`${f.vault}/nested/live.md`, "watch");
    const deadline = Date.now() + 2500;
    while (!f.hub.fileState("nested/live.md") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert(f.hub.fileState("nested/live.md"));
  } finally {
    f.close();
  }
});

Deno.test("hub scanner: expect targets raw file spellings and directories, then reserves their descendants", () => {
  const f = fixture();
  try {
    const nfd = "cafe\u0301.md";
    Deno.writeTextFileSync(`${f.vault}/${nfd}`, "outside unicode");
    Deno.mkdirSync(`${f.vault}/directory`);
    Deno.writeTextFileSync(`${f.vault}/directory/child.md`, "outside child");
    Deno.writeTextFileSync(`${f.vault}/unrelated.md`, "not an affected path");
    const token = f.hub.expect([`${f.vault}/${nfd}`, `${f.vault}/directory`]);
    assertEquals(f.hub.fileState("café.md")?.diskPath, nfd);
    assertEquals(f.hub.fileState("directory/child.md")?.vector, { local: 1 });
    assertEquals(f.hub.fileState("unrelated.md"), null);
    const before = f.batches.length;
    Deno.writeTextFileSync(
      `${f.vault}/directory/child.md`,
      "outside while reserved",
    );
    f.hub.scanNow(["directory"]);
    assertEquals(f.batches.length, before);
    f.hub.record(token, [], "api");
    f.hub.scanNow(["directory"]);
    assertEquals(f.hub.fileState("directory/child.md")?.vector, { local: 2 });
  } finally {
    f.close();
  }
});

Deno.test("hub scanner: expect preserves unknown subtrees and excludes state and symlink ancestors", () => {
  const f = fixture();
  let unlock = () => {};
  try {
    Deno.mkdirSync(`${f.vault}/locked`);
    Deno.writeTextFileSync(`${f.vault}/locked/keep.md`, "known");
    f.hub.scanNow();
    Deno.removeSync(`${f.vault}/locked/keep.md`);
    unlock = lockDirectory(`${f.vault}/locked`);
    Deno.writeTextFileSync(`${f.vault}/.globnotes/private.md`, "host state");
    Deno.mkdirSync(`${f.root}/outside/nested`, { recursive: true });
    Deno.writeTextFileSync(
      `${f.root}/outside/nested/hidden.md`,
      "outside vault",
    );
    Deno.symlinkSync(`${f.root}/outside`, `${f.vault}/link`);
    const token = f.hub.expect([
      `${f.vault}/locked`,
      `${f.vault}/.globnotes`,
      `${f.vault}/link/nested`,
    ]);
    assert(f.hub.fileState("locked/keep.md"), "unreadable is not absent");
    assertEquals(f.hub.fileState(".globnotes/private.md"), null);
    assertEquals(f.hub.fileState("link/nested/hidden.md"), null);
    f.hub.record(token, [], "api");
    unlock();
    f.hub.scanNow(["locked"]);
    assertEquals(f.hub.fileState("locked/keep.md"), null);
  } finally {
    unlock();
    f.close();
  }
});

Deno.test("review round 2: crossing the reserved boundary only publishes visible rename halves", () => {
  const f = fixture();
  try {
    const state = `${f.vault}/.globnotes`;
    Deno.mkdirSync(`${f.vault}/folder`);
    Deno.writeTextFileSync(`${f.vault}/old.md`, "move into metadata");
    Deno.writeTextFileSync(`${f.vault}/folder/child.md`, "move whole folder");
    Deno.writeTextFileSync(`${state}/incoming.md`, "move out of metadata");
    f.hub.scanNow();
    const pairs = [
      [`${f.vault}/old.md`, `${state}/old.md`],
      [`${f.vault}/folder`, `${state}/folder`],
      [`${state}/incoming.md`, `${f.vault}/new.md`],
      [`${state}/old.md`, `${state}/internal.md`],
    ];
    const token = f.hub.expect(pairs.flat());
    for (const [source, target] of pairs) Deno.renameSync(source, target);
    f.hub.record(
      token,
      pairs.map(([oldPath, path]) => ({ kind: "rename", path, oldPath })),
      "api",
    );
    assertEquals(
      f.batches.at(-1)?.map(({ kind, path, oldPath }) => [kind, path, oldPath]),
      [
        ["deleted", "old.md", null],
        ["deleted", "folder/child.md", null],
        ["created", "new.md", null],
      ],
    );
    assertEquals(f.hub.store.files().map((file) => file.diskPath), ["new.md"]);
    assertEquals(
      Deno.readTextFileSync(`${state}/folder/child.md`),
      "move whole folder",
    );
  } finally {
    f.close();
  }
});
