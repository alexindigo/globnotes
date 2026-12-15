// SPDX-License-Identifier: LGPL-3.0-only

/**
 * Render pipeline — markdown-it token walk with plugin dispatch.
 *
 * Forward-only single pass per walk: each node is matched against the
 * ordered plugin list; first match fires. A plugin returns:
 *   null                 → abstain; matching continues downstream
 *   { parts: string[] }  → HTML fragments; node is consumed
 *   { node: Descriptor } → re-enter matching DOWNSTREAM only with the
 *                          new descriptor (normalizers feed renderers)
 * Unmatched nodes fall back to markdown-it's default rendering.
 *
 * Plugins run in sandboxed Workers (PluginHost); node descriptors cross
 * as structured clones. A broken plugin abstains, never kills a render.
 */

import type MarkdownIt from "markdown-it";
import type { PluginHost } from "../plugins/host.ts";
import { logger } from "../logger.ts";
import { state } from "../state.ts";
import type { ViewerAuthority } from "../auth/authority.ts";
import {
  createMarkdown,
  escapeHtml,
  fenceHtml,
  slugifyHeading,
} from "./markdown.ts";
import { matches, type SelectorSpec } from "./selectors.ts";
import type { vaultUrls } from "../../shared/vault_urls.ts";
import type { PluginManager } from "../plugins/manager.ts";

type Token = ReturnType<MarkdownIt["parse"]>[number];

/** The structured-clone descriptor plugins receive. */
export interface RenderNode {
  type: string;
  tag: string;
  info: string;
  /** Raw source content (fence body, text content). */
  content: string;
  /** Plain text of the whole subtree (callout detection etc.). */
  text: string;
  /** Default-rendered children (containers, inline). */
  childrenHtml: string;
  attrs: [string, string][];
  /** Public, request-local destinations, not authority or disk paths. */
  links?: { noteRoot: string; search: string };
}

type LinkResolution = {
  rewrite(url: string): string;
  links: NonNullable<RenderNode["links"]>;
};

const md = createMarkdown();

interface LoadedPlugin {
  host: PluginHost;
  selectors: SelectorSpec[];
  current(): boolean;
  viewer?: ViewerAuthority;
}

/** Fetch selectors once per render; plugins without selectors are inert.
 * Ids in `disabled` are skipped (per-request, from the client's
 * localStorage switches). */
async function loadPlugins(
  disabled?: Set<string>,
  viewer?: ViewerAuthority,
  manager = state.plugins,
): Promise<LoadedPlugin[]> {
  if (!manager) return [];
  await manager.ensureStarted();
  const out: LoadedPlugin[] = [];
  for (const owner of manager.readyRenderOwners()) {
    const host = owner.host;
    const current = () => manager.renderOwnerCurrent(owner);
    if (!current()) continue;
    if (!host.renderCapable) continue;
    if (disabled?.has(host.manifest.id)) continue;
    try {
      const specs = (await host.call("getSelectors", [], { viewer })) as
        | SelectorSpec[]
        | null;
      if (!current()) continue;
      if (Array.isArray(specs) && specs.length > 0) {
        out.push({ host, selectors: specs, current, viewer });
      }
    } catch (e) {
      logger.error(
        `plugin '${host.manifest.id}' getSelectors failed: ${e}; skipping`,
      );
    }
  }
  return out;
}

function plainText(tokens: Token[]): string {
  let out = "";
  for (const t of tokens) {
    if (t.type === "text" || t.type === "code_inline") out += t.content;
    if (t.children) out += plainText(t.children);
  }
  return out;
}

function attrsToHtml(attrs: [string, string][]): string {
  if (!attrs.length) return "";
  return attrs
    .map(([k, v]) => ` ${k}="${escapeHtml(v)}"`)
    .join("");
}

type Dispatch = { html: string | null; node: RenderNode };

/** Match a node against the ordered plugins. Returns the emitted HTML,
 * or null (all abstained) plus the possibly-transformed node. */
async function dispatch(
  node: RenderNode,
  plugins: LoadedPlugin[],
): Promise<Dispatch> {
  let current = node;
  for (const p of plugins) {
    if (!p.current()) continue;
    if (!p.selectors.some((s) => matches(s, current))) continue;
    let res: unknown;
    try {
      res = await p.host.call("parseNode", [current], { viewer: p.viewer });
      if (!p.current()) continue;
    } catch (e) {
      logger.error(`plugin '${p.host.manifest.id}' parseNode failed: ${e}`);
      continue;
    }
    if (res === null || res === undefined) continue;
    const r = res as {
      parts?: unknown;
      node?: Partial<RenderNode>;
    };
    if (Array.isArray(r.parts)) {
      return { html: r.parts.map(String).join(""), node: current };
    }
    if (r.node && typeof r.node === "object") {
      // Re-enter matching downstream only (loop continues at next plugin).
      current = {
        type: r.node.type ?? current.type,
        tag: r.node.tag ?? current.tag,
        info: r.node.info ?? current.info,
        content: r.node.content ?? current.content,
        text: r.node.text ?? current.text,
        childrenHtml: r.node.childrenHtml ?? current.childrenHtml,
        attrs: r.node.attrs ?? current.attrs,
        links: current.links,
      };
    }
  }
  return { html: null, node: current };
}

/** Default render of a single inline child (markdown-it default rules). */
function defaultInlineChild(child: Token): string {
  const rule = (md.renderer.rules as Record<string, unknown>)[child.type];
  if (typeof rule === "function") {
    return (rule as (...a: unknown[]) => string)(
      [child],
      0,
      md.options,
      {},
      md.renderer,
    );
  }
  return md.renderer.renderToken([child], 0, md.options);
}

async function renderInlineChild(
  child: Token,
  plugins: LoadedPlugin[],
  resolution?: LinkResolution,
): Promise<string> {
  if (resolution) rewriteDestination(child, resolution);
  const node: RenderNode = {
    type: child.type,
    tag: child.tag,
    info: child.info,
    content: child.content,
    text: child.content,
    childrenHtml: "",
    attrs: (child.attrs as [string, string][] | null) ?? [],
    ...(resolution && { links: resolution.links }),
  };
  const { html, node: current } = await dispatch(node, plugins);
  if (html !== null) return html;
  if (current !== node) {
    // Transformed descriptor: re-render its content as inline markdown.
    return renderGeneratedInline(current.content, resolution);
  }
  return defaultInlineChild(child);
}

function rewriteDestination(token: Token, { rewrite }: LinkResolution): void {
  const attribute = token.type === "image"
    ? "src"
    : token.type === "link_open"
    ? "href"
    : null;
  if (!attribute) return;
  const value = token.attrGet(attribute);
  if (value) token.attrSet(attribute, rewrite(value));
}

function renderGeneratedInline(source: string, resolution?: LinkResolution) {
  if (!resolution) return md.renderInline(source);
  const tokens = md.parseInline(source, {});
  for (const { children } of tokens) {
    for (const child of children ?? []) rewriteDestination(child, resolution);
  }
  return md.renderer.render(tokens, md.options, {});
}

async function renderInlineToken(
  t: Token,
  plugins: LoadedPlugin[],
  resolution?: LinkResolution,
): Promise<string> {
  const children = t.children ?? [];
  const node: RenderNode = {
    type: "inline",
    tag: t.tag,
    info: t.info,
    content: t.content,
    text: plainText(children),
    childrenHtml: "",
    attrs: [],
    ...(resolution && { links: resolution.links }),
  };
  const { html, node: current } = await dispatch(node, plugins);
  if (html !== null) return html;
  if (current !== node) {
    return renderGeneratedInline(current.content, resolution);
  }
  let out = "";
  for (const child of children) {
    out += await renderInlineChild(child, plugins, resolution);
  }
  return out;
}

/** Default render for a block leaf token (fence, hr, html_block, …).
 * Fences honour the per-render lineNumbers flag. */
function defaultLeafHtml(t: Token, lineNumbers = false): string {
  if (t.type === "fence") {
    return fenceHtml(t.info, t.content, lineNumbers);
  }
  const rule = (md.renderer.rules as Record<string, unknown>)[t.type];
  if (typeof rule === "function") {
    return (rule as (...a: unknown[]) => string)(
      [t],
      0,
      md.options,
      {},
      md.renderer,
    );
  }
  return md.renderer.renderToken([t], 0, md.options);
}

async function renderBlock(
  tokens: Token[],
  plugins: LoadedPlugin[],
  lineNumbers = false,
  lineIdentity?: Map<number, number>,
  resolution?: LinkResolution,
): Promise<string> {
  let html = "";
  let i = 0;
  const tagLine = (startLine: number | undefined, html: string): string => {
    if (!lineIdentity || startLine === undefined) return html;
    const line = lineIdentity.get(startLine);
    if (line === undefined) return html;
    return html.replace(
      /^<([a-z0-9]+)/,
      `<$1 data-source-line="${startLine}" data-line="L${line}"`,
    );
  };
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.nesting === 1) {
      // Container: find the matching close and render children first
      // (bottom-up, so plugins see pre-rendered childrenHtml).
      let depth = 1;
      let j = i + 1;
      while (j < tokens.length) {
        if (tokens[j].nesting === 1) depth++;
        else if (tokens[j].nesting === -1) {
          depth--;
          if (depth === 0) break;
        }
        j++;
      }
      const inner = tokens.slice(i + 1, j);
      const childrenHtml = await renderBlock(
        inner,
        plugins,
        lineNumbers,
        undefined,
        resolution,
      );
      const type = t.type.replace(/_open$/, "");
      const node: RenderNode = {
        type,
        tag: t.tag,
        info: t.info,
        content: t.content,
        text: plainText(inner),
        childrenHtml,
        attrs: (t.attrs as [string, string][] | null) ?? [],
      };
      if (type === "heading") {
        node.attrs = [
          ...node.attrs.filter(([k]) => k !== "id"),
          ["id", slugifyHeading(node.text)],
        ];
      }
      const { html: pluginHtml, node: current } = await dispatch(
        node,
        plugins,
      );
      if (pluginHtml !== null) {
        html += pluginHtml;
      } else {
        html += tagLine(
          t.map?.[0],
          `<${current.tag}${attrsToHtml(current.attrs)}>` +
            current.childrenHtml +
            `</${current.tag}>\n`,
        );
      }
      i = j + 1;
    } else if (t.type === "inline") {
      html += await renderInlineToken(t, plugins, resolution);
      i++;
    } else {
      // Leaf: dispatch, then default-render (transformed fences re-render).
      const node: RenderNode = {
        type: t.type,
        tag: t.tag,
        info: t.info,
        content: t.content,
        text: t.content,
        childrenHtml: "",
        attrs: (t.attrs as [string, string][] | null) ?? [],
      };
      const { html: pluginHtml, node: current } = await dispatch(
        node,
        plugins,
      );
      if (pluginHtml !== null) {
        html += pluginHtml;
      } else if (current !== node && current.type === "fence") {
        html += fenceHtml(current.info, current.content, lineNumbers);
      } else if (current !== node) {
        html += escapeHtml(current.content) + "\n";
      } else {
        html += tagLine(t.map?.[0], defaultLeafHtml(t, lineNumbers));
      }
      i++;
    }
  }
  return html;
}

/** Render a markdown source string to HTML through the plugin pipeline.
 * `disabled` plugin ids are skipped for this call only; `lineNumbers`
 * adds a gutter to multi-line code fences. */
export async function renderMarkdown(
  source: string,
  opts: {
    disabled?: string[];
    lineNumbers?: boolean;
    viewer?: ViewerAuthority;
    vault?: {
      plugins: PluginManager | null;
      urls: ReturnType<typeof vaultUrls>;
      path: string;
    };
  } = {},
): Promise<string> {
  const plugins = await loadPlugins(
    opts.disabled?.length ? new Set(opts.disabled) : undefined,
    opts.viewer,
    opts.vault ? opts.vault.plugins : state.plugins,
  );
  const tokens = md.parse(source, {});
  const vault = opts.vault;
  const resolution = vault && {
    rewrite: (url: string) => vault.urls.markdown(url, vault.path),
    links: { noteRoot: vault.urls.note(), search: vault.urls.app("search") },
  };
  return await renderBlock(
    tokens,
    plugins,
    opts.lineNumbers ?? false,
    lineIdentity(source),
    resolution,
  );
}

/** Map rendered line → source line: the markdown-it token stream carries
 * each token's `map` ([startLine, endLine)); the first block token that
 * STARTS at a source line claims it. View-mode line links tag rendered
 * lines with these identities so #view:L links highlight the right
 * rendered element. */
function lineIdentity(source: string): Map<number, number> {
  const tokens = md.parse(source, {});
  const map = new Map<number, number>();
  for (const t of tokens) {
    if (t.map && !map.has(t.map[0])) map.set(t.map[0], t.map[0] + 1);
  }
  return map;
}
