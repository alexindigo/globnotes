// SPDX-License-Identifier: LGPL-3.0-only
import type MarkdownIt from "markdown-it";

type Token = ReturnType<MarkdownIt["parse"]>[number];

/** Reserve source starts in parser order, before bottom-up rendering. The map
 * keys are the actual tokens rendered, not a second parse or a line lookup. */
export function sourceLineOwners(tokens: Token[]): Map<Token, number> {
  const owners = new Map<Token, number>();
  const claimed = new Set<number>();
  function reserve(items: Token[]): void {
    for (const token of items) {
      if (
        token.map && token.block && token.type !== "inline" &&
        token.nesting !== -1 && !claimed.has(token.map[0])
      ) {
        claimed.add(token.map[0]);
        owners.set(token, token.map[0]);
      }
      if (token.children) reserve(token.children);
    }
  }
  reserve(tokens);
  return owners;
}

/** Read attribute names in the first opening tag, ignoring quoted values. */
function hasSourceLineAttribute(html: string, start: number): boolean {
  const attribute = /\s+([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?/y;
  attribute.lastIndex = start;
  for (let match = attribute.exec(html); match; match = attribute.exec(html)) {
    const name = match[1].toLowerCase();
    if (name === "data-source-line" || name === "data-line") return true;
  }
  return false;
}

/** Place identity on the first emitted element without rebuilding its markup.
 * An already identified root keeps its line and needs a separate wrapper.
 * Comments/declarations are not targets; quoted brackets are not boundaries.
 * Plain text needs a neutral target, but empty/trivia-only output needs none. */
export function tagSourceLine(html: string, line: number | undefined): string {
  if (line === undefined) return html;
  const attrs = ` data-source-line="${line}" data-line="L${line + 1}"`;
  let pos = 0;
  let hasText = false;
  while (pos < html.length) {
    if (html.startsWith("<!--", pos)) {
      const end = html.indexOf("-->", pos + 4);
      pos = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html[pos] !== "<") {
      if (!/\s/.test(html[pos])) hasText = true;
      pos++;
      continue;
    }
    const opening = /^<([A-Za-z][A-Za-z0-9:._-]*)(?=[\s/>])/.exec(
      html.slice(pos),
    );
    if (opening) {
      const insert = pos + opening[0].length;
      if (hasSourceLineAttribute(html, insert)) {
        return `<div${attrs}>${html}</div>`;
      }
      return html.slice(0, insert) + attrs + html.slice(insert);
    }
    // Skip declarations and closing tags as one lexical unit, including quotes.
    if (/^<(?:!|\?|\/)/.test(html.slice(pos))) {
      let quote = "";
      pos++;
      while (pos < html.length) {
        const char = html[pos++];
        if (quote) {
          if (char === quote) quote = "";
        } else if (char === '"' || char === "'") quote = char;
        else if (char === ">") break;
      }
      continue;
    }
    hasText = true;
    pos++;
  }
  return hasText ? `<span${attrs}>${html}</span>` : html;
}
