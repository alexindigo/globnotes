// SPDX-License-Identifier: LGPL-3.0-only

/** The style a numbered list needs when the number it starts with is too long
 * for the content stylesheet's own indent, which fits three digits. */
export function longNumberIndent(start: number): string | null {
  const digits = String(start).length;
  return digits > 3 ? `--list-indent: calc(${digits}ch + 12px)` : null;
}
