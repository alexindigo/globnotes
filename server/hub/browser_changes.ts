// SPDX-License-Identifier: LGPL-3.0-only
import { resolveReadableInRoot } from "../helpers.ts";
import * as path from "@std/path";
import { within } from "./paths.ts";
import type { ChangeEntry } from "./types.ts";
import {
  containsDirectoryPath,
  deniedPath,
  failInspection,
  inspectOwnership,
  matchOwnership,
  ownedPath,
  type PathOwnership,
  unknownPath,
  type VaultRootPolicy,
} from "../vaults/roots.ts";

/** The shared browser read namespace, including missing event targets. A
 * configured root alias is allowed; no descendant symlink is a readable member. */
export function inspectReadableVaultPath(
  root: string,
  stateRoot: string,
  name: string | null,
  ownership?: VaultRootPolicy,
): PathOwnership {
  if (!name) return deniedPath;
  return matchOwnership<PathOwnership>(
    inspectOwnership(ownership, path.join(root, name)),
    {
      owned: () => inspectReadableRoute(root, stateRoot, name, ownership),
      denied: () => deniedPath,
      unknown: () => unknownPath,
    },
  );
}

function inspectReadableRoute(
  root: string,
  stateRoot: string,
  name: string,
  ownership?: VaultRootPolicy,
): PathOwnership {
  let resolved: string;
  try {
    resolved = resolveReadableInRoot(
      root,
      name,
      ownership && containsDirectoryPath,
    );
    if ((ownership ? containsDirectoryPath : within)(stateRoot, resolved)) {
      return deniedPath;
    }
  } catch {
    return deniedPath;
  }
  let current = Deno.realPathSync(root);
  const components = name.split("/");
  for (const [index, component] of components.entries()) {
    current = path.join(current, component);
    try {
      const info = Deno.lstatSync(current);
      if (info.isSymlink || (index === components.length - 1 && !info.isFile)) {
        return deniedPath;
      }
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) break;
      // Without an injected topology this is an ordinary file I/O error,
      // not an ownership outcome. Preserve the single-vault read contract.
      if (!ownership) throw error;
      return unknownPath;
    }
  }
  return ownedPath(resolved);
}

/** Project the hub (which deliberately inventories hidden files) through the
 * ordinary notes/files read namespace. Never disclose state or anonymous keys.
 * Missing final paths are valid here: live deletion/rename notices need them. */
export function browserChange(
  entry: ChangeEntry,
  root: string,
  stateRoot: string,
  ownership?: VaultRootPolicy,
) {
  const visible = (name: string | null) =>
    matchOwnership(inspectReadableVaultPath(root, stateRoot, name, ownership), {
      owned: () => true,
      denied: () => false,
      unknown: failInspection,
    });
  const pathVisible = visible(entry.path), oldVisible = visible(entry.oldPath);
  if (!pathVisible && !oldVisible) return null;
  return {
    seq: entry.seq,
    path: pathVisible ? entry.path! : entry.oldPath!,
    kind: !pathVisible
      ? "deleted"
      : entry.kind === "renamed" && !oldVisible
      ? "created"
      : entry.kind,
    ...(pathVisible && oldVisible ? { oldPath: entry.oldPath! } : {}),
    ...(pathVisible && entry.afterHash ? { hash: entry.afterHash } : {}),
    peer: entry.peer,
  };
}
