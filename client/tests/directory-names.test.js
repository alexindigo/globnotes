// SPDX-License-Identifier: LGPL-3.0-only
import { expect, it, vi } from "vitest";
import { directoryEntries, directoryNames } from "./helpers/directory-names.mjs";

const { read } = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readdirSync: read, default: { ...actual.default, readdirSync: read } };
});

it("directoryNames sorts names without relying on enumeration order", () => {
  const path = new URL("file:///directory-names-fixture/");
  read.mockReturnValueOnce(["z.md", ".scratch", "A.md"]);
  read.mockReturnValueOnce(["A.md", ".scratch", "z.md"]);
  expect(directoryNames(path)).toEqual([".scratch", "A.md", "z.md"]);
  expect(directoryNames(path)).toEqual([".scratch", "A.md", "z.md"]);
});

function dirent(name, type) {
  return {
    name,
    isFile: () => type === "file",
    isDirectory: () => type === "directory",
    isSymbolicLink: () => type === "symlink",
  };
}

it("directoryEntries retains entry types in name order", () => {
  const path = new URL("file:///directory-entries-fixture/");
  const entries = [dirent("z.md", "file"), dirent(".scratch", "directory"), dirent("A.md", "symlink")];
  for (const order of [entries, entries.toReversed()]) {
    read.mockReturnValueOnce(order);
    expect(directoryEntries(path)).toEqual([
      { name: ".scratch", isFile: false, isDirectory: true, isSymlink: false },
      { name: "A.md", isFile: false, isDirectory: false, isSymlink: true },
      { name: "z.md", isFile: true, isDirectory: false, isSymlink: false },
    ]);
    expect(read).toHaveBeenLastCalledWith(path, { withFileTypes: true });
  }
});
