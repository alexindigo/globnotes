// SPDX-License-Identifier: LGPL-3.0-only
// Deliberately not path, insertion, locale or UTF-16 order.
export const titleOrderRows = [
  { path: "v-supplementary", title: "\u{10000}" },
  { path: "tie/\u{10000}", title: "same" },
  { path: "y-lower", title: "a" },
  { path: "tie/z", title: "same" },
  { path: "C-missing" },
  { path: "w-bmp", title: "\ue000" },
  { path: "tie/\ue000", title: "same" },
  { path: "B-empty", title: "" },
  { path: "x-accent", title: "\u00e9" },
  { path: "tie/A", title: "same" },
  { path: "z-upper", title: "A" },
];

export const titleOrderAscending = [
  "z-upper",
  "B-empty",
  "C-missing",
  "y-lower",
  "tie/A",
  "tie/z",
  "tie/\ue000",
  "tie/\u{10000}",
  "x-accent",
  "w-bmp",
  "v-supplementary",
];

// Only the primary key reverses: path ties stay ascending.
export const titleOrderDescending = [
  "v-supplementary",
  "w-bmp",
  "x-accent",
  "tie/A",
  "tie/z",
  "tie/\ue000",
  "tie/\u{10000}",
  "y-lower",
  "C-missing",
  "B-empty",
  "z-upper",
];
