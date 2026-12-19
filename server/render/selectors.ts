// SPDX-License-Identifier: LGPL-3.0-only

/**
 * Selector grammar — plugins DECLARE, the host pipeline EVALUATES.
 *
 * A selector targets markdown-it tokens:
 *   { node: "fence", language: "mermaid" }
 *   { node: "blockquote", params: { has: "[!note]" } }
 *   { node: "text", params: { hasAny: ["![", "==", "%%"] } }
 *
 * params match against the node's plain text:
 *   has    — substring present
 *   hasAny — any substring present
 *   eq     — full equality
 */

export interface SelectorSpec {
  /** markdown-it token type ("fence", "blockquote", "inline", "text", …).
   * Omitted = any node. */
  node?: string;
  /** Fence info or inline span identity, case-insensitive. */
  language?: string;
  span?: InlineSpanSpec;
  params?: {
    has?: string;
    hasAny?: string[];
    eq?: string;
  };
}

export interface InlineSpanSpec {
  open: string;
  close: string;
  multiline: boolean;
  allowEmpty: boolean;
}

export interface InlineSpanDeclaration extends InlineSpanSpec {
  info: string;
}

/** Exact text terminators from the locked markdown-it 14.3.0 text rule. */
export function isInlineTerminator(char: string): boolean {
  return char.length === 1 && "\n!#$%&*+-:<=>@[\\]^_`{}~".includes(char);
}

/** Invalid declarations are inert, including during selector dispatch. */
export function inlineSpanDeclaration(
  spec: unknown,
): InlineSpanDeclaration | null {
  if (typeof spec !== "object" || spec === null) return null;
  const s = spec as SelectorSpec;
  const span = s.span;
  const info = typeof s.language === "string" ? s.language.trim() : "";
  if (
    s.node !== "inline_span" || !info ||
    typeof span !== "object" || span === null ||
    typeof span.open !== "string" || !span.open ||
    !isInlineTerminator(span.open[0]) ||
    typeof span.close !== "string" || !span.close ||
    typeof span.multiline !== "boolean" || typeof span.allowEmpty !== "boolean"
  ) return null;
  return { ...span, info };
}

export interface SelectableNode {
  type: string;
  info: string;
  text: string;
}

export function matches(spec: unknown, node: SelectableNode): boolean {
  if (typeof spec !== "object" || spec === null) return false;
  const s = spec as SelectorSpec;
  if (s.span !== undefined && !inlineSpanDeclaration(s)) return false;
  if (s.node !== undefined && s.node !== node.type) return false;
  if (
    s.language !== undefined &&
    (typeof s.language !== "string" ||
      s.language.trim().toLowerCase() !== node.info.trim().toLowerCase())
  ) {
    return false;
  }
  const p = s.params;
  if (p) {
    if (p.has !== undefined && !node.text.includes(p.has)) {
      return false;
    }
    if (
      p.hasAny !== undefined && !p.hasAny.some((h) => node.text.includes(h))
    ) {
      return false;
    }
    if (p.eq !== undefined && node.text !== p.eq) return false;
  }
  return true;
}
