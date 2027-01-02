// SPDX-License-Identifier: LGPL-3.0-only
/**
 * Reads plugin sources, which are public git repositories. Everything stays in
 * memory. What a source sends is untrusted: gitter checks and limits it, and
 * this module decides which source, which commit and how long.
 */
import {
  type FileEntry,
  GitterError,
  openRepository,
  type Repository,
  type RepositoryFile,
} from "@alexindigo/gitter";
import { type ObservedClock, processClock } from "../../observed_time.ts";
import { readAppVersion } from "../../version.ts";
import { AsyncLock } from "../lifecycle.ts";
import type { PluginManifest } from "../manifest.ts";
import { sourceAddress, type SourceAddresses } from "./address.ts";
import { fromGitter, PluginSourceError } from "./errors.ts";
import {
  parseRegistry,
  REGISTRY_FILE,
  type RegistryPlugin,
} from "./registry.ts";
import {
  MANIFEST_FILE,
  readSourceManifest,
  type ReviewFacts,
  reviewManifest,
} from "./review.ts";

const STEP_SECONDS = 60;
const PLUGIN_MEBIBYTES = 16;

export interface SourceRegistry {
  /** Pass it to the other two steps to read the same version. They refuse it
   * once a newer one was read. */
  readonly commit: string;
  readonly plugins: readonly RegistryPlugin[];
}
export interface PluginReview {
  readonly commit: string;
  readonly plugin: RegistryPlugin;
  /** Paths start at the plugin's folder. */
  readonly files: readonly FileEntry[];
  readonly manifest: PluginManifest;
  readonly shows: ReviewFacts;
}
export interface PluginFiles {
  readonly commit: string;
  readonly plugin: RegistryPlugin;
  readonly files: readonly RepositoryFile[];
}

/**
 * Three steps, one at a time. Each fails with a `PluginSourceError`, or with
 * the signal's own reason when the caller cancels.
 */
export interface PluginSourceReader {
  /** The source's current commit and the plugins it lists. */
  readRegistry(source: string, signal: AbortSignal): Promise<SourceRegistry>;
  /** What an Admin reviews. `commit` comes from `readRegistry`. */
  readPluginReview(
    source: string,
    commit: string,
    id: string,
    signal: AbortSignal,
  ): Promise<PluginReview>;
  /** Every file of the plugin, or an error. */
  readPluginFiles(
    source: string,
    commit: string,
    id: string,
    signal: AbortSignal,
  ): Promise<PluginFiles>;
  /** Refuses a commit that is not the newest one read from the source. */
  assertNewest(source: string, commit: string): void;
  /** Waits for the step that runs with this signal to end, also after it was
   * cancelled. The steps of others are not waited for. */
  settle(signal: AbortSignal): Promise<void>;
}

/**
 * The newest commit this process resolved itself, per source. A server also
 * hands out commits nobody published: GitHub serves those of any fork under the
 * original address. An earlier HEAD does not count either: the source may have
 * withdrawn it.
 */
class ResolvedCommits {
  readonly #newest = new Map<string, string>();
  set(source: string, commit: string): void {
    this.#newest.set(source, commit);
  }
  assertNewest(source: string, commit: string): void {
    if (this.#newest.get(source) === commit) return;
    throw new PluginSourceError(
      "unknown-commit",
      source,
      "This is not the newest commit that was read from the source. Browse it again.",
    );
  }
}

/** Waits for the work, or until the caller gives up. */
async function unlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) abort();
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Runs one read. `file` is what it reads, from the root of the source;
 * opening a source reads none. */
async function reading<T>(
  source: string,
  file: string | undefined,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof GitterError) throw fromGitter(error, source, file);
    throw error;
  }
}

/** Runs one check of a file's content. */
function checking<T>(source: string, file: string, check: () => T): T {
  try {
    return check();
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new PluginSourceError("invalid", source, message, file, { cause });
  }
}

const decode = (data: Uint8Array) => new TextDecoder().decode(data);

function assertPluginSize(
  source: string,
  id: string,
  files: readonly RepositoryFile[],
): void {
  const bytes = files.reduce((sum, { data }) => sum + data.length, 0);
  if (bytes > PLUGIN_MEBIBYTES * 1024 * 1024) {
    throw new PluginSourceError(
      "refused",
      source,
      `The plugin's files are larger than ${PLUGIN_MEBIBYTES} MiB together.`,
      id,
    );
  }
}

/** One reader serves the whole server: it owns the turn and the commits. */
export function createPluginSourceReader(
  { allowedsources, sources }: SourceAddresses,
  {
    appVersion = readAppVersion().version,
    clock = processClock,
    open = openRepository,
  }: {
    appVersion?: string;
    clock?: ObservedClock;
    /** Lets a test hold a step open. */
    open?: typeof openRepository;
  } = {},
): PluginSourceReader {
  const turns = new AsyncLock();
  let running: { caller: AbortSignal; ended: Promise<void> } | undefined;
  const commits = new ResolvedCommits();

  const addressOf = (source: string) =>
    sourceAddress({ allowedsources, sources }, source);

  /** The time limit starts with the step's turn, not while it waits. */
  async function step<T>(
    source: string,
    caller: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const turn = turns.run(async () => {
      caller.throwIfAborted();
      const ended = Promise.withResolvers<void>();
      running = { caller, ended: ended.promise };
      const limit = new AbortController();
      const cancel = clock.deadline(STEP_SECONDS * 1000, () =>
        limit.abort(
          new PluginSourceError(
            "unreachable",
            source,
            `The source did not answer within ${STEP_SECONDS} seconds.`,
          ),
        ));
      try {
        return await work(AbortSignal.any([caller, limit.signal]));
      } finally {
        cancel();
        running = undefined;
        ended.resolve();
      }
    });
    return await unlessAborted(turn, caller);
  }

  async function registryOf(
    source: string,
    repository: Repository,
    signal: AbortSignal,
  ): Promise<readonly RegistryPlugin[]> {
    const data = await reading(
      source,
      REGISTRY_FILE,
      () => repository.readFile(REGISTRY_FILE, signal),
    );
    return checking(
      source,
      REGISTRY_FILE,
      () => parseRegistry(decode(data), appVersion),
    );
  }

  /** A step that reads one listed plugin at a commit resolved earlier. */
  async function pluginStep<T>(
    source: string,
    commit: string,
    id: string,
    caller: AbortSignal,
    work: (
      repository: Repository,
      plugin: RegistryPlugin,
      signal: AbortSignal,
    ) => Promise<T>,
  ): Promise<T> {
    const address = addressOf(source);
    return await step(source, caller, async (signal) => {
      // Now, not before the wait: an earlier step can have read a newer one.
      commits.assertNewest(source, commit);
      const repository = await reading(
        source,
        undefined,
        () => open(address, { commit, signal }),
      );
      const plugins = await registryOf(source, repository, signal);
      const plugin = plugins.find((plugin) => plugin.id === id);
      if (!plugin) {
        throw new PluginSourceError(
          "invalid",
          source,
          `The registry does not list ${JSON.stringify(id)}.`,
          REGISTRY_FILE,
        );
      }
      if (plugin.needsNewerApp) {
        throw new PluginSourceError(
          "needs-newer-app",
          source,
          `${plugin.name} needs globnotes ${plugin.minAppVersion} or newer.`,
        );
      }
      return await work(repository, plugin, signal);
    });
  }

  function manifestOf(
    source: string,
    plugin: RegistryPlugin,
    files: readonly FileEntry[],
    data: Uint8Array | undefined,
  ): PluginManifest {
    return checking(source, `${plugin.id}/${MANIFEST_FILE}`, () => {
      if (!data) throw new Error(`"${MANIFEST_FILE}" does not exist.`);
      const paths = files.map(({ path }) => path);
      return readSourceManifest(plugin, paths, decode(data));
    });
  }

  return {
    assertNewest: (source, commit) => commits.assertNewest(source, commit),
    settle: (caller) =>
      running?.caller === caller ? running.ended : Promise.resolve(),
    async readRegistry(source, caller) {
      const address = addressOf(source);
      return await step(source, caller, async (signal) => {
        const repository = await reading(
          source,
          undefined,
          () => open(address, { signal }),
        );
        const { commit } = repository;
        commits.set(source, commit);
        return {
          commit,
          plugins: await registryOf(source, repository, signal),
        };
      });
    },
    readPluginReview: (source, commit, id, caller) =>
      pluginStep(
        source,
        commit,
        id,
        caller,
        async (repository, plugin, signal) => {
          const files = await reading(
            source,
            id,
            () => repository.listFolder(id, signal),
          );
          const path = `${id}/${MANIFEST_FILE}`;
          const data = await reading(
            source,
            path,
            () => repository.readFile(path, signal),
          );
          const manifest = manifestOf(source, plugin, files, data);
          const shows = reviewManifest(manifest);
          return { commit, plugin, files, manifest, shows };
        },
      ),
    readPluginFiles: (source, commit, id, caller) =>
      pluginStep(
        source,
        commit,
        id,
        caller,
        async (repository, plugin, signal) => {
          const files = await reading(
            source,
            id,
            () => repository.readFolder(id, signal),
          );
          assertPluginSize(source, id, files);
          const manifest = files.find(({ path }) => path === MANIFEST_FILE);
          manifestOf(source, plugin, files, manifest?.data);
          return { commit, plugin, files };
        },
      ),
  };
}
