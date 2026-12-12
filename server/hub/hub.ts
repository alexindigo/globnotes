// SPDX-License-Identifier: LGPL-3.0-only
import * as path from "@std/path";
import type { HubSettings } from "../config/consumers.ts";
import { serviceSettings } from "../config/consumers.ts";
import { config } from "../config/loader.ts";
import { logger } from "../logger.ts";
import type { StorageEffect } from "./effects.ts";
import { pathKey, within } from "./paths.ts";
import { HubScanner, observeFile } from "./scanner.ts";
import {
  HubStore,
  type PeerAcknowledgement,
  type ReplayOptions,
} from "./store.ts";
import type {
  ChangeEntry,
  Conflict,
  Mutation,
  Peer,
  ScanStats,
} from "./types.ts";
import {
  combineOwnership,
  deniedPath,
  directoryRelative,
  failInspection,
  inspectOwnership,
  matchOwnership,
  ownedPath,
  type PathOwnership,
  unknownPath,
  type VaultRootPolicy,
} from "../vaults/roots.ts";

export type Expectation = symbol;
export class VaultHub {
  readonly store: HubStore;
  readonly #scanner: HubScanner;
  readonly #expectations = new Map<Expectation, string[]>();
  readonly #subscribers = new Set<(entries: ChangeEntry[]) => void>();
  readonly #namespaceSubscribers = new Set<
    (committed: boolean, structureChanged: boolean, reconcile: boolean) => void
  >();
  readonly #conflictSubscribers = new Set<(revision: number) => void>();
  readonly #intervalMs: number;
  readonly #stateRoot: string;
  readonly #configuredRoot: string;
  #timer?: ReturnType<typeof setInterval>;
  #debounce?: ReturnType<typeof setTimeout>;
  readonly #watchers = new Map<string, Deno.FsWatcher>();
  #hints = new Set<string>();
  #started = false;
  #scanning = false;
  #scanTopology?: number;
  #watchInventoryPending = true;
  readonly root: string;
  readonly ownership?: VaultRootPolicy;
  get stateRoot(): string {
    return this.#stateRoot;
  }
  constructor(
    notesPath: string,
    statePath: string,
    settings: HubSettings = serviceSettings(config()).hub,
    options: { changeLimit?: number; ownership?: VaultRootPolicy } = {},
  ) {
    this.ownership = options.ownership;
    this.#configuredRoot = path.resolve(notesPath);
    this.root = Deno.realPathSync(notesPath);
    this.#intervalMs = settings.scanIntervalMs;
    if (!(this.#intervalMs > 0) || !Number.isFinite(this.#intervalMs)) {
      throw new Error("Hub scanIntervalMs must be positive and finite");
    }
    this.#stateRoot = Deno.realPathSync(statePath);
    this.store = new HubStore(statePath, options);
    try {
      this.#scanner = new HubScanner(
        this.root,
        this.#stateRoot,
        this.store,
        (name) =>
          [...this.#expectations.values()].some((paths) =>
            paths.some((p) =>
              p === "" || pathKey(name) === p ||
              pathKey(name).startsWith(p + "/")
            )
          ),
        this.ownership,
      );
    } catch (error) {
      try {
        this.store.close();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Hub construction failed", {
          cause: error,
        });
      }
      throw error;
    }
  }
  inspect(name: string): PathOwnership {
    return inspectOwnership(this.ownership, path.join(this.root, name));
  }
  #relative(root: string, target: string): string | null {
    return this.ownership
      ? directoryRelative(root, target)
      : within(root, target)
      ? path.relative(root, target)
      : null;
  }
  start(): void {
    if (this.#started) return;
    this.#started = true;
    // Runtime event matching can open/close changed files before our filters run,
    // dropping process-owned SQLite locks. Never recursively watch the vault root:
    // top-level dot directories (especially .globnotes) must not be watched at all.
    this.#addWatch("", false);
    this.scanNow();
    this.#timer = setInterval(() => this.#rescan(), this.#intervalMs);
  }
  stop(): void {
    this.#started = false;
    clearInterval(this.#timer);
    clearTimeout(this.#debounce);
    for (const watcher of this.#watchers.values()) watcher.close();
    this.#watchers.clear();
    this.#hints.clear();
    this.store.close();
  }
  #addWatch(directory: string, recursive: boolean): boolean {
    try {
      const watcher = Deno.watchFs(path.join(this.root, directory), {
        recursive,
      });
      this.#watchers.set(directory, watcher);
      void this.#watch(directory, watcher);
      return true;
    } catch (error) {
      logger.warning(
        `Hub watcher unavailable; periodic scans active: ${error}`,
      );
      return false;
    }
  }
  #syncDirectoryWatches(): void {
    this.#watchInventoryPending = true;
    try {
      let complete = true;
      // A recursive watcher cannot skip protected metadata inside its tree.
      // Periodic scans still cover the ordinary files in those directories.
      const directories = new Set(
        [...Deno.readDirSync(this.root)]
          .filter((entry) =>
            entry.isDirectory && !entry.name.startsWith(".") &&
            matchOwnership(
              inspectOwnership(
                this.ownership,
                path.join(this.root, entry.name),
                false,
                true,
              ),
              {
                owned: () => true,
                denied: () => false,
                unknown: () => {
                  complete = false;
                  return false;
                },
              },
            ) &&
            this.#relative(
                this.#stateRoot,
                path.join(this.root, entry.name),
              ) === null &&
            this.#relative(
                path.join(this.root, entry.name),
                this.#stateRoot,
              ) === null
          )
          .map((entry) => entry.name),
      );
      for (const [directory, watcher] of this.#watchers) {
        if (directory && !directories.has(directory)) {
          this.#watchers.delete(directory);
          watcher.close();
        }
      }
      for (const directory of directories) {
        if (
          !this.#watchers.has(directory) && !this.#addWatch(directory, true)
        ) complete = false;
      }
      this.#watchInventoryPending = !complete;
    } catch (error) {
      logger.warning(
        `Hub watcher inventory failed; periodic scans active: ${error}`,
      );
    }
  }
  async #watch(directory: string, watcher: Deno.FsWatcher): Promise<void> {
    try {
      for await (const event of watcher) {
        if (!this.#started || this.#watchers.get(directory) !== watcher) break;
        if (event.kind === "access") continue;
        if (directory === "") {
          // A removed/renamed directory may already have a replacement at the
          // same path by this turn. Retire the old inode's watch before inventory.
          if (["create", "remove", "rename"].includes(event.kind)) {
            for (const absolute of event.paths) {
              // Retire by the event coordinate even if the new directory's
              // ownership cannot yet be inspected.
              const name = path.relative(this.root, absolute);
              if (!name || name.includes(path.SEPARATOR)) continue;
              const previous = this.#watchers.get(name);
              if (previous) {
                this.#watchers.delete(name);
                previous.close();
              }
            }
          }
          this.#syncDirectoryWatches();
        }
        for (const absolute of event.paths) {
          matchOwnership(this.inspectRelativePath(absolute), {
            owned: (relative) => {
              if (
                this.#relative(
                  this.#stateRoot,
                  path.join(this.root, relative),
                ) !== null
              ) return;
              const directory = path.dirname(relative);
              this.#hints.add(directory === "." ? "" : directory);
            },
            denied: () => {},
            unknown: () => {
              this.#hints.add("");
            },
          });
        }
        if (!this.#hints.size) continue;
        clearTimeout(this.#debounce);
        this.#debounce = setTimeout(() => {
          const scopes = [...this.#hints];
          this.#hints.clear();
          this.#rescan(scopes);
        }, 300);
      }
    } catch (error) {
      if (this.#started) {
        logger.warning(`Hub watcher failed; periodic scans active: ${error}`);
      }
    } finally {
      if (this.#watchers.get(directory) === watcher) {
        this.#watchers.delete(directory);
        watcher.close();
      }
    }
  }
  #rescan(directories?: string[]): void {
    try {
      this.scanNow(directories);
    } catch (error) {
      logger.error(`Hub scan failed: ${error}`);
    }
  }
  scanNow(targets?: string[]): ScanStats {
    if (this.#scanning) throw new Error("Hub scan already in progress");
    this.#scanning = true;
    try {
      const revision = this.conflictRevision();
      const topology = this.ownership?.revision;
      const changed = topology !== this.#scanTopology;
      const { mutations, stats, namespaceChanged } = this.#scanner.scan(
        changed ? undefined : targets,
      );
      try {
        this.#publish(
          this.store.apply(mutations, "local", null),
          namespaceChanged || changed,
          (changed || targets === undefined) && stats.unknown.length === 0,
        );
        this.#scanTopology = topology;
        if (this.#started && (changed || this.#watchInventoryPending)) {
          this.#syncDirectoryWatches();
        }
      } finally {
        this.#publishConflicts(revision);
      }
      return stats;
    } finally {
      this.#scanning = false;
    }
  }
  expect(absolutePaths: readonly string[]): Expectation {
    const paths = absolutePaths.flatMap((p) =>
      matchOwnership(this.inspectRelativePath(p), {
        owned: (name) => [name],
        denied: () => [],
        unknown: failInspection,
      })
    );
    // Folder observation has one owner. Ingest the actual file/directory targets
    // before reservation, preserving local versions and facts before our effect.
    if (paths.length) this.scanNow(paths);
    const token = Symbol("hub-write");
    this.#expectations.set(token, paths.map(pathKey));
    return token;
  }
  record(
    token: Expectation,
    effects: readonly StorageEffect[],
    origin: string,
    peer: Peer = "globnotes",
    ack?: PeerAcknowledgement,
  ): void {
    if (!this.#expectations.has(token)) {
      throw new Error("Unknown hub expectation");
    }
    let entries: ChangeEntry[];
    let namespaceChanged = false;
    const revision = this.conflictRevision();
    try {
      // Fold repeated writes and rename+write to one resulting file observation.
      const mutations = new Map<string, Mutation>();
      for (const effect of effects) {
        const relative = matchOwnership<string | null>(
          this.inspectRelativePath(effect.path),
          {
            owned: (name) => name,
            denied: () => null,
            unknown: failInspection,
          },
        );
        if (relative === null) continue;
        if (effect.kind === "mkdir") {
          namespaceChanged = true;
          continue;
        }
        const old = effect.oldPath
          ? matchOwnership<string | undefined>(
            this.inspectRelativePath(effect.oldPath),
            {
              owned: (name) => name,
              denied: () => undefined,
              unknown: failInspection,
            },
          )
          : undefined;
        if (effect.kind === "rename" && old) {
          // Directory attachment moves are represented by a single storage effect.
          const descendants = this.store.files().filter((f) =>
            f.diskPath.startsWith(old + "/")
          );
          if (descendants.length) {
            for (const file of descendants) {
              const destination = relative + file.diskPath.slice(old.length);
              const observed = observeFile(
                this.root,
                destination,
                this.ownership,
              );
              if (observed) {
                mutations.set(pathKey(destination), {
                  path: destination,
                  oldPath: file.diskPath,
                  file: observed,
                });
              }
            }
          }
          mutations.delete(pathKey(old));
        }
        let file;
        try {
          file = observeFile(this.root, relative, this.ownership);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
        if (file) {
          const previous = this.store.fileState(relative);
          if (previous && previous.diskPath !== relative && !old) {
            namespaceChanged = true;
            continue;
          }
          mutations.set(pathKey(relative), {
            path: relative,
            file,
            oldPath: old ?? mutations.get(pathKey(relative))?.oldPath,
          });
        } else if (this.store.fileState(relative)) {
          mutations.set(pathKey(relative), { path: relative });
        } else namespaceChanged = true;
      }
      entries = this.store.apply([...mutations.values()], peer, origin, ack);
    } finally {
      this.#expectations.delete(token);
      this.#publishConflicts(revision);
    }
    this.#publish(entries!, namespaceChanged);
  }
  #withheldPublication = false;
  #publish(
    entries: ChangeEntry[],
    namespaceChanged = false,
    completeScan = false,
  ): void {
    const committed = entries.length > 0;
    const published = entries.length;
    if (this.ownership) {
      entries = entries.filter((entry) =>
        matchOwnership(this.#inspectChange(entry), {
          owned: () => true,
          denied: () => false,
          // Reconcile withheld observations on the next complete scan.
          unknown: () => false,
        })
      );
    }
    const withheld = entries.length !== published;
    // Incremental projections can reconcile against a complete observation,
    // even when recovery produces no new log entry. Keep no withheld names.
    const reconcile = completeScan && this.#withheldPublication && !withheld;
    this.#withheldPublication = withheld ||
      this.#withheldPublication && !reconcile;
    if (committed || namespaceChanged || reconcile) {
      for (const subscriber of this.#namespaceSubscribers) {
        try {
          subscriber(committed, namespaceChanged, reconcile);
        } catch (error) {
          logger.error(`Hub namespace subscriber failed: ${error}`);
        }
      }
    }
    if (!entries.length) return;
    for (const subscriber of this.#subscribers) {
      try {
        subscriber(structuredClone(entries));
      } catch (error) {
        logger.error(`Hub subscriber failed: ${error}`);
      }
    }
  }
  subscribe(callback: (entries: ChangeEntry[]) => void): () => void {
    this.#subscribers.add(callback);
    return () => {
      this.#subscribers.delete(callback);
    };
  }
  /** Value-free invalidation for file batches and observed directory/collision
   * changes. File subscriptions retain their nonempty-batch contract. */
  subscribeNamespace(
    callback: (
      committed: boolean,
      structureChanged: boolean,
      reconcile: boolean,
    ) => void,
  ): () => void {
    this.#namespaceSubscribers.add(callback);
    return () => {
      this.#namespaceSubscribers.delete(callback);
    };
  }
  changesSince(cursor: number, options?: ReplayOptions) {
    const page = this.store.changesSince(cursor, options);
    if (!this.ownership) return page;
    let denied = false;
    for (const entry of page.entries) {
      matchOwnership(this.#inspectChange(entry), {
        owned: () => {},
        denied: () => {
          denied = true;
        },
        unknown: failInspection,
      });
    }
    return denied ? { gap: true, entries: [] } : page;
  }
  #inspectChange(entry: Pick<ChangeEntry, "path" | "oldPath">): PathOwnership {
    const current = entry.path === null
      ? ownedPath("")
      : this.inspect(entry.path);
    const previous = entry.oldPath === null
      ? ownedPath("")
      : this.inspect(entry.oldPath);
    return combineOwnership(current, previous);
  }
  sequence(): number {
    return this.store.sequence();
  }
  fileState(name: string, requireInspectable = false) {
    const unavailable = () => requireInspectable ? failInspection() : null;
    const file = this.store.fileState(name);
    return matchOwnership(this.inspect(name), {
      owned: () =>
        file && file.diskPath !== name
          ? matchOwnership(this.inspect(file.diskPath), {
            owned: () => file,
            denied: () => null,
            unknown: unavailable,
          })
          : file,
      denied: () => null,
      unknown: unavailable,
    });
  }
  files(requireInspectable = false) {
    return this.store.files().filter((file) =>
      matchOwnership(this.inspect(file.diskPath), {
        owned: () => true,
        denied: () => false,
        unknown: () => requireInspectable ? failInspection() : false,
      })
    );
  }
  recordConflict(conflict: Omit<Conflict, "revision">): void {
    // A guard awaited while creating the copy may let the watcher observe a
    // deletion first. Reconcile both members before admitting plaintext names.
    this.scanNow(
      [conflict.path, conflict.copyPath].filter((p): p is string => p !== null),
    );
    const revision = this.conflictRevision();
    this.store.recordConflict(conflict);
    this.#publishConflicts(revision);
  }
  conflict(id: string): Conflict | null {
    const conflict = this.store.conflict(id);
    return conflict && matchOwnership(this.#inspectConflict(conflict), {
      owned: () => conflict,
      denied: () => null,
      unknown: () => null,
    });
  }
  conflictRevision(): number {
    return this.store.conflictRevision();
  }
  closeConflict(id: string, expectedRevision: number): boolean {
    const revision = this.conflictRevision();
    const closed = this.store.closeConflict(id, expectedRevision);
    this.#publishConflicts(revision);
    return closed;
  }
  subscribeConflicts(callback: (revision: number) => void): () => void {
    this.#conflictSubscribers.add(callback);
    return () => {
      this.#conflictSubscribers.delete(callback);
    };
  }
  #publishConflicts(before: number): void {
    const revision = this.conflictRevision();
    if (revision === before) return;
    for (const subscriber of this.#conflictSubscribers) {
      try {
        subscriber(revision);
      } catch (error) {
        logger.error(`Hub conflict subscriber failed: ${error}`);
      }
    }
  }
  conflicts(): Conflict[] {
    return this.store.conflicts().filter((conflict) =>
      matchOwnership(this.#inspectConflict(conflict), {
        owned: () => true,
        denied: () => false,
        unknown: () => false,
      })
    );
  }
  #inspectConflict(conflict: Conflict): PathOwnership {
    return this.#inspectChange({
      path: conflict.path,
      oldPath: conflict.copyPath,
    });
  }
  /** One vault coordinate system for canonical storage effects and configured-root walks. */
  inspectRelativePath(absolute: string): PathOwnership {
    const resolved = path.resolve(absolute);
    return matchOwnership(inspectOwnership(this.ownership, resolved), {
      owned: () => {
        // An alias inside the real root can point to an ancestor: prefer its spelling.
        try {
          for (const root of [this.#configuredRoot, this.root]) {
            const relative = this.#relative(root, resolved);
            if (relative !== null) {
              return ownedPath(relative.split(path.SEPARATOR).join("/"));
            }
          }
          return deniedPath;
        } catch {
          return unknownPath;
        }
      },
      denied: () => deniedPath,
      unknown: () => unknownPath,
    });
  }
  collisions() {
    return this.#scanner.collisions();
  }
}
