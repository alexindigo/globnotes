// SPDX-License-Identifier: LGPL-3.0-only
/** Nonsecret, shell-quoted launch projection. Never exported as app env leaves. */
import { loadInstanceConfig } from "./loader.ts";
import { pluginSettings } from "./consumers.ts";
import { snapshotEnvironment } from "../environment.ts";
import { parseAllowedHosts } from "../host_admission.ts";
import { PluginSettingsEnvironment } from "../plugins/settings_environment.ts";
import { readAppVersion } from "../version.ts";
import { join, resolve } from "@std/path";
import { BoundFileStore } from "./file_store.ts";
import { instanceMetadataPath, vaultMetadataPath } from "./paths.ts";
import {
  containsDirectoryPath,
  isReadableDirectory,
  observeRoot,
  VaultLayout,
} from "../vaults/layout.ts";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function existingDirectory(path: string): boolean {
  try {
    return Deno.statSync(path).isDirectory;
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.NotADirectory ||
      error instanceof Deno.errors.PermissionDenied
    ) return false;
    throw error;
  }
}

function prepareDirectory(directory: string, filename: string): void {
  const store = new BoundFileStore(join(directory, filename));
  store.prepareParents(store.capture());
}

export function launchProjection(env: Record<string, string>, prepare = false) {
  readAppVersion({ env: { get: (key) => env[key] } });
  const { config: instance, vaults } = loadInstanceConfig({ env });
  const base = resolve(instance.vaults.basepath);
  const instancePath = instanceMetadataPath(base, instance.metadata.path);
  const declared = Object.entries(instance.vaults.entries).map(
    ([name, entry]) => {
      const notes = resolve(entry.path);
      return {
        name,
        notes,
        metadata: vaultMetadataPath(notes, instance.metadata.path, name),
      };
    },
  );
  parseAllowedHosts(instance.server.allowedhosts.join(","));
  const available = declared.filter(({ notes }) => isReadableDirectory(notes));
  // The form only. Whether a pin fits a plugin depends on the code the vault
  // runs, and is checked when that vault opens.
  for (const { name } of available) {
    const { addressed } = pluginSettings(instance, vaults[name]);
    new PluginSettingsEnvironment(addressed.raw, addressed.source);
  }
  const safeToOwn = (directory: string) =>
    declared.every(({ notes }) => !containsDirectoryPath(directory, notes));
  const notesRoots = prepare
    ? declared.map(({ notes }) => observeRoot(notes))
    : [];
  if (prepare) {
    new VaultLayout(
      0,
      instancePath,
      instance.metadata.path || null,
      declared.map(({ name, metadata }, index) => {
        const notes = notesRoots[index];
        const state = observeRoot(metadata);
        return {
          id: name,
          notes,
          metadata: state,
          notesWitness: notes,
          metadataWitness: state,
        };
      }),
    );
    prepareDirectory(instancePath, "identity.lock");
    for (const { metadata } of available) {
      if (safeToOwn(metadata)) prepareDirectory(metadata, "config.toml");
    }
  }
  const metadataDirs = available.map(({ metadata }) => metadata)
    .filter(existingDirectory);
  return {
    LAUNCH_BASE: base,
    LAUNCH_NOTES: available[0]?.notes ?? "",
    LAUNCH_INSTANCE_METADATA: instancePath,
    LAUNCH_VAULT_METADATA_DIRS: metadataDirs.map(shellQuote).join(" "),
    LAUNCH_HOST: instance.server.host,
    LAUNCH_PORT: String(instance.server.port),
    LAUNCH_PREFIX: instance.server.pathprefix,
    LAUNCH_HEALTH_HOST: instance.server.allowedhosts[0] ?? "",
    ...(prepare
      ? {
        launch_notes_roots: notesRoots.map(({ canonical }) => canonical)
          .map(shellQuote).join(" "),
      }
      : {}),
  };
}
if (import.meta.main) {
  try {
    if (
      Deno.args.length !== 1 ||
      !["--shell", "--prepare-shell"].includes(Deno.args[0])
    ) {
      throw new Error("Expected --shell.");
    }
    for (
      const [key, value] of Object.entries(
        launchProjection(
          snapshotEnvironment(),
          Deno.args[0] === "--prepare-shell",
        ),
      )
    ) console.log(`${key}=${shellQuote(value)}`);
  } catch (error) {
    console.error((error as Error).message);
    Deno.exit(1);
  }
}
