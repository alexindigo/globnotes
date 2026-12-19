// SPDX-License-Identifier: LGPL-3.0-only

/** Case-sensitive Unicode scalar order, matching SQLite BINARY on UTF-8 text. */
export function compareOrdinalText(left, right) {
  const a = left[Symbol.iterator](), b = right[Symbol.iterator]();
  for (;;) {
    const x = a.next(), y = b.next();
    if (x.done || y.done) return x.done === y.done ? 0 : x.done ? -1 : 1;
    const difference = x.value.codePointAt(0) - y.value.codePointAt(0);
    if (difference) return difference;
  }
}

/** Display title with path fallback and an ordinal path tie-break. */
export function compareSearchTitles(left, right) {
  return compareOrdinalText(left.title || left.path, right.title || right.path) ||
    compareOrdinalText(left.path, right.path);
}
