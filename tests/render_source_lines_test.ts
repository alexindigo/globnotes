// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import { createMarkdown } from "../server/render/markdown.ts";
import {
  sourceLineOwners,
  tagSourceLine,
} from "../server/render/source_lines.ts";

Deno.test("source lines: reserve original block tokens before nested same-line tokens", () => {
  const tokens = createMarkdown().parse(
    "- first\n- second\n  - nested\n\n> quote\n",
    {},
  );
  const owners = sourceLineOwners(tokens);
  assertEquals([...owners].map(([token, line]) => [token.type, line]), [
    ["bullet_list_open", 0],
    ["list_item_open", 1],
    ["bullet_list_open", 2],
    ["blockquote_open", 4],
  ]);
  assertStrictEquals([...owners.keys()][0], tokens[0]);
  assertEquals(
    owners.has(tokens.find((token) => token.type === "inline")!),
    false,
  );
  assertEquals(
    owners.has(tokens.find((token) => token.type === "list_item_open")!),
    false,
  );
  assertEquals(sourceLineOwners([]).size, 0);
});

Deno.test("source lines: frontmatter producer maps its whole source span", () => {
  for (const ending of ["\n", "\r\n"]) {
    const tokens = createMarkdown().parse(
      ["---", "title: Doc", "---", "body"].join(ending),
      {},
    );
    assertEquals(tokens[0].map, [0, 3]);
    assertEquals(
      [...sourceLineOwners(tokens)].map(([token, line]) => [token.type, line]),
      [
        ["front_matter", 0],
        ["paragraph_open", 3],
      ],
    );
  }
});

Deno.test("source lines: eligibility excludes inline, non-block and closing mapped tokens", () => {
  const tokens = createMarkdown().parse("one\n\ntwo", {});
  tokens[0].block = false;
  tokens[2].map = [0, 1];
  // Inline/closing tokens cannot take a start whose opening token is ineligible.
  assertEquals(
    [...sourceLineOwners(tokens)].map(([token, line]) => [token.type, line]),
    [
      ["paragraph_open", 2],
    ],
  );
  // Children use the same reservation set and original objects.
  tokens[0].children = [tokens[3]];
  const owners = sourceLineOwners(tokens);
  assertEquals(owners.size, 1);
  assertStrictEquals([...owners.keys()][0], tokens[3]);
});

Deno.test("source lines: final output placement preserves bytes and first-root structure", () => {
  const attrs = ' data-source-line="4" data-line="L5"';
  const cases = [
    ["<p>one</p><p>two</p>", `<p${attrs}>one</p><p>two</p>`],
    [
      ' \n<!-- <fake> -->\n<X-Panel title="> <wrong>">body</X-Panel>',
      ` \n<!-- <fake> -->\n<X-Panel${attrs} title=\"> <wrong>\">body</X-Panel>`,
    ],
    [
      `<p title='> data-source-line="7"' data-lineage="test">body</p>`,
      `<p${attrs} title='> data-source-line="7"' data-lineage="test">body</p>`,
    ],
    [
      '<pre title=">" data-source-line="6" data-line="L7"><code>x</code></pre>',
      `<div${attrs}><pre title=">" data-source-line="6" data-line="L7"><code>x</code></pre></div>`,
    ],
    [
      "<pre DATA-LINE=L7>code</pre>",
      `<div${attrs}><pre DATA-LINE=L7>code</pre></div>`,
    ],
    [
      "<!DOCTYPE html PUBLIC '><fake>'>\n<SECTION>body</SECTION>",
      `<!DOCTYPE html PUBLIC '><fake>'>\n<SECTION${attrs}>body</SECTION>`,
    ],
    [
      '<?probe value="<fake>"?>\n<svg:path/>',
      `<?probe value="<fake>"?>\n<svg:path${attrs}/>`,
    ],
    ["prefix <EM>body</EM>", `prefix <EM${attrs}>body</EM>`],
    ["text &lt;only&gt;\n", `<span${attrs}>text &lt;only&gt;\n</span>`],
    [" <!-- lead --> text", `<span${attrs}> <!-- lead --> text</span>`],
    ["", ""],
    [" \n\t", " \n\t"],
    [" <!-- <fake> -->\n<!DOCTYPE html>", " <!-- <fake> -->\n<!DOCTYPE html>"],
  ];
  for (const [html, expected] of cases) {
    assertEquals(tagSourceLine(html, 4), expected, html);
    assertEquals(tagSourceLine(html, undefined), html);
  }
  assertEquals(
    tagSourceLine("<p>zero</p>", 0),
    '<p data-source-line="0" data-line="L1">zero</p>',
  );
});
