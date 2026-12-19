// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { runIdentityCase } from "../e2e/identity-fixture.mjs";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { identityOwnerKey } from "../../../shared/identity_session.ts";

function spanDocument(marker) {
  return [
    `# ${marker}`, "",
    "Before %%s07-hidden-inline **secret-bold** [secret-link](#secret)%% after.", "",
    "Across %%s07-hidden-multiline *secret-em*",
    "second hidden line%% end.", "",
    "Highlight ==**bold** *italic* [linked](#destination)==.", "",
    "Code `%%code-comment%% ==code-mark==`.", "",
    "```text", "%%fence-comment%%", "==fence-mark==", "```", "",
    "Escaped \\%\\%escaped-comment\\%\\% \\=\\=escaped-mark\\=\\=.", "",
    "Incomplete %%open-comment.", "",
    "Incomplete ==open-mark.", "",
  ].join("\n");
}

// Independently counted one-based targets: frontmatter 1, callout 5,
// second list item 9, Mermaid fence 12. Never infer them from renderer output.
const lineDocument = [
  "---", "title: Source identity", "---", "",
  "> [!note] Callout body", "> continuation", "",
  "- First item", "- Second **item**", "  - Nested child", "",
  "```mermaid", "graph TD", "A[Start] --> B[End]", "```", "",
  "```text", "gutter first", "gutter second", "```", "",
  "[Properties](#view:L1) [Callout](#view:L5) [Second item](#view:L9) [Diagram](#view:L12)", "",
].join("\n");

async function ordinaryOrigin(session) {
  const origin = await session.evaluate("({ protocol: location.protocol, hostname: location.hostname, secure: isSecureContext })");
  assertEquals(origin, { protocol: "http:", hostname: "globnotes.test", secure: false });
  return origin;
}

async function settledViewer(session) {
  await session.poll("!!document.querySelector('.toast-viewer.rendered-markdown[aria-busy=false]')");
}

async function assertSpans(session, selector, marker, disabled = false) {
  await session.poll(`document.querySelector(${JSON.stringify(selector)})?.querySelector('h1')?.textContent === ${JSON.stringify(marker)}`);
  const actual = await session.evaluate(`(() => {
    const root = document.querySelector(${JSON.stringify(selector)});
    return {
      headings: [...root.querySelectorAll('h1')].map(el => el.textContent),
      paragraphs: [...root.querySelectorAll('p')].map(el => el.textContent),
      marks: [...root.querySelectorAll('mark')].map(el => ({
        text: el.textContent, children: [...el.children].map(child => [child.tagName, child.textContent]),
      })),
      strong: [...root.querySelectorAll('strong')].map(el => el.textContent),
      emphasis: [...root.querySelectorAll('em')].map(el => el.textContent),
      links: [...root.querySelectorAll('a')].map(el => [el.textContent, el.getAttribute('href')]),
      code: [...root.querySelectorAll('code')].map(el => el.textContent),
      hiddenInline: root.textContent.includes('s07-hidden-inline'),
      hiddenMultiline: root.textContent.includes('s07-hidden-multiline'),
    };
  })()`);
  assertEquals(actual, {
    headings: [marker],
    paragraphs: [
      disabled ? "Before %%s07-hidden-inline secret-bold secret-link%% after." : "Before  after.",
      disabled ? "Across %%s07-hidden-multiline secret-em\nsecond hidden line%% end." : "Across  end.",
      disabled ? "Highlight ==bold italic linked==." : "Highlight bold italic linked.",
      "Code %%code-comment%% ==code-mark==.",
      "Escaped %%escaped-comment%% ==escaped-mark==.",
      "Incomplete %%open-comment.", "Incomplete ==open-mark.",
    ],
    marks: disabled ? [] : [{ text: "bold italic linked", children: [["STRONG", "bold"], ["EM", "italic"], ["A", "linked"]] }],
    strong: disabled ? ["secret-bold", "bold"] : ["bold"],
    emphasis: disabled ? ["secret-em", "italic"] : ["italic"],
    links: disabled ? [["secret-link", "#secret"], ["linked", "#destination"]] : [["linked", "#destination"]],
    code: ["%%code-comment%% ==code-mark==", "%%fence-comment%%\n==fence-mark==\n"],
    hiddenInline: disabled, hiddenMultiline: disabled,
  });
}

async function savedSpans(f, outcomes) {
  const { session, api, vault, url } = f;
  const initial = spanDocument("s07-saved"), edited = spanDocument("s07-buffer-only");
  const origin = await ordinaryOrigin(session);
  await settledViewer(session);
  await assertSpans(session, ".toast-viewer", "s07-saved");
  await f.edit(edited);
  await session.button("Preview", ".content-column");
  await assertSpans(session, ".preview-buffer", "s07-buffer-only");
  assertEquals(await session.evaluate("!!document.querySelector('.cm-content, .ProseMirror')"), false);
  // Prove preview consumes the unsaved buffer rather than the stored note.
  const beforeSave = await api("notes/Render-Spans");
  assertEquals([beforeSave.status, beforeSave.body.content, await Deno.readTextFile(`${vault}/Render-Spans.md`)], [200, initial, initial]);
  await session.button("Save", ".content-column");
  await waitUntil(async () => {
    const response = await api("notes/Render-Spans");
    assertEquals(response.status, 200);
    return response.body.content === edited ? done() : pending({ content: response.body.content });
  }, { label: "S07 preview save reaches saved-note API" });
  await session.poll("(() => { const save = [...document.querySelectorAll('.content-column button')].find(el => el.textContent.trim() === 'Save'); return save?.getAttribute('aria-busy') === 'false' && !document.querySelector('.content-column .animate-spin'); })()");
  const saved = await api("notes/Render-Spans");
  assertEquals([saved.status, saved.body.content, await Deno.readTextFile(`${vault}/Render-Spans.md`)], [200, edited, edited]);
  await session.goto(url("/Render-Spans"));
  await settledViewer(session);
  await assertSpans(session, ".toast-viewer", "s07-buffer-only");

  // Shipped persisted browser preferences, followed by a real application
  // reload; no renderer/transport substitution or injected HTML.
  const config = await api("config?vault=globnotes");
  assertEquals([config.status, config.body.principal.kind], [200, "guest"]);
  assert(config.body.vaultId, "Expected the active fixture vault");
  const switchesKey = `globnotes:vault-preferences:${JSON.stringify(["", identityOwnerKey(config.body), "pluginSwitches"])}`;
  const key = JSON.stringify(switchesKey);
  const switches = await session.evaluate(`localStorage.getItem(${key})`);
  try {
    await session.evaluate(`localStorage.setItem(${key}, JSON.stringify({...JSON.parse(localStorage.getItem(${key}) ?? '{}'), 'globnotes-comments': false, 'globnotes-mark': false}))`);
    await session.goto(url("/Render-Spans"));
    await settledViewer(session);
    await assertSpans(session, ".toast-viewer", "s07-buffer-only", true);
  } finally {
    await restorePreference(session, switchesKey, switches);
  }
  await session.goto(url("/Render-Spans"));
  await settledViewer(session);
  await assertSpans(session, ".toast-viewer", "s07-buffer-only");
  outcomes.push({ name: "render-spans", origin, saved: true, unsavedPreview: true,
    exactApiDisk: true, reopened: true, disabledAndRestored: true });
}

async function restorePreference(session, key, value) {
  await session.evaluate(value === null
    ? `localStorage.removeItem(${JSON.stringify(key)})`
    : `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)})`);
}

async function assertLineTarget(session, line, selector) {
  await session.click(`.toast-viewer a[href="#view:L${line}"]`);
  await session.poll(`location.hash === '#view:L${line}' && !!document.querySelector('.toast-viewer [data-source-line="${line - 1}"].line-highlight')`);
  assertEquals(await session.evaluate(`(() => {
    const root = document.querySelector('.toast-viewer');
    const matches = [...root.querySelectorAll('[data-source-line="${line - 1}"]')];
    return {
      path: location.pathname, hash: location.hash, busy: root.getAttribute('aria-busy'),
      targets: matches.map(el => [el.getAttribute('data-line'), el.matches(${JSON.stringify(selector)})]),
      highlights: [...root.querySelectorAll('.line-highlight')].map(el => el.getAttribute('data-source-line')),
      properties: [...root.querySelectorAll('.properties-panel .properties-value')].map(el => el.textContent),
      callouts: [...root.querySelectorAll('blockquote.callout-note')].map(el => el.textContent.trim()),
      secondItem: [...root.querySelectorAll('li[data-source-line="8"] > p strong')].map(el => el.textContent),
      nestedItem: [...root.querySelectorAll('li[data-source-line="8"] li')].map(el => el.textContent.trim()),
      diagrams: root.querySelectorAll('pre.mermaid[data-processed="true"] > svg').length,
      editors: root.ownerDocument.querySelectorAll('.cm-content, .ProseMirror').length,
    };
  })()`), {
    path: "/Render-Lines", hash: `#view:L${line}`, busy: "false",
    targets: [[`L${line}`, true]], highlights: [String(line - 1)],
    properties: ["Source identity"], callouts: ["Callout body\ncontinuation"],
    secondItem: ["item"], nestedItem: ["Nested child"], diagrams: 1, editors: 0,
  });
}

async function sourceLines(f, outcomes) {
  const { session, url } = f;
  const preference = await session.evaluate("localStorage.getItem('viewLineNumbers')");
  try {
    for (const enabled of [false, true]) {
      await session.evaluate(`localStorage.setItem('viewLineNumbers', '${enabled}')`);
      await session.goto(url("/Render-Lines"));
      const origin = await ordinaryOrigin(session);
      await settledViewer(session);
      // The identity must survive the real asynchronous Mermaid enhancement.
      await session.poll("!!document.querySelector('.toast-viewer pre.mermaid[data-processed=true] > svg')");
      assertEquals(await session.evaluate("[...document.querySelectorAll('.toast-viewer .line-numbers-rows')].map(el => el.children.length)"), enabled ? [2] : []);
      const identities = await session.evaluate("[...document.querySelectorAll('.toast-viewer [data-source-line]')].map(el => [el.getAttribute('data-source-line'), el.getAttribute('data-line')])");
      // data-line remains in both modes; only the fence gutter is toggled.
      assertEquals(identities, [
        ["0", "L1"], ["4", "L5"], ["7", "L8"], ["8", "L9"],
        ["9", "L10"], ["11", "L12"], ["16", "L17"], ["21", "L22"],
      ]);
      for (const [line, selector] of [[1, ".properties-panel"], [5, "blockquote.callout-note"], [9, "li"], [12, "pre.mermaid"]]) {
        await assertLineTarget(session, line, selector);
      }
      outcomes.push({ name: "source-line-consumers", origin, lineNumbers: enabled,
        targets: [1, 5, 9, 12], enhancedMermaid: true, fenceGutter: enabled });
    }
  } finally {
    await restorePreference(session, "viewLineNumbers", preference);
  }
}

/** Real saved/preview pipeline and fragment consumers on ordinary local HTTP. */
export async function exerciseRenderConsumers() {
  const artifacts = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS");
  await runIdentityCase("render-consumers", artifacts ? ["--artifacts", `${artifacts}/render-consumers`] : [], async ({ fixture, outcomes }) => {
    await fixture("saved-preview-lines", {
      initialPath: "/Render-Spans", authenticated: false,
      prepare: async ({ vault }) => {
        await Deno.writeTextFile(`${vault}/Render-Spans.md`, spanDocument("s07-saved"));
        await Deno.writeTextFile(`${vault}/Render-Lines.md`, lineDocument);
      },
    }, async f => {
      await savedSpans(f, outcomes);
      await sourceLines(f, outcomes);
    });
  });
}
