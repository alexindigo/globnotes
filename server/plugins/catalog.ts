// SPDX-License-Identifier: LGPL-3.0-only
/** Instance-owned executable sources. No vault policy or source fetching. */
import * as path from "@std/path";
import { createUuid } from "../../shared/uuid.ts";
import type { VaultAuthorityLease } from "../auth/authority.ts";
import type { InstanceSessions } from "../auth/sessions.ts";
import {
  type PublicationOutcome,
  PublicationRecoveryRequired,
  StoredConfigConflict,
  type StoredConfigSnapshot,
} from "../config/file_store.ts";
import { createOwnedPublication } from "../config/owned_publication.ts";
import { isPluginSourceId } from "../config/schema.ts";
import { openStateDirectory, physicalStateRoot } from "../config/state_root.ts";
import { logger } from "../logger.ts";
import {
  createOperationLease,
  type OperationLease,
} from "../operation_lease.ts";
import { pluginId, record } from "./contracts.ts";
import { assertMayInstallOrUpdate } from "./installation_policy.ts";
import {
  installedSource,
  isInstalledSourceFingerprint,
} from "./installed_source.ts";
import {
  type InstalledLocation,
  type InstalledPluginInventory,
  InstalledPluginInventory as Inventory,
} from "./inventory.ts";
import { discoverPluginDirs, readManifest } from "./manifest.ts";

export const BUNDLED_PLUGIN_ROOT = path.fromFileUrl(
  new URL("../../plugins", import.meta.url),
);
const BUILT_IN = { kind: "built-in" } as const;
const FOLDER = { kind: "folder" } as const;
const GENERATIONS = ".catalog-generations";
const GENERATION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

interface CatalogRecord {
  readonly id: string;
  readonly sourceId: string;
  readonly fingerprint: string;
  readonly generation: string;
  /** Older version-1 records omit this and keep their original generation path. */
  readonly depot?: "instance";
}
interface CatalogState {
  readonly version: 1;
  readonly revision: number;
  readonly installed: readonly CatalogRecord[];
}
export interface VerifiedPluginStage {
  /** Directory owned by the injected source producer, not a caller path. */
  readonly dir: string;
  /** Fingerprint supplied by that producer's verified source observation. */
  readonly fingerprint: string;
}
/** On abort, a pending producer must release its resources and settle promptly. */
export type PluginSourceProducer = (
  id: string,
  signal?: AbortSignal,
) => Promise<VerifiedPluginStage>;
type SourceObserver = (ids: readonly string[]) => void;
class SourceNotificationError extends AggregateError {}

export interface PluginCatalogReader {
  readonly installed: Pick<
    InstalledPluginInventory,
    "current" | "get" | "snapshot" | "refresh" | "lease" | "revision"
  >;
  subscribe(observer: SourceObserver): () => void;
}

function decode(raw: string | null): CatalogState {
  if (raw === null) {
    return Object.freeze({
      version: 1,
      revision: 0,
      installed: Object.freeze([]),
    });
  }
  try {
    const value = record(JSON.parse(raw), "installed code catalog");
    if (
      Object.keys(value).length !== 3 || value.version !== 1 ||
      typeof value.revision !== "number" ||
      !Number.isSafeInteger(value.revision) || value.revision < 1 ||
      !Array.isArray(value.installed) || !value.installed.length
    ) throw new Error("Invalid catalog envelope");
    const ids = new Set<string>();
    const installed = value.installed.map((input) => {
      const { id: rawId, sourceId, fingerprint, generation, depot } = record(
        input,
        "installed code source",
      );
      const id = pluginId(rawId);
      if (
        Object.keys(input).length !== (depot === undefined ? 4 : 5) ||
        (depot !== undefined && depot !== "instance") || ids.has(id) ||
        !isPluginSourceId(sourceId) ||
        !isInstalledSourceFingerprint(fingerprint) ||
        typeof generation !== "string" ||
        !GENERATION.test(generation)
      ) throw new Error("Invalid catalog source");
      ids.add(id);
      return Object.freeze({
        id,
        sourceId,
        fingerprint,
        generation,
        ...(depot === undefined ? {} : { depot }),
      });
    });
    return Object.freeze({
      version: 1,
      revision: value.revision,
      installed: Object.freeze(installed),
    });
  } catch (cause) {
    throw new Error("Invalid installed code catalog; original bytes retained", {
      cause,
    });
  }
}

function lstat(file: string): Deno.FileInfo | undefined {
  try {
    return Deno.lstatSync(file);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

function plainDirectory(dir: string): void {
  if (!Deno.lstatSync(dir).isDirectory || Deno.realPathSync(dir) !== dir) {
    throw new Error("Installed plugin directory leaves its bound code root");
  }
}

function syncDirectory(dir: string): void {
  using handle = openStateDirectory(dir);
  handle.syncSync();
}

function createDirectory(dir: string): void {
  Deno.mkdirSync(dir, { mode: 0o700 });
}

function ensureDirectory(dir: string): void {
  if (!lstat(dir)) {
    createDirectory(dir);
    syncDirectory(path.dirname(dir));
  }
  plainDirectory(dir);
}

function assertGeneration(generation: string, owned: Deno.FileInfo): void {
  const current = Deno.lstatSync(generation);
  plainDirectory(generation);
  if (current.dev !== owned.dev || current.ino !== owned.ino) {
    throw new StoredConfigConflict();
  }
}

function stageCode(id: string, stage: VerifiedPluginStage) {
  const files = new Map<string, Uint8Array>();
  const source = installedSource(stage.dir, {
    rejectLinks: true,
    file: (name, bytes) => files.set(name, bytes),
  });
  if (source.fingerprint !== stage.fingerprint) {
    throw new StoredConfigConflict();
  }
  // Use exactly the captured bytes, not a second read of the staged manifest.
  readManifest(path.join(".", id), source);
  return {
    files,
    directories: [...source.directories],
    fingerprint: source.fingerprint,
  };
}

function writeGeneration(
  dir: string,
  code: ReturnType<typeof stageCode>,
): void {
  createDirectory(dir);
  for (const name of code.directories) {
    createDirectory(path.join(dir, name));
  }
  const mode = 0o600;
  for (const [name, bytes] of code.files) {
    const target = path.join(dir, name);
    using file = Deno.openSync(target, { createNew: true, write: true, mode });
    let offset = 0;
    while (offset < bytes.length) {
      offset += file.writeSync(bytes.subarray(offset));
    }
    file.syncSync();
  }
  for (const name of [...code.directories].reverse()) {
    syncDirectory(path.join(dir, name));
  }
  syncDirectory(dir);
  syncDirectory(path.dirname(dir));
}

const owners = new Set<string>();

/** Open beneath the existing exclusive instance-state owner. Old generation
 * bytes are not a discovery input: the durable pointer is the only selection. */
export function openPluginCatalog(options: {
  instancePath: string;
  lifetime: OperationLease<"live">;
  sessions: InstanceSessions;
  allowedSources(): readonly string[];
  producers?: ReadonlyMap<string, PluginSourceProducer>;
  bundledRoot?: string;
}) {
  const readLifetime = createOperationLease("live", [() => undefined], [
    options.lifetime,
  ]);
  const admission = createOperationLease("live", [() => undefined], [
    readLifetime.lease,
  ]);
  const root = physicalStateRoot(options.instancePath);
  if (physicalStateRoot(options.sessions.accounts.root) !== root) {
    throw new Error(
      "Installed code catalog must share the account store's instance root",
    );
  }
  const bundled = options.bundledRoot ?? BUNDLED_PLUGIN_ROOT;
  const plugins = path.join(root, "plugins");
  const generations = path.join(root, GENERATIONS);
  const filename = path.join(root, "plugin-catalog.json");
  if (owners.has(root)) {
    throw new Error("Instance already owns an installed code catalog");
  }
  const producers = new Map(options.producers);
  const allowedSources = options.allowedSources;
  const policy = {
    sessions: options.sessions,
    known: (id: string) => producers.has(id),
    allowed: allowedSources,
  };
  let delivered: StoredConfigSnapshot | undefined;
  const publication = createOwnedPublication<CatalogState>(
    filename,
    (_next, saved) => {
      delivered = saved;
    },
  );
  let saved = publication.capture();
  if (saved.binding.target !== filename) throw new StoredConfigConflict();
  let state = decode(saved.raw);
  let unavailable: PublicationOutcome | undefined;
  let closing: Promise<void> | undefined;
  const preparation = new AbortController();
  const pending = new Set<Promise<unknown>>();
  let queue: Promise<unknown> = Promise.resolve();
  const observers = new Set<SourceObserver>();

  function assertCatalog(lease = readLifetime.lease): void {
    lease.assertCurrent();
    if (unavailable) throw new PublicationRecoveryRequired(unavailable);
    publication.assertUnchanged(saved);
  }

  function managedDir(entry: CatalogRecord): string {
    const depot = entry.depot === "instance"
      ? generations
      : path.join(plugins, entry.id, GENERATIONS);
    return path.join(depot, entry.generation, entry.id);
  }

  function reclaimSupersededGenerations(): void {
    if (!lstat(generations)) return;
    plainDirectory(generations);
    const selected = new Set(
      state.installed.filter(({ depot }) => depot === "instance").map(
        ({ generation }) => generation,
      ),
    );
    const superseded = [...Deno.readDirSync(generations)].filter((entry) =>
      entry.isDirectory && GENERATION.test(entry.name) &&
      !selected.has(entry.name)
    );
    if (!superseded.length) return;
    if (saved.raw === null) publication.confirmDurable(saved);
    for (const { name } of superseded) {
      const generation = path.join(generations, name);
      const owned = Deno.lstatSync(generation);
      assertCatalog();
      assertGeneration(generation, owned);
      try {
        Deno.removeSync(generation, { recursive: true });
      } catch (error) {
        logger.warning(
          `Could not reclaim obsolete plugin generation ${name}; will retry on catalog reopen: ${error}`,
        );
      }
    }
    try {
      syncDirectory(generations);
    } catch (error) {
      logger.warning(
        `Could not sync obsolete plugin generation cleanup: ${error}`,
      );
    }
  }

  function localEntries(root: string): string[] {
    if (!lstat(root)) return [];
    plainDirectory(root);
    return [...Deno.readDirSync(root)]
      .filter((entry) => entry.isDirectory || entry.isSymlink)
      .map(({ name }) => path.join(root, name)).sort();
  }

  function manual(dir: string): InstalledLocation | undefined {
    try {
      // Skip only a confirmed legacy preparation directory.
      if (
        lstat(dir)?.isDirectory &&
        lstat(path.join(dir, GENERATIONS))?.isDirectory &&
        [...Deno.readDirSync(dir)].every(({ name }) => name === GENERATIONS)
      ) return undefined;
    } catch (error) {
      // Keep this override selected and let inventory report the probe failure.
      return {
        dir,
        origin: FOLDER,
        assertLocation() {
          throw error;
        },
      };
    }
    return {
      dir,
      origin: FOLDER,
      ignoreRootEntry: GENERATIONS,
      assertLocation: () => plainDirectory(dir),
    };
  }

  function managed(entry: CatalogRecord): InstalledLocation {
    const dir = managedDir(entry);
    return {
      dir,
      origin: { kind: "source" },
      expectedFingerprint: entry.fingerprint,
      assertLocation: () => plainDirectory(dir),
    };
  }

  function all(): ReadonlyMap<string, InstalledLocation> {
    assertCatalog();
    const selected = new Map<string, InstalledLocation>(
      discoverPluginDirs(bundled).map((
        dir,
      ) => [path.basename(dir), { dir, origin: BUILT_IN }]),
    );
    const recorded = new Map(state.installed.map((entry) => [entry.id, entry]));
    for (const dir of localEntries(plugins)) {
      const id = path.basename(dir), entry = recorded.get(id);
      const location = entry ? managed(entry) : manual(dir);
      if (location) selected.set(id, location);
      recorded.delete(id);
    }
    for (const [id, entry] of recorded) selected.set(id, managed(entry));
    return selected;
  }

  function one(id: string): InstalledLocation | undefined {
    assertCatalog();
    const entry = state.installed.find((entry) => entry.id === id);
    if (entry) return managed(entry);
    const dir = path.join(plugins, id);
    if (lstat(plugins)) plainDirectory(plugins);
    const present = lstat(dir);
    const override = present?.isDirectory || present?.isSymlink
      ? manual(dir)
      : undefined;
    const shipped = path.join(bundled, id);
    return override ??
      (lstat(shipped)?.isDirectory
        ? { dir: shipped, origin: BUILT_IN }
        : undefined);
  }

  function changed(ids: readonly string[]): void {
    const errors: unknown[] = [];
    for (const observer of [...observers]) {
      try {
        observer(ids);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      throw new SourceNotificationError(
        errors,
        "Installed code retirement failed",
      );
    }
  }

  function recoverCommitted(
    id: string,
    outcome: PublicationOutcome,
    cause?: unknown,
  ) {
    unavailable = Object.freeze({
      ...outcome,
      state: "recovery-required",
      notificationFailed: outcome.notificationFailed ||
        cause instanceof SourceNotificationError,
    });
    try {
      changed([id]);
    } catch (error) {
      // All observers were attempted; a failed observer cannot erase a commit.
      unavailable = Object.freeze({ ...unavailable, notificationFailed: true });
      logger.error(`Installed code retirement failed: ${error}`);
    }
    return unavailable;
  }

  const inventory = new Inventory([], undefined, { all, one, changed });
  const installed: PluginCatalogReader["installed"] = Object.freeze({
    current: inventory.current.bind(inventory),
    get: inventory.current.bind(inventory),
    snapshot: inventory.refresh.bind(inventory),
    refresh: inventory.refresh.bind(inventory),
    lease: inventory.lease.bind(inventory),
    get revision() {
      assertCatalog();
      return inventory.revision;
    },
  });
  const reader: PluginCatalogReader = Object.freeze({
    installed,
    subscribe(observer: SourceObserver) {
      assertCatalog(admission.lease);
      observers.add(observer);
      return () => void observers.delete(observer);
    },
  });

  function commit(
    owner: VaultAuthorityLease,
    id: string,
    sourceId: string,
    before: ReturnType<typeof inventory.current>,
    code: ReturnType<typeof stageCode>,
  ): PublicationOutcome {
    const guard = () => {
      assertCatalog(admission.lease);
      const installed = inventory.current(id);
      assertMayInstallOrUpdate(owner, sourceId, policy);
      if (installed !== before) throw new StoredConfigConflict();
    };
    assertMayInstallOrUpdate(owner, sourceId, policy);
    guard();
    const entry: CatalogRecord = {
      id,
      sourceId,
      fingerprint: code.fingerprint,
      generation: createUuid(),
      depot: "instance",
    };
    const dir = managedDir(entry);
    const generation = path.dirname(dir);
    const next: CatalogState = {
      version: 1,
      revision: state.revision + 1,
      installed: [...state.installed.filter((row) => row.id !== id), entry],
    };
    if (!Number.isSafeInteger(next.revision)) throw new StoredConfigConflict();
    // Do not create a manual discovery path before the record selects this code.
    ensureDirectory(generations);
    createDirectory(generation);
    const owned = Deno.lstatSync(generation);
    let committed = false;
    let operation: ReturnType<typeof createOperationLease<"live">> | undefined;
    try {
      writeGeneration(dir, code);
      syncDirectory(generations);
      operation = createOperationLease("live", [() => {
        guard();
        const current = Deno.lstatSync(generation);
        if (current.dev !== owned.dev || current.ino !== owned.ino) {
          throw new StoredConfigConflict();
        }
        plainDirectory(dir);
        if (
          installedSource(dir, { rejectLinks: true }).fingerprint !==
            entry.fingerprint
        ) {
          throw new StoredConfigConflict();
        }
        // Either scan can run past the session expiry; guard ends with admission.
        guard();
      }], [admission.lease, owner.lease]);
      delivered = undefined;
      const outcome = publication.prepare(next, saved, operation.lease)
        .publish();
      committed = outcome.committed;
      if (outcome.state === "recovery-required") {
        return recoverCommitted(id, outcome);
      }
      try {
        if (!delivered) throw new Error("Missing catalog publication receipt");
        publication.confirmDurable(delivered);
        saved = delivered;
        state = decode(saved.raw);
        inventory.current(id); // Fence every affected bundle before returning.
        return outcome;
      } catch (error) {
        return recoverCommitted(id, outcome, error);
      }
    } catch (cause) {
      if (!committed) {
        try {
          assertGeneration(generation, owned);
          Deno.removeSync(generation, { recursive: true });
          syncDirectory(generations);
        } catch (cleanup) {
          // The unreferenced generation stays inert; do not report cleanup as
          // publication or remove an externally replaced directory.
          throw new AggregateError(
            [cause, cleanup],
            "Catalog publication failed and staging cleanup was incomplete",
            { cause },
          );
        }
      }
      throw cause;
    } finally {
      operation?.retire();
    }
  }

  function installOrUpdate(
    owner: VaultAuthorityLease,
    id: string,
    sourceId: string,
  ) {
    assertMayInstallOrUpdate(owner, sourceId, policy);
    assertCatalog(admission.lease);
    pluginId(id);
    const before = inventory.current(id), prepare = producers.get(sourceId)!;
    const task = Promise.resolve().then(async () => {
      assertMayInstallOrUpdate(owner, sourceId, policy);
      assertCatalog(admission.lease);
      const stage = await prepare(id, preparation.signal);
      assertMayInstallOrUpdate(owner, sourceId, policy);
      assertCatalog(admission.lease);
      const code = stageCode(id, stage);
      const next = queue.catch(() => undefined).then(() =>
        commit(owner, id, sourceId, before, code)
      );
      queue = next;
      return await next;
    });
    pending.add(task);
    task.then(() => pending.delete(task), () => pending.delete(task));
    return task;
  }

  function close(consumersClosed?: Promise<void>): Promise<void> {
    if (closing) return closing;
    admission.retire();
    observers.clear();
    // Pending vault work still needs installed sources for policy reads and
    // ownership checks while its workers and stores drain.
    const readersDrained = Promise.resolve(consumersClosed).finally(
      readLifetime.retire,
    );
    closing = Promise.allSettled([
      Promise.allSettled([...pending]),
      readersDrained,
    ]).then(([, consumers]) => {
      // A failed drain leaves the root claimed, including its old code bytes.
      if (consumers.status === "rejected") throw consumers.reason;
      owners.delete(root);
    });
    preparation.abort();
    return closing;
  }

  owners.add(root);
  try {
    if (saved.raw !== null) publication.confirmDurable(saved);
    reclaimSupersededGenerations();
  } catch (error) {
    readLifetime.retire();
    owners.delete(root);
    throw error;
  }
  return Object.freeze({
    reader,
    snapshot() {
      assertCatalog(admission.lease);
      return state;
    },
    installOrUpdate,
    close,
  });
}
