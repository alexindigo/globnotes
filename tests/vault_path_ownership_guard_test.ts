// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import ts from "typescript";
import { directoryEntries } from "./helpers/directory_names.ts";

const tag = "ownershipStatus";
const roots = "/server/vaults/roots.ts";
const cases = ["denied", "owned", "unknown"];

function inspectSources(inputs: Map<string, string>): string[] {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noLib: true,
    noEmit: true,
    strict: true,
  };
  const host: ts.CompilerHost = {
    getSourceFile: (file, language) => {
      const text = inputs.get(file);
      return text === undefined
        ? undefined
        : ts.createSourceFile(file, text, language, true);
    },
    getDefaultLibFileName: () => "",
    writeFile() {},
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (file) => file,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (file) => inputs.has(file),
    readFile: (file) => inputs.get(file),
  };
  const program = ts.createProgram([...inputs.keys()], options, host);
  const types = program.getTypeChecker();
  const violations: string[] = [];
  assertEquals(
    program.getSourceFiles().map(({ fileName }) => fileName).sort(),
    [...inputs.keys()].sort(),
  );
  for (const source of program.getSourceFiles()) {
    assertEquals(program.getSyntacticDiagnostics(source), []);
    if (source.fileName === roots) continue;
    const report = (node: ts.Node, message: string) => {
      const line =
        source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      violations.push(`${source.fileName}:${line}: ${message}`);
    };
    const tagged = function tagged(type: ts.Type): boolean {
      return type.isUnionOrIntersection()
        ? type.types.some(tagged)
        : !!types.getPropertyOfType(type, tag);
    };
    const result = (node: ts.Expression) =>
      tagged(types.getTypeAtLocation(node));
    const named = (node: ts.Node | undefined, name: string) =>
      !!node && (ts.isIdentifier(node) || ts.isStringLiteral(node)) &&
      node.text === name;
    const tagRead = function tagRead(node: ts.Node): boolean {
      if (ts.isPropertyAccessExpression(node)) return node.name.text === tag;
      if (ts.isElementAccessExpression(node)) {
        return named(node.argumentExpression, tag);
      }
      return ts.isBindingElement(node) &&
        named(node.propertyName ?? node.name, tag);
    };
    const exhaustiveSwitch = function exhaustiveSwitch(node: ts.Node): boolean {
      if (
        !ts.isSwitchStatement(node.parent) || node.parent.expression !== node
      ) return false;
      const labels = node.parent.caseBlock.clauses.map((clause) =>
        ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)
          ? clause.expression.text
          : ""
      ).sort();
      return labels.length === cases.length &&
        labels.every((label, i) => label === cases[i]);
    };
    const someLocal = function someLocal(
      node: ts.Node,
      predicate: (node: ts.Node) => boolean,
    ): boolean {
      return predicate(node) ||
        !ts.isFunctionLike(node) &&
          !!ts.forEachChild(
            node,
            (child) => someLocal(child, predicate) || undefined,
          );
    };
    const ownershipCall = function ownershipCall(node: ts.Node): boolean {
      if (!ts.isCallExpression(node)) return false;
      if (result(node)) return true;
      const target = node.expression;
      let symbol = types.getSymbolAtLocation(target);
      if (symbol?.flags && symbol.flags & ts.SymbolFlags.Alias) {
        symbol = types.getAliasedSymbol(symbol);
      }
      if (
        symbol?.declarations?.some((decl) =>
          decl.getSourceFile().fileName === roots &&
          ["assert", "requireOwnedPath", "matchOwnership", "failInspection"]
            .includes(symbol!.name)
        )
      ) return true;
      return symbol?.name === "resolveGrantedPath" &&
        !!symbol.declarations?.some((decl) =>
          decl.getSourceFile().fileName === "/server/plugins/lifecycle.ts"
        );
    };
    const empty = function empty(node: ts.Expression | undefined): boolean {
      if (!node) return true;
      if (ts.isParenthesizedExpression(node)) return empty(node.expression);
      if (ts.isConditionalExpression(node)) {
        return empty(node.whenTrue) || empty(node.whenFalse);
      }
      return node.kind === ts.SyntaxKind.NullKeyword ||
        node.kind === ts.SyntaxKind.FalseKeyword || named(node, "undefined") ||
        ts.isStringLiteral(node) && !node.text ||
        ts.isArrayLiteralExpression(node) && !node.elements.length ||
        ts.isObjectLiteralExpression(node) && !node.properties.length;
    };
    const rethrowsUnknown = function rethrowsUnknown(
      clause: ts.CatchClause,
    ): boolean {
      const first = clause.block.statements[0];
      if (
        !first || !ts.isIfStatement(first) ||
        !ts.isBinaryExpression(first.expression)
      ) return false;
      const { left, operatorToken, right } = first.expression;
      const error = clause.variableDeclaration?.name;
      const body = ts.isBlock(first.thenStatement)
        ? first.thenStatement.statements[0]
        : first.thenStatement;
      return !!error && ts.isIdentifier(error) && named(left, error.text) &&
        operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
        named(right, "VaultInspectionError") &&
        !!body && ts.isThrowStatement(body) &&
        named(body.expression, error.text);
    };
    const visit = function visit(node: ts.Node) {
      if (tagRead(node) && !exhaustiveSwitch(node)) {
        report(node, "match all three ownership outcomes");
      }
      if (
        ts.isBinaryExpression(node) &&
        [
          ts.SyntaxKind.QuestionQuestionToken,
          ts.SyntaxKind.BarBarToken,
          ts.SyntaxKind.AmpersandAmpersandToken,
        ].includes(node.operatorToken.kind) &&
        result(node.left)
      ) report(node, "do not use ownership as a truthy or nullable value");
      if (
        ((ts.isIfStatement(node) && result(node.expression)) ||
          (ts.isConditionalExpression(node) && result(node.condition)))
      ) report(node, "do not use ownership as a truthy or nullable value");
      if (
        ts.isPrefixUnaryExpression(node) &&
        node.operator === ts.SyntaxKind.ExclamationToken && result(node.operand)
      ) {
        report(node, "do not use ownership as a truthy or nullable value");
      }
      if (
        ts.isTryStatement(node) && node.catchClause &&
        someLocal(node.tryBlock, ownershipCall) &&
        someLocal(
          node.catchClause.block,
          (n) => ts.isReturnStatement(n) && empty(n.expression),
        ) &&
        !rethrowsUnknown(node.catchClause)
      ) {
        report(
          node.catchClause,
          "propagate unknown inspection instead of returning an empty result",
        );
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations.sort();
}

Deno.test("vault ownership guard rejects collapsed statuses, coalescing, and swallowed inspection", () => {
  const api =
    `export type Result = { ownershipStatus: 'owned', path: string } | { ownershipStatus: 'denied' } | { ownershipStatus: 'unknown' };
    export declare function inspect(): Result;
    export declare function requireOwnedPath(result: Result): string;
    export declare class VaultInspectionError {}`;
  const setup =
    `import { inspect as check, requireOwnedPath as require, VaultInspectionError } from './vaults/roots.ts';`;
  const reject = [
    `check() ?? null`,
    `const checked = check(); checked || null`,
    `const checked = check(); !!checked`,
    `const checked = check(); if (checked) {}`,
    `check().ownershipStatus === 'owned'`,
    `const { ownershipStatus: status } = check(); status === 'denied'`,
    `switch (check()['ownershipStatus']) { case 'owned': break; default: break; }`,
    `function path() { try { return require(check()); } catch { return null; } }`,
    `function path() { try { return check(); } catch { return false; } }`,
    `function path() { try { return check(); } catch { return []; } }`,
    `function path() { try { return check(); } catch { return {}; } }`,
  ];
  const allow = [
    `function path() { return check(); }`,
    `switch (check().ownershipStatus) { case 'owned': break; case 'denied': break; case 'unknown': break; }`,
    `function path() { try { return require(check()); } catch (error) { if (error instanceof VaultInspectionError) throw error; return null; } }`,
    `function path() { try { return check(); } catch { return { ownershipStatus: 'unknown' }; } }`,
  ];
  const analyze = (snippet: string) =>
    inspectSources(
      new Map([[roots, api], ["/server/example.ts", `${setup}\n${snippet}`]]),
    );
  for (const snippet of reject) {
    assertEquals(analyze(snippet).length, 1, snippet);
  }
  for (const snippet of allow) assertEquals(analyze(snippet), [], snippet);
});

function sources(root: string, dir: string, result: Map<string, string>): void {
  for (const entry of directoryEntries(join(root, dir))) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory) sources(root, file, result);
    else if (entry.isFile && file.endsWith(".ts")) {
      result.set(file, Deno.readTextFileSync(join(root, file)));
    }
  }
}

Deno.test("vault ownership policy keeps all production consumers explicit", () => {
  const files = new Map<string, string>();
  const root = fromFileUrl(new URL("../", import.meta.url));
  for (const dir of ["/server", "/shared"]) sources(root, dir, files);
  assert(files.has(roots));
  assertEquals(inspectSources(files), []);
});
