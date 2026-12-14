// SPDX-License-Identifier: LGPL-3.0-only
import { logger } from "../logger.ts";
import { pathKey } from "./paths.ts";
import { ReservedRoots } from "./reserved_roots.ts";
import type { HubStore } from "./store.ts";
import type { Collision, Mutation, Observation, ScanStats } from "./types.ts";
import {
  VaultFs,
  VaultPathError,
  VaultRoot,
  VaultUnstableReadError,
} from "./vault_fs.ts";
export { verifyHealthyRoot } from "./vault_fs.ts";

/** Stream bytes; never keep note contents in hub state. No symlink traversal. */
export function observeFile(
  root: string | VaultFs,
  relative: string,
  reserved?: ReservedRoots,
): Observation | null {
  const fs = typeof root === "string"
    ? new VaultFs(
      new VaultRoot(root, reserved ?? new ReservedRoots({ stateRoots: [] })),
    )
    : root;
  try {
    return fs.hashFile(relative);
  } catch (error) {
    if (error instanceof VaultPathError && error.kind === "refused") {
      return null;
    }
    throw error;
  }
}

export class HubScanner {
  readonly #warned = new Set<string>();
  readonly #unknownWarnings = new Set<string>();
  #collisions: Collision[] = [];
  #namespace = new Map<string, string>();
  constructor(
    readonly fs: VaultFs,
    readonly store: HubStore,
    readonly expected: (name: string) => boolean,
  ) {}
  collisions(): Collision[] {
    return structuredClone(this.#collisions);
  }
  scan(
    targets = [""],
  ): { mutations: Mutation[]; stats: ScanStats; namespaceChanged: boolean } {
    const unreadable: string[] = [];
    const stats: ScanStats = {
      files: 0,
      hashed: 0,
      symlinks: 0,
      unknown: unreadable,
    };
    const unknown = (relative: string, error: unknown) => {
      unreadable.push(relative);
      if (!this.#unknownWarnings.has(relative)) {
        this.#unknownWarnings.add(relative);
        logger.warning(`Hub scan could not read '${relative}': ${error}`);
      }
    };
    const rootCheck = this.fs.root.verifyHealthy();
    if (!rootCheck.ok) {
      unknown("", rootCheck.reason);
      return { mutations: [], stats, namespaceChanged: false };
    }
    const collisionNamespace = () =>
      JSON.stringify(
        this.#collisions.map((c) =>
          JSON.stringify({ key: c.key, paths: [...c.paths].sort() })
        ).sort(),
      );
    const previousCollisions = collisionNamespace();
    const namespace = new Map<string, string>();
    const known = this.store.files(), found = new Map<string, Observation>();
    const byKey = new Map(known.map((file) => [file.key, file]));
    const names = new Map<string, string[]>();
    const addFile = (name: string) => {
      const key = pathKey(name);
      const matches = names.get(key) ?? [];
      matches.push(name);
      names.set(key, matches);
      stats.files++;
    };
    // Collapse overlapping scopes so watcher hints cannot double-observe a file.
    const scopes = [...new Set(targets)].filter((dir, i, all) =>
      !all.some((parent, j) =>
        j !== i && (parent === "" || dir.startsWith(parent + "/"))
      )
    );
    const walked = this.fs.walk(scopes);
    for (const issue of walked.unknown) unknown(issue.path, issue.error);
    if (unreadable.includes("")) {
      return { mutations: [], stats, namespaceChanged: false };
    }
    stats.symlinks = walked.symlinks;
    for (const { relative, kind } of walked.entries) {
      if (kind === "file") addFile(relative);
      else namespace.set(relative, kind);
    }
    const inScope = (name: string) =>
      scopes.some((d) => !d || name === d || name.startsWith(d + "/"));
    // Choose one owner only after collecting the normalized namespace. Two
    // colliding parent directories must not let traversal order replace it.
    for (const [key, paths] of names) {
      const previous = byKey.get(key);
      if (paths.some((name) => this.expected(name))) continue;
      if (previous && !paths.includes(previous.diskPath)) {
        try {
          const owner = observeFile(this.fs, previous.diskPath);
          if (owner) {
            paths.unshift(previous.diskPath);
            found.set(key, owner);
            stats.hashed++;
            continue;
          }
        } catch (error) {
          unknown(previous.diskPath, error);
          continue;
        }
      }
      const name = previous && paths.includes(previous.diskPath)
        ? previous.diskPath
        : paths[0];
      try {
        const info = this.fs.inspect(name);
        if (!info) {
          unknown(name, "File disappeared during hub observation");
          continue;
        }
        if (
          info.kind === "file" && previous?.diskPath === name &&
          previous.size === info.size && previous.mtimeMs === info.mtimeMs
        ) {
          found.set(key, previous);
        } else if (info.kind === "file") {
          const file = this.fs.hashFile(name);
          stats.hashed++;
          if (file) found.set(key, file);
          else unknown(name, "File disappeared during hub observation");
        } else {
          stats.hashed++;
        }
      } catch (error) {
        if (error instanceof VaultUnstableReadError) stats.hashed++;
        unknown(name, error);
      }
    }
    const postCheck = this.fs.root.verifyHealthy();
    if (!postCheck.ok && !unreadable.includes("")) {
      unreadable.length = 0;
      unknown("", postCheck.reason);
    }
    if (unreadable.includes("")) {
      return { mutations: [], stats, namespaceChanged: false };
    }
    this.#collisions = this.#collisions.filter((c) =>
      !names.has(c.key) && !c.paths.some(inScope)
    );
    for (const [key, paths] of names) {
      if (paths.length > 1) {
        this.#collisions.push({ key, paths });
        if (!this.#warned.has(key)) {
          this.#warned.add(key);
          logger.warning(`Hub NFC collision: ${JSON.stringify(paths)}`);
        }
      }
    }
    // Raw non-file spellings matter even when an empty colliding directory
    // creates no file mutation. Preserve observations below unknown subtrees;
    // ordinary file names remain owned by the file store, not a second cache.
    const nextNamespace = new Map(
      [...this.#namespace].filter(([name]) =>
        !inScope(name) ||
        unreadable.some((scope) =>
          !scope || name === scope || name.startsWith(scope + "/")
        )
      ),
    );
    for (const [name, kind] of namespace) nextNamespace.set(name, kind);
    const namespaceChanged = previousCollisions !== collisionNamespace() ||
      nextNamespace.size !== this.#namespace.size ||
      [...nextNamespace].some(([name, kind]) =>
        this.#namespace.get(name) !== kind
      );
    this.#namespace = nextNamespace;
    const missing = known.filter((f) =>
      inScope(f.diskPath) && !found.has(f.key) &&
      !this.expected(f.diskPath) && !unreadable.some((d) =>
        !d || f.diskPath === d || f.diskPath.startsWith(d + "/")
      )
    );
    const added = [...found.values()].filter((f) => !byKey.has(f.key));
    const mutations: Mutation[] = [];
    const moved = new Set<string>();
    const sourcesByHash = groupByHash(missing),
      targetsByHash = groupByHash(added);
    for (const file of added) {
      const sources = sourcesByHash.get(file.hash) ?? [];
      const targets = targetsByHash.get(file.hash)!;
      if (sources.length === 1 && targets.length === 1) {
        moved.add(sources[0].key);
        mutations.push({
          path: file.diskPath,
          oldPath: sources[0].diskPath,
          file,
        });
      } else mutations.push({ path: file.diskPath, file });
    }
    for (const file of found.values()) {
      const previous = byKey.get(file.key);
      if (!previous) continue;
      if (previous.diskPath !== file.diskPath) {
        mutations.push({
          path: file.diskPath,
          oldPath: previous.diskPath,
          file,
        });
      } else if (previous.hash !== file.hash) {
        mutations.push({ path: file.diskPath, file });
      } else {this.store.refresh({
          ...previous,
          size: file.size,
          mtimeMs: file.mtimeMs,
        });}
    }
    for (const file of missing) {
      if (!moved.has(file.key)) mutations.push({ path: file.diskPath });
    }
    return { mutations, stats, namespaceChanged };
  }
}

function groupByHash<T extends { hash: string }>(files: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const file of files) {
    const group = groups.get(file.hash) ?? [];
    group.push(file);
    groups.set(file.hash, group);
  }
  return groups;
}
