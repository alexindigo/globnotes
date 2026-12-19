// SPDX-License-Identifier: LGPL-3.0-only
import { stripInstancePrefix } from "../shared/vault_urls.ts";

// Read at the caller's existing lifetime boundary (module, mount or operation).
export function readPathPrefix() {
  return document.querySelector('meta[name="globnotes-prefix"]')?.content || "";
}

/** Translate a document URL into the router's already-based URL space. */
export function appRelativeUrl(href, currentHref, base) {
  const current = new URL(currentHref);
  const url = new URL(href, current);
  if (url.origin !== current.origin) return null;
  const pathname = stripInstancePrefix(url.pathname, base.replace(/\/$/, ""));
  return pathname === null ? null : pathname + url.search + url.hash;
}
