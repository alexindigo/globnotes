// SPDX-License-Identifier: LGPL-3.0-only
import { walkSync } from "@std/fs";

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Snapshot every entry with its native type flags, in name order. */
export function directoryEntries(
  path: string | URL,
  read: (path: string | URL) => Iterable<Deno.DirEntry> = Deno.readDirSync,
): Deno.DirEntry[] {
  return Array.from(read(path)).sort((a, b) => compareNames(a.name, b.name));
}

export function directoryNames(path: string | URL): string[] {
  return directoryEntries(path).map((entry) => entry.name);
}

/** Snapshot the non-directory entries of a tree without following symlinks. */
export function directoryTreeFiles(root: string | URL) {
  return [...walkSync(root, { includeDirs: false })].sort((a, b) =>
    compareNames(a.path, b.path)
  );
}

/** Observe or inject a fault at product I/O without reading a directory in the test. */
export function observeDirectoryReads(observer: {
  beforeRead?: (path: string | URL) => void;
  onEntry?: () => void;
}): () => void {
  const read = Deno.readDirSync;
  Deno.readDirSync = (path) => {
    observer.beforeRead?.(path);
    const entries = read(path);
    return (function* () {
      for (const entry of entries) {
        observer.onEntry?.();
        yield entry;
      }
    })();
  };
  return () => {
    Deno.readDirSync = read;
  };
}
