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
import type { vaultUrls } from "../../shared/vault_urls.ts";
import type { PluginHost } from "../plugins/host.ts";
import type { PluginManager } from "../plugins/manager.ts";
import { logger } from "../logger.ts";
import { state } from "../state.ts";
import type { ViewerAuthority } from "../auth/authority.ts";
import {
  createMarkdown,
  escapeHtml,
  fenceHtml,
  slugifyHeading,
} from "./markdown.ts";
import {
  inlineSpanDeclaration,
  matches,
  type SelectorSpec,
} from "./selectors.ts";
import { installInlineSpans } from "./inline_spans.ts";
import { sourceLineOwners, tagSourceLine } from "./source_lines.ts";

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
        const selectors = specs.filter((spec) => {
          if (
            spec && typeof spec === "object" && spec.span !== undefined &&
            !inlineSpanDeclaration(spec)
          ) {
            logger.error(
              `plugin '${host.manifest.id}' declared an invalid inline span; skipping selector`,
            );
            return false;
          }
          return true;
        });
        out.push({ host, selectors, current, viewer });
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

/** A token's attributes as plugins receive them. markdown-it gives a numbered
 * list's `start` as a number, whatever its types say. */
function nodeAttrs(token: Token): RenderNode["attrs"] {
  return (token.attrs ?? []).map(([name, value]) => [name, String(value)]);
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
function defaultInlineChild(child: Token, md: MarkdownIt): string {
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
  md: MarkdownIt,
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
    attrs: nodeAttrs(child),
    ...(resolution && { links: resolution.links }),
  };
  const { html, node: current } = await dispatch(node, plugins);
  if (html !== null) return html;
  if (current !== node) {
    // Transformed descriptor: re-render its content as inline markdown.
    return renderGeneratedInline(current.content, md, resolution);
  }
  return defaultInlineChild(child, md);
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

function renderGeneratedInline(
  source: string,
  md: MarkdownIt,
  resolution?: LinkResolution,
): string {
  if (!resolution) return md.renderInline(source);
  const tokens = md.parseInline(source, {});
  for (const { children } of tokens) {
    for (const child of children ?? []) rewriteDestination(child, resolution);
  }
  return md.renderer.render(tokens, md.options, {});
}

/** Group only paired span tokens; ordinary inline tokens retain their existing
 * dispatch, including the tokens nested inside a span. */
async function renderInlineChildren(
  children: Token[],
  plugins: LoadedPlugin[],
  md: MarkdownIt,
  resolution?: LinkResolution,
): Promise<string> {
  let out = "";
  for (let i = 0; i < children.length; i++) {
    const open = children[i];
    if (open.type !== "inline_span_open") {
      out += await renderInlineChild(open, plugins, md, resolution);
      continue;
    }
    let depth = 1;
    let end = i + 1;
    for (; end < children.length; end++) {
      if (children[end].type === "inline_span_open") depth++;
      if (children[end].type === "inline_span_close" && --depth === 0) break;
    }
    const inner = children.slice(i + 1, end);
    const childrenHtml = await renderInlineChildren(
      inner,
      plugins,
      md,
      resolution,
    );
    const node: RenderNode = {
      type: "inline_span",
      tag: "",
      info: open.info,
      content: open.content,
      text: plainText(inner),
      childrenHtml,
      attrs: nodeAttrs(open),
      ...(resolution && { links: resolution.links }),
    };
    const { html, node: current } = await dispatch(node, plugins);
    if (html !== null) out += html;
    else {
      const body = current !== node && current.content !== node.content
        ? renderGeneratedInline(current.content, md, resolution)
        : current.childrenHtml;
      out += escapeHtml(open.markup) + body + escapeHtml(children[end].markup);
    }
    i = end;
  }
  return out;
}

async function renderInlineToken(
  t: Token,
  plugins: LoadedPlugin[],
  md: MarkdownIt,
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
    return renderGeneratedInline(current.content, md, resolution);
  }
  return await renderInlineChildren(children, plugins, md, resolution);
}

/** Default render for a block leaf token (fence, hr, html_block, …).
 * Fences honour the per-render lineNumbers flag. */
function defaultLeafHtml(
  t: Token,
  md: MarkdownIt,
  lineNumbers = false,
): string {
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
  md: MarkdownIt,
  lineNumbers: boolean,
  lineOwners: Map<Token, number>,
  resolution?: LinkResolution,
): Promise<string> {
  let html = "";
  let i = 0;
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
        md,
        lineNumbers,
        lineOwners,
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
        attrs: nodeAttrs(t),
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
      const output = pluginHtml ??
        `<${current.tag}${attrsToHtml(current.attrs)}>` +
          current.childrenHtml + `</${current.tag}>\n`;
      html += tagSourceLine(output, lineOwners.get(t));
      i = j + 1;
    } else if (t.type === "inline") {
      html += await renderInlineToken(t, plugins, md, resolution);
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
        attrs: nodeAttrs(t),
      };
      const { html: pluginHtml, node: current } = await dispatch(
        node,
        plugins,
      );
      let output: string;
      if (pluginHtml !== null) {
        output = pluginHtml;
      } else if (current !== node && current.type === "fence") {
        output = fenceHtml(current.info, current.content, lineNumbers);
      } else if (current !== node) {
        output = escapeHtml(current.content) + "\n";
      } else {
        output = defaultLeafHtml(t, md, lineNumbers);
      }
      html += tagSourceLine(output, lineOwners.get(t));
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
  const md = createMarkdown();
  const spans = plugins.filter((plugin) => plugin.current()).flatMap((plugin) =>
    plugin.selectors.flatMap((selector) => {
      const declaration = inlineSpanDeclaration(selector);
      return declaration ? [declaration] : [];
    })
  );
  installInlineSpans(md, spans);
  const tokens = md.parse(source, {});
  const vault = opts.vault;
  const resolution = vault && {
    rewrite: (url: string) => vault.urls.markdown(url, vault.path),
    links: { noteRoot: vault.urls.note(), search: vault.urls.app("search") },
  };
  return await renderBlock(
    tokens,
    plugins,
    md,
    opts.lineNumbers ?? false,
    sourceLineOwners(tokens),
    resolution,
  );
}
