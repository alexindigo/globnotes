import { testMetadata, testServices } from "./helpers/environment.ts";
// SPDX-License-Identifier: LGPL-3.0-only
import { publicScenario } from "./helpers/fixture_scenarios.ts";

/**
 * Render pipeline tests — markdown-it default rendering (no plugins),
 * the five default worker plugins, vault plugin dispatch, plugins.json
 * ordering, and the render endpoint end-to-end.
 */

import { gatedNotes } from "./helpers/storage.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";
import { GlobalConfig } from "./helpers/config.ts";
import { FileServing } from "../server/files/file_serving.ts";
import { FileSystemNotes } from "../server/notes/file_system.ts";
import type { PluginManager } from "../server/plugins/manager.ts";
import { createPluginManager } from "./helpers/plugin_manager.ts";
import { renderMarkdown } from "../server/render/pipeline.ts";
import { initState } from "../server/state.ts";
import { Fts5Indexer } from "../server/search/fts5.ts";
import { bootServer } from "./helpers/boot.ts";
import { fixtureAdmin } from "./helpers/fixture_http.ts";
import { testEnvironment } from "./helpers/environment.ts";
import { vaultLayout, vaultUrls } from "../shared/vault_urls.ts";

function setupState(vault: string, plugins: PluginManager | null): void {
  const env = testEnvironment({
    GLOBNOTES_GLOBNOTES_PATH: vault,
    fixtureScenario: publicScenario(),
  });
  const config = new GlobalConfig(env);
  initState(
    config,
    null,
    gatedNotes(new FileSystemNotes(vault, {}, testServices(env).notes)),
    new Fts5Indexer(testMetadata(vault), testServices(env).index),
    new FileServing(vault),
    plugins,
  );
}

Deno.test("render: an ordered list keeps the number it starts at", async () => {
  const vault = await Deno.makeTempDir();
  try {
    setupState(vault, null);
    assertEquals(
      await renderMarkdown("3. three"),
      `<ol data-source-line="0" data-line="L1" start="3"><li><p>three</p>\n</li>\n</ol>\n`,
    );
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("render: default markdown-it output (no plugins)", async () => {
  const vault = await Deno.makeTempDir();
  try {
    setupState(vault, null);

    // Rendered lines carry view-mode line identities: data-source-line
    // (rendered-line → source-line map) + data-line (the L link form).
    // For headings the id attribute is injected before the line tags.
    assertEquals(
      await renderMarkdown("# Hello World\n\nSome *text*."),
      `<h1 data-source-line="0" data-line="L1" id="hello-world">Hello World</h1>\n` +
        `<p data-source-line="2" data-line="L3">Some <em>text</em>.</p>\n`,
    );

    // Prism highlight for known languages.
    const fenced = await renderMarkdown("```js\nlet x = 1;\n```");
    assertStringIncludes(fenced, `class="language-js"`);
    assertStringIncludes(fenced, "token");

    // Unknown language → escaped plain.
    const plain = await renderMarkdown("```nope\n<a>\n```");
    assertStringIncludes(plain, "&lt;a&gt;");

    // Front matter box.
    const fm = await renderMarkdown("---\ntitle: Doc\n---\nbody");
    assertStringIncludes(
      fm,
      `<div data-source-line="0" data-line="L1" class="front-matter">`,
    );
    assertStringIncludes(fm, "title: Doc");
    assertStringIncludes(fm, '<p data-source-line="3" data-line="L4">body</p>');

    // Raw HTML passes through; linkify on.
    assertStringIncludes(
      await renderMarkdown("<span>x</span> https://example.com"),
      '<span>x</span> <a href="https://example.com">',
    );
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("render: recursive default blocks have unique source starts", async () => {
  const vault = await Deno.makeTempDir();
  try {
    setupState(vault, null);
    assertEquals(
      await renderMarkdown("- first\n- second\n  - nested\n\n> quote\n"),
      '<ul data-source-line="0" data-line="L1"><li><p>first</p>\n</li>\n' +
        '<li data-source-line="1" data-line="L2"><p>second</p>\n' +
        '<ul data-source-line="2" data-line="L3"><li><p>nested</p>\n</li>\n</ul>\n</li>\n</ul>\n' +
        '<blockquote data-source-line="4" data-line="L5"><p>quote</p>\n</blockquote>\n',
    );
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("render: a list with long numbers gets the indent they need", async () => {
  const vault = await Deno.makeTempDir();
  try {
    setupState(vault, null);
    assertEquals(
      await renderMarkdown("2024. year\n"),
      '<ol data-source-line="0" data-line="L1" start="2024" ' +
        'style="--list-indent: calc(4ch + 12px)"><li><p>year</p>\n</li>\n</ol>\n',
    );
    // The longest number counts, and only the list's own items.
    const lists = await renderMarkdown(
      "999. a\n     1. b\n     2. c\n1000. d\n\ntext\n\n998. e\n     - f\n     - g\n999. h\n",
    );
    assertEquals(lists.match(/<ol[^>]*>/g), [
      '<ol data-source-line="0" data-line="L1" start="999" style="--list-indent: calc(4ch + 12px)">',
      '<ol data-source-line="1" data-line="L2">',
      '<ol data-source-line="7" data-line="L8" start="998">',
    ]);
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("render: task items get a disabled checkbox, other brackets stay text", async () => {
  const vault = await Deno.makeTempDir();
  try {
    setupState(vault, null);
    const box = '<input class="task-list-checkbox" type="checkbox" disabled=""';
    assertEquals(
      await renderMarkdown("- [ ] open **now**\n  1. [x] done\n- [ ]\n"),
      '<ul data-source-line="0" data-line="L1"><li class="task-list-item">' +
        `<p>${box}>open <strong>now</strong></p>\n` +
        '<ol data-source-line="1" data-line="L2"><li class="task-list-item">' +
        `<p>${box} checked="">done</p>\n</li>\n</ol>\n</li>\n` +
        '<li data-source-line="2" data-line="L3"><p>[ ]</p>\n</li>\n</ul>\n',
    );
    assertEquals(
      await renderMarkdown("[ ] not in a list"),
      '<p data-source-line="0" data-line="L1">[ ] not in a list</p>\n',
    );
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("render: default plugins", async (t) => {
  const vault = await Deno.makeTempDir();
  try {
    const manager = createPluginManager(vault, undefined, 1);
    setupState(vault, manager);
    try {
      await t.step("comments stripped, fences untouched", async () => {
        const html = await renderMarkdown(
          "shown %%hidden%% text\n\n```\n%%kept%%\n```",
        );
        assertStringIncludes(html, "shown  text");
        assert(!html.includes("hidden"));
        assertStringIncludes(html, "%%kept%%");
      });

      await t.step("embeds", async () => {
        const html = await renderMarkdown(
          "![[img.png]] and ![[doc.pdf|The Doc]]",
        );
        assertStringIncludes(html, '<img src="img.png"');
        assertStringIncludes(html, '<a href="doc.pdf">The Doc</a>');
      });

      await t.step("embed inside code span is NOT transformed", async () => {
        const html = await renderMarkdown("`![[img.png]]`");
        assert(!html.includes("<img"));
      });

      await t.step("mark", async () => {
        const html = await renderMarkdown("a ==b== c");
        assertStringIncludes(html, "a <mark>b</mark> c");
      });

      await t.step("mark respects native link labels", async () => {
        for (
          const [source, inner] of [
            [
              "[==label](Note) outside==",
              '<a href="Note">==label</a> outside==',
            ],
            ["[==inside==](Note)", '<a href="Note"><mark>inside</mark></a>'],
            ["==[whole](Note)==", '<mark><a href="Note">whole</a></mark>'],
            [
              "[==[literal] and \\] inside==](Note)",
              '<a href="Note"><mark>[literal] and ] inside</mark></a>',
            ],
          ]
        ) {
          assertEquals(
            await renderMarkdown(source),
            `<p data-source-line="0" data-line="L1">${inner}</p>\n`,
            source,
          );
        }
      });

      await t.step("mark linkifies URLs within its body", async () => {
        for (
          const [source, inner] of [
            [
              "==https://example.com/path==",
              '<mark><a href="https://example.com/path">https://example.com/path</a></mark>',
            ],
            [
              "==visit https://example.com/a?x=1==",
              '<mark>visit <a href="https://example.com/a?x=1">https://example.com/a?x=1</a></mark>',
            ],
          ]
        ) {
          assertEquals(
            await renderMarkdown(source),
            `<p data-source-line="0" data-line="L1">${inner}</p>\n`,
            source,
          );
        }
      });

      await t.step(
        "paired spans preserve complete formatted bodies and syntax controls",
        async () => {
          const cases = [
            [
              "before %%*hidden* and [link](target)\nnext%% after",
              "before  after",
            ],
            [
              "==**bold** and *soft* and ~~gone~~==",
              "<mark><strong>bold</strong> and <em>soft</em> and <s>gone</s></mark>",
            ],
            ["==[label](target)==", '<mark><a href="target">label</a></mark>'],
            ["[==label==](target)", '<a href="target"><mark>label</mark></a>'],
            [
              '==`==` and <i title="==">html</i>==',
              '<mark><code>==</code> and <i title="==">html</i></mark>',
            ],
            [
              "==[label](target/==)==",
              '<mark><a href="target/==">label</a></mark>',
            ],
            ["==a %%hidden%% b==", "<mark>a  b</mark>"],
            ["%%==hidden==%%", ""],
            ["%%%% and ====", " and ===="],
            ["==one\ntwo==", "==one\ntwo=="],
            ["==`one\ntwo`==", "==<code>one two</code>=="],
            ["==[one\ntwo](target)==", '==<a href="target">one\ntwo</a>=='],
            ["before %%*unfinished*", "before %%<em>unfinished</em>"],
            ["before ==*unfinished*", "before ==<em>unfinished</em>"],
            ["\\%%hidden%%", "%%hidden%%"],
            ["\\==visible==", "==visible=="],
            ["`%%code%% ==code==`", "<code>%%code%% ==code==</code>"],
          ];
          for (const [source, inner] of cases) {
            assertEquals(
              await renderMarkdown(source),
              `<p data-source-line="0" data-line="L1">${inner}</p>\n`,
              source,
            );
          }
          assertEquals(
            await renderMarkdown("```\n%%code%% ==code==\n```"),
            '<pre data-source-line="0" data-line="L1"><code>%%code%% ==code==\n</code></pre>\n',
          );
        },
      );

      await t.step(
        "simultaneous requests have independent paired declarations",
        async () => {
          const source = "%%*comment*%% ==**mark**==";
          assertEquals(
            await Promise.all([
              renderMarkdown(source),
              renderMarkdown(source, {
                disabled: ["globnotes-comments", "globnotes-mark"],
              }),
            ]),
            [
              '<p data-source-line="0" data-line="L1"> <mark><strong>mark</strong></mark></p>\n',
              '<p data-source-line="0" data-line="L1">%%<em>comment</em>%% ==<strong>mark</strong>==</p>\n',
            ],
          );
        },
      );

      await t.step("callout", async () => {
        const html = await renderMarkdown("> [!warning] Careful\n> body");
        assertStringIncludes(html, 'class="callout callout-warning"');
        assertStringIncludes(html, "Careful");
        assert(!html.includes("[!warning]"));
      });

      await t.step("non-callout blockquote stays default", async () => {
        const html = await renderMarkdown("> plain quote");
        assertStringIncludes(html, "<blockquote data-source-line=");
        assert(!html.includes("callout"));
      });

      await t.step("front matter → Properties panel markup", async () => {
        const html = await renderMarkdown(
          "---\ntitle: Doc\ntags: [a, b]\nmeta:\n  nested: true\n---\nbody",
        );
        assertStringIncludes(html, 'class="properties-panel"');
        assertStringIncludes(html, 'data-key="title"');
        assertStringIncludes(html, ">Doc</span>");
        // List values render as chips.
        assertStringIncludes(html, 'class="properties-chip">a</span>');
        assertStringIncludes(html, 'class="properties-chip">b</span>');
        // Complex values pass through verbatim (raw kind).
        assertStringIncludes(html, "nested: true");
        // The raw YAML block itself never leaks as a plain box.
        assert(!html.includes('class="front-matter"'));
      });

      await t.step("properties disabled → safe framed fallback", async () => {
        const html = await renderMarkdown("---\ntitle: Doc\n---\nbody", {
          disabled: ["globnotes-properties"],
        });
        assertStringIncludes(html, 'class="front-matter"');
        assertStringIncludes(html, "title: Doc");
      });

      await t.step("mermaid", async () => {
        const html = await renderMarkdown("```mermaid\ngraph TD; A-->B;\n```");
        assertStringIncludes(
          html,
          '<pre data-source-line="0" data-line="L1" class="mermaid">',
        );
        assertStringIncludes(html, "A--&gt;B");
      });

      await t.step(
        "source identity survives shipped Properties, list, callout and Mermaid workers",
        async () => {
          const source = [
            "---",
            "title: Doc",
            "---",
            "",
            "- first",
            "- second",
            "",
            "> [!note] Careful",
            "> body",
            "",
            "```mermaid",
            "graph TD; A-->B;",
            "```",
          ].join("\n");
          const expected =
            '<div data-source-line="0" data-line="L1" class="properties-panel">' +
            '<div class="properties-row" data-key="title">' +
            '<svg class="properties-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M6 4h8a4 4 0 0 1 0 8h-8zM6 12h9a4 4 0 0 1 0 8h-9z"/></svg>' +
            '<span class="properties-key">title</span><span class="properties-value properties-value-text">Doc</span></div></div>\n' +
            '<ul data-source-line="4" data-line="L5"><li><p>first</p>\n</li>\n' +
            '<li data-source-line="5" data-line="L6"><p>second</p>\n</li>\n</ul>\n' +
            '<blockquote data-source-line="7" data-line="L8" class="callout callout-note"><p>Careful\nbody</p>\n</blockquote>\n' +
            '<pre data-source-line="10" data-line="L11" class="mermaid">graph TD; A--&gt;B;\n</pre>\n';
          for (const lineNumbers of [false, true]) {
            const html = await renderMarkdown(source, { lineNumbers });
            assertEquals(html, expected);
            assertEquals(
              [...html.matchAll(/data-source-line="(\d+)" data-line="(L\d+)"/g)]
                .map((match) => [match[1], match[2]]),
              [
                ["0", "L1"],
                ["4", "L5"],
                ["5", "L6"],
                ["7", "L8"],
                ["10", "L11"],
              ],
            );
          }
        },
      );

      await t.step("wikilinks", async () => {
        const { state } = await import("../server/state.ts");
        state.notes.create({ path: "rendering/math", content: "x" });
        const html = await renderMarkdown(
          "see [[rendering/math|Math]] and [[missing note]]",
        );
        // The resolved target renders as a plain link.
        assertStringIncludes(
          html,
          '<a href="/rendering/math">Math</a>',
        );
        // Unresolved wikilinks link the title as written (may be created
        // later) and carry the unresolved class for client-side dimming.
        assertStringIncludes(
          html,
          '<a href="/missing%20note" class="unresolved">',
        );
        assert(!html.includes('href="/rendering/math" class="unresolved"'));
      });

      for (const mode of ["root", "named"] as const) {
        await t.step(`same-note wikilinks in ${mode} layout`, async () => {
          const urls = vaultUrls(
            "/notes",
            { mode, revision: 0 },
            mode === "root" ? "globnotes" : "work",
          );
          const html = await renderMarkdown(
            "# Section\n\n[[#Section]] and [[#Section|Here]]",
            { vault: { plugins: manager, urls, path: "Doc" } },
          );
          assertEquals(
            html,
            '<h1 data-source-line="0" data-line="L1" id="section">Section</h1>\n' +
              '<p data-source-line="2" data-line="L3">' +
              '<a href="#section" data-heading-link="">#Section</a> and ' +
              '<a href="#section" data-heading-link="">Here</a></p>\n',
          );
        });
      }

      await t.step("escaped HTML in same-note aliases", async () => {
        const html = await renderMarkdown("[[#Section|&lt;Section&gt;]]");
        assertStringIncludes(
          html,
          '<a href="#section" data-heading-link="">&lt;Section&gt;</a>',
        );
      });

      await t.step("mode names marked as headings", async () => {
        const html = await renderMarkdown("[[#Source]]");
        assertStringIncludes(
          html,
          '<a href="#source" data-heading-link="">#Source</a>',
        );
      });

      await t.step("wikilink basename resolution", async () => {
        const { state } = await import("../server/state.ts");
        state.notes.create({ path: "links/wiki-links", content: "x" });
        const html = await renderMarkdown("go to [[wiki-links]]");
        assertStringIncludes(html, '<a href="/links/wiki-links">');
      });

      await t.step("wikilink alias resolution", async () => {
        const { state } = await import("../server/state.ts");
        state.notes.create({
          path: "real/note",
          content: "---\naliases: [Friendly Alias]\n---\nbody",
        });
        // Raw fixture writes bypass the managed hub path; build their metadata
        // before asking the renderer's alias consumer to resolve them.
        state.indexer!.startBackgroundSync();
        while (state.indexer!.indexStatus.syncing) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const html = await renderMarkdown("see [[Friendly Alias]]");
        assertStringIncludes(html, '<a href="/real/note">');
      });

      await t.step("tag links go to search", async () => {
        const html = await renderMarkdown("filed under #docs");
        assertStringIncludes(
          html,
          '<a href="/_/search?term=%23docs&amp;sortBy=path" class="tag-link">#docs</a>',
        );
      });

      await t.step("per-request disabled skips a plugin", async () => {
        const html = await renderMarkdown("a ==b== c", {
          disabled: ["globnotes-mark"],
        });
        assert(!html.includes("<mark>"));
        assertStringIncludes(html, "a ==b== c");
      });

      await t.step("listPlugins returns the internal plugins", () => {
        const list = manager.listPlugins().map((p) => p.id);
        for (
          const id of [
            "globnotes-autolinks",
            "globnotes-callout",
            "globnotes-comments",
            "globnotes-embeds",
            "globnotes-mark",
            "globnotes-mermaid",
          ]
        ) {
          assert(list.includes(id), `missing ${id}`);
        }
      });
    } finally {
      manager.stop();
    }
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("render: links inside highlights follow the requested named vault", async () => {
  const vault = await Deno.makeTempDir();
  try {
    const manager = createPluginManager(vault, undefined, 1);
    setupState(vault, manager);
    try {
      const { state } = await import("../server/state.ts");
      state.notes.create({ path: "folder/Note", content: "x" });
      const layout = vaultLayout([{ name: "globnotes" }, { name: "work" }], 1);
      const html = await renderMarkdown(
        "==highlighted [link](Note) and [[folder/Note|wiki]]==",
        {
          vault: {
            plugins: manager,
            urls: vaultUrls("", layout, "work"),
            path: "folder/Page",
          },
        },
      );
      assertEquals(
        html,
        '<p data-source-line="0" data-line="L1"><mark>highlighted ' +
          '<a href="/work/folder/Note">link</a> and ' +
          '<a href="/work/folder/Note">wiki</a></mark></p>\n',
      );
    } finally {
      manager.stop();
    }
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("render: vault plugin dispatch + plugins.json", async (t) => {
  const vault = await Deno.makeTempDir();
  const pluginDir = path.join(vault, ".globnotes", "plugins", "jsonbox");
  try {
    Deno.mkdirSync(pluginDir, { recursive: true });
    Deno.writeTextFileSync(
      path.join(pluginDir, "manifest.json"),
      JSON.stringify({ id: "jsonbox" }),
    );
    Deno.writeTextFileSync(
      path.join(pluginDir, "main.js"),
      `export function getSelectors() {
         return [{ node: "fence", language: "json" }];
       }
       export function parseNode(node) {
         return { parts: ['<div class="jsonbox">' + node.content + '</div>'] };
       }`,
    );
    const manager = createPluginManager(vault, undefined, 1);
    setupState(vault, manager);
    try {
      await t.step("vault plugin renders its selector", async () => {
        const html = await renderMarkdown('```json\n{"a":1}\n```');
        assertStringIncludes(
          html,
          '<div data-source-line="0" data-line="L1" class="jsonbox">',
        );
      });

      await t.step("plugins.json disabled drops the plugin", async () => {
        Deno.writeTextFileSync(
          path.join(vault, ".globnotes", "plugins.json"),
          JSON.stringify({ disabled: ["jsonbox"] }),
        );
        manager.stop();
        const manager2 = createPluginManager(vault, undefined, 1);
        setupState(vault, manager2);
        try {
          const html = await renderMarkdown('```json\n{"a":1}\n```');
          assert(!html.includes("jsonbox"));
          assertStringIncludes(html, 'class="language-json"');
        } finally {
          manager2.stop();
        }
      });
    } finally {
      manager.stop();
    }
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("render: endpoint end-to-end", async () => {
  const vault = await Deno.makeTempDir();
  let server;
  try {
    server = await bootServer({
      fixtureScenario: publicScenario(),
      GLOBNOTES_GLOBNOTES_PATH: vault,
      GLOBNOTES__PLUGINS_RENDERWORKERS: "1",
    });
    const create = await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path: "page",
        content: "# Hi\n\n==marked== and ![[pic.png]]",
      }),
    });
    await create.body?.cancel();

    const res = await fetch(`${server.baseUrl}/_/api/render/page`);
    assertEquals(res.status, 200);
    assertStringIncludes(res.headers.get("content-type") ?? "", "text/html");
    const html = await res.text();
    assertStringIncludes(
      html,
      '<h1 data-source-line="0" data-line="L1" id="hi">',
    );
    assertStringIncludes(html, "<mark>marked</mark>");
    assertStringIncludes(html, '<img src="pic.png"');

    const missing = await fetch(`${server.baseUrl}/_/api/render/nope`);
    assertEquals(missing.status, 404);
    await missing.body?.cancel();

    // Reader contributions exclude Admin runtime and settings metadata.
    const plugins = await fetch(`${server.baseUrl}/_/api/plugin-host`);
    assertEquals(plugins.status, 200);
    const pluginIds = (await plugins.json()).plugins.map((p: { id: string }) =>
      p.id
    );
    assert(pluginIds.includes("globnotes-mark"));

    const noMark = await fetch(
      `${server.baseUrl}/_/api/render/page?disabled=globnotes-mark`,
    );
    assertEquals(noMark.status, 200);
    assert(!(await noMark.text()).includes("<mark>"));

    const admin = await fixtureAdmin(server);
    const catalog = await admin.fetch(`${server.baseUrl}/_/api/plugin-host`);
    assertEquals((await catalog.json()).policy.effectiveAutoEnable, true);
  } finally {
    await server?.close();
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("render: line numbers gutter option", async () => {
  const multi = "```js\nlet x = 1;\nlet y = 2;\nlet z = 3;\n```";

  // Default: no gutter.
  const off = await renderMarkdown(multi);
  assert(!off.includes("line-numbers-rows"));
  assert(!off.includes("line-numbers"));

  // On: multi-line code blocks gain a line-numbers gutter.
  const on = await renderMarkdown(multi, { lineNumbers: true });
  assertStringIncludes(on, "line-numbers-rows");
  assertStringIncludes(on, 'class="line-numbers language-js"');
  // 3 code lines → exactly 3 empty gutter spans.
  const gutterSpans = (on.match(/<span><\/span>/g) ?? []).length;
  assertEquals(gutterSpans, 3);

  // Single-line code blocks do not get a gutter.
  const single = await renderMarkdown("```js\nlet x = 1;\n```", {
    lineNumbers: true,
  });
  assert(!single.includes("line-numbers-rows"));
});
