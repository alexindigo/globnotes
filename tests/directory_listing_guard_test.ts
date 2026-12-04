// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import ts from "typescript";
import { directoryEntries } from "./helpers/directory_names.ts";

const owners = new Set([
  "tests/helpers/directory_names.ts",
  "client/tests/helpers/directory-names.mjs",
]);
const listingNames = new Set([
  "readDir",
  "readDirSync",
  "readdir",
  "readdirSync",
  "opendir",
  "opendirSync",
  "walkSync",
]);

function listingMember(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) {
    const name = node.argumentExpression;
    if (ts.isStringLiteralLike(name)) return name.text;
  }
  if (
    ts.isBindingElement(node) || ts.isImportSpecifier(node) ||
    ts.isExportSpecifier(node)
  ) {
    const name = node.propertyName ?? node.name;
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  }
}

function rawDirectoryUses(file: string, text: string): string[] {
  if (owners.has(file)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  function visit(node: ts.Node) {
    const name = listingMember(node);
    if (name && listingNames.has(name)) {
      const { line } = source.getLineAndCharacterOfPosition(
        node.getStart(source),
      );
      violations.push(
        `${file}:${
          line + 1
        }: use directoryNames() or directoryEntries() instead of ${name}`,
      );
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return violations;
}

Deno.test("directory listing guard rejects raw APIs regardless of how the result is used", () => {
  for (
    const [text, name] of [
      [
        'const names = []; for (const entry of Deno.readDirSync(path)) names.push(entry.name); assertEquals(names, ["a", "b"]);',
        "readDirSync",
      ],
      [
        "for (const entry of Deno.readDirSync(path)) { first = entry; break; }",
        "readDirSync",
      ],
      [
        "const first = [...Deno.readDirSync(path)].find(include);",
        "readDirSync",
      ],
      ["const first = [...Deno.readDirSync(path)][0];", "readDirSync"],
      [
        "for await (const entry of Deno.readDir(path)) names.add(entry.name);",
        "readDir",
      ],
      [
        'import { readdirSync as list } from "node:fs"; list(path);',
        "readdirSync",
      ],
      [
        'import { readdir } from "node:fs/promises"; await readdir(path);',
        "readdir",
      ],
      ["await fs.promises.readdir(path);", "readdir"],
      ['import { walkSync } from "@std/fs"; [...walkSync(path)];', "walkSync"],
      ['await fs.promises["opendir"](path);', "opendir"],
      [
        'const { opendirSync: list } = require("fs"); list(path);',
        "opendirSync",
      ],
      [
        'const list = globalThis.Deno["readDirSync"]; list(path);',
        "readDirSync",
      ],
    ]
  ) {
    assertEquals(rawDirectoryUses("tests/example.ts", text), [
      `tests/example.ts:1: use directoryNames() or directoryEntries() instead of ${name}`,
    ], text);
  }
});

Deno.test("directory listing guard allows sorted helpers and only their modules own native reads", () => {
  assertEquals(
    rawDirectoryUses(
      "tests/example.ts",
      `
    assertEquals(directoryNames(path), ["a", "b"]);
    for (const entry of directoryEntries(path)) names.add(entry.name);
  `,
    ),
    [],
  );
  assertEquals(
    rawDirectoryUses(
      "tests/helpers/directory_names.ts",
      "Deno.readDirSync(path);",
    ),
    [],
  );
  assertEquals(
    rawDirectoryUses(
      "client/tests/helpers/directory-names.mjs",
      'import { readdirSync } from "node:fs"; readdirSync(path);',
    ),
    [],
  );
});

function* testSources(root: string, directory: string): Generator<string> {
  for (const entry of directoryEntries(join(root, directory))) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory) yield* testSources(root, file);
    else if (entry.isFile && /\.(?:[cm]?[jt]sx?|vue)$/.test(file)) yield file;
  }
}

Deno.test("directory listing guard covers server and client tests, helpers and fixtures", async () => {
  const root = fromFileUrl(new URL("../", import.meta.url));
  const violations: string[] = [];
  for (const directory of ["tests", "client/tests"]) {
    const files = [...testSources(root, directory)];
    assert(files.length > 0, `No sources scanned in ${directory}`);
    for (const file of files) {
      const text = await Deno.readTextFile(join(root, file));
      // Preserve line numbers while scanning the script blocks of Vue fixtures.
      const source = file.endsWith(".vue")
        ? [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
          .map((match) =>
            "\n".repeat(text.slice(0, match.index).split("\n").length - 1) +
            match[1]
          )
        : [text];
      for (const script of source) {
        violations.push(...rawDirectoryUses(file, script));
      }
    }
  }
  assertEquals(violations.sort(), []);
});
