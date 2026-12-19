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

Deno.test("frontmatter: nonbreaking spaces are scalar content, not YAML separation", () => {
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
  assertEquals(parseFrontmatter(source), expected);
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
    `tags: [she said "hello, 'literal # hash'] # keep tags`,
    'aliases: she said ["hello # keep aliases',
    "",
  ].join("\n");
  const document = parseFrontmatterDocument(source);
  assertEquals(document.entries.map(({ value }) => value), [
    { kind: "scalar", text: 'She said "hello' },
    { kind: "scalar", text: "It said 'hello" },
    { kind: "scalar", text: "hello # text" },
    { kind: "list", items: ['she said "hello', "literal # hash"] },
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
    "tags: # chips\n- one\n- two words\n- three\ntitle: original",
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
  for (const raw of [" [2024, project] # keep", "\n  - 2024\n  - project"]) {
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
      ' ["a\\x41", project] # keep',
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
  assertEquals(parseFrontmatter(output), entries);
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
