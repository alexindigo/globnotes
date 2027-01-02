// SPDX-License-Identifier: LGPL-3.0-only

/** The addresses a plugin's server code may connect to, as the server sends
 * them: `{ type: "host", authority }` or `{ type: "all" }`. */
export const permissionScopeKey = scope => scope.type === "all" ? "all" : `host:${scope.authority}`;

/** What people read. */
export const scopeName = scope => scope.type === "all" ? "any address" : scope.authority;

function authorityParts(authority) {
  const [, host, port] = /^(\[[^\]]+\]|[^:]+)(?::([0-9]+))?$/.exec(authority) ?? [null, authority];
  return { host, port };
}

/** An address without a port covers every port of its host. The server's rule. */
export function scopeCovers(cover, scope) {
  if (cover.type === "all") return true;
  if (scope.type === "all") return false;
  const outer = authorityParts(cover.authority), inner = authorityParts(scope.authority);
  return outer.host === inner.host && (outer.port === undefined || outer.port === inner.port);
}
export const scopesCover = (covers, scope) => covers.some(cover => scopeCovers(cover, scope));
