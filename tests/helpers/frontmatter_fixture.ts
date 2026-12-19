// SPDX-License-Identifier: LGPL-3.0-only

/** Shared source fixture for unit, actual Milkdown and native disk consumers. */
export const losslessFrontmatter = [
  "# leading document comment",
  "title: Original title # keep title comment",
  "'quoted key': 'it''s unchanged' # keep scalar comment",
  "count: 0042",
  "published: TRUE",
  "description: |",
  "  First line",
  "  Second line",
  "",
  "# between entries",
  "mapping: {enabled: true, count: 7}",
  "nested:",
  "  - [one, 2, false]",
  "  - {key: value}",
  "anchor: &original [one, two]",
  "alias: *original",
  'escaped: "keep\\x41"',
  "tags: [one, 'two words']",
  "# trailing document comment",
  "",
].join("\n");
