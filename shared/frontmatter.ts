// SPDX-License-Identifier: LGPL-3.0-only

/** The shared editable YAML subset. Unsupported syntax remains opaque. */
export type FrontmatterValue =
  | { kind: "scalar"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "raw"; text: string };

export interface FrontmatterEntry {
  key: string;
  value: FrontmatterValue;
}

type ValueSnapshot =
  | Readonly<{ kind: "scalar" | "raw"; text: string }>
  | Readonly<{ kind: "list"; items: readonly string[] }>;

export type FrontmatterSegment = Readonly<
  | { kind: "trivia" | "opaque" | "document-end"; source: string }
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
    keepChomp: boolean;
  }
>;

export interface FrontmatterDocument {
  entries: FrontmatterEntry[];
  readonly segments: readonly FrontmatterSegment[];
  readonly lineEnding: string;
  readonly canAddProperty: boolean;
}

type ParseMode = "edit" | "read";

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

function trimSeparation(text: string): string {
  return text.replace(/^[ \t]+|[ \t]+$/g, "");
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
      return {
        token: trimSeparation(before),
        comment: before.match(/[ \t]*$/)![0] + text.slice(i),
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
  if (!trimSeparation(body)) return [];
  const items: string[] = [];
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '"' || ch === "'") {
      if (!trimSeparation(body.slice(start, i))) {
        const end = closingQuote(body, i);
        if (end < 0) return null;
        i = end;
      }
    } else if (/[\[\]{}]/.test(ch)) return null;
    else if (ch === ",") {
      items.push(trimSeparation(body.slice(start, i)));
      start = i + 1;
    }
  }
  const last = trimSeparation(body.slice(start));
  if (last) items.push(last);
  return items;
}

function isTypedPlain(token: string): boolean {
  return /^(?:null|true|false|~|[-+]?(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:e[-+]?\d+)?|0[xo][\da-f_]+|[-+]?\.inf|\.nan)$/i
    .test(token);
}

function stringItems(
  tokens: string[],
  mode: ParseMode,
  style: "block" | "flow",
): string[] | null {
  const items: string[] = [];
  for (const token of tokens) {
    let text = scalarText(token);
    if (
      mode === "read" && (style === "flow" || text === null) &&
      token.startsWith('"') &&
      closingQuote(token, 0) === token.length - 1
    ) {
      // Flow readers historically unescaped only double quotes and backslashes.
      text = token.slice(1, -1).replace(/\\(["\\])/g, "$1");
    }
    if (
      text === null || token === "" || (mode === "edit" && isTypedPlain(token))
    ) {
      return null;
    }
    items.push(text);
  }
  return items;
}

const blockEntryPattern =
  /^(?!(?:---|[-?:])(?:[ \t]|$))("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^ ,#\[\]{}&*!|>'"%@`\x00-\x1f\x7f-\x9f\u2028\u2029](?:[^:#\x00-\x1f\x7f-\x9f\u2028\u2029]|:(?![ \t]|$)|(?<![ \t])#)*?)[ \t]*:(?=[ \t]|$)(.*)$/;
const triviaPattern = /^[ \t]*(?:#.*)?$/;
const blankLinePattern = /^[ \t]*$/;
const documentEndPattern = /^\.\.\.(?:[ \t]+(?:#.*)?)?$/;

function entryStart(
  line: string,
): { key: string; rawKey: string; inline: string } | null {
  const match = line.match(blockEntryPattern);
  if (!match) return null;
  const [, rawKey, inline] = match;
  const key = /^["']/.test(rawKey) ? scalarText(rawKey) : rawKey;
  if (key === null) return null;
  return { key, rawKey, inline };
}

function blockScalarHeader(
  token: string,
): { indent: number; keepChomp: boolean } | null {
  const header = token.match(
    /^(?:[&!][^ \t]*[ \t]+)*[|>]([1-9][+-]?|[+-][1-9]?)?$/,
  );
  if (!header) return null;
  const indicators = header[1] ?? "";
  return {
    indent: Number(indicators.match(/[1-9]/)?.[0] ?? 0),
    keepChomp: indicators.includes("+"),
  };
}

/** Hashes within the content indent are text. Only keep-chomp owns trailing blanks. */
function blockScalarEnd(
  lines: SourceLine[],
  start: number,
  limit: number,
  indent: number,
  keepChomp: boolean,
): number {
  let end = start;
  let next = start;
  for (; next < limit; next++) {
    const text = lines[next].text;
    const leading = text.match(/^ */)![0].length;
    if (leading === text.length && (!indent || leading <= indent)) continue;
    indent ||= Math.max(leading, 1);
    if (leading < indent) break;
    end = next + 1;
  }
  return keepChomp ? next : end;
}

function entryBodyEnd(
  lines: SourceLine[],
  start: number,
  limit: number,
): number {
  let end = start;
  // Keep intervening trivia only if another body line follows.
  for (let next = start; next < limit; next++) {
    const text = lines[next].text;
    if (triviaPattern.test(text)) continue;
    if (/^[ \t]+[^ \t]|^-(?:[ \t]|$)/.test(text)) end = next + 1;
    else break;
  }
  return end;
}

function interpret(
  token: string,
  body: SourceLine[],
  raw: string,
  mode: ParseMode,
): FrontmatterValue {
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
      if (mode === "edit" && parts.some(({ comment }) => comment !== "")) {
        return { kind: "raw", text: raw };
      }
      const items = stringItems(parts.map(({ token }) => token), mode, "block");
      if (items) return { kind: "list", items };
    }
    return { kind: "raw", text: raw };
  }
  if (token.startsWith("[") && token.endsWith("]")) {
    const tokens = flowItems(token.slice(1, -1));
    const items = tokens && stringItems(tokens, mode, "flow");
    if (items) return { kind: "list", items };
  } else {
    const text = scalarText(token);
    if (text !== null) return { kind: "scalar", text };
  }
  return { kind: "raw", text: raw };
}

function snapshot(value: FrontmatterValue): ValueSnapshot {
  return value.kind === "list"
    ? Object.freeze({ kind: "list", items: Object.freeze([...value.items]) })
    : Object.freeze({ ...value });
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
  const root = lines.find(({ text }) =>
    !triviaPattern.test(text) &&
    !/^(?:%|---(?:[ \t]+(?:#.*)?)?$)/.test(text)
  );
  return !root || blockEntryPattern.test(root.text) ||
    /^[?:](?:[ \t]|$)/.test(root.text);
}

function parseDocument(yaml: string, mode: ParseMode): FrontmatterDocument {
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
    const start = entryStart(first.text);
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
    const scalar = blockScalarHeader(token);
    const end = scalar
      ? blockScalarEnd(lines, i + 1, limit, scalar.indent, scalar.keepChomp)
      : entryBodyEnd(lines, i + 1, limit);
    const source = lines.slice(i, end).map((line) => line.source).join("");
    const ending = lines[end - 1].ending;
    const afterKey = source.slice(start.rawKey.length);
    const colon = afterKey.indexOf(":");
    const raw = afterKey.slice(colon + 1, afterKey.length - ending.length);
    const value = interpret(token, lines.slice(i + 1, end), raw, mode);
    const entry = { key: start.key, value };
    entries.push(entry);
    segments.push(Object.freeze({
      kind: "entry",
      entry,
      key: entry.key,
      value: snapshot(value),
      source,
      rawKey: start.rawKey,
      afterKey,
      comment,
      ending,
      keepChomp: scalar?.keepChomp ?? false,
    }));
    i = end;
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

/** Parse mutable UI entries alongside immutable source spans and snapshots. */
export function parseFrontmatterDocument(yaml: string): FrontmatterDocument {
  return parseDocument(yaml, "edit");
}

/** Preserve textual list values for readers even when they cannot be chip-edited. */
export function parseFrontmatter(yaml: string): FrontmatterEntry[] {
  return parseDocument(yaml, "read").entries;
}

/** JSON quoting is a safe YAML double-quoted string, including control bytes. */
function quoteIfNeeded(text: string): string {
  if (
    text === "" || text !== text.trim() ||
    /[:#\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(text) ||
    /^[-?:,[\]{}#&*!|>'"%@`\s]/.test(text) || isTypedPlain(text)
  ) {
    return JSON.stringify(text).replace(
      /[\x7f-\x9f\u2028\u2029]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  }
  return text;
}

function serializeEntry(
  entry: FrontmatterEntry,
  ending: string,
  comment = "",
  key = quoteIfNeeded(entry.key),
): string {
  const { value } = entry;
  if (value.kind === "raw") return `${key}:${value.text}`;
  if (value.kind === "scalar") {
    return `${key}: ${quoteIfNeeded(value.text)}${comment}`;
  }
  if (!value.items.length) return `${key}: []${comment}`;
  return `${key}:${comment}${ending}${
    value.items.map((item) => `- ${quoteIfNeeded(item)}`).join(ending)
  }`;
}

/** Serialize new entry arrays; use the document API when editing existing YAML. */
export function serializeFrontmatter(entries: FrontmatterEntry[]): string {
  return entries.map((entry) => serializeEntry(entry, "\n")).join("\n");
}

/** Patch retained identities in place; independent comments/opaque spans survive. */
export function serializeFrontmatterDocument(
  document: FrontmatterDocument,
): string {
  const retained = new Set(document.entries);
  const original = new Set<FrontmatterEntry>();
  let output = "";
  let suffix = "";
  let keepScalarBoundary: "none" | "retained" | "removed" = "none";
  for (const segment of document.segments) {
    if (segment.kind === "document-end") {
      suffix = segment.source;
      break;
    }
    if (segment.kind !== "entry") {
      // These blanks originally followed a removed entry, outside the scalar.
      if (
        keepScalarBoundary === "removed" && segment.kind === "trivia" &&
        /^[ \t]*(?:\r\n|\r|\n)?$/.test(segment.source)
      ) continue;
      output += segment.source;
      keepScalarBoundary = "none";
      continue;
    }
    original.add(segment.entry);
    if (!retained.has(segment.entry)) {
      if (keepScalarBoundary === "retained") keepScalarBoundary = "removed";
      continue;
    }
    const sameKey = segment.entry.key === segment.key;
    const sameValue = unchanged(segment.entry.value, segment.value);
    keepScalarBoundary = sameValue && segment.keepChomp ? "retained" : "none";
    if (sameValue) {
      output += sameKey
        ? segment.source
        : quoteIfNeeded(segment.entry.key) + segment.afterKey;
    } else {
      output += serializeEntry(
        segment.entry,
        document.lineEnding,
        segment.comment,
        sameKey ? segment.rawKey : quoteIfNeeded(segment.entry.key),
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
