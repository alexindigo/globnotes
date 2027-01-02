// SPDX-License-Identifier: LGPL-3.0-only
/** One plugin's manifest in a source, and what it says the code can do. */
import { readsWholeVault } from "../access.ts";
import {
  CANCELLABLE_ACTIONS,
  type CancellableAction,
  type HookName,
} from "../contracts.ts";
import {
  type FilesystemGrant,
  type PluginManifest,
  readManifest,
} from "../manifest.ts";
import { isBlocking } from "../guards.ts";
import type { RegistryPlugin } from "./registry.ts";

export const MANIFEST_FILE = "manifest.json";

/** What an Admin sees before accepting a plugin's code. */
export interface ReviewFacts {
  readonly browserCode: boolean;
  /** Served to every reader. It can restyle the app and load from any address. */
  readonly styles: boolean;
  readonly serverCode: boolean;
  readonly filesRead: readonly FilesystemGrant[];
  readonly filesWritten: readonly FilesystemGrant[];
  /** Hosts, or true for any host. */
  readonly network: boolean | readonly string[];
  readonly imports: boolean | readonly string[];
  /** Actions the plugin can stop. */
  readonly blocks: readonly CancellableAction[];
  /** Events that name files the plugin may not read. Empty if it may read the
   * whole vault. */
  readonly hears: readonly HookName[];
  readonly sync: boolean;
  readonly keepsVersions: boolean;
}

/** Every folder above these files. */
export function foldersOf(files: readonly string[]): ReadonlySet<string> {
  const folders = new Set<string>();
  for (const file of files) {
    for (let at = file.indexOf("/"); at >= 0; at = file.indexOf("/", at + 1)) {
      folders.add(file.slice(0, at));
    }
  }
  return folders;
}

/** Reads a manifest by the rules for installed plugins. Its ID and version
 * must be the registry's. `files` are the paths in the plugin's folder. */
export function readSourceManifest(
  plugin: RegistryPlugin,
  files: readonly string[],
  manifestText: string,
): PluginManifest {
  const manifest = readManifest(plugin.id, {
    manifestText,
    files: new Set(files),
    directories: foldersOf(files),
  });
  if (manifest.version !== plugin.version) {
    throw new Error(
      `manifest version '${manifest.version}' is not the registry's '${plugin.version}'`,
    );
  }
  return manifest;
}

/** A folder can be granted both ways; it is shown once. */
function grants(
  plain: readonly string[],
  mediated: readonly FilesystemGrant[] = [],
): FilesystemGrant[] {
  return [...new Set([...plain, ...mediated])];
}

export function reviewManifest(manifest: PluginManifest): ReviewFacts {
  const { capabilities, driver, entry, hooks, runtime } = manifest;
  return {
    browserCode: manifest.hasClient || runtime.client !== undefined,
    styles: manifest.hasStyles,
    serverCode: entry !== undefined || runtime.server !== undefined ||
      manifest.hasEndpoints || driver !== undefined,
    filesRead: grants(capabilities.read, capabilities.filesystem?.read),
    filesWritten: grants(capabilities.write, capabilities.filesystem?.write),
    network: capabilities.network,
    imports: capabilities.imports ?? capabilities.network,
    blocks: CANCELLABLE_ACTIONS.filter((action) =>
      hooks.includes(`pre-${action}`)
    ),
    hears: readsWholeVault(manifest)
      ? []
      : hooks.filter((hook) => !isBlocking(hook)),
    sync: driver !== undefined,
    keepsVersions: manifest.versioning !== undefined,
  };
}
