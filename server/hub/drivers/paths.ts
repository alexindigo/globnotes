// SPDX-License-Identifier: LGPL-3.0-only
import * as path from "@std/path";
import { isStagingName } from "../effects.ts";
import { pathKey, within } from "../paths.ts";
import { isReservedSegment } from "../reserved_roots.ts";
import type { VaultHub } from "../hub.ts";

/** Drivers see all regular vault files, including dotfiles, but never host state. */
export function driverTarget(hub: VaultHub, name: string): string {
  return checkedTarget(hub, name, (directory, part) => {
    for (const entry of Deno.readDirSync(directory)) {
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
        for (const entry of Deno.readDirSync(directory)) {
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
  if (!within(hub.root, full)) {
    throw new TypeError("invalid_path");
  }
  let directory = hub.root, canonical = hub.root;
  try {
    canonical = Deno.realPathSync(directory);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const boundary = canonical;
  for (let i = 0; i < parts.length; i++) {
    try {
      if (collision(directory, parts[i])) throw new TypeError("name_collision");
      directory = path.join(directory, parts[i]);
      const info = Deno.lstatSync(directory);
      if (
        info.isSymlink ||
        (i === parts.length - 1 ? !info.isFile : !info.isDirectory)
      ) throw new TypeError("invalid_kind");
      const observed = Deno.realPathSync(directory);
      // Earlier components (including the root's ancestors) were already
      // checked. Use this component's lstat rather than restatting the route.
      if (
        (i === 0 &&
          hub.reserved.isReservedAbsolute(boundary, undefined, boundary)) ||
        hub.reserved.isReservedAbsolute(observed, [{
          path: directory,
          dev: info.dev,
          ino: info.ino,
        }], boundary)
      ) {
        throw new TypeError("invalid_path");
      }
      canonical = observed;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        const missing = path.join(canonical, ...parts.slice(i));
        if (
          (i === 0 &&
            hub.reserved.isReservedAbsolute(boundary, undefined, boundary)) ||
          hub.reserved.containsCanonical(full) ||
          hub.reserved.containsCanonical(missing)
        ) {
          throw new TypeError("invalid_path");
        }
        return {
          path: full,
          canonical: missing,
        };
      }
      if (error instanceof Deno.errors.NotADirectory) {
        throw new TypeError("invalid_kind");
      }
      throw error;
    }
  }
  return { path: full, canonical };
}
