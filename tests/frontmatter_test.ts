// SPDX-License-Identifier: LGPL-3.0-only

/**
 * Frontmatter YAML-subset parser: scalars, string lists (flow + block),
 * unknown keys verbatim, order preserved. These pins back the shared
 * parser used by the server renderer and the client Properties panel.
 */

import { assertEquals } from "@std/assert";
import { parse as parseYaml } from "yaml";

import {
  type FrontmatterEntry,
  parseFrontmatter,
  parseFrontmatterDocument,
  serializeFrontmatter,
  serializeFrontmatterDocument,
} from "../shared/frontmatter.ts";
import { losslessFrontmatter } from "./helpers/frontmatter_fixture.ts";

Deno.test("frontmatter: parses plain and quoted scalars", () => {
  const entries = parseFrontmatter(
    'title: My note\nsubtitle: "Quoted: title"\nempty:\n',
  );
  assertEquals(entries.length, 3);
  assertEquals(entries[0], {
    key: "title",
    value: { kind: "scalar", text: "My note" },
  });
  assertEquals(entries[1], {
    key: "subtitle",
    value: { kind: "scalar", text: "Quoted: title" },
  });
  assertEquals(entries[2], {
    key: "empty",
    value: { kind: "scalar", text: "" },
  });
});

Deno.test("frontmatter: parses flow lists", () => {
  const entries = parseFrontmatter("tags: [a, b, c]\n");
  assertEquals(entries[0].value, { kind: "list", items: ["a", "b", "c"] });
});

Deno.test("frontmatter: parses block lists", () => {
  const entries = parseFrontmatter("aliases:\n- one\n- two words\n");
  assertEquals(entries[0].value, {
    kind: "list",
    items: ["one", "two words"],
  });
});

Deno.test("frontmatter: parses indented block lists (Obsidian style)", () => {
  const entries = parseFrontmatter("tags:\n  - test\n  - meta\ndraft: false\n");
  assertEquals(entries[0].value, { kind: "list", items: ["test", "meta"] });
  assertEquals(entries[1].value, { kind: "scalar", text: "false" });
  // Re-serializing dedents the items (semantically identical YAML).
  const out = serializeFrontmatter(entries);
  assertEquals(parseFrontmatter(out), entries);
});

Deno.test("frontmatter: parses flow lists containing quoted commas", () => {
  const entries = parseFrontmatter('tags: ["a, b", c]\n');
  assertEquals(entries[0].value, { kind: "list", items: ["a, b", "c"] });
});

Deno.test("frontmatter document: dense embedded quotes in a long plain flow item do not open quoted tokens", () => {
  const plain = `start ${`"double" 'single' `.repeat(4096).trimEnd()}`;
  const source = `tags: [${plain}, "quoted, item", last] # keep\n`;
  const document = parseFrontmatterDocument(source);
  assertEquals(document.entries, [{
    key: "tags",
    value: { kind: "list", items: [plain, "quoted, item", "last"] },
  }]);
  assertEquals(serializeFrontmatterDocument(document), source);
});

Deno.test("frontmatter: legacy list projections retain nested flow items and bare block items", () => {
  for (
    const [raw, projected, actual] of [
      [" [[legacy], project]", ["[legacy]", "project"], [
        ["legacy"],
        "project",
      ]],
      ["\n -\n - project", ["", "project"], [null, "project"]],
    ] satisfies [string, string[], unknown[]][]
  ) {
    const source = `tags:${raw}\ntitle: original\n`;
    assertEquals(parseFrontmatter(source)[0].value, {
      kind: "list",
      items: projected,
    });
    const document = parseFrontmatterDocument(source);
    assertEquals(document.entries[0].value, { kind: "raw", text: raw });
    document.entries[1].value = { kind: "scalar", text: "edited" };
    const output = serializeFrontmatterDocument(document);
    assertEquals(output, source.replace("original", "edited"));
    assertEquals(parseYaml(output), { tags: actual, title: "edited" });
  }
});

Deno.test("frontmatter read: scalar and block list escapes keep their saved filter spelling", () => {
  const source = 'title: "a\\nb"\naliases:\n- "a\\nb"\n';
  assertEquals(parseFrontmatter(source), [
    { key: "title", value: { kind: "scalar", text: "a\\nb" } },
    { key: "aliases", value: { kind: "list", items: ["a\\nb"] } },
  ]);
});

Deno.test("frontmatter read: inline comments retain their merge-base text", () => {
  const source = "tags: [2024, project] # tags\ntitle: original # title\n";
  assertEquals(parseFrontmatter(source), [
    { key: "tags", value: { kind: "scalar", text: "[2024, project] # tags" } },
    { key: "title", value: { kind: "scalar", text: "original # title" } },
  ]);
});

Deno.test("frontmatter read: a comment-only header still projects its block list", () => {
  const source = "tags: # chips\n  - one\n  - two\n  - three\n";
  const entries: FrontmatterEntry[] = [{
    key: "tags",
    value: { kind: "list", items: ["one", "two", "three"] },
  }];
  assertEquals(parseFrontmatter(source), entries);
  const document = parseFrontmatterDocument(source);
  assertEquals(document.entries, entries);
  assertEquals(serializeFrontmatterDocument(document), source);
});

Deno.test("frontmatter read: a flow collection used as a key does not hide a following block property", () => {
  assertEquals(parseFrontmatter("[one, two]: legacy\nstatus: live"), [
    { key: "[one, two]", value: { kind: "scalar", text: "legacy" } },
    { key: "status", value: { kind: "scalar", text: "live" } },
  ]);
  assertEquals(parseFrontmatter('{title: "} in a value"} # comment'), []);
});

Deno.test("frontmatter read: a colon inside a plain flow item does not open a quoted value", () => {
  for (const key of [`[foo:"bar]`, "[foo:'bar]"]) {
    const source = `${key}: legacy\nstatus: live`;
    assertEquals(
      parseYaml(source, { mapAsMap: true }),
      new Map<string | string[], string>([
        [[key.slice(1, -1)], "legacy"],
        ["status", "live"],
      ]),
    );
    assertEquals(parseFrontmatter(source), [
      { key: "status", value: { kind: "scalar", text: "live" } },
    ]);
  }
});

Deno.test("frontmatter read: flow mapping separators still open quoted values", () => {
  for (
    const pair of [
      'key: "} in a value"',
      'key:\t"} in a value"',
      '"key":"} in a value"',
      '[key]:"} in a value"',
    ]
  ) {
    assertEquals(parseFrontmatter(`{${pair},\nstatus: live\n}`), []);
  }
});

Deno.test("frontmatter read: a separated explicit flow key can start with a quote", () => {
  for (
    const source of [
      '{? "} literal" : x, status: live}',
      "{first: item, ?\t'} literal' : x,\nstatus: live\n}",
    ]
  ) {
    const { first, ...remaining } = parseYaml(source);
    assertEquals(first, source.includes("first:") ? "item" : undefined);
    assertEquals(remaining, { "} literal": "x", status: "live" });
    assertEquals(parseFrontmatter(source), []);
  }

  const key = '[plain? "literal]';
  const source = `${key}: legacy\nstatus: live`;
  assertEquals(
    parseYaml(source, { mapAsMap: true }),
    new Map<string | string[], string>([
      [['plain? "literal'], "legacy"],
      ["status", "live"],
    ]),
  );
  assertEquals(parseFrontmatter(source), [
    { key, value: { kind: "scalar", text: "legacy" } },
    { key: "status", value: { kind: "scalar", text: "live" } },
  ]);
});

Deno.test("frontmatter document: quoting cannot make multiline values or keys into single-line fields", () => {
  for (const escape of ["\\n", "\\r", "\\u000A", "\\u000D"]) {
    const source = `title: "a${escape}b"\n"a${escape}b": value\nstatus: live\n`;
    const document = parseFrontmatterDocument(source);
    assertEquals(document.canAddProperty, true);
    assertEquals(document.entries, [
      { key: "status", value: { kind: "scalar", text: "live" } },
    ]);
    assertEquals(serializeFrontmatterDocument(document), source);
    document.entries[0].value = { kind: "scalar", text: "edited" };
    assertEquals(
      serializeFrontmatterDocument(document),
      source.replace("status: live", "status: edited"),
    );
  }
});

Deno.test("frontmatter: flow list reads retain textual escapes while document edits preserve the YAML", () => {
  const source = 'tags: ["a\\nb", "c\\td", "e\\u0066", "g\\"h", "i\\\\j"]\n' +
    "title: original\n";
  assertEquals(parseFrontmatter(source)[0].value, {
    kind: "list",
    items: ["a\\nb", "c\\td", "e\\u0066", 'g"h', "i\\j"],
  });
  const document = parseFrontmatterDocument(source);
  assertEquals(document.entries[0].value, {
    kind: "list",
    items: ["a\nb", "c\td", "ef", 'g"h', "i\\j"],
  });
  assertEquals(serializeFrontmatterDocument(document), source);
  document.entries[1].value = { kind: "scalar", text: "edited" };
  assertEquals(
    serializeFrontmatterDocument(document),
    source.replace("title: original", "title: edited"),
  );
});

Deno.test("frontmatter document: flow lists with different legacy item boundaries stay source-only", () => {
  for (
    const [raw, projected, actual] of [
      [
        String.raw` ["a\u0041", can't, project]`,
        [String.raw`a\u0041`, "can't, project"],
        ["aA", "can't", "project"],
      ],
      [" [one, two,]", ["one", "two", ""], ["one", "two"]],
    ] satisfies [string, string[], string[]][]
  ) {
    const source = `tags:${raw}\nstatus: live\n`;
    const expected: FrontmatterEntry = {
      key: "tags",
      value: { kind: "list", items: projected },
    };
    assertEquals(parseFrontmatter(source)[0], expected);
    const document = parseFrontmatterDocument(source);
    assertEquals(document.entries[0].value, { kind: "raw", text: raw });
    assertEquals(serializeFrontmatterDocument(document), source);
    document.entries[1].value = { kind: "scalar", text: "edited" };
    const output = serializeFrontmatterDocument(document);
    assertEquals(output, `tags:${raw}\nstatus: edited\n`);
    assertEquals(parseFrontmatter(output)[0], expected);
    assertEquals(parseYaml(output), { tags: actual, status: "edited" });
  }
});

Deno.test("frontmatter document: nonbreaking spaces are scalar content, not YAML separation", () => {
  const source =
    "tags: [\u00a0one, two\u00a0#hash, \u00a0, three\u00a0] # tags\n" +
    "title: \u00a0note\u00a0#literal\u00a0 # title\n";
  const expected: FrontmatterEntry[] = [
    {
      key: "tags",
      value: {
        kind: "list",
        items: ["\u00a0one", "two\u00a0#hash", "\u00a0", "three\u00a0"],
      },
    },
    {
      key: "title",
      value: { kind: "scalar", text: "\u00a0note\u00a0#literal\u00a0" },
    },
  ];
  const document = parseFrontmatterDocument(source);
  assertEquals(document.entries, expected);
  document.entries[1].value = { kind: "scalar", text: "edited" };
  assertEquals(
    serializeFrontmatterDocument(document),
    source.replace("\u00a0note\u00a0#literal\u00a0", "edited"),
  );
});

Deno.test("frontmatter: preserves key order and unknown keys", () => {
  const entries = parseFrontmatter(
    "zeta: last\nalpha: first\nmiddle: [1, 2]\n",
  );
  assertEquals(entries.map((e) => e.key), ["zeta", "alpha", "middle"]);
});

Deno.test("frontmatter: preserves complex values verbatim as raw", () => {
  const yaml = "meta:\n  nested: true\n  deep:\n    - x\n";
  const entries = parseFrontmatter(yaml);
  assertEquals(entries[0].value, {
    kind: "raw",
    text: "\n  nested: true\n  deep:\n    - x",
  });
});

Deno.test("frontmatter: keeps number-ish and boolean-ish scalars textual", () => {
  const entries = parseFrontmatter("count: 42\npublished: true\nscore: 1.5\n");
  assertEquals(entries[0].value, { kind: "scalar", text: "42" });
  assertEquals(entries[1].value, { kind: "scalar", text: "true" });
  assertEquals(entries[2].value, { kind: "scalar", text: "1.5" });
});

Deno.test("frontmatter: round-trips parse/serialize for the whole subset", () => {
  const yaml =
    'title: My note\ntags: [a, b, "c: d"]\naliases:\n- one\n- two\npublished: true\ncount: 42\n';
  const first = parseFrontmatter(yaml);
  const second = parseFrontmatter(serializeFrontmatter(first));
  assertEquals(second, first);
});

Deno.test("frontmatter: round-trips raw values byte-for-byte", () => {
  const yaml = "meta:\n  nested: true\n  anchor: &a value\n";
  const first = parseFrontmatter(yaml);
  assertEquals(serializeFrontmatter(first), yaml.replace(/\n$/, ""));
});
Deno.test("frontmatter: quotes scalars that would corrupt YAML", () => {
  const out = serializeFrontmatter([
    { key: "title", value: { kind: "scalar", text: "Note: [bracketed]" } },
  ]);
  assertEquals(out, 'title: "Note: [bracketed]"');
  // The quoted form re-parses to the same scalar — no corruption.
  assertEquals(parseFrontmatter(out)[0].value, {
    kind: "scalar",
    text: "Note: [bracketed]",
  });
});

Deno.test("frontmatter: serializes empty lists as flow empty", () => {
  const out = serializeFrontmatter([
    { key: "tags", value: { kind: "list", items: [] } },
  ]);
  assertEquals(out, "tags: []");
  assertEquals(parseFrontmatter(out)[0].value, { kind: "list", items: [] });
});

Deno.test("frontmatter document: no-op and title edits retain exact unrelated source and YAML meaning", () => {
  for (const ending of ["\n", "\r\n"]) {
    const source = losslessFrontmatter.replace(/\n/g, ending);
    const document = parseFrontmatterDocument(source);
    assertEquals(serializeFrontmatterDocument(document), source);
    assertEquals(document.entries.map(({ key, value }) => [key, value.kind]), [
      ["title", "scalar"],
      ["quoted key", "scalar"],
      ["count", "scalar"],
      ["published", "scalar"],
      ["description", "raw"],
      ["mapping", "raw"],
      ["nested", "raw"],
      ["anchor", "raw"],
      ["alias", "raw"],
      ["escaped", "raw"],
      ["tags", "list"],
    ]);
    for (
      const title of [
        "Changed title",
        "false",
        "42",
        "null",
        'line\nnext\t"quoted"\\end',
      ]
    ) {
      document.entries[0].value = { kind: "scalar", text: title };
      const output = serializeFrontmatterDocument(document);
      const encoded = title === "Changed title" ? title : JSON.stringify(title);
      assertEquals(
        output,
        source.replace("title: Original title", `title: ${encoded}`),
      );
      assertEquals(parseYaml(output), { ...parseYaml(source), title });
    }
    document.entries[0].value = { kind: "scalar", text: "Original title" };
    assertEquals(serializeFrontmatterDocument(document), source);
  }
});

Deno.test("frontmatter document: key rename preserves exact value span and comments", () => {
  const source =
    "# leading\r\n'old key'  :  >- # block\r\n  original\r\n# neighbor\r\ntitle: ok\r\n";
  const document = parseFrontmatterDocument(source);
  document.entries[0].key = "new: key";
  const output = serializeFrontmatterDocument(document);
  assertEquals(output, source.replace("'old key'", '"new: key"'));
  assertEquals(parseYaml(output), { "new: key": "original", title: "ok" });
});

Deno.test("frontmatter document: only scalar and flow item opening quotes protect hashes", () => {
  const source = [
    'title: She said "hello # keep title',
    "subtitle: It said 'hello # keep subtitle",
    'quoted: "hello # text" # keep quoted',
    `tags: [she said "hello", 'literal # hash'] # keep tags`,
    'aliases: she said ["hello # keep aliases',
    "",
  ].join("\n");
  const document = parseFrontmatterDocument(source);
  assertEquals(document.entries.map(({ value }) => value), [
    { kind: "scalar", text: 'She said "hello' },
    { kind: "scalar", text: "It said 'hello" },
    { kind: "scalar", text: "hello # text" },
    { kind: "list", items: ['she said "hello"', "literal # hash"] },
    { kind: "scalar", text: 'she said ["hello' },
  ]);
  for (const entry of document.entries) {
    entry.value = { kind: "scalar", text: "edited" };
  }
  assertEquals(
    serializeFrontmatterDocument(document),
    [
      "title: edited # keep title",
      "subtitle: edited # keep subtitle",
      "quoted: edited # keep quoted",
      "tags: edited # keep tags",
      "aliases: edited # keep aliases",
      "",
    ].join("\n"),
  );
});

Deno.test("frontmatter document: removal owns only its span and additions separate lines", () => {
  const source =
    "# before\ntitle: original # owned\n# neighbor\nkeep: true\n# after";
  const document = parseFrontmatterDocument(source);
  document.entries.splice(0, 1);
  document.entries.push({
    key: "added",
    value: { kind: "list", items: ["true", "42", "a\nb"] },
  });
  const output = serializeFrontmatterDocument(document);
  assertEquals(
    output,
    '# before\n# neighbor\nkeep: true\n# after\nadded:\n- "true"\n- "42"\n- "a\\nb"',
  );
  assertEquals(parseYaml(output), {
    keep: true,
    added: ["true", "42", "a\nb"],
  });
});

Deno.test("frontmatter document: an indented standalone comment survives edit and removal of the previous property", () => {
  const tail = " # before status\nstatus: draft";
  const source = `title: x\n${tail}`;
  const document = parseFrontmatterDocument(source);
  assertEquals(document.entries, [
    { key: "title", value: { kind: "scalar", text: "x" } },
    { key: "status", value: { kind: "scalar", text: "draft" } },
  ]);
  assertEquals(serializeFrontmatterDocument(document), source);
  document.entries[0].value = { kind: "scalar", text: "edited" };
  assertEquals(
    serializeFrontmatterDocument(document),
    `title: edited\n${tail}`,
  );
  document.entries.splice(0, 1);
  assertEquals(serializeFrontmatterDocument(document), tail);
});

Deno.test("frontmatter document: a block scalar owns hash content up to its indentation boundary", () => {
  for (const header of ["|-", ">2", "|+2"]) {
    const tail = " # before status\nstatus: draft\n";
    const source = `description: ${header}\n  line\n  # content\n${tail}`;
    const document = parseFrontmatterDocument(source);
    assertEquals(serializeFrontmatterDocument(document), source);
    document.entries[0].key = "summary";
    const renamed = serializeFrontmatterDocument(document);
    assertEquals(renamed, source.replace("description:", "summary:"));
    assertEquals(parseYaml(renamed), {
      summary: parseYaml(source).description,
      status: "draft",
    });
    document.entries.splice(0, 1);
    assertEquals(serializeFrontmatterDocument(document), tail);
  }
});

Deno.test("frontmatter document: removal cannot transfer blank lines into a keep-chomp scalar", () => {
  for (
    const [header, originalBlank, exposedBlank] of [
      ["|+", "", "\n"],
      ["|2+ # keep", "\n", " \n\n"],
      [">+2", "\n", "\n"],
      ["&anchor |+", "\n", "\n"],
      ["|-", "", "\n"],
    ]
  ) {
    const scalar = `description: ${header}\n  line\n${originalBlank}`;
    const tail = "# tail\n\nkeep: yes\n";
    const source = `${scalar}remove: x\n${exposedBlank}${tail}`;
    const document = parseFrontmatterDocument(source);
    assertEquals(serializeFrontmatterDocument(document), source);
    document.entries.splice(1, 1);
    const output = serializeFrontmatterDocument(document);
    assertEquals(output, scalar + (header === "|-" ? exposedBlank : "") + tail);
    const { description, keep } = parseYaml(source);
    assertEquals(parseYaml(output), { description, keep });
  }

  const source = "description: |+\n  line\n # boundary\nremove: x\n\n# tail";
  const document = parseFrontmatterDocument(source);
  document.entries.splice(1, 1);
  const output = serializeFrontmatterDocument(document);
  assertEquals(output, source.replace("remove: x\n", ""));
  assertEquals(parseYaml(output), { description: "line\n" });
});

Deno.test("frontmatter document: removing a property preserves an explicit entry's trailing scalar", () => {
  for (
    const [explicit, value] of [
      ["? legacy\n: |+\n  line\n\n", "line\n\n"],
      ["? legacy\n:\n  detail: >+2\n    line\n\n", {
        detail: "line\n\n",
      }],
    ] as const
  ) {
    const tail = "    # standalone\n\nstatus: live\n";
    const source = `${explicit}remove: x\n\n${tail}`;
    const document = parseFrontmatterDocument(source);
    assertEquals(document.entries.map(({ key }) => key), ["remove", "status"]);
    assertEquals(serializeFrontmatterDocument(document), source);
    document.entries.shift();
    const output = serializeFrontmatterDocument(document);
    assertEquals(parseYaml(output), {
      legacy: value,
      status: "live",
    });
    assertEquals(output, `${explicit}# standalone\n\nstatus: live\n`);
  }
});

Deno.test("frontmatter document: removing a property preserves an opaque flow key's trailing scalar", () => {
  for (
    const [prefix, scalar, expected] of [
      [
        "",
        '["] one", two]: |+\n line\n\n',
        new Map<unknown, unknown>([[["] one", "two"], "line\n\n"]]),
      ],
      [
        "title: original\n",
        "{one: two}: &value >2+\n  line\n",
        new Map<unknown, unknown>([
          ["title", "original"],
          [new Map([["one", "two"]]), "line\n"],
        ]),
      ],
      [
        "meta:\n",
        "  [one, two]: |+\n    line\n",
        new Map<unknown, unknown>([
          ["meta", new Map([[["one", "two"], "line\n"]])],
        ]),
      ],
    ] as const
  ) {
    const source = `${prefix}${scalar}remove: x\n\nstatus: live\n`;
    const document = parseFrontmatterDocument(source);
    assertEquals(serializeFrontmatterDocument(document), source);
    assertEquals(document.entries.map(({ key }) => key), [
      ...(prefix ? [prefix.split(":")[0]] : []),
      "remove",
      "status",
    ]);
    document.entries = document.entries.filter(({ key }) => key !== "remove");
    const output = serializeFrontmatterDocument(document);
    expected.set("status", "live");
    assertEquals(output, `${prefix}${scalar}status: live\n`);
    assertEquals(parseYaml(output, { mapAsMap: true }), expected);
  }
});

Deno.test("frontmatter document: opaque mapping keys share block scalar boundary detection", () => {
  for (
    const [prefix, scalar] of [
      ["", "&key description: |+\n  line\n\n"],
      ["title: original\n", "&key description: |+\n  line\n\n"],
      ["", "&key description:\n  |+ # keep\n    line\n\n"],
      ["", '!!str &key "quoted: key": &value >+2 # keep\n  line\n\n'],
      ["", "? legacy\n: |+\n  line\n\n"],
      ["", "? legacy: |+2\n    line\n\n\n"],
      ["", "[one, two]: |+\n  line\n\n"],
      ["key: &anchor alias\n", "*anchor : |+\n  line\n\n"],
      ["meta:\n", "  &key description: |+\n    line\n\n"],
    ]
  ) {
    const source = `${prefix}${scalar}remove: x\n\nstatus: live\n`;
    const expected = parseYaml(source, { mapAsMap: true });
    expected.delete("remove");
    const document = parseFrontmatterDocument(source);
    assertEquals(serializeFrontmatterDocument(document), source);
    document.entries = document.entries.filter(({ key }) => key !== "remove");
    const output = serializeFrontmatterDocument(document);
    assertEquals(output, `${prefix}${scalar}status: live\n`);
    assertEquals(parseYaml(output, { mapAsMap: true }), expected);
  }
});

Deno.test("frontmatter document: removal cannot turn blank-line indentation into scalar text", () => {
  for (const ending of ["\n", "\r\n"]) {
    const scalar = ["description: |-", "  line", ""].join(ending);
    const source = scalar +
      ["remove: x", "  ", "    ", "  \t", "status: live"].join(ending);
    const document = parseFrontmatterDocument(source);
    assertEquals(serializeFrontmatterDocument(document), source);
    document.entries.splice(1, 1);
    const output = serializeFrontmatterDocument(document);
    assertEquals(parseYaml(output), { description: "line", status: "live" });
    assertEquals(output, scalar + ["  ", "", "", "status: live"].join(ending));
  }
});

Deno.test("frontmatter document: rewriting a scalar cannot absorb independent blank lines", () => {
  for (const ending of ["\n", "\r\n"]) {
    const source = ["description: |-", "  old", "", " ", "status: live"].join(
      ending,
    );
    const document = parseFrontmatterDocument(source);
    document.entries[0].value = { kind: "raw", text: ` |+${ending}  edited` };
    const output = serializeFrontmatterDocument(document);
    assertEquals(parseYaml(output), {
      description: "edited\n",
      status: "live",
    });
    assertEquals(
      output,
      ["description: |+", "  edited", "status: live"].join(ending),
    );
  }
});

Deno.test("frontmatter document: removing properties cannot turn a standalone comment into block scalar content", () => {
  for (const header of ["|", "|-", "|+", ">", ">-", ">+", ">2-"]) {
    const scalar = `description: ${header}\n  line\n`;
    const removed = "remove: x\nremove-too: y\n";
    for (const indent of [" ", "  ", "   "]) {
      const tail =
        `${indent}# comment text  \n    # second comment\nkeep: yes\n`;
      const source = scalar + removed + tail;
      const document = parseFrontmatterDocument(source);
      assertEquals(serializeFrontmatterDocument(document), source);
      document.entries.splice(1, 2);
      const output = serializeFrontmatterDocument(document);
      assertEquals(
        output,
        scalar + (indent.length < 2 ? tail : tail.trimStart()),
      );
      const { description, keep } = parseYaml(source);
      assertEquals(parseYaml(output), { description, keep });
    }
  }
});

Deno.test("frontmatter document: removal honors the rewritten raw scalar's indent across blank lines", () => {
  const source =
    "description: |-\r\n    original\r\n\r\nremove: x\r\n\r\n  # keep\r\nstatus: live";
  const document = parseFrontmatterDocument(source);
  document.entries[0].value = { kind: "raw", text: " >2-\r\n  edited" };
  document.entries.splice(1, 1);
  const output = serializeFrontmatterDocument(document);
  assertEquals(
    output,
    "description: >2-\r\n  edited\r\n\r\n\r\n# keep\r\nstatus: live",
  );
  assertEquals(parseYaml(output), { description: "edited", status: "live" });
});

Deno.test("frontmatter document: a root tag line preserves the block mapping and its edit point", () => {
  for (const tag of ["!!map", "!!map # type", "!<tag:yaml.org,2002:map>"]) {
    const source = `${tag}\nstatus: live`;
    const expected: FrontmatterEntry[] = [
      { key: "status", value: { kind: "scalar", text: "live" } },
    ];
    assertEquals(parseFrontmatter(source), expected);
    const document = parseFrontmatterDocument(source);
    assertEquals(document.canAddProperty, true);
    assertEquals(document.entries, expected);
    assertEquals(serializeFrontmatterDocument(document), source);
    document.entries[0].value = { kind: "scalar", text: "edited" };
    assertEquals(
      serializeFrontmatterDocument(document),
      `${tag}\nstatus: edited`,
    );
  }
});

Deno.test("frontmatter document: duplicate identities and unrecognized top-level syntax survive", () => {
  const source =
    "%YAML 1.2\n---\n# before\ntitle: first\ntitle: second\n? [complex, key]\n: opaque value\n";
  const document = parseFrontmatterDocument(source);
  assertEquals(serializeFrontmatterDocument(document), source);
  assertEquals(document.entries.map((entry) => entry.key), ["title", "title"]);
  document.entries[1].value = { kind: "scalar", text: "changed" };
  assertEquals(
    serializeFrontmatterDocument(document),
    source.replace("title: second", "title: changed"),
  );
  document.entries.splice(0, 1);
  assertEquals(
    serializeFrontmatterDocument(document),
    source.replace("title: first\n", "").replace(
      "title: second",
      "title: changed",
    ),
  );
});

Deno.test("frontmatter document: list mutation compares an independent original snapshot", () => {
  const source = "tags: [one, 'two words'] # chips\ntitle: original";
  const document = parseFrontmatterDocument(source);
  const value = document.entries[0].value;
  if (value.kind !== "list") throw new Error("Expected editable string list");
  value.items.push("three");
  assertEquals(
    serializeFrontmatterDocument(document),
    "tags: # chips\n- one\n- 'two words'\n- three\ntitle: original",
  );
  value.items.pop();
  assertEquals(serializeFrontmatterDocument(document), source);
  value.items.splice(0);
  assertEquals(parseYaml(serializeFrontmatterDocument(document)), {
    tags: [],
    title: "original",
  });
});

Deno.test("frontmatter document: blank-separated block list stays editable and untouched until changed", () => {
  const source =
    "title: original # keep\n# before tags\ntags:\n- one\n\n- two\n# after tags\nsummary: |\n  keep this\n";
  const document = parseFrontmatterDocument(source);
  const [title, tags] = document.entries;
  assertEquals(tags.value, { kind: "list", items: ["one", "two"] });
  title.value = { kind: "scalar", text: "changed" };
  const changedTitle = source.replace("title: original", "title: changed");
  assertEquals(serializeFrontmatterDocument(document), changedTitle);
  tags.value = { kind: "list", items: ["one", "two", "three"] };
  const output = serializeFrontmatterDocument(document);
  assertEquals(
    output,
    changedTitle.replace("- one\n\n- two", "- one\n- two\n- three"),
  );
  assertEquals(parseYaml(output), {
    title: "changed",
    tags: ["one", "two", "three"],
    summary: "keep this\n",
  });
});

Deno.test("frontmatter document: comment-separated sequence stays opaque as a whole", () => {
  for (const indent of ["", "  "]) {
    const sequence =
      `\n${indent}- one # item comment\n# between items\n${indent}# another comment\n${indent}- two`;
    const source = `tags:${sequence}\n# next property\ntitle: original\n`;
    const document = parseFrontmatterDocument(source);
    assertEquals(document.entries, [
      { key: "tags", value: { kind: "raw", text: sequence } },
      { key: "title", value: { kind: "scalar", text: "original" } },
    ]);
    document.entries[1].value = { kind: "scalar", text: "edited" };
    const output = serializeFrontmatterDocument(document);
    assertEquals(output, source.replace("title: original", "title: edited"));
    assertEquals(parseYaml(output), { tags: ["one", "two"], title: "edited" });
  }
});

Deno.test("frontmatter document: a standalone flow mapping has no insertion point", () => {
  for (
    const source of [
      "{title: original}",
      "--- {title: original}\n",
      "# note\n{\ntitle: original\n}\n",
      "!!map\n{title: original}\n",
      "plain YAML root # comment: not a mapping\n",
    ]
  ) {
    const document = parseFrontmatterDocument(source);
    assertEquals(document.canAddProperty, false);
    assertEquals(document.entries, []);
    document.entries.push({
      key: "added",
      value: { kind: "scalar", text: "new" },
    });
    assertEquals(serializeFrontmatterDocument(document), source);
  }
});

Deno.test("frontmatter roots classify a leading BOM without rewriting it", () => {
  for (
    const source of [
      "\uFEFF{title: original}",
      "\uFEFF{\ntitle: original\n}\n",
      "\uFEFF# comment: still a comment\n{\ntitle: original\n}\n",
    ]
  ) {
    const document = parseFrontmatterDocument(source);
    assertEquals(document.canAddProperty, false);
    assertEquals(document.entries, []);
    assertEquals(parseFrontmatter(source), []);
    document.entries.push({
      key: "added",
      value: { kind: "scalar", text: "new" },
    });
    assertEquals(serializeFrontmatterDocument(document), source);
  }
});

Deno.test("frontmatter document: adds only before the YAML document end marker", () => {
  for (
    const [source, expected] of [
      ["title: x\n...\n", "title: x\nadded: new\n...\n"],
      [
        "title: x\r\n... # end\r\n# tail",
        "title: x\r\nadded: new\r\n... # end\r\n# tail",
      ],
      ["", "added: new"],
      ["...\n", "added: new\n...\n"],
    ]
  ) {
    const document = parseFrontmatterDocument(source);
    assertEquals(serializeFrontmatterDocument(document), source);
    assertEquals(document.canAddProperty, true);
    document.entries.push({
      key: "added",
      value: { kind: "scalar", text: "new" },
    });
    const output = serializeFrontmatterDocument(document);
    assertEquals(output, expected);
    assertEquals(parseYaml(output), { ...parseYaml(source), added: "new" });
  }
});

Deno.test("frontmatter document: additions retain the existing final line terminator convention", () => {
  for (const ending of ["\n", "\r\n"]) {
    for (const finalEnding of ["", ending]) {
      const source = `keep: y${ending}title: x${finalEnding}`;
      const document = parseFrontmatterDocument(source);
      document.entries.push(
        { key: "extra", value: { kind: "scalar", text: "new" } },
        { key: "tags", value: { kind: "list", items: ["one", "two"] } },
      );
      assertEquals(
        serializeFrontmatterDocument(document),
        ["keep: y", "title: x", "extra: new", "tags:", "- one", "- two"].join(
          ending,
        ) + finalEnding,
      );
    }
  }
});

Deno.test("frontmatter document: new scalar and chip strings retain their type under YAML 1.1", () => {
  const words = [
    "y",
    "Y",
    "yes",
    "Yes",
    "YES",
    "n",
    "N",
    "no",
    "No",
    "NO",
    "on",
    "On",
    "ON",
    "off",
    "Off",
    "OFF",
    "null",
    "Null",
    "NULL",
    "~",
  ];
  const source =
    "%YAML 1.1\n---\nstatus: original\ntags: [NO, 'yes']\nkeep: off\n";
  const document = parseFrontmatterDocument(source);
  assertEquals(serializeFrontmatterDocument(document), source);
  const [status, tags] = document.entries;
  const added: FrontmatterEntry = {
    key: "added",
    value: { kind: "scalar", text: "on" },
  };
  document.entries.push(added);
  for (const text of words) {
    status.value = { kind: "scalar", text };
    tags.value = { kind: "list", items: ["NO", "yes", ...words] };
    const output = serializeFrontmatterDocument(document);
    assertEquals(
      output,
      `%YAML 1.1\n---\nstatus: "${text}"\ntags:\n- NO\n- 'yes'\n` +
        words.map((word) => `- "${word}"\n`).join("") +
        'keep: off\nadded: "on"\n',
    );
    assertEquals(parseYaml(output), {
      status: text,
      tags: [false, "yes", ...words],
      keep: false,
      added: "on",
    });
  }
});

Deno.test("frontmatter document: new and edited YAML 1.1 integer strings stay strings", () => {
  const source =
    "%YAML 1.1\n---\nstatus: original\ntags: [project]\nlegacy: 0b101\n0744: original\n";
  const document = parseFrontmatterDocument(source);
  const [status, tags] = document.entries;
  const numbers = ["0b101", "-0b1_01", "0b_101", "1:02:03", "0:30", "0755"];
  status.key = "1:02:03";
  status.value = { kind: "scalar", text: "0b101" };
  tags.value = { kind: "list", items: ["project", ...numbers] };
  document.entries.push(
    { key: "0b101", value: { kind: "scalar", text: "0755" } },
    { key: "-priority", value: { kind: "scalar", text: "high" } },
  );
  const output = serializeFrontmatterDocument(document);
  assertEquals(
    output,
    '%YAML 1.1\n---\n"1:02:03": "0b101"\ntags:\n- project\n' +
      numbers.map((value) => `- "${value}"\n`).join("") +
      'legacy: 0b101\n0744: original\n"0b101": "0755"\n-priority: high\n',
  );
  assertEquals(
    parseYaml(output, { mapAsMap: true }),
    new Map<unknown, unknown>([
      ["1:02:03", "0b101"],
      ["tags", ["project", ...numbers]],
      ["legacy", 5],
      [484, "original"],
      ["0b101", "0755"],
      ["-priority", "high"],
    ]),
  );
});

Deno.test("frontmatter document: plain key colons are distinct from the mapping separator", () => {
  const source = "og:title: social\ntitle:\toriginal\na:b:c:\ntrailing:: yes\n";
  const document = parseFrontmatterDocument(source);
  assertEquals(document.canAddProperty, true);
  assertEquals(document.entries, [
    { key: "og:title", value: { kind: "scalar", text: "social" } },
    { key: "title", value: { kind: "scalar", text: "original" } },
    { key: "a:b:c", value: { kind: "scalar", text: "" } },
    { key: "trailing:", value: { kind: "scalar", text: "yes" } },
  ]);
  document.entries[1].value = { kind: "scalar", text: "edited" };
  document.entries.push({
    key: "added",
    value: { kind: "scalar", text: "new" },
  });
  const output = serializeFrontmatterDocument(document);
  assertEquals(
    output,
    "og:title: social\ntitle: edited\na:b:c:\ntrailing:: yes\nadded: new\n",
  );
  assertEquals(parseYaml(output), {
    "og:title": "social",
    title: "edited",
    "a:b:c": null,
    "trailing:": "yes",
    added: "new",
  });
});

Deno.test("frontmatter document: plain keys starting with a YAML indicator stay editable", () => {
  const source =
    "# before\n-priority: high # keep\n?review: pending\nsummary: |\n  keep this\n";
  const document = parseFrontmatterDocument(source);
  const [priority, review] = document.entries;
  assertEquals([priority, review], [
    { key: "-priority", value: { kind: "scalar", text: "high" } },
    { key: "?review", value: { kind: "scalar", text: "pending" } },
  ]);
  priority.value = { kind: "scalar", text: "low" };
  review.value = { kind: "scalar", text: "ready" };
  const output = serializeFrontmatterDocument(document);
  assertEquals(
    output,
    source.replace("-priority: high", "-priority: low").replace(
      "?review: pending",
      "?review: ready",
    ),
  );
  assertEquals(parseYaml(output), {
    "-priority": "low",
    "?review": "ready",
    summary: "keep this\n",
  });
});

Deno.test("frontmatter subset: unsupported syntax is raw with exact after-colon whitespace", () => {
  for (
    const raw of [
      " |",
      " >-",
      " &a value",
      " *a",
      " !tag value",
      " {a: true}",
      ' "unsupported\\x41"',
      " [one, [two]]",
      " [one, true]",
      " [one, 42]",
      "\n  - one\n  - - two",
    ]
  ) {
    const source = `key:${raw}`;
    const document = parseFrontmatterDocument(source);
    assertEquals(document.entries, [{
      key: "key",
      value: { kind: "raw", text: raw },
    }]);
    assertEquals(serializeFrontmatterDocument(document), source);
  }
});

Deno.test("frontmatter: typed list items project as text without changing editable YAML", () => {
  for (const raw of [" [2024, project]", "\n  - 2024\n  - project"]) {
    const source = `tags:${raw}\ntitle: original\n`;
    assertEquals(parseFrontmatter(source)[0].value, {
      kind: "list",
      items: ["2024", "project"],
    });
    const document = parseFrontmatterDocument(source);
    assertEquals(document.entries[0].value, { kind: "raw", text: raw });
    document.entries[1].value = { kind: "scalar", text: "edited" };
    const output = serializeFrontmatterDocument(document);
    assertEquals(output, source.replace("title: original", "title: edited"));
    assertEquals(parseYaml(output), {
      tags: [2024, "project"],
      title: "edited",
    });
  }
});

Deno.test("frontmatter: unsupported quoted list escapes project as text and stay opaque to editing", () => {
  for (
    const raw of [
      ' ["a\\x41", project]',
      '\n  - "a\\x41"\n  - project',
    ]
  ) {
    const source = `tags:${raw}\ntitle: original\n`;
    assertEquals(parseFrontmatter(source)[0].value, {
      kind: "list",
      items: ["a\\x41", "project"],
    });
    const document = parseFrontmatterDocument(source);
    assertEquals(document.entries[0].value, { kind: "raw", text: raw });
    document.entries[1].value = { kind: "scalar", text: "edited" };
    const output = serializeFrontmatterDocument(document);
    assertEquals(output, source.replace("title: original", "title: edited"));
    assertEquals(parseYaml(output), {
      tags: ["aA", "project"],
      title: "edited",
    });
  }
});

Deno.test("frontmatter subset: quoted escapes and scalar lists have independent string meaning", () => {
  const entries = [
    {
      key: "unsafe: key",
      value: { kind: "scalar" as const, text: 'a\n\t\r\u0000\u0085\u2028\\"b' },
    },
    {
      key: "tags",
      value: {
        kind: "list" as const,
        items: ["false", "1.5", "~", "0xFF", "a, b", "it's fine"],
      },
    },
  ];
  const output = serializeFrontmatter(entries);
  assertEquals(parseYaml(output), {
    "unsafe: key": entries[0].value.text,
    tags: entries[1].value.items,
  });
  const document = parseFrontmatterDocument(output);
  assertEquals(document.entries, [entries[1]]);
  assertEquals(serializeFrontmatterDocument(document), output);
});

Deno.test("frontmatter document: empty source and trailing trivia retain their own custody", () => {
  for (
    const source of [
      "",
      "# only a comment\r\n",
      "unsupported syntax\n",
      "title: x\n\n# tail\n",
    ]
  ) {
    const document = parseFrontmatterDocument(source);
    assertEquals(serializeFrontmatterDocument(document), source);
    document.entries.length = 0;
    assertEquals(
      serializeFrontmatterDocument(document),
      source.replace("title: x\n", ""),
    );
  }
});

Deno.test("frontmatter roots recognize anchors with or without a tag", () => {
  const expected: FrontmatterEntry[] = [
    { key: "status", value: { kind: "scalar", text: "live" } },
  ];
  for (const properties of ["&root", "!!map &root", "&root !!map"]) {
    const source = `${properties} # root\nstatus: live\n`;
    const document = parseFrontmatterDocument(source);
    assertEquals(parseFrontmatter(source), expected);
    assertEquals(document.entries, expected);
    assertEquals(document.canAddProperty, true);
    document.entries[0].value = { kind: "scalar", text: "edited" };
    const output = serializeFrontmatterDocument(document);
    assertEquals(output, source.replace("live", "edited"));
    assertEquals(parseYaml(output), { status: "edited" });

    for (
      const flow of [
        `${properties} {status: live}\n`,
        `${properties} # root\n{\nstatus: live\n}\n`,
      ]
    ) {
      const flowDocument = parseFrontmatterDocument(flow);
      assertEquals(parseFrontmatter(flow), []);
      assertEquals(flowDocument.entries, []);
      assertEquals(flowDocument.canAddProperty, false);
      assertEquals(serializeFrontmatterDocument(flowDocument), flow);
    }
  }
});

Deno.test("frontmatter flow roots recognize opening quotes after node properties", () => {
  for (
    const properties of ["!!str", "&value", "&value !!str", "!!str &value"]
  ) {
    for (const quote of ['"', "'"]) {
      const flow = `{status: ${properties} ${quote}} live${quote}}`;
      assertEquals(parseYaml(flow), { status: "} live" });
      assertEquals(parseFrontmatter(flow), []);
      const sequence = `[${properties} ${quote}] inside${quote}]`;
      assertEquals(parseFrontmatter(sequence), []);
      assertEquals(parseFrontmatter(`${sequence}: legacy\nstatus: live`), [
        { key: sequence, value: { kind: "scalar", text: "legacy" } },
        { key: "status", value: { kind: "scalar", text: "live" } },
      ]);
    }
  }
});

Deno.test("frontmatter document: removal preserves nested keep-chomp and its original blanks", () => {
  for (const header of ["|+", ">+2", "&more |2+ # keep"]) {
    const nested =
      `meta:\n  details:\n    description: ${header}\n      line\n\n`;
    const tail = "  # standalone\n\nstatus: live\n";
    const source = `${nested}remove: x\n \n\n${tail}`;
    const document = parseFrontmatterDocument(source);
    assertEquals(serializeFrontmatterDocument(document), source);
    document.entries.splice(1, 1);
    const output = serializeFrontmatterDocument(document);
    assertEquals(output, nested + tail);
    assertEquals(parseYaml(output), {
      meta: { details: { description: "line\n\n" } },
      status: "live",
    });
  }

  const nested = "meta:\n  description: |+\n    line\n  other: x\n";
  const document = parseFrontmatterDocument(
    `${nested}remove: x\n\nstatus: live`,
  );
  document.entries.splice(1, 1);
  assertEquals(
    serializeFrontmatterDocument(document),
    `${nested}\nstatus: live`,
  );
});

Deno.test("frontmatter document: renamed and added keys use the plain-key grammar", () => {
  const source = "priority: high # keep\nreview: pending\n";
  const document = parseFrontmatterDocument(source);
  document.entries[0].key = "-priority";
  document.entries[1].key = "?review";
  document.entries[1].value = { kind: "scalar", text: "ready" };
  document.entries.push(
    { key: "-added", value: { kind: "scalar", text: "new" } },
    { key: "?added", value: { kind: "scalar", text: "new" } },
    { key: "new: key", value: { kind: "scalar", text: "new" } },
  );
  const output = serializeFrontmatterDocument(document);
  assertEquals(
    output,
    '-priority: high # keep\n?review: ready\n-added: new\n?added: new\n"new: key": new\n',
  );
  assertEquals(parseFrontmatter(output).slice(0, 4).map(({ key }) => key), [
    "-priority",
    "?review",
    "-added",
    "?added",
  ]);
  assertEquals(parseYaml(output), {
    "-priority": "high",
    "?review": "ready",
    "-added": "new",
    "?added": "new",
    "new: key": "new",
  });
});

Deno.test("frontmatter document: distinct spellings of the same decoded list item are source-only", () => {
  for (
    const raw of [
      ' ["a\\u0041", aA, project]',
      '\n  - "a\\u0041"\n  - aA\n  - project',
    ]
  ) {
    const source = `tags:${raw}\nstatus: live\n`;
    const document = parseFrontmatterDocument(source);
    assertEquals(document.entries[0].value, { kind: "raw", text: raw });
    assertEquals(serializeFrontmatterDocument(document), source);
    document.entries[1].value = { kind: "scalar", text: "edited" };
    const output = serializeFrontmatterDocument(document);
    assertEquals(output, `tags:${raw}\nstatus: edited\n`);
    assertEquals(parseFrontmatter(output)[0], {
      key: "tags",
      value: { kind: "list", items: ["a\\u0041", "aA", "project"] },
    });
    assertEquals(parseYaml(output), {
      tags: ["aA", "aA", "project"],
      status: "edited",
    });
  }
});

Deno.test("frontmatter document: editing a list keeps unambiguous item spellings", () => {
  for (
    const raw of [
      ' ["a\\u0041", "a\\u0041", "a\\u004b", project]',
      '\n  - "a\\u0041"\n  - "a\\u0041"\n  - "a\\u004b"\n  - project',
    ]
  ) {
    const source = `tags:${raw}\n`;
    const document = parseFrontmatterDocument(source);
    const value = document.entries[0].value;
    if (value.kind !== "list") throw new Error("Expected editable string list");
    value.items.splice(0, 1);
    value.items.push("extra");
    const output = serializeFrontmatterDocument(document);
    assertEquals(
      output,
      'tags:\n- "a\\u0041"\n- "a\\u004b"\n- project\n- extra\n',
    );
    assertEquals(parseFrontmatter(output), [{
      key: "tags",
      value: {
        kind: "list",
        items: ["a\\u0041", "a\\u004b", "project", "extra"],
      },
    }]);
    assertEquals(parseYaml(output), {
      tags: ["aA", "aK", "project", "extra"],
    });
  }
});

Deno.test("frontmatter document: a rewritten scalar outdents only an exposed standalone comment", () => {
  for (const indent of [" ", "  ", "   "]) {
    const tail = `${indent}# first  \r\n    # second\r\nstatus: live`;
    const source = `description: |4-\r\n    original\r\n\r\n${tail}`;
    const document = parseFrontmatterDocument(source);
    document.entries[0].value = { kind: "raw", text: " >2-\r\n  edited" };
    const output = serializeFrontmatterDocument(document);
    assertEquals(
      output,
      `description: >2-\r\n  edited\r\n\r\n${
        indent.length < 2 ? tail : tail.trimStart()
      }`,
    );
    assertEquals(parseYaml(output), { description: "edited", status: "live" });
  }
});
