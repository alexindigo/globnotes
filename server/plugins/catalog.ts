// SPDX-License-Identifier: LGPL-3.0-only
/** Built-in plugins and the folders the operator placed: one instance for the
 * whole server, checked again on every read. A folder wins over a built-in
 * plugin with its ID. No vault policy and no source plugins. */
import * as path from "@std/path";
import { logger } from "../logger.ts";
import {
  type InstalledLocation,
  type InstalledPluginInventory,
  InstalledPluginInventory as Inventory,
} from "./inventory.ts";
import { discoverPluginDirs } from "./manifest.ts";

export const BUNDLED_PLUGIN_ROOT = path.fromFileUrl(
  new URL("../../plugins", import.meta.url),
);
const BUILT_IN = Object.freeze({ kind: "built-in" });
const FOLDER = Object.freeze({ kind: "folder" });

type SourceObserver = (ids: readonly string[]) => void;
interface Lifetime {
  assertCurrent(): void;
}

export interface PluginCatalogReader {
  readonly installed: Pick<
    InstalledPluginInventory,
    "current" | "get" | "snapshot" | "refresh" | "lease" | "revision"
  >;
  /** Every observer hears of a change, whoever's read noticed it. */
  subscribe(observer: SourceObserver): () => void;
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

export function openSharedPlugins(options: {
  /** The operator's plugin folders, by their real path. */
  operatorRoot: string;
  bundledRoot?: string;
  /** Ends when closing starts. */
  admission: Lifetime;
  /** Ends when every vault has drained. */
  reads: Lifetime;
}) {
  const { admission, operatorRoot, reads } = options;
  const bundled = options.bundledRoot ?? BUNDLED_PLUGIN_ROOT;
  const observers = new Set<SourceObserver>();

  const builtIn = (dir: string): InstalledLocation => ({
    dir,
    origin: BUILT_IN,
  });
  const folder = (dir: string): InstalledLocation => ({
    dir,
    origin: FOLDER,
    assertLocation: () => plainDirectory(dir),
  });

  function operatorFolders(): string[] {
    if (!lstat(operatorRoot)) return [];
    plainDirectory(operatorRoot);
    return [...Deno.readDirSync(operatorRoot)]
      .filter((entry) => entry.isDirectory || entry.isSymlink)
      .map(({ name }) => path.join(operatorRoot, name)).sort();
  }

  function all(): ReadonlyMap<string, InstalledLocation> {
    reads.assertCurrent();
    return new Map([
      ...discoverPluginDirs(bundled).map(builtIn),
      ...operatorFolders().map(folder),
    ].map((location) => [path.basename(location.dir), location]));
  }

  function one(id: string): InstalledLocation | undefined {
    reads.assertCurrent();
    if (lstat(operatorRoot)) plainDirectory(operatorRoot);
    const placed = path.join(operatorRoot, id), entry = lstat(placed);
    if (entry?.isDirectory || entry?.isSymlink) return folder(placed);
    const shipped = path.join(bundled, id);
    return lstat(shipped)?.isDirectory ? builtIn(shipped) : undefined;
  }

  /** A vault that fails to retire its old owners does not stop the others, or
   * the read that noticed the change. */
  function changed(ids: readonly string[]): void {
    for (const observer of [...observers]) {
      try {
        observer(ids);
      } catch (error) {
        logger.error(`Installed code retirement failed: ${error}`);
      }
    }
  }

  const inventory = new Inventory([], undefined, { all, one, changed });
  const reader: PluginCatalogReader = Object.freeze({
    installed: Object.freeze({
      current: inventory.current.bind(inventory),
      get: inventory.current.bind(inventory),
      snapshot: inventory.refresh.bind(inventory),
      refresh: inventory.refresh.bind(inventory),
      lease: inventory.lease.bind(inventory),
      get revision() {
        reads.assertCurrent();
        return inventory.revision;
      },
    }),
    subscribe(observer: SourceObserver) {
      admission.assertCurrent();
      observers.add(observer);
      return () => void observers.delete(observer);
    },
  });
  return Object.freeze({
    reader,
    /** Ends the notices. Reads work until their lifetime ends. */
    close: () => observers.clear(),
  });
}
