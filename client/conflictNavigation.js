// SPDX-License-Identifier: LGPL-3.0-only
import { readPathPrefix } from "./pathPrefix.js";
import { fileAssetUrl } from "./api.js";
import { vaultPageTarget } from "./notePath.js";

export const conflictsTarget = () => vaultPageTarget({ name: "conflicts" });
export const conflictTarget = id => vaultPageTarget({ name: "conflict", params: { id } });
export const reviewConflictTarget = (inbox, path) => {
  const record = inbox?.lookupByMember(`${path}.md`, "copyPath");
  return record ? conflictTarget(record.id) : conflictsTarget();
};
// Ordinary authenticated file links use the token owner's scoped cookie.
export const conflictFileHref = (path, prefix = readPathPrefix()) => fileAssetUrl(path, prefix);

export const sameConflictPair = (a, b) => a?.state === "open" && b?.state === "open" &&
  a.id === b.id && a.revision === b.revision && ["original", "copy"].every(side =>
    a[side].path === b[side].path && a[side].version === b[side].version);
