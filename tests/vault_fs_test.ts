// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import { versionOf } from "../server/hub/merge.ts";
import { ReservedRoots } from "../server/hub/reserved_roots.ts";
import { observeFile } from "../server/hub/scanner.ts";
import {
  isAbsenceError,
  VaultFs,
  VaultPathError,
  VaultRoot,
  VaultStorageIoError,
  VaultUnstableReadError,
} from "../server/hub/vault_fs.ts";
import { observeDirectoryReads } from "./helpers/directory_names.ts";

function fixture(run: (fs: VaultFs, vault: string, parent: string) => void) {
  const parent = Deno.realPathSync(
    Deno.makeTempDirSync({ prefix: "vault-fs-" }),
  );
  try {
    const vault = `${parent}/vault`;
    Deno.mkdirSync(vault);
    Deno.mkdirSync(`${vault}/state`);
    const reserved = ReservedRoots.fromStatePath(`${vault}/state`);
    run(new VaultFs(new VaultRoot(vault, reserved)), vault, parent);
  } finally {
    Deno.removeSync(parent, { recursive: true });
  }
}

Deno.test("VaultRoot binds a configured alias and rejects a replacement directory", () =>
  fixture((fs, vault, parent) => {
    const alias = `${vault}/alias`;
    Deno.symlinkSync(vault, alias);
    const root = new VaultRoot(alias, fs.root.reserved);
    const { dev, ino } = Deno.statSync(vault);
    assertEquals([root.configured, root.canonical], [alias, vault]);
    assertEquals(root.verifyHealthy(), { ok: true, identity: { dev, ino } });
    assertStrictEquals(root.withReservedState(`${vault}/state`), root);
    assertEquals(
      [
        root.relativePath(alias),
        root.relativePath(`${alias}/dir/a.md`),
        root.relativePath(`${vault}/a.md`),
        root.relativePath(`${parent}/other`),
      ],
      ["", "dir/a.md", "a.md", null],
    );
    Deno.renameSync(vault, `${parent}/displaced`);
    assertEquals(root.verifyHealthy().ok, false);
    assertThrows(() => fs.inspect("a.md"), VaultStorageIoError);
    Deno.mkdirSync(vault);
    const reason = "Vault root identity changed";
    assertEquals(root.verifyHealthy(), { ok: false, reason });
    const state = `${parent}/additional-state`;
    Deno.mkdirSync(state);
    const augmented = root.withReservedState(state);
    assertEquals([augmented.configured, augmented.canonical], [alias, vault]);
    assertEquals(augmented.verifyHealthy(), { ok: false, reason });
    assertEquals(augmented.reserved.containsCanonical(state), true);
    assertEquals(root.reserved.containsCanonical(state), false);
    assertEquals(fs.walk(), {
      entries: [],
      symlinks: 0,
      unknown: [{ path: "", error: reason }],
    });
    assertThrows(() => fs.openRead("a.md"), VaultStorageIoError, reason);
    assertThrows(
      () => new VaultRoot(`${parent}/missing`, fs.root.reserved),
      VaultStorageIoError,
      "Could not resolve vault root",
    );
  }));

Deno.test("VaultFs inspect separates tracked entries, malformed names, refusals and absence", () =>
  fixture((fs, vault) => {
    const name = ".obsidian/draft\\copy.md";
    Deno.mkdirSync(`${vault}/.obsidian`);
    Deno.writeTextFileSync(`${vault}/${name}`, "draft");
    Deno.symlinkSync(`${vault}/.obsidian`, `${vault}/link`);
    Deno.renameSync(`${vault}/state`, `${vault}/moved-state`);
    const { size, mtime, dev, ino } = Deno.statSync(`${vault}/${name}`);
    assertEquals(fs.inspect(name), {
      relative: name,
      absolute: `${vault}/${name}`,
      kind: "file",
      size,
      mtimeMs: mtime?.getTime() ?? 0,
      dev,
      ino,
    });
    assertEquals(fs.inspect(".obsidian")?.kind, "directory");
    assertEquals(fs.inspect("missing.md"), null);
    assertEquals(fs.inspect(`${name}/child`), null);
    for (const relative of ["", "/name", "a//b", "a/.", "a/..", "a\0b"]) {
      assertEquals(
        assertThrows(
          () => fs.inspect(relative),
          VaultPathError,
          "Malformed vault path",
        ).kind,
        "malformed",
      );
    }
    for (
      const [relative, message] of [
        ["a/.GLOBNOTES/private", "Reserved vault path"],
        [".globnotes-staging-123/child", "Reserved vault path"],
        ["state/missing", "Reserved vault path"],
        ["moved-state/missing", "Reserved vault path"],
        ["link/missing", "Vault route contains a symlink"],
      ]
    ) {
      assertEquals(
        assertThrows(() => fs.inspect(relative), VaultPathError, message).kind,
        "refused",
      );
    }
  }));

Deno.test("VaultFs classifies NotFound and ENOTDIR alone as absence", () =>
  fixture((fs, vault) => {
    const lstat = Deno.lstatSync;
    try {
      for (
        const [fault, absent] of [
          [new Deno.errors.NotFound(), true],
          [new Deno.errors.NotADirectory(), true],
          [
            Object.assign(new Error("not a directory"), { code: "ENOTDIR" }),
            true,
          ],
          [new Deno.errors.PermissionDenied(), false],
          [Object.assign(new Error("device error"), { code: "EIO" }), false],
        ] as const
      ) {
        assertEquals(isAbsenceError(fault), absent);
        Deno.lstatSync = (target) => {
          if (target === `${vault}/fault.md`) throw fault;
          return lstat(target);
        };
        if (absent) assertEquals(fs.inspect("fault.md"), null);
        else {
          const error = assertThrows(
            () => fs.inspect("fault.md"),
            VaultStorageIoError,
            "Could not inspect vault path",
          );
          assertStrictEquals(error.cause, fault);
        }
      }
    } finally {
      Deno.lstatSync = lstat;
    }
  }));

Deno.test("VaultFs openRead, readBytes and hashFile observe the same file and preserve bounded reads", () =>
  fixture((fs, vault) => {
    const name = "draft\\copy.md";
    const body = new TextEncoder().encode("a".repeat(64 * 1024) + "tail");
    Deno.writeFileSync(`${vault}/${name}`, body);
    const { handle, info, absolute } = fs.openRead(name);
    try {
      assertEquals([info.isFile, info.size, absolute], [
        true,
        body.length,
        `${vault}/${name}`,
      ]);
    } finally {
      handle.close();
    }
    const mtimeMs = info.mtime?.getTime() ?? 0;
    assertEquals(fs.readBytes(name, { maxBytes: body.length }), {
      bytes: body,
      size: body.length,
      mtimeMs,
    });
    assertThrows(
      () => fs.readBytes(name, { maxBytes: body.length - 1 }),
      RangeError,
      "Vault file exceeds maximum read size",
    );
    assertEquals(fs.hashFile(name), {
      key: name,
      diskPath: name,
      hash: versionOf(body),
      size: body.length,
      mtimeMs,
    });
    assertEquals(fs.hashFile("absent"), null);
    assertThrows(
      () => fs.openRead("absent"),
      Deno.errors.NotFound,
      "Vault file not found",
    );
    Deno.mkdirSync(`${vault}/dir`);
    assertEquals(
      assertThrows(
        () => fs.openRead("dir"),
        VaultPathError,
        "Vault path is not a file",
      ).kind,
      "refused",
    );
  }));

Deno.test("VaultFs hashing and observation distinguish an absent open from storage I/O", () =>
  fixture((fs, vault) => {
    const absolute = `${vault}/file.md`;
    Deno.writeTextFileSync(absolute, "present before open");
    const original = Deno.openSync;
    try {
      for (
        const fault of [
          new Deno.errors.NotFound(),
          new Deno.errors.NotADirectory(),
          Object.assign(new Error("device failure"), { code: "EIO" }),
        ]
      ) {
        Deno.openSync = (target, options) => {
          if (target === absolute) throw fault;
          return original(target, options);
        };
        for (
          const read of [
            () => fs.hashFile("file.md"),
            () => observeFile(fs, "file.md"),
          ]
        ) {
          if (
            fault instanceof Deno.errors.NotFound ||
            fault instanceof Deno.errors.NotADirectory
          ) {
            assertEquals(read(), null);
          } else {
            assertStrictEquals(
              assertThrows(
                read,
                VaultStorageIoError,
                "Could not open vault file",
              ).cause,
              fault,
            );
          }
        }
      }
    } finally {
      Deno.openSync = original;
    }
  }));

Deno.test("VaultFs hashes the regular file opened after a replacement", () =>
  fixture((fs, vault, parent) => {
    const absolute = `${vault}/file.md`;
    const replacement = new TextEncoder().encode("replacement bytes");
    Deno.writeTextFileSync(absolute, "initial");
    const open = Deno.openSync;
    let opens = 0;
    try {
      Deno.openSync = (target, options) => {
        if (target === absolute && ++opens === 1) {
          Deno.renameSync(absolute, `${parent}/displaced`);
          Deno.writeFileSync(absolute, replacement);
        }
        return open(target, options);
      };
      assertEquals(fs.hashFile("file.md")?.hash, versionOf(replacement));
      assertEquals(opens, 1);
    } finally {
      Deno.openSync = open;
    }
  }));

Deno.test("VaultFs refuses an opened handle with a reserved identity", () =>
  fixture((fs, vault, parent) => {
    const pathname = `${vault}/file.md`;
    const reservedFile = `${parent}/reserved`;
    Deno.writeTextFileSync(pathname, "visible before open");
    Deno.writeTextFileSync(reservedFile, "reserved");
    const { dev, ino } = Deno.statSync(reservedFile);
    const reserved = new ReservedRoots({
      stateRoots: [{
        configured: reservedFile,
        canonical: reservedFile,
        dev,
        ino,
      }],
    });
    const reader = new VaultFs(new VaultRoot(fs.root, reserved));
    const open = Deno.openSync;
    let stat: (() => Deno.FileInfo) | undefined;
    try {
      Deno.openSync = (target, options) => {
        if (target !== pathname) return open(target, options);
        const handle = open(reservedFile, options);
        stat = handle.statSync.bind(handle);
        return handle;
      };
      assertEquals(
        assertThrows(
          () => reader.openRead("file.md"),
          VaultPathError,
          "Reserved vault path",
        ).kind,
        "refused",
      );
      assertThrows(() => stat!(), Deno.errors.BadResource);
    } finally {
      Deno.openSync = open;
    }
  }));

Deno.test("VaultFs closes the handle when handle stat fails", () =>
  fixture((fs, vault) => {
    const absolute = `${vault}/file.md`;
    Deno.writeTextFileSync(absolute, "before");
    const nativeOpen = Deno.openSync;
    const fault = new Deno.errors.PermissionDenied("handle stat denied");
    let handle!: Deno.FsFile;
    let nativeStat!: () => Deno.FileInfo;
    try {
      Deno.openSync = (name, options) => {
        handle = nativeOpen(name, options);
        nativeStat = handle.statSync.bind(handle);
        handle.statSync = () => {
          throw fault;
        };
        return handle;
      };
      const error = assertThrows(
        () => fs.openRead("file.md"),
        VaultStorageIoError,
        "Could not open vault file",
      );
      assertStrictEquals(error.cause, fault);
      assertThrows(() => nativeStat(), Deno.errors.BadResource);
    } finally {
      Deno.openSync = nativeOpen;
    }
  }));

for (const mode of ["hash", "bytes"] as const) {
  Deno.test(`VaultFs ${mode} restarts an in-place edit and rejects sustained changes`, () =>
    fixture((fs, vault) => {
      const name = "file.md";
      const absolute = `${vault}/${name}`;
      const open = Deno.openSync;
      const read = () =>
        mode === "hash"
          ? fs.hashFile(name)?.hash
          : versionOf(fs.readBytes(name).bytes);
      for (const changes of [1, 3]) {
        let body = "initial";
        Deno.writeTextFileSync(absolute, body);
        const { ino } = Deno.statSync(absolute);
        const stats: (() => Deno.FileInfo)[] = [];
        try {
          Deno.openSync = (target, options) => {
            const handle = open(target, options);
            if (target !== absolute) return handle;
            stats.push(handle.statSync.bind(handle));
            const unstable = stats.length <= changes;
            const nativeRead = handle.readSync.bind(handle);
            let edited = false;
            handle.readSync = (buffer) => {
              const length = nativeRead(buffer);
              if (unstable && !edited && length !== null) {
                edited = true;
                body += "x";
                // Truncate and write through the same inode, changing its size.
                Deno.writeTextFileSync(absolute, body);
              }
              return length;
            };
            return handle;
          };
          if (changes === 1) {
            const observed = read();
            assertEquals(observed, versionOf(new TextEncoder().encode(body)));
            assertEquals(stats.length, 2);
          } else {
            assertThrows(read, VaultUnstableReadError);
            assertEquals(stats.length, 3);
          }
          assertEquals(Deno.statSync(absolute).ino, ino);
          for (const stat of stats) assertThrows(stat, Deno.errors.BadResource);
        } finally {
          Deno.openSync = open;
        }
      }
    }));
}

Deno.test("VaultFs walk keeps sorted tracked siblings and isolates an unreadable subtree", () =>
  fixture((fs, vault) => {
    Deno.writeTextFileSync(`${vault}/z.md`, "visible");
    Deno.writeTextFileSync(`${vault}/.globnotes-staging-1`, "staged");
    Deno.mkdirSync(`${vault}/.globnotes`);
    Deno.mkdirSync(`${vault}/dir`);
    Deno.writeTextFileSync(`${vault}/dir/child.md`, "child");
    Deno.symlinkSync(`${vault}/z.md`, `${vault}/alias`);
    assertEquals(fs.listDir().map(({ name, kind }) => [name, kind]), [
      ["alias", "symlink"],
      ["dir", "directory"],
      ["state", "directory"],
      ["z.md", "file"],
    ]);
    const fault = new Deno.errors.PermissionDenied("directory read denied");
    const restore = observeDirectoryReads({
      beforeRead(name) {
        if (name === `${vault}/dir`) throw fault;
      },
    });
    try {
      const error = assertThrows(
        () => fs.listDir("dir"),
        VaultStorageIoError,
        "Could not list vault directory",
      );
      assertStrictEquals(error.cause, fault);
      const walked = fs.walk();
      assertEquals(
        walked.entries.map(({ relative, kind }) => [relative, kind]),
        [
          ["", "directory"],
          ["alias", "symlink"],
          ["dir", "directory"],
          ["z.md", "file"],
        ],
      );
      assertEquals(walked.symlinks, 1);
      assertEquals(walked.unknown.map(({ path }) => path), ["dir"]);
      const errorAtPath = walked.unknown[0].error as VaultStorageIoError;
      assertStrictEquals(errorAtPath.cause, fault);
      assertEquals(fs.walk(["z.md"]).entries.map(({ relative }) => relative), [
        "z.md",
      ]);
    } finally {
      restore();
    }
  }));

Deno.test("VaultFs content namespace excludes machinery but keeps readable names and a symlinked root", () =>
  fixture((fs, vault, parent) => {
    const name = "Question?:*.md";
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x3f, 0xff]);
    Deno.writeFileSync(`${vault}/${name}`, bytes);
    for (const dir of [".hidden", ".obsidian", "_"]) {
      Deno.mkdirSync(`${vault}/${dir}`);
      Deno.writeTextFileSync(`${vault}/${dir}/note.md`, "excluded");
    }
    Deno.symlinkSync(name, `${vault}/alias.md`);
    Deno.symlinkSync(".obsidian", `${vault}/alias`);
    Deno.symlinkSync(vault, `${parent}/root-alias`);
    const aliased = new VaultFs(
      new VaultRoot(`${parent}/root-alias`, fs.root.reserved),
    );
    assertEquals(
      aliased.walk([""], "content").entries.map(({ relative }) => relative),
      ["", name],
    );
    assertEquals(
      aliased.listDir("", "content").map(({ relative }) => relative),
      [name],
    );
    const inspected = aliased.inspect(name, "content")!;
    assertEquals(aliased.readText(name), {
      text: "\uFEFF?\uFFFD",
      size: bytes.length,
      mtimeMs: inspected.mtimeMs,
    });
    assertEquals(
      aliased.resolveWriteTarget("fresh/new.md"),
      `${vault}/fresh/new.md`,
    );
    for (
      const excluded of [
        ".hidden/note.md",
        ".obsidian/note.md",
        "_/note.md",
        "alias.md",
        "alias/note.md",
        "state/private.md",
      ]
    ) {
      assertEquals(
        assertThrows(() => aliased.inspect(excluded, "content"), VaultPathError)
          .kind,
        "refused",
      );
    }
    assertEquals(
      assertThrows(
        () => aliased.inspect("bad\\name.md", "content"),
        VaultPathError,
      ).kind,
      "malformed",
    );
    assertThrows(
      () => aliased.resolveWriteTarget("alias/never-created.md"),
      VaultPathError,
      "symlink",
    );
    assertEquals(aliased.inspect(".obsidian/note.md")?.kind, "file");
  }));
