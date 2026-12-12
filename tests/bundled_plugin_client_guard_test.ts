// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { dirname, fromFileUrl, join, relative, resolve } from "@std/path";
import ts from "typescript";
import { directoryEntries } from "./helpers/directory_names.ts";

// Browser contribution entry points and their local dependencies have no I/O
// port other than the supplied readers. Server/plugin Workers are not visited.
function inspect(file: string, text: string) {
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  const violations: string[] = [];
  const transport = new Set([
    "fetch",
    "XMLHttpRequest",
    "EventSource",
    "axios",
  ]);
  function visit(node: ts.Node) {
    const literal = ts.isStringLiteralLike(node) ||
      ts.isTemplateLiteralToken(node);
    if (
      (ts.isIdentifier(node) || literal) && transport.has(node.text) ||
      literal && node.text.includes("/_/api/")
    ) {
      const { line } = ast.getLineAndCharacterOfPosition(node.getStart(ast));
      violations.push(`${file}:${line + 1}: ${node.text}`);
    }
    const target = ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
      ? node.moduleSpecifier
      : ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword
      ? node.arguments[0]
      : undefined;
    if (
      target && ts.isStringLiteralLike(target) && /^\.{1,2}\//.test(target.text)
    ) imports.push(target.text);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return { imports, violations };
}

Deno.test("bundled plugin client guard detects direct calls, aliases and API URL literals", () => {
  assertEquals(
    inspect(
      "fixture.js",
      [
        'const request = globalThis["fetch"];',
        "request(`${prefix}/_/api/tags`);",
        "new XMLHttpRequest();",
        'import "./child.js";',
        "ctx.readTags();",
      ].join("\n"),
    ),
    {
      imports: ["./child.js"],
      violations: [
        "fixture.js:1: fetch",
        "fixture.js:2: /_/api/tags",
        "fixture.js:3: XMLHttpRequest",
      ],
    },
  );
});

Deno.test("bundled browser plugin entries and local modules use injected readers", () => {
  const root = fromFileUrl(new URL("../plugins/", import.meta.url));
  const todo: string[] = [], seen = new Set(), violations: string[] = [];
  for (const directory of directoryEntries(root)) {
    if (!directory.isDirectory) continue;
    const path = join(root, directory.name);
    for (const entry of directoryEntries(path)) {
      if (entry.isFile && /^(?:client|app)\.[cm]?[jt]s$/.test(entry.name)) {
        todo.push(join(path, entry.name));
      }
    }
  }
  for (const file of todo) {
    if (seen.has(file)) continue;
    seen.add(file);
    const result = inspect(relative(root, file), Deno.readTextFileSync(file));
    violations.push(...result.violations);
    for (const child of result.imports) {
      todo.push(resolve(dirname(file), child));
    }
  }
  assertEquals(violations, []);
});
