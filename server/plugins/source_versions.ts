// SPDX-License-Identifier: LGPL-3.0-only
/** Source plugins on this server: which source owns an ID, and each stored
 * version. It decides nothing about what a vault runs. */
import * as path from "@std/path";
import { sourceName } from "../../shared/plugin_source.ts";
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
import {
  type HookName,
  PluginContractError,
  pluginId,
  record,
} from "./contracts.ts";
import { blockingHooks, guardsOf } from "./guards.ts";
import { assertMayInstallOrUpdate } from "./installation_policy.ts";
import {
  installedSource,
  isInstalledSourceFingerprint,
} from "./installed_source.ts";
import { type InstalledPlugin, readInstalledPlugin } from "./inventory.ts";
import { AsyncLock } from "./lifecycle.ts";
import { type PluginManifest, readManifest } from "./manifest.ts";
import type { SourceAddresses } from "./sources/address.ts";
import { compareVersions, pluginVersion } from "./sources/registry.ts";
import { foldersOf, MANIFEST_FILE } from "./sources/review.ts";

const RECORD = "plugin-versions.json";
const FOLDERS = ".plugin-versions";
const FOLDER = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export interface StoredVersion {
  /** Plain `x.y.z`. */
  readonly version: string;
  readonly commit: string;
  readonly fingerprint: string;
  /** Its own folder below `.plugin-versions/`. */
  readonly folder: string;
  /** The manifest's blocking hooks. */
  readonly guards: readonly HookName[];
}
export interface StoredPlugin {
  readonly id: string;
  /** The source that owns this ID. */
  readonly sourceId: string;
  /** Oldest first, never empty. */
  readonly versions: readonly StoredVersion[];
}
interface VersionsRecord {
  readonly version: 1;
  readonly plugins: readonly StoredPlugin[];
}

/** A plugin as `readPluginFiles` returns it. */
export interface PluginPackage {
  readonly sourceId: string;
  readonly commit: string;
  readonly files: readonly {
    readonly path: string;
    readonly data: Uint8Array;
  }[];
}
export interface PublishedVersion extends PublicationOutcome {
  readonly id: string;
  readonly version: string;
  readonly fingerprint: string;
}

/** A stored version whose code is intact. */
export type StoredEntry = InstalledPlugin & {
  readonly origin: {
    readonly kind: "source";
    readonly stored: {
      readonly sourceId: string;
      readonly version: string;
      readonly commit: string;
    };
  };
  readonly fingerprint: string;
  readonly manifest: PluginManifest;
};
export function isStoredEntry(
  entry: InstalledPlugin | undefined,
): entry is StoredEntry {
  return !!entry?.manifest && !!entry.fingerprint &&
    entry.origin.kind === "source" && !!entry.origin.stored;
}

/** What a vault's list needs to know. */
export interface SourceVersionReader {
  /** Some version of this plugin is stored. */
  has(id: string): boolean;
  /** One unchanging entry for a stored version, failed when its code is
   * damaged. */
  get(id: string, fingerprint: string): InstalledPlugin | undefined;
  /** Every stored plugin. */
  plugins(): readonly StoredPlugin[];
  /** The newest version of a plugin whose code is intact. */
  newest(id: string): StoredEntry | undefined;
  /** False after a publication that a restart has to settle. */
  settled(): boolean;
  /** Throws after a publication that a restart has to settle. */
  assertSettled(): void;
  /** Called with the plugin's ID after a version was stored. */
  subscribe(observer: (id: string) => void): () => void;
}

function refuse(code: string, detail: string): never {
  throw new PluginContractError(409, code, detail);
}

function decodeVersion(input: unknown): StoredVersion {
  const raw = record(input, "stored version");
  const { version, commit, fingerprint, folder, guards } = raw;
  if (
    Object.keys(raw).length !== 5 || typeof commit !== "string" ||
    !COMMIT.test(commit) || !isInstalledSourceFingerprint(fingerprint) ||
    typeof folder !== "string" || !FOLDER.test(folder)
  ) throw new Error("Invalid stored version");
  return Object.freeze({
    version: pluginVersion(version, "version"),
    commit,
    fingerprint,
    folder,
    guards: Object.freeze(blockingHooks(guards)),
  });
}

function decodePlugin(input: unknown): StoredPlugin {
  const raw = record(input, "stored plugin");
  const { id, sourceId, versions } = raw;
  if (
    Object.keys(raw).length !== 3 || !isPluginSourceId(sourceId) ||
    !Array.isArray(versions) || !versions.length
  ) throw new Error("Invalid stored plugin");
  const decoded = versions.map(decodeVersion);
  for (const [at, { version }] of decoded.slice(1).entries()) {
    if (compareVersions(decoded[at].version, version) >= 0) {
      throw new Error("Stored versions are out of order");
    }
  }
  return Object.freeze({
    id: pluginId(id),
    sourceId,
    versions: Object.freeze(decoded),
  });
}

const unique = (values: readonly string[]) =>
  new Set(values).size === values.length;

function decode(raw: string | null): VersionsRecord {
  if (raw === null) {
    return Object.freeze({ version: 1, plugins: Object.freeze([]) });
  }
  try {
    const value = record(JSON.parse(raw), "plugin versions");
    if (
      Object.keys(value).length !== 2 || value.version !== 1 ||
      !Array.isArray(value.plugins)
    ) throw new Error("Invalid envelope");
    const plugins = value.plugins.map(decodePlugin);
    if (
      !unique(plugins.map(({ id }) => id)) ||
      !unique(
        plugins.flatMap(({ versions }) => versions.map(({ folder }) => folder)),
      )
    ) throw new Error("A plugin or folder is listed twice");
    return Object.freeze({ version: 1, plugins: Object.freeze(plugins) });
  } catch (cause) {
    throw new Error("Invalid plugin versions record; original bytes retained", {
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
    throw new Error("Stored plugin directory leaves its bound code root");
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

/** Every part names an entry of its own folder. */
function isContainedPath(file: string): boolean {
  return !/[\\\0]/.test(file) &&
    file.split("/").every((part) => part && part !== "." && part !== "..");
}

/** What the package says it is, from its own manifest. Nothing is written. */
function readPackage({ sourceId, commit, files }: PluginPackage) {
  const names = files.map(({ path }) => path);
  if (!COMMIT.test(commit) || !unique(names) || !names.every(isContainedPath)) {
    throw new PluginContractError(
      422,
      "invalid_plugin_package",
      "The plugin's commit or file names are not valid.",
    );
  }
  try {
    const manifestText = new TextDecoder().decode(
      files.find(({ path }) => path === MANIFEST_FILE)?.data,
    );
    const raw = record(JSON.parse(manifestText), "manifest");
    const id = pluginId(raw.id);
    const { hooks } = readManifest(id, {
      manifestText,
      files: new Set(names),
      directories: foldersOf(names),
    });
    return {
      id,
      sourceId,
      commit,
      files: new Map(files.map(({ path, data }) => [path, data])),
      directories: [...foldersOf(names)],
      version: pluginVersion(raw.version, "version"),
      guards: guardsOf(hooks),
    };
  } catch (cause) {
    throw new PluginContractError(
      422,
      "invalid_plugin_package",
      cause instanceof Error ? cause.message : "The plugin is not valid.",
    );
  }
}
type ReadPackage = ReturnType<typeof readPackage>;

function writeGeneration(dir: string, code: ReadPackage): void {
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

const sameBytes = (left: Uint8Array, right?: Uint8Array) =>
  left.length === right?.length && left.every((byte, at) => byte === right[at]);

/** Reads the written code back. Returns its fingerprint only if every file
 * holds exactly the package's bytes. */
function readBack(dir: string, { files }: ReadPackage): string {
  const names = new Set<string>();
  const { fingerprint } = installedSource(dir, {
    rejectLinks: true,
    file(name, bytes) {
      if (!sameBytes(bytes, files.get(name))) throw new StoredConfigConflict();
      names.add(name);
    },
  });
  if (names.size !== files.size) throw new StoredConfigConflict();
  return fingerprint;
}

const owners = new Set<string>();

/** Open beneath the existing exclusive instance-state owner. Folders are not a
 * discovery input: only the durable record names stored code. */
export function openSourceVersions(options: {
  instancePath: string;
  sessions: InstanceSessions;
  /** Built-in plugins and operator folders. */
  shared: { current(id: string): InstalledPlugin | undefined };
  sources(): SourceAddresses;
  /** Ends when closing starts. */
  admission: OperationLease<"live">;
  /** Ends when every vault has drained. */
  reads: OperationLease<"live">;
}) {
  const { admission, reads, sessions, shared } = options;
  const root = physicalStateRoot(options.instancePath);
  if (physicalStateRoot(sessions.accounts.root) !== root) {
    throw new Error(
      "Plugin versions must share the account store's instance root",
    );
  }
  const folders = path.join(root, FOLDERS);
  const filename = path.join(root, RECORD);
  if (owners.has(root)) {
    throw new Error("Instance already owns its plugin versions");
  }
  const policy = { sessions, sources: options.sources };
  let delivered: StoredConfigSnapshot | undefined;
  const publication = createOwnedPublication<VersionsRecord>(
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
  const turns = new AsyncLock();
  const observers = new Set<(id: string) => void>();
  /** By folder: each stored version is hashed once per server start. */
  const entries = new Map<string, InstalledPlugin>();

  const stored = (id: string) => state.plugins.find((row) => row.id === id);
  const codeDir = (id: string, { folder }: StoredVersion) =>
    path.join(folders, folder, id);

  function entryOf(plugin: StoredPlugin, version: StoredVersion) {
    const known = entries.get(version.folder);
    if (known) return known;
    const dir = codeDir(plugin.id, version);
    const entry = readInstalledPlugin(plugin.id, {
      dir,
      origin: Object.freeze({
        kind: "source",
        stored: Object.freeze({
          sourceId: plugin.sourceId,
          version: version.version,
          commit: version.commit,
        }),
      }),
      expectedFingerprint: version.fingerprint,
      assertLocation: () => plainDirectory(dir),
    });
    entries.set(version.folder, entry);
    return entry;
  }

  function assertSettled(): void {
    if (unavailable) throw new PublicationRecoveryRequired(unavailable);
  }

  const reader: SourceVersionReader = Object.freeze({
    has(id: string) {
      reads.assertCurrent();
      return stored(id) !== undefined;
    },
    get(id: string, fingerprint: string) {
      reads.assertCurrent();
      const plugin = stored(id);
      const version = plugin?.versions.find((row) =>
        row.fingerprint === fingerprint
      );
      return plugin && version ? entryOf(plugin, version) : undefined;
    },
    plugins() {
      reads.assertCurrent();
      return state.plugins;
    },
    newest(id: string) {
      reads.assertCurrent();
      const plugin = stored(id);
      for (const version of plugin?.versions.toReversed() ?? []) {
        const entry = entryOf(plugin!, version);
        if (isStoredEntry(entry)) return entry;
      }
    },
    settled: () => !unavailable,
    assertSettled() {
      admission.assertCurrent();
      assertSettled();
    },
    subscribe(observer: (id: string) => void) {
      admission.assertCurrent();
      observers.add(observer);
      return () => void observers.delete(observer);
    },
  });

  /** Every condition of a publication, as the facts are now. */
  function assertMayPublish(
    owner: VaultAuthorityLease,
    { id, sourceId, version }: ReadPackage,
    expected: string | null,
    fingerprint?: string,
  ): void {
    admission.assertCurrent();
    assertSettled();
    publication.assertUnchanged(saved);
    const plugin = stored(id);
    if (plugin && plugin.sourceId !== sourceId) {
      refuse(
        "plugin_source_mismatch",
        `Plugin '${id}' was installed from ${sourceName(plugin.sourceId)}.`,
      );
    }
    const { kind } = shared.current(id)?.origin ?? {};
    if (kind === "folder") {
      refuse(
        "plugin_folder_exists",
        `The operator placed a folder for plugin '${id}' on this server.`,
      );
    }
    // An app upgrade can add a built-in plugin with an ID that is installed.
    if (kind === "built-in" && !plugin) {
      refuse("plugin_built_in", `Plugin '${id}' is built in.`);
    }
    const newest = plugin?.versions.at(-1)?.version ?? null;
    if (newest !== expected) {
      refuse(
        "plugin_version_changed",
        `The stored versions of plugin '${id}' changed meanwhile.`,
      );
    }
    if (plugin && newest && compareVersions(version, newest) <= 0) {
      const same = plugin.versions.find((row) => row.version === version);
      if (!same || entryOf(plugin, same).manifest) {
        refuse(
          "plugin_version_not_newer",
          `Version ${version} of plugin '${id}' is not newer than ${newest}.`,
        );
      }
      if (fingerprint !== undefined && fingerprint !== same.fingerprint) {
        refuse(
          "plugin_version_differs",
          `The source changed plugin '${id}' without a new version number.`,
        );
      }
    }
    // The checks above can outlast the session. Authority is always the last.
    assertMayInstallOrUpdate(owner, sourceId, policy);
  }

  /** The record with this version added, or its damaged copy replaced. */
  function withVersion(
    { id, sourceId, version, commit, guards }: ReadPackage,
    fingerprint: string,
    folder: string,
  ): VersionsRecord {
    const before = stored(id)?.versions ?? [];
    const versions = before.some((row) => row.version === version)
      ? before.map((row) => row.version === version ? { ...row, folder } : row)
      : [...before, { version, commit, fingerprint, folder, guards }];
    return {
      version: 1,
      plugins: [
        ...state.plugins.filter((row) => row.id !== id),
        { id, sourceId, versions },
      ],
    };
  }

  function recoverCommitted(outcome: PublicationOutcome): PublicationOutcome {
    unavailable = Object.freeze({ ...outcome, state: "recovery-required" });
    return unavailable;
  }

  /** Publishes a record and installs it once it is confirmed on disk. */
  function publishRecord(
    next: VersionsRecord,
    lease: OperationLease<"live">,
  ): PublicationOutcome {
    delivered = undefined;
    const outcome = publication.prepare(next, saved, lease).publish();
    if (outcome.state === "recovery-required") return recoverCommitted(outcome);
    try {
      if (!delivered) throw new Error("Missing plugin versions receipt");
      publication.confirmDurable(delivered);
      state = decode((delivered as StoredConfigSnapshot).raw);
      saved = delivered;
      return outcome;
    } catch (error) {
      if (!outcome.committed) throw error;
      logger.error(`Plugin versions could not be confirmed on disk: ${error}`);
      return recoverCommitted(outcome);
    }
  }

  /** A vault that fails to follow the notice does not undo the publication. */
  function announce(id: string): boolean {
    let failed = false;
    for (const observer of [...observers]) {
      try {
        observer(id);
      } catch (error) {
        failed = true;
        logger.error(`Stored plugin notice failed: ${error}`);
      }
    }
    return failed;
  }

  function commit(
    owner: VaultAuthorityLease,
    code: ReadPackage,
    expected: string | null,
  ): PublishedVersion {
    assertMayPublish(owner, code, expected);
    const folder = createUuid();
    const generation = path.join(folders, folder);
    const dir = path.join(generation, code.id);
    ensureDirectory(folders);
    createDirectory(generation);
    const owned = Deno.lstatSync(generation);
    let committed = false;
    let operation: ReturnType<typeof createOperationLease<"live">> | undefined;
    try {
      writeGeneration(dir, code);
      syncDirectory(folders);
      const fingerprint = readBack(dir, code);
      operation = createOperationLease("live", [() => {
        assertMayPublish(owner, code, expected, fingerprint);
        assertGeneration(generation, owned);
        plainDirectory(dir);
        if (readBack(dir, code) !== fingerprint) {
          throw new StoredConfigConflict();
        }
        // Reading back can outlast a fact or the session; check again.
        assertMayPublish(owner, code, expected, fingerprint);
      }], [admission, owner.lease]);
      const outcome = publishRecord(
        withVersion(code, fingerprint, folder),
        operation.lease,
      );
      committed = outcome.committed;
      const notificationFailed = outcome.state === "committed" &&
        announce(code.id);
      return Object.freeze({
        ...outcome,
        notificationFailed: outcome.notificationFailed || notificationFailed,
        id: code.id,
        version: code.version,
        fingerprint,
      });
    } catch (cause) {
      if (!committed) {
        try {
          assertGeneration(generation, owned);
          Deno.removeSync(generation, { recursive: true });
          syncDirectory(folders);
        } catch (cleanup) {
          // The folder stays inert: no record names it. Do not remove an
          // externally replaced directory.
          throw new AggregateError(
            [cause, cleanup],
            "Plugin publication failed and staging cleanup was incomplete",
            { cause },
          );
        }
      }
      throw cause;
    } finally {
      operation?.retire();
    }
  }

  /** Stores a version. No vault runs it until it accepts it. `expected` is the
   * newest stored version the caller saw, or null. */
  async function publish(
    owner: VaultAuthorityLease,
    input: PluginPackage,
    expected: string | null,
  ): Promise<PublishedVersion> {
    assertMayInstallOrUpdate(owner, input.sourceId, policy);
    const code = readPackage(input);
    return await turns.run(() => commit(owner, code, expected));
  }

  /** Deletes every version folder the record does not name. */
  function removeUnnamedFolders(): void {
    if (!lstat(folders)) return;
    plainDirectory(folders);
    const named = new Set(
      state.plugins.flatMap(({ versions }) =>
        versions.map(({ folder }) => folder)
      ),
    );
    const unnamed = [...Deno.readDirSync(folders)].filter((entry) =>
      entry.isDirectory && FOLDER.test(entry.name) && !named.has(entry.name)
    );
    if (!unnamed.length) return;
    publication.confirmDurable(saved);
    for (const { name } of unnamed) {
      const generation = path.join(folders, name);
      const owned = Deno.lstatSync(generation);
      assertGeneration(generation, owned);
      try {
        Deno.removeSync(generation, { recursive: true });
      } catch (error) {
        logger.warning(
          `Could not delete the unused plugin version in ${name}; the next start tries again: ${error}`,
        );
      }
    }
    syncDirectory(folders);
  }

  /** Deletes the versions no vault accepted, except the newest of each plugin.
   * For server start, before any vault opens, with the accepted fingerprints
   * of every registered vault. The record goes first: a crash in between
   * leaves only folders that nothing names. Failing keeps the server usable. */
  function removeUnused(accepted: ReadonlySet<string>): void {
    try {
      admission.assertCurrent();
      const plugins = state.plugins.map((plugin) => ({
        ...plugin,
        versions: plugin.versions.filter((row) =>
          row === plugin.versions.at(-1) || accepted.has(row.fingerprint)
        ),
      }));
      const unused = plugins.some(({ versions }, at) =>
        versions.length !== state.plugins[at].versions.length
      );
      if (
        unused &&
        publishRecord({ version: 1, plugins }, admission).state !== "committed"
      ) return;
      removeUnnamedFolders();
    } catch (error) {
      logger.warning(
        `Unused plugin versions were not all deleted; the next start tries again: ${error}`,
      );
    }
  }

  /** Call it once admission has ended. */
  function close(consumersClosed?: Promise<void>): Promise<void> {
    observers.clear();
    // A failed drain leaves the root claimed, including its stored code.
    return closing ??= Promise.all([turns.settle(), consumersClosed]).then(
      () => void owners.delete(root),
    );
  }

  owners.add(root);
  try {
    if (saved.raw !== null) publication.confirmDurable(saved);
  } catch (error) {
    owners.delete(root);
    throw error;
  }
  return Object.freeze({
    reader,
    snapshot(): readonly StoredPlugin[] {
      admission.assertCurrent();
      assertSettled();
      return state.plugins;
    },
    publish,
    removeUnused,
    close,
  });
}
