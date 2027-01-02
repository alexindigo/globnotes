// SPDX-License-Identifier: LGPL-3.0-only
/** The daily look at the sources of the plugins that vaults update by
 * themselves. It only stores new versions: each vault decides what it takes.
 * While no vault wants that, no timer runs and no source is contacted. */
import * as path from "@std/path";
import {
  PublicationRecoveryRequired,
  type StoredConfigSnapshot,
} from "../config/file_store.ts";
import { createOwnedPublication } from "../config/owned_publication.ts";
import { isPluginSourceId } from "../config/schema.ts";
import { physicalStateRoot } from "../config/state_root.ts";
import { logger } from "../logger.ts";
import { type MonotonicScheduler, NATIVE_SCHEDULER } from "../observed_time.ts";
import type { OperationLease } from "../operation_lease.ts";
import { PluginContractError, record } from "./contracts.ts";
import { failureOf } from "./failures.ts";
import { standingAuthority } from "./installation_policy.ts";
import type {
  openSourceVersions,
  SourceVersionReader,
  StoredPlugin,
} from "./source_versions.ts";
import { type SourceAddresses, sourceProblem } from "./sources/address.ts";
import type { PluginSourceReader } from "./sources/reader.ts";
import { compareVersions, type RegistryPlugin } from "./sources/registry.ts";

const RECORD = "plugin-source-checks.json";
const ROUND_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The recorded time was not usable, so the check waits for another day. */
const POSTPONED = "postponed";

/** One source's last check, for an Admin. */
export interface SourceCheck {
  readonly at: string;
  /** A code, or null. */
  readonly failure: string | null;
}
interface Attempt {
  readonly id: string;
  /** Milliseconds since 1970. */
  readonly at: number;
  readonly failure: string | null;
}
interface ChecksRecord {
  readonly version: 1;
  readonly sources: readonly Attempt[];
}
type Attempts = ReadonlyMap<string, Attempt>;

export interface UpdateCheckClock {
  /** The date. It can be wrong, and it can jump. */
  wall(): number;
  readonly scheduler: MonotonicScheduler;
}
const CLOCK: UpdateCheckClock = Object.freeze({
  wall: () => Date.now(),
  scheduler: NATIVE_SCHEDULER,
});

/** What is asked of an open vault. */
export interface UpdatingVault {
  /** Whether it takes a fitting new version of this plugin by itself. Throws
   * when its choices can't be read. */
  updatesByItself(id: string): boolean;
}

function decodeAttempt(input: unknown): Attempt {
  const raw = record(input, "source check"), { id, at, failure } = raw;
  if (
    Object.keys(raw).length !== 3 || !isPluginSourceId(id) ||
    typeof at !== "number" || Number.isNaN(new Date(at).getTime()) ||
    !(failure === null || typeof failure === "string")
  ) throw new Error("Invalid source check");
  return Object.freeze({ id, at, failure });
}

function decode(raw: string | null): Attempts {
  if (raw === null) return new Map();
  const value = record(JSON.parse(raw), "source checks");
  if (value.version !== 1 || !Array.isArray(value.sources)) {
    throw new Error("Invalid source checks");
  }
  const attempts = value.sources.map(decodeAttempt);
  return new Map(attempts.map((attempt) => [attempt.id, attempt]));
}

/** A failure without any text from the source. What is no known failure comes
 * from this server, and its own code says more. */
function failureCode(error: unknown): { code: string; logged: string } {
  const { code } = failureOf(error, { code: "check-failed", detail: "" });
  if (code !== "check-failed") return { code, logged: code };
  const { code: reason, name } = error as { code?: unknown; name?: unknown };
  return { code, logged: `${code} (${reason ?? name})` };
}

/** One per server. Opened with the version store, and closed before it. */
export function createUpdateChecks(options: {
  instancePath: string;
  vaults(): Iterable<UpdatingVault>;
  versions: SourceVersionReader;
  publish: ReturnType<typeof openSourceVersions>["publish"];
  reader: PluginSourceReader;
  sources(): SourceAddresses;
  /** Ends when closing starts. */
  admission: OperationLease<"live">;
  clock?: UpdateCheckClock;
}) {
  const { admission, publish, reader, sources, vaults, versions } = options;
  const clock = options.clock ?? CLOCK;
  let delivered: StoredConfigSnapshot | undefined;
  const publication = createOwnedPublication<ChecksRecord>(
    path.join(physicalStateRoot(options.instancePath), RECORD),
    (_next, saved) => {
      delivered = saved;
    },
  );
  /** When each source was last tried in this run of the server, on a clock
   * that cannot jump. */
  const tried = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let looking = false;
  let unsaved = false;
  let round: Promise<void> | undefined;
  let running: { isWanted(): boolean; cancel: AbortController } | undefined;
  let closing: Promise<void> | undefined;

  function open(): boolean {
    if (closing) return false;
    try {
      admission.assertCurrent();
      return true;
    } catch {
      return false;
    }
  }

  /** Some open vault updates this plugin by itself, and its source can be
   * used. Asked of the vaults each time, never remembered. */
  function wanted({ id, sourceId }: Pick<StoredPlugin, "id" | "sourceId">) {
    if (!open() || sourceProblem(sources(), sourceId)) return false;
    for (const vault of vaults()) {
      try {
        if (vault.updatesByItself(id)) return true;
      } catch {
        // Its choices can't be read, so it wants nothing. The others still do.
      }
    }
    return false;
  }
  const wantedSources = (): readonly string[] =>
    open()
      ? [
        ...new Set(
          versions.plugins().filter(wanted).map(({ sourceId }) => sourceId),
        ),
      ]
      : [];
  const wantsSource = (source: string) => wantedSources().includes(source);

  /** The number of the newest stored version, if the source now has a newer one
   * that this server can store and use and a vault wants. */
  function outdated(
    source: string,
    { id, version, needsNewerApp }: RegistryPlugin,
  ): string | undefined {
    const plugin = open() && versions.settled()
      ? versions.plugins().find((row) => row.id === id)
      : undefined;
    if (plugin?.sourceId !== source || needsNewerApp || !wanted(plugin)) {
      return undefined;
    }
    const newest = plugin.versions.at(-1)!.version;
    return compareVersions(version, newest) > 0 ? newest : undefined;
  }

  function save(saved: StoredConfigSnapshot, attempts: Attempts): void {
    delivered = undefined;
    const next: ChecksRecord = { version: 1, sources: [...attempts.values()] };
    const { state } = publication.prepare(next, saved, admission).publish();
    if (state !== "committed" || !delivered) {
      throw new Error("The record could not be confirmed");
    }
    publication.confirmDurable(delivered);
    unsaved = false;
  }

  /** Records what was tried now. */
  function saveTried(
    saved: StoredConfigSnapshot,
    attempts: Attempts,
    ids: readonly string[],
    failure: string | null,
  ): void {
    const at = clock.wall();
    save(
      saved,
      new Map([
        ...attempts,
        ...ids.map((id) => [id, { id, at, failure }] as const),
      ]),
    );
    for (const id of ids) tried.set(id, clock.scheduler.now());
  }

  /** Saves the attempt if the source is due. Only then may it be contacted. A
   * recorded time that can't be right is replaced by now: the check waits a day
   * longer, and never comes twice. */
  function begin(source: string): boolean {
    const saved = publication.capture();
    let attempts: Attempts;
    try {
      attempts = decode(saved.raw);
    } catch {
      const { allowedsources } = sources();
      saveTried(saved, new Map(), allowedsources, POSTPONED);
      logger.warning(
        "The times of the last plugin source checks could not be read. The next checks are in a day.",
      );
      return false;
    }
    const last = attempts.get(source), here = tried.get(source);
    const now = clock.wall();
    if (last && last.at > now) {
      saveTried(saved, attempts, [source], POSTPONED);
      return false;
    }
    if (
      last && now - last.at < DAY_MS ||
      here !== undefined && clock.scheduler.now() - here < DAY_MS
    ) return false;
    saveTried(saved, attempts, [source], null);
    return true;
  }

  function recordFailure(source: string, failure: string): void {
    const saved = publication.capture(), attempts = decode(saved.raw);
    const last = attempts.get(source);
    if (last) {
      save(saved, new Map([...attempts, [source, { ...last, failure }]]));
    }
  }

  /** False when saving failed. Named in the log once, until it works. */
  function saving(write: () => boolean | void): boolean {
    try {
      return write() ?? true;
    } catch (error) {
      if (!unsaved && open()) {
        logger.warning(
          `Plugin sources are not checked: the time of the check could not be saved: ${error}`,
        );
      }
      unsaved = true;
      return false;
    }
  }

  /** One step at the source. It is cancelled when nobody wants it any more, and
   * has ended when this returns. Undefined if it did not finish for that. */
  async function step<T>(
    isWanted: () => boolean,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    if (!isWanted()) return undefined;
    const cancel = new AbortController();
    running = { isWanted, cancel };
    try {
      return await work(cancel.signal);
    } catch (error) {
      if (cancel.signal.aborted || !isWanted()) return undefined;
      throw error;
    } finally {
      running = undefined;
      await reader.settle(cancel.signal);
    }
  }

  async function storeUpdate(
    source: string,
    commit: string,
    listed: RegistryPlugin,
  ): Promise<void> {
    const { id } = listed;
    const isWanted = () => outdated(source, listed) !== undefined;
    const stored = await step(isWanted, async (signal) => {
      const { files, plugin: { author, description } } = await reader
        .readPluginFiles(source, commit, id, signal);
      const expected = outdated(source, listed);
      // An Admin stored it meanwhile.
      if (expected === undefined) return undefined;
      const standing = standingAuthority({
        id,
        sourceId: source,
        assertWanted() {
          if (!wanted({ id, sourceId: source })) {
            throw new PluginContractError(
              409,
              "plugin_update_not_wanted",
              `No vault updates plugin '${id}' by itself any more.`,
            );
          }
        },
      });
      try {
        return await publish(
          standing.authority,
          { sourceId: source, commit, author, description, files },
          expected,
          () => reader.assertNewest(source, commit),
        );
      } finally {
        standing.retire();
      }
    });
    if (stored?.state === "recovery-required") {
      throw new PublicationRecoveryRequired(stored);
    }
  }

  /** Stores each new version that is wanted. One that fails does not stop the
   * others. There is no second try before the next day. */
  async function check(source: string): Promise<void> {
    let failure: string | undefined;
    function failed(what: string, error: unknown): void {
      const { code, logged } = failureCode(error);
      failure ??= code;
      logger.warning(
        `The daily check of plugin source '${source}' failed${what}: ${logged}`,
      );
    }
    try {
      const registry = await step(
        () => wantsSource(source),
        (signal) => reader.readRegistry(source, signal),
      );
      for (const listed of registry?.plugins ?? []) {
        try {
          await storeUpdate(source, registry!.commit, listed);
        } catch (error) {
          failed(` for plugin '${listed.id}'`, error);
        }
      }
    } catch (error) {
      failed("", error);
    }
    if (failure !== undefined) saving(() => recordFailure(source, failure!));
  }

  /** Checks what is due, one source after the other. */
  async function checkDue(): Promise<void> {
    for (const source of wantedSources()) {
      // Until a restart nothing can be stored.
      if (!wantsSource(source) || !versions.settled()) continue;
      if (saving(() => begin(source))) await check(source);
    }
  }

  function tick(): Promise<void> {
    look();
    return round ??= checkDue().catch((error) =>
      logger.error(
        `Plugin sources were not checked: ${failureCode(error).logged}`,
      )
    ).finally(() => {
      round = undefined;
    });
  }

  function stopTimer(): void {
    if (timer !== undefined) clock.scheduler.clearInterval(timer);
    timer = undefined;
  }

  /** The timer exists only while something is wanted. */
  function look(): void {
    looking = false;
    if (running && !running.isWanted()) running.cancel.abort();
    if (!wantedSources().length) stopTimer();
    else timer ??= clock.scheduler.setInterval(tick, ROUND_MS);
  }

  return Object.freeze({
    /** A vault opened or closed, or what it updates may have changed. The look
     * comes after the caller's own work, and one is enough for several. */
    changed(): void {
      if (looking || closing) return;
      looking = true;
      queueMicrotask(look);
    },
    /** When a source was last checked, if it ever was. */
    lastCheck(source: string): SourceCheck | null {
      try {
        const last = decode(publication.capture().raw).get(source);
        return last
          ? { at: new Date(last.at).toISOString(), failure: last.failure }
          : null;
      } catch {
        // The next check replaces a record that can't be read.
        return null;
      }
    },
    /** Cancels the running step and waits for it. */
    close(): Promise<void> {
      if (closing) return closing;
      closing = (round ?? Promise.resolve()).then(() => {});
      stopTimer();
      running?.cancel.abort();
      return closing;
    },
  });
}
export type UpdateChecks = ReturnType<typeof createUpdateChecks>;
