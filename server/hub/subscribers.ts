// SPDX-License-Identifier: LGPL-3.0-only
/** Projections of committed hub batches. Ordering is index first, facts second. */
import { createUuid } from "../../shared/uuid.ts";
import type { PluginLifecycle } from "../plugins/lifecycle.ts";
import type { Indexer } from "../state.ts";
import type { VaultHub } from "./hub.ts";
import type { ChangeEntry } from "./types.ts";
import { VaultPathError } from "./vault_fs.ts";
import { logger } from "../logger.ts";

function notePath(hub: VaultHub, name: string | null): string | null {
  return name?.endsWith(".md") && hub.fs.acceptsTrackedPath(name, "content")
    ? name.slice(0, -3)
    : null;
}

function projectEntries(
  entries: ChangeEntry[],
  projection: string,
  apply: (entry: ChangeEntry) => void,
): void {
  for (const entry of entries) {
    try {
      apply(entry);
    } catch (error) {
      logger.warning(
        `Hub ${projection} projection failed at seq ${entry.seq}: ${error}`,
      );
    }
  }
}

export interface IndexSubscription {
  (): Promise<void>;
  /** Join admitted work without retiring the subscription. */
  settle(): Promise<void>;
}

/** Own projection failures until current filesystem truth has replaced them. */
export function subscribeIndex(
  hub: VaultHub,
  indexer: Indexer,
): IndexSubscription {
  let active = true, generation = 0, full = ++generation;
  const pathGeneration = new Map<string, number>();
  let running: Promise<void> | undefined;
  let scanPending = false;
  let initial = true;

  function retainPath(path: string): void {
    pathGeneration.set(path, ++generation);
  }
  function retainEntry(entry: ChangeEntry): void {
    for (const name of [entry.path, entry.oldPath]) {
      if (name?.endsWith(".md")) retainPath(name.slice(0, -3));
    }
  }
  function retainFull(error: unknown): void {
    full = ++generation;
    logger.warning(`Hub index reconciliation required: ${error}`);
  }
  function reconcilePath(path: string): void {
    const filename = `${path}.md`;
    let isFile = false;
    if (hub.fs.acceptsTrackedPath(filename, "content")) {
      try {
        isFile = hub.fs.inspect(filename, "content")?.kind === "file";
      } catch (error) {
        // A rejected route is excluded. An I/O fault does not establish absence.
        if (!(error instanceof VaultPathError && error.kind === "refused")) {
          throw error;
        }
      }
    }
    if (isFile) indexer.reindexNote(path);
    else indexer.deleteFromIndex(path);
  }
  function clearPaths(captured: Map<string, number>): void {
    for (const [path, version] of captured) {
      if (pathGeneration.get(path) === version) pathGeneration.delete(path);
    }
  }
  function projectBatch(entries: ChangeEntry[]): void {
    if (!active) return;
    function project(): void {
      for (const entry of entries) {
        try {
          const current = notePath(hub, entry.path);
          const old = notePath(hub, entry.oldPath);
          if (entry.kind === "renamed" && old !== null) {
            indexer.deleteFromIndex(old);
          }
          if (current !== null) reconcilePath(current);
        } catch (error) {
          retainEntry(entry);
          logger.warning(
            `Hub index projection failed at seq ${entry.seq}: ${error}`,
          );
        }
      }
    }
    try {
      if (indexer.batch) indexer.batch(project);
      else project();
    } catch (error) {
      retainFull(error);
    }
  }
  async function recover(): Promise<void> {
    const capturedFull = full;
    const capturedPaths = new Map(pathGeneration);
    if (capturedFull) {
      const force = !initial;
      initial = false;
      // A joined pass does not prove that the forced reconciliation ran.
      let admitted = false;
      const isActive = function indexRecoveryIsActive(): boolean {
        admitted = true;
        return active;
      };
      const result = await indexer.startBackgroundSync({ force, isActive });
      if (!active) return;
      if (result.completed && admitted) {
        if (full === capturedFull) full = 0;
        clearPaths(capturedPaths);
      } else {
        for (const path of result.failedPaths) retainPath(path);
      }
      return;
    }
    const recovered = new Map<string, number>();
    function project(): void {
      for (const [path, version] of capturedPaths) {
        if (!active) return;
        try {
          reconcilePath(path);
          recovered.set(path, version);
        } catch (error) {
          logger.warning(`Hub index recovery failed for ${path}: ${error}`);
        }
      }
    }
    if (indexer.batch) indexer.batch(project);
    else project();
    clearPaths(recovered);
  }
  async function drain(resolve: () => void): Promise<void> {
    do {
      scanPending = false;
      try {
        await recover();
      } catch (error) {
        retainFull(error);
      }
      // Only another successful scan admits a retry. Scans during an await coalesce.
    } while (active && scanPending && (full || pathGeneration.size));
    // Clear the slot in the same continuation that checks pending scans.
    running = undefined;
    resolve();
  }
  function schedule(): void {
    if (!active) return;
    if (running) {
      scanPending = true;
      return;
    }
    if (!full && !pathGeneration.size) return;
    const job = Promise.withResolvers<void>();
    running = job.promise;
    void drain(job.resolve);
  }
  async function settle(): Promise<void> {
    await running;
  }
  const unsubscribeBatch = hub.subscribe(projectBatch);
  const unsubscribeScan = hub.subscribeScanCompleted(schedule);
  async function dispose(): Promise<void> {
    active = false;
    scanPending = false;
    unsubscribeBatch();
    unsubscribeScan();
    await settle();
  }
  schedule();
  return Object.assign(dispose, { settle });
}

/** Preserve the pre-hub local-change hook contract (M1 addendum 1).
 * No content is retained in the hub; current bytes are read at dispatch. */
export function subscribeExternalFacts(
  hub: VaultHub,
  lifecycle: PluginLifecycle,
): () => void {
  return hub.subscribe((entries) => {
    const changed = new Set<string>();
    const publish = (action: "create" | "save" | "delete", name: string) => {
      const current = notePath(hub, name);
      if (current === null) return;
      const content = action === "delete"
        ? null
        : hub.fs.readText(name, "content").text;
      changed.add(current);
      lifecycle.observe({
        operationId: createUuid(),
        action,
        origin: "external",
        timestamp: new Date().toISOString(),
        path: current,
        before: action === "create"
          ? null
          : { path: current, contentAvailable: false },
        after: action === "delete" ? null : {
          path: current,
          content: content ?? undefined,
          contentAvailable: content !== null,
        },
      });
    };
    const local: ChangeEntry[] = entries.filter((entry) =>
      entry.peer === "local"
    );
    // The retired scan pruned deletions before processing additions/modifications.
    projectEntries(local, "external facts", (entry) => {
      if (entry.kind === "deleted" && entry.path) publish("delete", entry.path);
      if (entry.kind === "renamed" && entry.oldPath) {
        publish("delete", entry.oldPath);
      }
    });
    projectEntries(local, "external facts", (entry) => {
      if (entry.kind !== "deleted" && entry.path) {
        publish(entry.kind === "modified" ? "save" : "create", entry.path);
      }
    });
    if (changed.size) {
      lifecycle.syncCompleted({
        operationId: createUuid(),
        action: "sync",
        origin: "external",
        timestamp: new Date().toISOString(),
        initial: false,
        changedPaths: [...changed],
      });
    }
  });
}
