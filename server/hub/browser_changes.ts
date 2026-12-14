// SPDX-License-Identifier: LGPL-3.0-only
import { isReadableNotePath } from "../helpers.ts";
import * as path from "@std/path";
import {
  asReservedRoots,
  hasReservedSegment,
  type ReservedRoots,
} from "./reserved_roots.ts";
import type { ChangeEntry } from "./types.ts";
import {
  VaultFs,
  VaultPathError,
  VaultRoot,
  VaultStorageIoError,
} from "./vault_fs.ts";

/** Kept for consumers that only have root paths, rather than the owning hub. */
export function readableVaultPath(
  root: string,
  stateRoot: string | ReservedRoots,
  name: string | null,
): string | null {
  return readableTrackedPath(
    new VaultFs(new VaultRoot(root, asReservedRoots(stateRoot))),
    name,
  );
}

export function isBrowserPath(name: string): boolean {
  try {
    isReadableNotePath(name);
    // Browser projection follows the ordinary content reservation policy.
    return !hasReservedSegment(name);
  } catch {
    return false;
  }
}

/** The browser still applies notes/files visibility to the tracked namespace.
 * A missing target can be visible for live rename and deletion notices. */
export function readableTrackedPath(
  fs: VaultFs,
  name: string | null,
  reserved = fs.root.reserved,
): string | null {
  if (!name || !isBrowserPath(name)) return null;
  try {
    const entry = fs.inspect(name, reserved);
    if (entry) return entry.kind === "file" ? entry.absolute : null;
    for (
      let parent = path.dirname(name);
      parent !== ".";
      parent = path.dirname(parent)
    ) {
      const existing = fs.inspect(parent, reserved);
      // A missing suffix is possible only below a directory.
      if (existing) {
        if (existing.kind !== "directory") return null;
        break;
      }
    }
    return path.join(fs.root.canonical, name);
  } catch (error) {
    if (error instanceof VaultPathError) return null;
    throw error;
  }
}

/** Project the hub (which deliberately inventories hidden files) through the
 * ordinary notes/files read namespace. Never disclose state or anonymous keys.
 * Missing final paths are valid here: live deletion/rename notices need them. */
export function browserChange(
  entry: ChangeEntry,
  ...route: [fs: VaultFs] | [root: string, stateRoot: string | ReservedRoots]
) {
  let pathVisible: boolean, oldVisible: boolean;
  try {
    const fs = route.length === 1
      ? route[0]
      : new VaultFs(new VaultRoot(route[0], asReservedRoots(route[1])));
    pathVisible = readableTrackedPath(fs, entry.path) !== null;
    oldVisible = readableTrackedPath(fs, entry.oldPath) !== null;
  } catch (error) {
    // Neither half of an uninspectable rename is a reliable change notice.
    if (error instanceof VaultStorageIoError) return null;
    throw error;
  }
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
