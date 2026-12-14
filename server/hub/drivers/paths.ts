// SPDX-License-Identifier: LGPL-3.0-only
import * as path from "@std/path";
import { isStagingName } from "../effects.ts";
import { pathKey } from "../paths.ts";
import { isReservedSegment } from "../reserved_roots.ts";
import type { VaultHub } from "../hub.ts";
import {
  isAbsenceError,
  VaultPathError,
  VaultReservedEntryError,
  VaultStorageIoError,
  VaultSymlinkError,
} from "../vault_fs.ts";

/** Drivers see all regular vault files, including dotfiles, but never host state. */
export function driverTarget(hub: VaultHub, name: string): string {
  return checkedTarget(hub, name, (directory, part) => {
    for (const entry of hub.fs.listDir(directory)) {
      if (pathKey(entry.name) === pathKey(part) && entry.name !== part) {
        return true;
      }
    }
    return false;
  }).path;
}

/** A projection-owned namespace observation. Clear at every hub publication;
 * only collision names are cached, never route kind, symlinks or canonical state. */
export class DriverPathIndex {
  readonly #directories = new Map<string, Map<string, string | null>>();
  constructor(private readonly hub: VaultHub) {}
  clear(): void {
    this.#directories.clear();
  }
  target(name: string): string {
    return this.observe(name).path;
  }
  observe(name: string): { path: string; canonical: string } {
    return checkedTarget(this.hub, name, (directory, part) => {
      let names = this.#directories.get(directory);
      if (!names) {
        names = new Map();
        for (const entry of this.hub.fs.listDir(directory)) {
          const key = pathKey(entry.name);
          names.set(
            key,
            names.has(key) && names.get(key) !== entry.name ? null : entry.name,
          );
        }
        this.#directories.set(directory, names);
      }
      const key = pathKey(part);
      return names.has(key) && names.get(key) !== part;
    });
  }
}

function checkedTarget(
  hub: VaultHub,
  name: string,
  collision: (directory: string, part: string) => boolean,
): { path: string; canonical: string } {
  const parts = name.split("/");
  if (
    !name || new TextEncoder().encode(name).length > 4096 ||
    name.includes("\\") || name.includes("\0") ||
    parts.some((part) =>
      !part || part === "." || part === ".." || isStagingName(part) ||
      isReservedSegment(part)
    )
  ) throw new TypeError("invalid_path");
  const full = path.join(hub.root, ...parts);
  const target = { path: full, canonical: full };
  let directory = "";
  try {
    for (let i = 0; i < parts.length; i++) {
      try {
        if (collision(directory, parts[i])) {
          throw new TypeError("name_collision");
        }
      } catch (error) {
        const cause = error instanceof VaultStorageIoError
          ? error.cause
          : error;
        if (!directory || !isAbsenceError(cause)) throw error;
        hub.fs.inspect(name);
        return target;
      }
      directory = directory ? `${directory}/${parts[i]}` : parts[i];
      const entry = hub.fs.inspect(directory);
      if (!entry) {
        // Validate the missing suffix against reserved roots too.
        if (i !== parts.length - 1) hub.fs.inspect(name);
        return target;
      }
      if (entry.kind !== (i === parts.length - 1 ? "file" : "directory")) {
        throw new TypeError("invalid_kind");
      }
    }
  } catch (error) {
    if (
      error instanceof VaultSymlinkError ||
      (error instanceof VaultReservedEntryError &&
        error.entryKind !== (error.relative === name ? "file" : "directory"))
    ) throw new TypeError("invalid_kind");
    if (error instanceof VaultPathError) throw new TypeError("invalid_path");
    throw error;
  }
  return target;
}
