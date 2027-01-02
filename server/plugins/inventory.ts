// SPDX-License-Identifier: LGPL-3.0-only
/** Reads installed plugin code into entries. Policy and Worker generations
 * live above it. */
import {
  HOOK_NAMES,
  type HookName,
  type PluginDiagnostic,
  pluginId,
} from "./contracts.ts";
import {
  pluginCodePath,
  type PluginManifest,
  readManifest,
} from "./manifest.ts";
import { installedSource, sourceDigest } from "./installed_source.ts";

/** Whose code an entry is. It decides the on/off rule, never the caller. */
export type PluginOrigin =
  | { readonly kind: "built-in" }
  /** Placed by the operator. */
  | { readonly kind: "folder" }
  /** From a plugin source. `stored` is missing while its code is. */
  | {
    readonly kind: "source";
    readonly stored?: {
      readonly sourceId: string;
      readonly version: string;
      readonly commit: string;
    };
  };
export interface InstalledPlugin {
  id: string;
  origin: PluginOrigin;
  dir: string;
  identity: string;
  fingerprint?: string;
  manifest?: PluginManifest;
  diagnostic?: PluginDiagnostic;
  hooks: HookName[];
}
export interface InstalledPluginLease {
  entry: InstalledPlugin;
  assertCurrent(): void;
}
export interface InstalledLocation {
  dir: string;
  origin: PluginOrigin;
  expectedFingerprint?: string;
  assertLocation?(): void;
}
export interface InstalledSelection {
  all(): ReadonlyMap<string, InstalledLocation>;
  one(id: string): InstalledLocation | undefined;
  changed(ids: readonly string[]): void;
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function declaredHooks(text?: string): HookName[] {
  try {
    const raw = JSON.parse(text ?? "");
    return Array.isArray(raw?.hooks)
      ? [
        ...new Set(raw.hooks.filter((hook: unknown): hook is HookName =>
          typeof hook === "string" && HOOK_NAMES.includes(hook as HookName)
        )),
      ] as HookName[]
      : [];
  } catch {
    return [];
  }
}
/** Reads one folder of code. Returns `previous` when nothing changed. */
export function readInstalledPlugin(
  id: string,
  location: InstalledLocation,
  previous?: InstalledPlugin,
): InstalledPlugin {
  const { dir, origin, expectedFingerprint } = location;
  let bound = false;
  let source;
  try {
    location.assertLocation?.();
    bound = true;
    source = installedSource(dir, {
      rejectLinks: expectedFingerprint !== undefined,
    });
    if (
      expectedFingerprint !== undefined &&
      source.fingerprint !== expectedFingerprint
    ) {
      throw new Error(
        "Installed code does not match its catalog fingerprint",
      );
    }
  } catch (error) {
    // Invalid code still owns its ID and its declared protection. It cannot
    // select an older implementation or obtain a source lease.
    let text: string | undefined;
    if (bound) {
      try {
        text = Deno.readTextFileSync(pluginCodePath(dir, "manifest.json"));
      } catch { /* unavailable */ }
    }
    const detail = error instanceof Error
      ? error.message
      : "invalid plugin source";
    const identity = sourceDigest(JSON.stringify({ dir, text, detail }));
    if (previous?.dir === dir && previous.identity === identity) {
      return previous;
    }
    return freeze({
      id,
      origin,
      dir,
      identity,
      hooks: declaredHooks(text),
      diagnostic: { code: "plugin_manifest_invalid", detail },
    });
  }
  if (previous?.dir === dir && previous.identity === source.identity) {
    return previous;
  }
  const base = {
    id,
    origin,
    dir,
    identity: source.identity,
    fingerprint: source.fingerprint,
  };
  try {
    const manifest = readManifest(dir, source);
    return freeze({ ...base, manifest, hooks: manifest.hooks });
  } catch (error) {
    return freeze({
      ...base,
      hooks: declaredHooks(source.manifestText),
      diagnostic: {
        code: "plugin_manifest_invalid",
        detail: error instanceof Error
          ? error.message
          : "invalid plugin manifest",
      },
    });
  }
}
/** Entries of the code a selection finds, rechecked on every read. */
export class InstalledPluginInventory {
  #entries: ReadonlyMap<string, InstalledPlugin> = new Map();
  constructor(private readonly selection: InstalledSelection) {}
  #read(id: string, location: InstalledLocation): InstalledPlugin {
    return readInstalledPlugin(id, location, this.#entries.get(id));
  }
  #publish(entries: ReadonlyMap<string, InstalledPlugin>): void {
    const before = this.#entries;
    this.#entries = entries;
    const changed = [...new Set([...before.keys(), ...entries.keys()])]
      .filter((id) => before.get(id) !== entries.get(id));
    if (changed.length) this.selection.changed(changed);
  }
  refresh(): readonly InstalledPlugin[] {
    const entries = new Map(
      [...this.selection.all()].map(([id, location]) => [
        id,
        this.#read(id, location),
      ]),
    );
    this.#publish(entries);
    return [...entries.values()];
  }
  current(id: string): InstalledPlugin | undefined {
    pluginId(id);
    const location = this.selection.one(id);
    const entry = location && this.#read(id, location);
    if (entry !== this.#entries.get(id)) {
      const entries = new Map(this.#entries);
      if (entry) entries.set(id, entry);
      else entries.delete(id);
      this.#publish(entries);
    }
    return entry;
  }
}
