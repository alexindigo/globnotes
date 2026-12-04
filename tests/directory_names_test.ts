// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  directoryEntries,
  directoryNames,
  directoryTreeFiles,
} from "./helpers/directory_names.ts";
import { fixtureScope } from "./helpers/fixture_scope.ts";

Deno.test("directoryEntries sorts complete entry records regardless of enumeration order", () => {
  const path = new URL("file:///directory-names-fixture/");
  const entries = [
    { name: "z.md", isFile: true, isDirectory: false, isSymlink: false },
    { name: ".scratch", isFile: false, isDirectory: true, isSymlink: false },
    { name: "A.md", isFile: false, isDirectory: false, isSymlink: true },
  ];
  for (const order of [entries, entries.toReversed(), []]) {
    assertEquals(
      directoryEntries(path, (input) => {
        assertEquals(input, path);
        return order;
      }),
      order.length ? [entries[1], entries[2], entries[0]] : [],
    );
  }
});

Deno.test("directoryNames includes both files and directories in name order", () =>
  fixtureScope(async (scope) => {
    const { value: root } = await scope.acquire(
      () => Deno.makeTempDir(),
      (path) => Deno.remove(path, { recursive: true }),
    );
    assertEquals(directoryNames(root), []);
    Deno.writeTextFileSync(`${root}/z.md`, "");
    Deno.mkdirSync(`${root}/.scratch`);
    assertEquals(directoryNames(root), [".scratch", "z.md"]);
  }));

Deno.test("directoryTreeFiles returns non-directory entries in path order without following symlinks", () =>
  fixtureScope(async (scope) => {
    const { value: root } = await scope.acquire(
      () => Deno.makeTempDir(),
      (path) => Deno.remove(path, { recursive: true }),
    );
    Deno.writeTextFileSync(`${root}/z.md`, "");
    Deno.mkdirSync(`${root}/nested`);
    Deno.writeTextFileSync(`${root}/nested/a.md`, "");
    Deno.symlinkSync(`${root}/nested`, `${root}/link`);
    assertEquals(
      directoryTreeFiles(root).map(({ path, isSymlink }) => [path, isSymlink]),
      [
        [`${root}/link`, true],
        [`${root}/nested/a.md`, false],
        [`${root}/z.md`, false],
      ],
    );
  }));
