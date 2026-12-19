import { params } from "./constants.js";
import { directoryFromPath } from "./helpers.js";
import { encodeVaultPath, stripInstancePrefix, vaultUrls } from "../shared/vault_urls.ts";

let boundTarget;
export function bindVaultPaths(read) {
  boundTarget = read;
  return () => { if (boundTarget === read) boundTarget = undefined; };
}

export function notePath(path, target = boundTarget?.()) {
  if (target) return vaultUrls("", target.layout, target.name).note(path);
  // Notes live in the root url space; encode per segment so slashes stay
  // real (named-route params would percent-encode them).
  return "/" + encodeVaultPath(path);
}

/** Normalize the encoded route, leaving query and fragment intent intact. */
export function normalizeNoteRoute(to) {
  if (to.name !== "note") return;
  const suffix = /(?:\.|%2[eE])(?:m|%6[dD])(?:d|%64)$/.exec(to.path);
  if (!suffix) return;
  return { path: to.path.slice(0, -suffix[0].length), query: to.query, hash: to.hash, replace: true };
}

/** Document URLs include the history base; router path strings must not. */
export function appRelativePath(pathname, base) {
  const prefix = base.replace(/\/$/, "");
  return stripInstancePrefix(pathname, prefix) ?? pathname;
}

export function basenameOf(path) {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function joinNotePath(folder, basename) {
  return folder ? folder + "/" + basename : basename;
}

/** Folder breadcrumbs, retaining two sections either side for long paths. */
export function pathBreadcrumbs(folder) {
  if (!folder) return [];
  const parts = folder.split("/");
  const toCrumb = (label, i) => ({
    label,
    folder: parts.slice(0, i + 1).join("/"),
  });
  if (folder.length <= 60) return parts.map(toCrumb);
  const lead = parts.slice(0, 2).map(toCrumb);
  const trail = parts
    .slice(-2)
    .map((label, i) => toCrumb(label, parts.length - 2 + i));
  return [...lead, { ellipsis: true }, ...trail];
}

/** Pass query explicitly to retain the term and sort of a scoped search. */
export function folderSearchTarget(folder, query = { [params.searchTerm]: "*" }, target) {
  return vaultPageTarget({
    name: "search",
    query: folder === undefined
      ? { ...query }
      : { ...query, [params.folder]: folder },
  }, target);
}

export function vaultPageTarget(to, target = boundTarget?.()) {
  if (!target || target.layout.mode === "root") return to;
  if (to.name === "home") return notePath("", target);
  return { ...to, query: { ...to.query, vault: target.name } };
}

/** An explicit path creates a missing wikilink; otherwise use route context. */
export function newNoteTarget(options = {}, target) {
  if ("path" in options) return vaultPageTarget({ name: "new", query: { path: options.path } }, target);
  const route = options.route;
  if (route?.name === "search" && route.query[params.folder]) {
    return vaultPageTarget({ name: "new", query: { folder: route.query[params.folder] } }, target);
  }
  if (route?.name === "note" && route.params.path) {
    const folder = directoryFromPath(route.meta?.vaultRoute?.path ?? route.params.path);
    return vaultPageTarget(folder ? { name: "new", query: { folder } } : { name: "new" }, target);
  }
  return vaultPageTarget({ name: "new" }, target);
}

/** Encoded JSON for a raw URL query; the router decodes the URL on receipt. */
export function encodeRewriteFiles(files) {
  return encodeURIComponent(JSON.stringify(files));
}

/** Parse the router query value, which is already URI-decoded by the router. */
export function decodeRewriteFiles(raw) {
  try {
    if (!raw) return [];
    return JSON.parse(raw);
  } catch {
    return [];
  }
}
