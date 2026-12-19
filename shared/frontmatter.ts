// SPDX-License-Identifier: LGPL-3.0-only

/** The textual read projection and the editable YAML subset use the same value shapes. */
export type FrontmatterValue =
  | { kind: "scalar"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "raw"; text: string };

export interface FrontmatterEntry {
  key: string;
  value: FrontmatterValue;
}

const triviaPattern = /^[ \t]*(?:#.*)?$/;
const blankLinePattern = /^[ \t]*$/;
const documentEndPattern = /^\.\.\.(?:[ \t]+(?:#.*)?)?$/;
const documentStartPattern = /^---(?:[ \t]+(?:#.*)?)?$/;
const tagToken = String.raw`!(?:<[^>]+>|[^ \t[\]{},]*)`;
const anchorToken = String.raw`&[^ \t[\]{},]+`;
const nodeProperty = `(?:${tagToken}|${anchorToken})`;
const nodePropertyAtTokenStart = new RegExp(`${nodeProperty}[ \\t]+`, "y");
const rootPropertyLinePattern = new RegExp(
  `^(?:---[ \\t]+)?(?:${nodeProperty}[ \\t]+)*${nodeProperty}(?:[ \\t]+(?:#.*)?)?$`,
);
const flowNodeStart = `(?:${nodeProperty}[ \\t]+)*[\\[{]`;
const flowRootStartPattern = new RegExp(
  `^(?:---[ \\t]+)?${flowNodeStart}`,
);

/** Standalone node properties are a prelude to the root, like directives. */
function rootLine(lines: string[]): string | undefined {
  for (let i = 0; i < lines.length; i++) {
    const line = i === 0 ? lines[i].replace(/^\uFEFF/, "") : lines[i];
    if (
      !triviaPattern.test(line) && !line.startsWith("%") &&
      !documentStartPattern.test(line) && !rootPropertyLinePattern.test(line)
    ) return line;
  }
}

/** Distinguish a standalone flow node from a flow collection used as a key. */
function hasStandaloneFlowRoot(line: string): boolean {
  const opener = line.match(flowRootStartPattern)?.[0];
  if (!opener) return false;

  const end = flowCollectionEnd(line, opener.length);
  // An implicit block key must fit on one line. The flow root can continue.
  return end < 0 || triviaPattern.test(line.slice(end + 1));
}

/** Locate the outer closing delimiter, skipping quoted flow tokens. */
function flowCollectionEnd(line: string, start: number): number {
  let depth = 1;
  let atTokenStart = true;
  let atEntryStart = true;
  let afterDelimitedNode = false;
  for (let i = start; i < line.length; i++) {
    const ch = line[i];
    if (ch === " " || ch === "\t") continue;
    if (ch === "#" && /[ \t]/.test(line[i - 1])) break;
    // An explicit key indicator can prefix a node at a flow entry boundary.
    if (atEntryStart && ch === "?" && /[ \t]/.test(line[i + 1] ?? "")) {
      atEntryStart = false;
      continue;
    }
    atEntryStart = /[,[{]/.test(ch);
    if (atTokenStart && (ch === "!" || ch === "&")) {
      nodePropertyAtTokenStart.lastIndex = i;
      if (nodePropertyAtTokenStart.test(line)) {
        i = nodePropertyAtTokenStart.lastIndex - 1;
        continue;
      }
    }
    if (atTokenStart && (ch === '"' || ch === "'")) {
      const end = closingQuote(line, i);
      if (end < 0) break;
      i = end;
      atTokenStart = false;
      afterDelimitedNode = true;
      continue;
    } else if (ch === "[" || ch === "{") {
      depth++;
    } else if (ch === "]" || ch === "}") {
      if (--depth === 0) return i;
    }
    // A plain key needs separation; quoted and flow keys allow an adjacent value.
    atTokenStart = atEntryStart ||
      (ch === ":" &&
        (afterDelimitedNode || /[ \t\r\n,[\]{}]/.test(line[i + 1] ?? "\n")));
    afterDelimitedNode = ch === "]" || ch === "}";
  }
  return -1;
}

/** Strip quotes using the original textual metadata projection. */
function unquoteReadToken(token: string): string {
  const t = token.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  return t;
}

/** Split the legacy flow projection on top-level commas, retaining nested items as text. */
function readFlowItems(body: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let quoteChar: string | null = null;
  let current = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quoteChar) {
      if (ch === "\\" && quoteChar === '"') {
        current += ch + (body[i + 1] ?? "");
        i++;
        continue;
      }
      if (ch === quoteChar) quoteChar = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      current += ch;
      continue;
    }
    if (ch === "[" || ch === "{") depth++;
    if (ch === "]" || ch === "}") depth--;
    if (ch === "," && depth === 0) {
      items.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim() !== "" || items.length > 0) items.push(current);
  return items.map(unquoteReadToken);
}

function readEntryStart(line: string): { key: string; inline: string } | null {
  if (/^-(\s|$)/.test(line)) return null;
  const match = line.match(/^([^:#\s][^:]*?):(?:[ \t]+(.*))?$/);
  return match ? { key: match[1], inline: match[2] ?? "" } : null;
}

function readValue(inline: string, body: string[]): FrontmatterValue {
  if (
    triviaPattern.test(inline) && body.length > 0 &&
    body.every((line) => line.trim() === "" || /^\s*-(?:[ \t].*)?$/.test(line))
  ) {
    const items = body.filter((line) => line.trim() !== "")
      .map((line) => unquoteReadToken(line.replace(/^\s*-[ \t]*/, "")));
    if (inline === "" || items.length > 0) return { kind: "list", items };
  }
  if (body.length === 0) {
    const flow = inline.match(/^\[(.*)\]$/s);
    return flow
      ? { kind: "list", items: readFlowItems(flow[1]) }
      : { kind: "scalar", text: unquoteReadToken(inline) };
  }
  return { kind: "raw", text: `${inline}\n${body.join("\n")}` };
}

/** Preserve the legacy text used by metadata filters and the Properties renderer. */
export function parseFrontmatter(yaml: string): FrontmatterEntry[] {
  const lines = yaml.replace(/\r\n?/g, "\n").split("\n");
  // A flow root has no individually projected block properties.
  if (hasStandaloneFlowRoot(rootLine(lines) ?? "")) return [];

  const pending: { key: string; inline: string; body: string[] }[] = [];
  for (const line of lines) {
    const start = readEntryStart(line);
    if (start) {
      pending.push({ ...start, body: [] });
    } else {
      pending.at(-1)?.body.push(line);
    }
  }
  return pending.map(({ key, inline, body }) => {
    while (body.at(-1) === "") body.pop();
    return { key, value: readValue(inline, body) };
  });
}

type ValueSnapshot =
  | Readonly<{ kind: "scalar" | "raw"; text: string }>
  | Readonly<{
    kind: "list";
    items: readonly string[];
    tokens: readonly string[];
  }>;

type BlockScalarBoundary = Readonly<
  { contentIndent: number; keepChomp: boolean }
>;

export type FrontmatterSegment = Readonly<
  | { kind: "trivia" | "document-end"; source: string }
  | { kind: "opaque"; source: string; blockScalar?: BlockScalarBoundary }
  | {
    kind: "entry";
    // Object identity is local to this document, never metadata on UI entries.
    entry: FrontmatterEntry;
    key: string;
    value: ValueSnapshot;
    source: string;
    rawKey: string;
    afterKey: string;
    comment: string;
    ending: string;
    blockScalar?: BlockScalarBoundary;
  }
>;

export interface FrontmatterDocument {
  entries: FrontmatterEntry[];
  readonly segments: readonly FrontmatterSegment[];
  readonly lineEnding: string;
  readonly canAddProperty: boolean;
}

interface SourceLine {
  text: string;
  ending: string;
  source: string;
}

/** Keep the terminator with its line, including an absent final terminator. */
function sourceLines(source: string): SourceLine[] {
  return (source.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) ?? [])
    .filter((line) => line !== "")
    .map((line) => {
      const ending = line.match(/(?:\r\n|\r|\n)$/)?.[0] ?? "";
      return {
        source: line,
        ending,
        text: line.slice(0, line.length - ending.length),
      };
    });
}

function separationEnd(text: string): number {
  let end = text.length;
  while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  return end;
}

function trimSeparation(text: string): string {
  const start = text.search(/[^ \t]/);
  return start < 0 ? "" : text.slice(start, separationEnd(text));
}

/** A quoted token is editable only when this subset can decode it exactly. */
function scalarText(token: string): string | null {
  if (token.startsWith('"')) {
    if (
      !/^"(?:[^"\\\x00-\x1f\x7f-\x9f\u2028\u2029]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"$/
        .test(token)
    ) return null;
    return JSON.parse(token);
  }
  if (token.startsWith("'")) {
    return /^'(?:[^'\x00-\x1f\x7f-\x9f\u2028\u2029]|'')*'$/.test(token)
      ? token.slice(1, -1).replace(/''/g, "'")
      : null;
  }
  if (
    /^[\[\]{}&*!|>%,@`#?:-](?:[ \t]|$)/.test(token) ||
    /^[\[\]{}&*!|>%@`]/.test(token)
  ) return null;
  if (/:(?:[ \t]|$)|[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(token)) return null;
  return token;
}

function hasLineBreak(text: string): boolean {
  return /[\r\n]/.test(text);
}

function closingQuote(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && quote === '"') i++;
    else if (ch === quote) {
      if (quote === "'" && text[i + 1] === "'") i++;
      else return i;
    }
  }
  return -1;
}

/** Only a quote at the start of a scalar or flow item protects a hash. */
function splitComment(text: string): { token: string; comment: string } {
  const start = text.search(/[^ \t]/);
  if (start < 0) return { token: "", comment: "" };
  let inFlow = text[start] === "[";
  let atTokenStart = true;
  for (let i = inFlow ? start + 1 : start; i < text.length; i++) {
    const ch = text[i];
    if (ch === " " || ch === "\t") continue;
    if (ch === "#" && (i === 0 || /[ \t]/.test(text[i - 1]))) {
      const before = text.slice(0, i);
      const end = separationEnd(before);
      return {
        token: before.slice(start, end),
        comment: text.slice(end),
      };
    }
    if (atTokenStart && (ch === '"' || ch === "'")) {
      const end = closingQuote(text, i);
      if (end < 0) break;
      i = end;
    }
    if (ch === "]") inFlow = false;
    atTokenStart = inFlow && ch === ",";
  }
  return { token: trimSeparation(text), comment: "" };
}

/** Split only a flat flow sequence; nested collections are not string lists. */
function flowItems(body: string): string[] | null {
  const items: string[] = [];
  let start = 0;
  let hasNonSep = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === " " || ch === "\t") continue;
    if (ch === '"' || ch === "'") {
      if (!hasNonSep) {
        const end = closingQuote(body, i);
        if (end < 0) return null;
        i = end;
      }
    } else if (/[\[\]{}]/.test(ch)) return null;
    else if (ch === ",") {
      items.push(trimSeparation(body.slice(start, i)));
      start = i + 1;
      hasNonSep = false;
      continue;
    }
    hasNonSep = true;
  }
  const last = trimSeparation(body.slice(start));
  if (last) items.push(last);
  return items;
}

/** Chip edits rewrite flow items as block items, whose read projection is per token. */
function preservesFlowReadProjection(body: string, tokens: string[]): boolean {
  const projected = readFlowItems(body);
  return projected.length === tokens.length &&
    tokens.every((token, index) =>
      unquoteReadToken(token) === projected[index]
    );
}

function isTypedPlain(token: string): boolean {
  return /^(?:null|true|false|~|[-+]?(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:e[-+]?\d+)?|0[xo][\da-f_]+|[-+]?\.inf|\.nan)$/i
    .test(token);
}

function stringItems(tokens: string[]): string[] | null {
  const items: string[] = [];
  const tokensByText = new Map<string, string>();
  for (const token of tokens) {
    const text = scalarText(token);
    if (text === null || token === "" || isTypedPlain(token)) return null;
    // The editor identifies chips by decoded text, so equal items must have
    // interchangeable source spellings when either occurrence is removed.
    const previous = tokensByText.get(text);
    if (previous !== undefined && previous !== token) return null;
    tokensByText.set(text, token);
    items.push(text);
  }
  return items;
}

const blockEntryPattern =
  /^(?!(?:---|[-?:])(?:[ \t]|$))("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^ ,#\[\]{}&*!|>'"%@`\x00-\x1f\x7f-\x9f\u2028\u2029](?:[^:#\x00-\x1f\x7f-\x9f\u2028\u2029]|:(?![ \t]|$)|(?<![ \t])#)*?)[ \t]*:(?=[ \t]|$)(.*)$/;
const mappingValuePattern = /^[ \t]*:(?=[ \t]|$)(.*)$/;
const aliasKeyPattern = /^\*[^ \t[\]{},]+(?=[ \t])/;

type MappingEntryStart = {
  key: string | null;
  rawKey: string;
  inline: string;
  valueIndent?: number;
};

function entryStart(line: string): MappingEntryStart | null {
  const match = line.match(blockEntryPattern);
  if (!match) return null;
  const [, rawKey, inline] = match;
  const key = /^["']/.test(rawKey) ? scalarText(rawKey) : rawKey;
  return { key, rawKey, inline };
}

/** Locate an implicit key's value even when its key is source-only. */
function implicitMappingEntryStart(line: string): MappingEntryStart | null {
  const editable = entryStart(line);
  if (editable) return editable;

  let start = 0;
  nodePropertyAtTokenStart.lastIndex = start;
  while (nodePropertyAtTokenStart.test(line)) {
    start = nodePropertyAtTokenStart.lastIndex;
  }
  const key = line.slice(start);
  const plain = start > 0 ? entryStart(key) : null;
  if (plain) return { ...plain, key: null };

  let end = key.match(aliasKeyPattern)?.[0].length ?? 0;
  if (key.startsWith("[") || key.startsWith("{")) {
    const closing = flowCollectionEnd(key, 1);
    if (closing < 0) return null;
    end = closing + 1;
  }
  const value = end || key.startsWith(":")
    ? key.slice(end).match(mappingValuePattern)
    : null;
  return value ? { key: null, rawKey: "", inline: value[1] } : null;
}

/** Both editable and opaque entries pass their value through the same scanner. */
function mappingEntryStart(line: string): MappingEntryStart | null {
  const explicit = line.match(/^(?:\?[ \t]+)+/)?.[0];
  if (!explicit) {
    return line === "?"
      ? { key: null, rawKey: "", inline: "" }
      : implicitMappingEntryStart(line);
  }
  const node = line.slice(explicit.length);
  const compactMapping = implicitMappingEntryStart(node);
  return {
    key: null,
    rawKey: "",
    inline: compactMapping?.inline ?? node,
    valueIndent: compactMapping ? explicit.length : explicit.lastIndexOf("?"),
  };
}

function blockScalarHeader(
  token: string,
): { indent: number; keepChomp: boolean } | null {
  const header = token.match(blockScalarHeaderPattern);
  if (!header) return null;
  const indicators = header[1] ?? "";
  return {
    indent: Number(indicators.match(/[1-9]/)?.[0] ?? 0),
    keepChomp: indicators.includes("+"),
  };
}

const blockScalarHeaderPattern = new RegExp(
  `^(?:${nodeProperty}[ \\t]+)*[|>]([1-9][+-]?|[+-][1-9]?)?$`,
);
const nodePropertiesPattern = new RegExp(
  `^(?:${nodeProperty}(?:[ \\t]+${nodeProperty})*)?$`,
);

function leadingSpaces(text: string): number {
  return text.match(/^ */)![0].length;
}

/** Hashes within the content indent are text. Only keep-chomp owns trailing blanks. */
function scanBlockScalar(
  lines: SourceLine[],
  start: number,
  limit: number,
  indent: number,
  keepChomp: boolean,
  parentIndent: number,
): { end: number; boundary: BlockScalarBoundary } {
  if (indent) indent += parentIndent;
  let end = start;
  let next = start;
  for (; next < limit; next++) {
    const text = lines[next].text;
    const leading = leadingSpaces(text);
    if (leading === text.length && (!indent || leading <= indent)) continue;
    if (leading <= parentIndent) break;
    indent ||= leading;
    if (leading < indent) break;
    end = next + 1;
  }
  return {
    end: keepChomp ? next : end,
    boundary: Object.freeze({
      contentIndent: indent || parentIndent + 1,
      keepChomp,
    }),
  };
}

/** A rewritten raw value may open a new block scalar at its trailing boundary. */
function editedScalarBoundary(
  value: FrontmatterValue,
): BlockScalarBoundary | undefined {
  if (value.kind !== "raw") return;
  const lines = sourceLines(value.text);
  const span = scanEntryValue(
    splitComment(lines[0]?.text ?? "").token,
    lines,
    1,
    lines.length,
  );
  if (lines.slice(span.end).every(({ text }) => blankLinePattern.test(text))) {
    return span.boundary;
  }
}

/** Find the end of an entry and the scalar, if any, still open at that edge. */
function scanEntryValue(
  token: string,
  lines: SourceLine[],
  start: number,
  limit: number,
  parentIndent = 0,
): { end: number; boundary?: BlockScalarBoundary } {
  const header = blockScalarHeader(token);
  if (header) {
    return scanBlockScalar(
      lines,
      start,
      limit,
      header.indent,
      header.keepChomp,
      parentIndent,
    );
  }

  let end = start;
  let boundary: BlockScalarBoundary | undefined;
  // A nonempty inline value can continue on indented lines, where mapping-like
  // text is not a new block entry (for example, inside a quoted value).
  let inlineIndent = nodePropertiesPattern.test(token) ? undefined : 0;
  for (let next = start; next < limit; next++) {
    const text = lines[next].text;
    if (triviaPattern.test(text)) continue;
    if (!/^[ \t]+[^ \t]|^-(?:[ \t]|$)/.test(text)) break;
    end = next + 1;
    boundary = undefined;
    const indent = leadingSpaces(text);
    if (inlineIndent !== undefined && indent > inlineIndent) continue;
    const node = nestedBlockNode(text, indent);
    inlineIndent = nodePropertiesPattern.test(node.token)
      ? undefined
      : node.indent;
    const nestedHeader = blockScalarHeader(node.token);
    if (!nestedHeader) continue;
    const scalar = scanBlockScalar(
      lines,
      end,
      limit,
      nestedHeader.indent,
      nestedHeader.keepChomp,
      node.indent,
    );
    end = scalar.end;
    boundary = scalar.boundary;
    inlineIndent = undefined;
    next = end - 1;
  }
  return { end, boundary };
}

function nestedBlockNode(
  text: string,
  indent: number,
): { token: string; indent: number } {
  const content = text.slice(indent);
  const sequence = content.match(/^(?:-[ \t]+)+/)?.[0] ?? "";
  const item = content.slice(sequence.length);
  const mapping = mappingEntryStart(item);
  if (mapping) {
    return {
      token: splitComment(mapping.inline).token,
      indent: indent + sequence.length + (mapping.valueIndent ?? 0),
    };
  }
  return {
    token: splitComment(item).token,
    indent: indent + Math.max(0, sequence.lastIndexOf("-")),
  };
}

type InterpretedValue =
  | { value: Exclude<FrontmatterValue, { kind: "list" }> }
  | {
    value: Extract<FrontmatterValue, { kind: "list" }>;
    listTokens: string[];
  };

function interpret(
  token: string,
  body: SourceLine[],
  raw: string,
): InterpretedValue | null {
  if (body.length > 0) {
    // Blank lines stay in the source span but do not count as list items.
    const matches = body.filter((line) => !blankLinePattern.test(line.text))
      .map(
        (line) => line.text.match(/^([ \t]*)- (.*)$/),
      );
    // Equal indentation and scalar-only items exclude nested sequences/maps.
    if (
      token === "" &&
      matches.every((match) => match && match[1] === matches[0]![1])
    ) {
      const parts = matches.map((match) => splitComment(match![2]));
      // Regenerating chips would drop comments attached to individual items.
      if (parts.some(({ comment }) => comment !== "")) {
        return { value: { kind: "raw", text: raw } };
      }
      const listTokens = parts.map(({ token }) => token);
      const items = stringItems(listTokens);
      if (items) return { value: { kind: "list", items }, listTokens };
    }
    return { value: { kind: "raw", text: raw } };
  }
  if (token.startsWith("[") && token.endsWith("]")) {
    const flowBody = token.slice(1, -1);
    const tokens = flowItems(flowBody);
    const items = tokens && stringItems(tokens);
    if (tokens && items && preservesFlowReadProjection(flowBody, tokens)) {
      return { value: { kind: "list", items }, listTokens: tokens };
    }
  } else {
    const text = scalarText(token);
    if (text !== null) {
      // A single-line input would silently strip decoded CR and LF.
      return hasLineBreak(text) ? null : { value: { kind: "scalar", text } };
    }
  }
  return { value: { kind: "raw", text: raw } };
}

function snapshot(parsed: InterpretedValue): ValueSnapshot {
  return "listTokens" in parsed
    ? Object.freeze({
      kind: "list",
      items: Object.freeze([...parsed.value.items]),
      tokens: Object.freeze(parsed.listTokens),
    })
    : Object.freeze({ ...parsed.value });
}

function unchanged(value: FrontmatterValue, original: ValueSnapshot): boolean {
  if (value.kind === "list") {
    return original.kind === "list" &&
      value.items.length === original.items.length &&
      value.items.every((item, index) => item === original.items[index]);
  }
  return original.kind === value.kind && "text" in original &&
    value.text === original.text;
}

/** An empty document or top-level block mapping can accept a new block entry. */
function hasBlockInsertionPoint(lines: SourceLine[]): boolean {
  const root = rootLine(lines.map(({ text }) => text));
  return !root || mappingEntryStart(root) !== null;
}

/** Parse mutable UI entries alongside immutable source spans and snapshots. */
export function parseFrontmatterDocument(yaml: string): FrontmatterDocument {
  const lines = sourceLines(yaml);
  const lineEnding = lines.find((line) => line.ending)?.ending ?? "\n";
  const marker = lines.findIndex(({ text }) => documentEndPattern.test(text));
  const limit = marker < 0 ? lines.length : marker;
  const canAddProperty = hasBlockInsertionPoint(lines.slice(0, limit));
  if (!canAddProperty) {
    return {
      entries: [],
      segments: Object.freeze([
        Object.freeze({ kind: "opaque", source: yaml }),
      ]),
      lineEnding,
      canAddProperty,
    };
  }
  const entries: FrontmatterEntry[] = [];
  const segments: FrontmatterSegment[] = [];
  for (let i = 0; i < limit;) {
    const first = lines[i];
    const start = mappingEntryStart(first.text);
    if (!start) {
      segments.push(
        Object.freeze({
          kind: triviaPattern.test(first.text) ? "trivia" : "opaque",
          source: first.source,
        }),
      );
      i++;
      continue;
    }
    const { token, comment } = splitComment(start.inline);
    const { end, boundary } = scanEntryValue(
      token,
      lines,
      i + 1,
      limit,
      start.valueIndent,
    );
    const source = lines.slice(i, end).map((line) => line.source).join("");
    const ending = lines[end - 1].ending;
    const body = lines.slice(i + 1, end);
    i = end;
    const afterKey = source.slice(start.rawKey.length);
    const colon = afterKey.indexOf(":");
    const raw = afterKey.slice(colon + 1, afterKey.length - ending.length);
    const parsed = start.key === null ? null : interpret(token, body, raw);
    if (start.key === null || hasLineBreak(start.key) || parsed === null) {
      segments.push(Object.freeze({
        kind: "opaque",
        source,
        blockScalar: boundary,
      }));
      continue;
    }
    const entry = { key: start.key, value: parsed.value };
    entries.push(entry);
    segments.push(Object.freeze({
      kind: "entry",
      entry,
      key: entry.key,
      value: snapshot(parsed),
      source,
      rawKey: start.rawKey,
      afterKey,
      comment,
      ending,
      blockScalar: boundary,
    }));
  }
  if (marker >= 0) {
    segments.push(Object.freeze({
      kind: "document-end",
      source: lines.slice(marker).map((line) => line.source).join(""),
    }));
  }
  return {
    entries,
    segments: Object.freeze(segments),
    lineEnding,
    canAddProperty,
  };
}

/** JSON quoting is a safe YAML double-quoted string, including control bytes. */
function quoteString(text: string): string {
  return JSON.stringify(text).replace(
    /[\x7f-\x9f\u2028\u2029]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Quote implicit booleans and numbers, including YAML 1.1 spellings. */
function isImplicitBooleanOrNumber(text: string): boolean {
  return isTypedPlain(text) || /^(?:y|yes|n|no|on|off)$/i.test(text) ||
    /^[-+]?(?:0b[01_]+|0[0-7_]+|0x[\da-f_]+|\d[\d_]*(?::[0-5]?\d)+(?:\.[\d_]*)?)$/i
      .test(text);
}

function quoteIfNeeded(text: string): string {
  if (
    text === "" || text !== text.trim() ||
    /[:#\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(text) ||
    /^[-?:,[\]{}#&*!|>'"%@`\s]/.test(text) ||
    isImplicitBooleanOrNumber(text)
  ) {
    return quoteString(text);
  }
  return text;
}

function quoteKeyIfNeeded(key: string): string {
  return !/^["']/.test(key) && !isImplicitBooleanOrNumber(key) &&
      entryStart(`${key}: `)?.rawKey === key
    ? key
    : quoteString(key);
}

/** Match equal values in occurrence order, consuming each original token once. */
function serializeListItems(
  items: string[],
  ending: string,
  original: ValueSnapshot | undefined,
): string {
  const tokensByItem = new Map<string, string[]>();
  if (original?.kind === "list") {
    for (let i = original.items.length - 1; i >= 0; i--) {
      const item = original.items[i];
      const tokens = tokensByItem.get(item) ?? [];
      tokens.push(original.tokens[i]);
      tokensByItem.set(item, tokens);
    }
  }
  return items.map((item) => {
    const token = tokensByItem.get(item)?.pop() ?? quoteIfNeeded(item);
    return `- ${token}`;
  }).join(ending);
}

function serializeEntry(
  entry: FrontmatterEntry,
  ending: string,
  comment = "",
  key = quoteKeyIfNeeded(entry.key),
  original?: ValueSnapshot,
): string {
  const { value } = entry;
  if (value.kind === "raw") return `${key}:${value.text}`;
  if (value.kind === "scalar") {
    return `${key}: ${quoteIfNeeded(value.text)}${comment}`;
  }
  if (!value.items.length) return `${key}: []${comment}`;
  return `${key}:${comment}${ending}${
    serializeListItems(value.items, ending, original)
  }`;
}

/** Serialize new entry arrays; use the document API when editing existing YAML. */
export function serializeFrontmatter(entries: FrontmatterEntry[]): string {
  return entries.map((entry) => serializeEntry(entry, "\n")).join("\n");
}

/** Keep standalone comment text outside the content of a preceding block scalar. */
function keepCommentOutsideScalar(
  source: string,
  contentIndent: number,
): string {
  return leadingSpaces(source) >= contentIndent
    ? source.slice(source.indexOf("#"))
    : source;
}

/** Exposed blanks extend keep-chomp or become text if over-indented. */
function keepBlankOutsideScalar(
  source: string,
  whitespace: string,
  boundary: BlockScalarBoundary,
): string {
  if (boundary.keepChomp) return "";
  return whitespace.length > boundary.contentIndent || whitespace.includes("\t")
    ? source.slice(whitespace.length)
    : source;
}

/** Patch retained identities in place; independent comments/opaque spans survive. */
export function serializeFrontmatterDocument(
  document: FrontmatterDocument,
): string {
  const retained = new Set(document.entries);
  const original = new Set<FrontmatterEntry>();
  let output = "";
  let suffix = "";
  let blockScalar: BlockScalarBoundary | undefined;
  let exposedScalarTrivia = false;
  for (const segment of document.segments) {
    if (segment.kind === "document-end") {
      suffix = segment.source;
      break;
    }
    if (segment.kind !== "entry") {
      if (blockScalar && segment.kind === "trivia") {
        const blank = segment.source.match(/^([ \t]*)(?:\r\n|\r|\n)?$/);
        if (blank) {
          output += exposedScalarTrivia
            ? keepBlankOutsideScalar(segment.source, blank[1], blockScalar)
            : segment.source;
          continue;
        }
        output += exposedScalarTrivia
          ? keepCommentOutsideScalar(segment.source, blockScalar.contentIndent)
          : segment.source;
      } else {
        output += segment.source;
      }
      blockScalar = segment.kind === "opaque" ? segment.blockScalar : undefined;
      exposedScalarTrivia = false;
      continue;
    }
    original.add(segment.entry);
    if (!retained.has(segment.entry)) {
      exposedScalarTrivia = blockScalar !== undefined;
      continue;
    }
    const sameKey = segment.entry.key === segment.key;
    const sameValue = unchanged(segment.entry.value, segment.value);
    blockScalar = sameValue
      ? segment.blockScalar
      : editedScalarBoundary(segment.entry.value);
    exposedScalarTrivia = !sameValue && blockScalar !== undefined;
    if (sameValue) {
      output += sameKey
        ? segment.source
        : quoteKeyIfNeeded(segment.entry.key) + segment.afterKey;
    } else {
      output += serializeEntry(
        segment.entry,
        document.lineEnding,
        segment.comment,
        sameKey ? segment.rawKey : quoteKeyIfNeeded(segment.entry.key),
        segment.value,
      ) + segment.ending;
    }
  }
  if (!document.canAddProperty) return output;
  const added = document.entries.filter((entry) => !original.has(entry));
  if (added.length > 0) {
    if (output && !/[\r\n]$/.test(output)) output += document.lineEnding;
    output += added.map((entry) => serializeEntry(entry, document.lineEnding))
      .join(document.lineEnding);
    if (suffix || /[\r\n]$/.test(document.segments.at(-1)?.source ?? "")) {
      output += document.lineEnding;
    }
  }
  return output + suffix;
}
