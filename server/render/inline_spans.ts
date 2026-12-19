// SPDX-License-Identifier: LGPL-3.0-only

import type MarkdownIt from "markdown-it";
import { escapeHtml } from "./markdown.ts";
import { type InlineSpanDeclaration, isInlineTerminator } from "./selectors.ts";

type InlineState = Parameters<MarkdownIt["inline"]["tokenize"]>[0];

/** Find a complete span without treating code, escapes or destinations as sites.
 * Like parseLinkLabel, test the closer BEFORE skipping a token: symmetric
 * delimiters must never recursively scan themselves as another opener. */
export function inlineSpanEnd(
  state: InlineState,
  span: InlineSpanDeclaration,
  silent = false,
): number {
  const start = state.pos;
  const body = start + span.open.length;
  let brackets = 0;
  try {
    state.pos = body;
    while (state.pos < state.posMax) {
      const char = state.src[state.pos];
      // Native label lookahead uses skipToken. Leave a closing bracket visible
      // unless it balances a literal opener we found inside this span.
      if (silent && char === "]" && brackets === 0) return -1;
      if (
        state.pos + span.close.length <= state.posMax &&
        state.src.startsWith(span.close, state.pos)
      ) {
        if (
          !span.multiline &&
          state.src.slice(start, state.pos + span.close.length).includes("\n")
        ) {
          return -1;
        }
        if (brackets !== 0 || (state.pos === body && !span.allowEmpty)) {
          return -1;
        }
        return state.pos;
      }
      const before = state.pos;
      // Plain text may contain a non-punctuation closer. Inspect it one
      // character at a time; syntax is skipped through the upstream API.
      if (isInlineTerminator(char)) {
        state.md.inline.skipToken(state);
      } else state.pos++;
      if (silent && char === "[" && state.pos === before + 1) brackets++;
      if (silent && char === "]") brackets--;
      if (
        !span.multiline && state.src.slice(before, state.pos).includes("\n")
      ) {
        return -1;
      }
    }
    return -1;
  } finally {
    state.pos = start;
  }
}

/** Keep absolute offsets but hide the suffix from rules that read past posMax.
 * Cached token and backtick positions belong to their own input window. */
function tokenizeSpanBody(
  inlineState: InlineState,
  start: number,
  end: number,
): void {
  // The backtick caches exist in 14.3.0 but are not in the public types.
  const state = inlineState as InlineState & {
    backticks: Record<number, number>;
    backticksScanned: boolean;
  };
  const { src, posMax, cache, backticks, backticksScanned } = state;
  state.src = src.slice(0, end);
  state.pos = start;
  state.posMax = end;
  state.cache = {};
  state.backticks = {};
  state.backticksScanned = false;
  try {
    state.md.inline.tokenize(state);
  } finally {
    Object.assign(state, { src, posMax, cache, backticks, backticksScanned });
  }
}

/** Same-state bounded tokenization retains link depth and delimiter ownership.
 * The normal inline postprocessors still run once over the whole token stream. */
export function tokenizeInlineSpan(
  state: InlineState,
  silent: boolean,
  declarations: readonly InlineSpanDeclaration[],
): boolean {
  const start = state.pos;
  const max = state.posMax;
  // maxNesting is present in 14.3.0 presets/parser_inline but omitted from
  // @types/markdown-it 14.2.0's public Options interface.
  const { maxNesting } = state.md.options as MarkdownIt["options"] & {
    maxNesting: number;
  };
  if (state.level >= maxNesting) return false;
  for (const span of declarations) {
    if (
      start + span.open.length > max ||
      !state.src.startsWith(span.open, start)
    ) continue;
    const end = inlineSpanEnd(state, span, silent);
    if (end < 0) continue;
    if (!silent) {
      const body = start + span.open.length;
      const open = state.push("inline_span_open", "", 1);
      open.markup = span.open;
      open.info = span.info;
      open.content = state.src.slice(body, end);
      tokenizeSpanBody(state, body, end);
      const close = state.push("inline_span_close", "", -1);
      close.markup = span.close;
      close.info = span.info;
    }
    state.pos = end + span.close.length;
    return true;
  }
  return false;
}

/** Default rendering is literal, never another plugin-dispatch pass. */
export function renderInlineSpanDelimiter(
  tokens: ReturnType<MarkdownIt["parse"]>,
  index: number,
): string {
  return escapeHtml(tokens[index].markup);
}

export function installInlineSpans(
  md: MarkdownIt,
  declarations: readonly InlineSpanDeclaration[],
): void {
  if (!declarations.length) return;
  // Native escapes/code/HTML/links get first refusal; text already stops at
  // each admitted opener's leading character.
  md.inline.ruler.push(
    "inline_span",
    (state, silent) => tokenizeInlineSpan(state, silent, declarations),
  );
  md.renderer.rules.inline_span_open = renderInlineSpanDelimiter;
  md.renderer.rules.inline_span_close = renderInlineSpanDelimiter;
}
