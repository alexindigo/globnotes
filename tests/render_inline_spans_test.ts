// SPDX-License-Identifier: LGPL-3.0-only

import { assertEquals } from "@std/assert";
import { createMarkdown } from "../server/render/markdown.ts";
import {
  inlineSpanEnd,
  installInlineSpans,
  tokenizeInlineSpan,
} from "../server/render/inline_spans.ts";
import {
  inlineSpanDeclaration,
  isInlineTerminator,
  matches,
} from "../server/render/selectors.ts";

const mark = {
  info: "==",
  open: "==",
  close: "==",
  multiline: false,
  allowEmpty: false,
};
const comment = {
  info: "%%",
  open: "%%",
  close: "%%",
  multiline: true,
  allowEmpty: true,
};

Deno.test("inline spans: declarations validate the parser boundary and remain inert when malformed", () => {
  const valid = { node: "inline_span", language: "==", span: mark };
  assertEquals(inlineSpanDeclaration(valid), mark);
  const invalid = [
    null,
    {},
    { ...valid, node: "text" },
    { ...valid, language: 1 },
    { ...valid, language: " " },
    { ...valid, span: null },
    { ...valid, span: { ...mark, open: "" } },
    { ...valid, span: { ...mark, open: "letters" } },
    { ...valid, span: { ...mark, close: "" } },
    { ...valid, span: { ...mark, multiline: "yes" } },
    { ...valid, span: { ...mark, allowEmpty: undefined } },
  ];
  assertEquals(invalid.map(inlineSpanDeclaration), invalid.map(() => null));
  assertEquals(
    matches({ ...valid, span: null }, {
      type: "inline_span",
      info: "==",
      text: "body",
    }),
    false,
  );
  assertEquals(
    matches(valid, { type: "inline_span", info: "==", text: "body" }),
    true,
  );
  assertEquals(["%", "=", "<", "a", "", "%%"].map(isInlineTerminator), [
    true,
    true,
    true,
    false,
    false,
    false,
  ]);
});

Deno.test("inline spans: language padding does not affect token identity or selector matching", () => {
  for (const language of [" mark ", "mark"]) {
    const selector = { node: "inline_span", language, span: mark };
    const declaration = inlineSpanDeclaration(selector)!;
    assertEquals(declaration.info, "mark");
    const md = createMarkdown();
    installInlineSpans(md, [declaration]);
    const [open, , close] = md.parseInline("==body==", {})[0].children!;
    assertEquals([open.info, close.info], ["mark", "mark"]);
    const node = { type: "inline_span", info: open.info, text: "body" };
    assertEquals(matches(selector, node), true);
    assertEquals(matches({ node: "inline_span", language }, node), true);
  }
});

Deno.test("inline spans: scanner restores position, skips syntax and rejects skipped newlines", () => {
  const md = createMarkdown();
  installInlineSpans(md, [mark, comment]);
  for (
    const [source, end] of [
      ["==a `==` b==", 10],
      ["==a \\== b==", 9],
      ['==a <i title="==">b</i>==', 23],
      ["==[a](https://example.com/==)==", 29],
      ["==`a\nb`==", -1],
      ["==[a\nb](x)==", -1],
      ["==a\nb==", -1],
      ["====", -1],
      ["==missing", -1],
    ] as const
  ) {
    const state = new md.inline.State(source, md, {}, []);
    assertEquals(inlineSpanEnd(state, mark), end, source);
    assertEquals(state.pos, 0, source);
    assertEquals(state.tokens, [], source);
  }
  const textCloser = { ...mark, open: "%{", close: "END" };
  const state = new md.inline.State("%{bodyEND", md, {}, []);
  assertEquals(inlineSpanEnd(state, textCloser), 6);
});

Deno.test("inline spans: silent and real rules share endpoints and retain same-state link/depth context", () => {
  const md = createMarkdown();
  installInlineSpans(md, [mark, comment]);
  const source = "==*one* [two](x)== tail";
  const silent = new md.inline.State(source, md, {}, []);
  assertEquals(tokenizeInlineSpan(silent, true, [mark]), true);
  assertEquals([silent.pos, silent.level, silent.tokens], [18, 0, []]);
  // markdown-it tracks link depth at runtime; its public types omit it.
  const real = new md.inline.State(source, md, {}, []) as
    & InstanceType<typeof md.inline.State>
    & { linkLevel: number };
  real.linkLevel = 1;
  assertEquals(tokenizeInlineSpan(real, false, [mark]), true);
  assertEquals([real.pos, real.posMax, real.level, real.linkLevel], [
    18,
    source.length,
    0,
    1,
  ]);
  assertEquals([
    real.tokens[0].type,
    real.tokens[0].content,
    real.tokens.at(-1)?.type,
  ], ["inline_span_open", "*one* [two](x)", "inline_span_close"]);
  const bounded = new md.inline.State("==x==", md, {}, []);
  bounded.level =
    (md.options as typeof md.options & { maxNesting: number }).maxNesting;
  assertEquals(tokenizeInlineSpan(bounded, false, [mark]), false);
  assertEquals([bounded.pos, bounded.tokens], [0, []]);
});

Deno.test("inline spans: normal postprocessing, literal defaults and parser isolation", () => {
  const md = createMarkdown();
  installInlineSpans(md, [mark, comment]);
  const tokens = md.parseInline("==**bold** ~~gone~~==", {})[0].children!;
  assertEquals(
    tokens.filter((token) => token.type !== "text").map((token) => token.type),
    [
      "inline_span_open",
      "strong_open",
      "strong_close",
      "s_open",
      "s_close",
      "inline_span_close",
    ],
  );
  assertEquals(
    md.renderInline("==**bold** ~~gone~~=="),
    "==<strong>bold</strong> <s>gone</s>==",
  );
  assertEquals(md.renderInline("%%==*nested*==%%"), "%%==<em>nested</em>==%%");
  assertEquals(md.renderInline("==`a\nb`=="), "==<code>a b</code>==");
  assertEquals(
    md.renderInline("\\==literal== `%%code%%`"),
    "==literal== <code>%%code%%</code>",
  );
  const plain = createMarkdown();
  assertEquals(
    plain.parseInline("==x==", {})[0].children!.map((token) => token.type),
    ["text"],
  );
  const escaped = createMarkdown();
  installInlineSpans(escaped, [{ ...mark, open: "%<", close: ">" }]);
  assertEquals(escaped.renderInline("%<*x*>"), "%&lt;<em>x</em>&gt;");
  (md.options as typeof md.options & { maxNesting: number }).maxNesting = 1;
  assertEquals(md.renderInline("%%==*x*==%%"), "%%==*x*==%%");
});
