// SPDX-License-Identifier: LGPL-3.0-only
import * as path from "@std/path";
import type { HubSettings } from "../config/consumers.ts";
import { serviceSettings } from "../config/consumers.ts";
import { config } from "../config/loader.ts";
import { logger } from "../logger.ts";
import type { StorageEffect } from "./effects.ts";
import { pathKey } from "./paths.ts";
import { ReservedRoots } from "./reserved_roots.ts";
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
  isAbsenceError,
  VaultFs,
  VaultPathError,
  VaultRoot,
  VaultStorageIoError,
} from "./vault_fs.ts";

export type Expectation = symbol;

/** A recursive watch must never cover a known reserved subtree. */
export function planDirectoryWatches(
  ...route: [fs: VaultFs] | [root: string, reserved: ReservedRoots]
): Map<string, boolean> {
  const fs = route.length === 1
    ? route[0]
    : new VaultFs(new VaultRoot(route[0], route[1]));
  const planned = new Map<string, boolean>();
  function visit(parent: string): void {
    let entries: ReturnType<VaultFs["listDir"]>;
    try {
      entries = fs.listDir(parent);
    } catch (error) {
      if (error instanceof VaultPathError && error.kind === "refused") return;
      const cause = error instanceof VaultStorageIoError ? error.cause : error;
      if (
        parent && (isAbsenceError(cause) ||
          cause instanceof Deno.errors.PermissionDenied)
      ) return;
      throw error;
    }
    for (const entry of entries) {
      if (
        entry.kind !== "directory" ||
        (parent === "" && entry.name.startsWith("."))
      ) {
        continue;
      }
      try {
        if (fs.inspect(entry.relative)?.kind !== "directory") continue;
      } catch (error) {
        if (error instanceof VaultPathError && error.kind === "refused") {
          continue;
        }
        throw error;
      }
      const recursive = !fs.root.reserved.containsReservedDescendant(
        entry.absolute,
      );
      planned.set(entry.relative, recursive);
      if (!recursive) visit(entry.relative);
    }
  }
  visit("");
  return planned;
}

interface DirectoryWatch {
  watcher: Deno.FsWatcher;
  recursive: boolean;
}

type WatchDelay = (callback: () => void, milliseconds: number) => () => void;
const WATCH_DEBOUNCE_MS = 300;

export class VaultHub {
  readonly store: HubStore;
  readonly reserved: ReservedRoots;
  readonly fs: VaultFs;
  readonly #scanner: HubScanner;
  readonly #expectations = new Map<Expectation, string[]>();
  readonly #subscribers = new Set<(entries: ChangeEntry[]) => void>();
  readonly #namespaceSubscribers = new Set<
    (hasFileEntries: boolean, structureChanged: boolean) => void
  >();
  readonly #conflictSubscribers = new Set<(revision: number) => void>();
  readonly #scanSubscribers = new Set<() => void>();
  readonly #intervalMs: number;
  readonly #stateRoot: string;
  #timer?: ReturnType<typeof setInterval>;
  #debounce?: ReturnType<typeof setTimeout> | (() => void);
  readonly #watchDelay?: WatchDelay;
  readonly #watchers = new Map<string, DirectoryWatch>();
  readonly #hints = new Set<string>();
  #watchesDirty = false;
  #started = false;
  #closed = false;
  #scanning = false;
  readonly root: string;
  get stateRoot(): string {
    return this.#stateRoot;
  }
  constructor(
    notesPath: string | VaultRoot | VaultFs,
    statePath: string,
    settings: HubSettings = serviceSettings(config()).hub,
    options: {
      changeLimit?: number;
      reservedRoots?: ReservedRoots;
      watchDelay?: WatchDelay;
    } = {},
  ) {
    this.#intervalMs = settings.scanIntervalMs;
    this.#watchDelay = options.watchDelay;
    if (!(this.#intervalMs > 0) || !Number.isFinite(this.#intervalMs)) {
      throw new Error("Hub scanIntervalMs must be positive and finite");
    }
    this.#stateRoot = Deno.realPathSync(statePath);
    const supplied = notesPath instanceof VaultFs ? notesPath : undefined;
    const binding = typeof notesPath === "string"
      ? new VaultRoot(
        notesPath,
        options.reservedRoots ?? ReservedRoots.fromStatePath(statePath),
      )
      : notesPath instanceof VaultFs
      ? notesPath.root
      : notesPath;
    const root = binding.withReservedState(this.#stateRoot);
    if (supplied && root !== binding) {
      throw new Error("Vault reader does not reserve the hub store path");
    }
    this.fs = supplied ?? new VaultFs(root);
    this.root = root.canonical;
    this.reserved = root.reserved;
    this.store = new HubStore(statePath, options);
    try {
      this.#scanner = new HubScanner(
        this.fs,
        this.store,
        (name) =>
          [...this.#expectations.values()].some((paths) =>
            paths.some((p) =>
              p === "" || pathKey(name) === p ||
              pathKey(name).startsWith(p + "/")
            )
          ),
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
  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    const result = this.scanNow();
    this.#timer = setInterval(() => this.#rescan(), this.#intervalMs);
    // Runtime event matching can open/close changed files before our filters run,
    // dropping process-owned SQLite locks. Never recursively watch the vault root:
    // top-level dot directories (especially .globnotes) must not be watched at all.
    if (!result.unknown.includes("")) this.#reconcileWatches();
  }
  retireBackground(): void {
    this.#started = false;
    clearInterval(this.#timer);
    this.#clearWatches();
  }
  stop(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.retireBackground();
    this.#subscribers.clear();
    this.#namespaceSubscribers.clear();
    this.#conflictSubscribers.clear();
    this.#scanSubscribers.clear();
    this.store.close();
  }
  #clearWatches(): void {
    this.#cancelWatchScan();
    const watchers = [...this.#watchers.values()];
    this.#watchers.clear();
    this.#hints.clear();
    this.#watchesDirty = false;
    for (const { watcher } of watchers) watcher.close();
  }
  #cancelWatchScan(): void {
    if (typeof this.#debounce === "function") this.#debounce();
    else clearTimeout(this.#debounce);
    this.#debounce = undefined;
  }

  #scheduleWatchScan(): void {
    this.#cancelWatchScan();
    const flush = () => {
      this.#debounce = undefined;
      const scopes = [...this.#hints];
      this.#hints.clear();
      this.#rescan(scopes);
    };
    if (this.#watchDelay) {
      this.#debounce = this.#watchDelay(flush, WATCH_DEBOUNCE_MS);
      return;
    }
    this.#debounce = setTimeout(() => {
      flush();
    }, WATCH_DEBOUNCE_MS);
  }
  #addWatch(directory: string, recursive: boolean): boolean {
    try {
      const watcher = Deno.watchFs(path.join(this.root, directory), {
        recursive,
      });
      this.#watchers.set(directory, { watcher, recursive });
      void this.#watch(directory, watcher);
      return true;
    } catch (error) {
      logger.warning(
        `Hub watcher unavailable; periodic scans active: ${error}`,
      );
      return false;
    }
  }
  #syncDirectoryWatches(): boolean {
    try {
      const planned = planDirectoryWatches(this.fs);
      for (const [directory, { watcher, recursive }] of this.#watchers) {
        if (directory && planned.get(directory) !== recursive) {
          this.#watchers.delete(directory);
          watcher.close();
        }
      }
      let complete = true;
      for (const [directory, recursive] of planned) {
        if (
          !this.#watchers.has(directory) &&
          !this.#addWatch(directory, recursive)
        ) {
          complete = false;
        }
      }
      return complete;
    } catch (error) {
      logger.warning(
        `Hub watcher inventory failed; periodic scans active: ${error}`,
      );
      return false;
    }
  }
  #reconcileWatches(): void {
    if (
      !this.#watchers.has("") &&
      !this.reserved.isReservedTrackedRelative(this.root, "")
    ) {
      this.#addWatch("", false);
      this.#watchesDirty = true;
    }
    if (
      this.#debounce === undefined && this.#watchesDirty &&
      this.#syncDirectoryWatches()
    ) {
      this.#watchesDirty = false;
    }
  }
  #affectsDirectoryWatches(watchDirectory: string, name: string): boolean {
    if (
      (watchDirectory === "" && !name.includes("/")) ||
      this.#watchers.has(name)
    ) return true;
    try {
      return this.fs.inspect(name)?.kind === "directory";
    } catch (error) {
      if (
        error instanceof VaultPathError && error.kind === "refused"
      ) {
        return false;
      }
      throw error;
    }
  }
  #markWatchesDirty(name: string): void {
    this.#watchesDirty = true;
    if (!name) return;
    // A renamed directory's old iterator can follow the stale inode. Retire
    // that watch immediately; attach the replacement after the debounce.
    for (const [directory, { watcher }] of this.#watchers) {
      if (directory === name || directory.startsWith(name + "/")) {
        this.#watchers.delete(directory);
        watcher.close();
      }
    }
  }
  async #watch(directory: string, watcher: Deno.FsWatcher): Promise<void> {
    try {
      for await (const event of watcher) {
        if (
          !this.#started || this.#watchers.get(directory)?.watcher !== watcher
        ) break;
        if (event.kind === "access") continue;
        const structure = ["create", "remove", "rename"].includes(event.kind);
        let schedule = false;
        for (const absolute of event.paths) {
          const relative = this.relativePath(absolute);
          if (relative === null) continue;
          const parent = path.dirname(relative);
          const scope = parent === "." ? "" : parent;
          if (this.reserved.isReservedTrackedRelative(this.root, relative)) {
            // A reserved boundary can change coverage but cannot postpone a
            // pending scan. If idle, the periodic scan will reconcile it.
            if (
              structure && relative &&
              !this.reserved.isReservedTrackedRelative(this.root, scope)
            ) {
              this.#markWatchesDirty(relative);
            }
            continue;
          }
          if (structure && this.#affectsDirectoryWatches(directory, relative)) {
            this.#markWatchesDirty(relative);
            schedule = true;
          }
          if (!this.#hints.has(scope)) {
            this.#hints.add(scope);
            schedule = true;
          }
        }
        if (schedule) this.#scheduleWatchScan();
      }
    } catch (error) {
      if (this.#started) {
        logger.warning(`Hub watcher failed; periodic scans active: ${error}`);
      }
    } finally {
      if (this.#watchers.get(directory)?.watcher === watcher) {
        this.#watchers.delete(directory);
        if (this.#started && directory !== "") this.#watchesDirty = true;
        watcher.close();
      }
    }
  }
  #rescan(directories?: string[]): void {
    try {
      const result = this.scanNow(directories);
      if (!this.#started) return;
      if (result.unknown.includes("")) {
        // The native iterator can remain open on an old inode indefinitely.
        this.#clearWatches();
        return;
      }
      this.#reconcileWatches();
    } catch (error) {
      logger.error(`Hub scan failed: ${error}`);
    }
  }
  scanNow(targets?: string[]): ScanStats {
    if (this.#scanning) throw new Error("Hub scan already in progress");
    this.#scanning = true;
    const revision = this.conflictRevision();
    try {
      const { mutations, stats, namespaceChanged } = this.#scanner.scan(
        targets,
      );
      if (stats.unknown.includes("")) return stats;
      this.#publish(
        this.store.apply(mutations, "local", null),
        namespaceChanged,
      );
      this.#publishScanCompleted();
      return stats;
    } finally {
      this.#scanning = false;
      this.#publishConflicts(revision);
    }
  }
  expect(absolutePaths: readonly string[]): Expectation {
    const paths = absolutePaths.map((p) => this.relativePath(p))
      .filter((p): p is string => p !== null);
    // Folder observation has one owner. Ingest the actual file/directory targets
    // before reservation, preserving local versions and facts before our effect.
    if (paths.length) this.scanNow(paths);
    const token = Symbol("hub-write");
    this.#expectations.set(token, paths.map(pathKey));
    return token;
  }

  #visiblePath(absolute: string): string | null {
    const relative = this.relativePath(absolute);
    return relative === null ||
        this.reserved.isReservedTrackedRelative(this.root, relative)
      ? null
      : relative;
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
        const relative = this.#visiblePath(effect.path);
        const old = effect.kind === "rename" && effect.oldPath
          ? this.#visiblePath(effect.oldPath) ?? undefined
          : undefined;
        if (relative === null) {
          if (old) {
            for (const file of this.store.files()) {
              if (
                file.diskPath === old || file.diskPath.startsWith(old + "/")
              ) {
                mutations.set(file.key, { path: file.diskPath });
              }
            }
            namespaceChanged = true;
          }
          continue;
        }
        if (effect.kind === "mkdir") {
          namespaceChanged = true;
          continue;
        }
        if (effect.kind === "rename" && old) {
          // Directory attachment moves are represented by a single storage effect.
          const descendants = this.store.files().filter((f) =>
            f.diskPath.startsWith(old + "/")
          );
          if (descendants.length) {
            for (const file of descendants) {
              const destination = relative + file.diskPath.slice(old.length);
              const observed = this.reserved.isReservedTrackedRelative(
                  this.root,
                  destination,
                )
                ? null
                : observeFile(this.fs, destination);
              if (observed) {
                mutations.set(pathKey(destination), {
                  path: destination,
                  oldPath: file.diskPath,
                  file: observed,
                });
              } else {
                mutations.set(file.key, { path: file.diskPath });
              }
            }
          }
          mutations.delete(pathKey(old));
        }
        const file = observeFile(this.fs, relative);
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
  #publish(entries: ChangeEntry[], namespaceChanged = false): void {
    if (entries.length || namespaceChanged) {
      for (const subscriber of this.#namespaceSubscribers) {
        try {
          subscriber(entries.length > 0, namespaceChanged);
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
  /** Successful inventory completion, including scans with no file changes. */
  subscribeScanCompleted(callback: () => void): () => void {
    this.#scanSubscribers.add(callback);
    return () => {
      this.#scanSubscribers.delete(callback);
    };
  }
  #publishScanCompleted(): void {
    for (const subscriber of this.#scanSubscribers) {
      try {
        subscriber();
      } catch (error) {
        logger.error(`Hub scan completion subscriber failed: ${error}`);
      }
    }
  }
  /** Value-free invalidation for file batches and observed directory/collision
   * changes. File subscriptions retain their nonempty-batch contract. */
  subscribeNamespace(
    callback: (hasFileEntries: boolean, structureChanged: boolean) => void,
  ): () => void {
    this.#namespaceSubscribers.add(callback);
    return () => {
      this.#namespaceSubscribers.delete(callback);
    };
  }
  changesSince(cursor: number, options?: ReplayOptions) {
    return this.store.changesSince(cursor, options);
  }
  sequence(): number {
    return this.store.sequence();
  }
  fileState(name: string) {
    return this.store.fileState(name);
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
    return this.store.conflict(id);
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
    return this.store.conflicts();
  }
  /** One vault coordinate system for canonical storage effects and configured-root walks. */
  relativePath(absolute: string): string | null {
    return this.fs.root.relativePath(absolute);
  }
  collisions() {
    return this.#scanner.collisions();
  }
}
