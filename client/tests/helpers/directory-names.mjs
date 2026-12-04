// SPDX-License-Identifier: LGPL-3.0-only
import { readdirSync } from "node:fs";

/** Snapshot every entry name in a stable order, independent of the filesystem. */
export function directoryNames(path) {
  return readdirSync(path).sort();
}

/** Match the Deno helper's entry shape without sorting by locale. */
export function directoryEntries(path) {
  return readdirSync(path, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    isFile: entry.isFile(),
    isDirectory: entry.isDirectory(),
    isSymlink: entry.isSymbolicLink(),
  })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}
