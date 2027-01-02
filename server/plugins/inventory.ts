// SPDX-License-Identifier: LGPL-3.0-only
/** One installed roster/source owner. Policy and Worker generations live above it. */
import * as path from "@std/path";
import {
  HOOK_NAMES,
  type HookName,
  PluginContractError,
  type PluginDiagnostic,
  pluginId,
} from "./contracts.ts";
import {
  discoverPluginDirs,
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
  revision: number;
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
  ignoreRootEntry?: string;
  assertLocation?(): void;
}
export interface InstalledSelection {
  all(): ReadonlyMap<string, InstalledLocation>;
  one(id: string): InstalledLocation | undefined;
  changed?(ids: readonly string[]): void;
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
export class InstalledPluginInventory {
  #entries = new Map<string, InstalledPlugin>();
  #snapshot: readonly InstalledPlugin[] = [];
  #initialized = false;
  #revision = 0;
  #sequence = 0;
  #validationError: unknown;
  constructor(
    private readonly roots: readonly {
      readonly dir: string;
      readonly origin: PluginOrigin;
    }[],
    private readonly validate: (entries: readonly InstalledPlugin[]) => void =
      () => {},
    private readonly selection?: InstalledSelection,
  ) {}
  get revision(): number {
    return this.#revision;
  }
  private ensure() {
    if (!this.#initialized) this.refresh();
  }
  private assertValid() {
    if (this.#validationError) throw this.#validationError;
  }
  snapshot(): readonly InstalledPlugin[] {
    this.ensure();
    this.assertValid();
    return this.#snapshot;
  }
  get(id: string): InstalledPlugin | undefined {
    this.snapshot();
    return this.#entries.get(id);
  }
  private read(id: string, location: InstalledLocation): InstalledPlugin {
    const { dir, origin, expectedFingerprint, ignoreRootEntry } = location;
    const previous = this.#entries.get(id);
    let bound = false;
    let source;
    try {
      location.assertLocation?.();
      bound = true;
      source = installedSource(dir, {
        ignoreRootEntry,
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
        revision: ++this.#sequence,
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
      revision: ++this.#sequence,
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
  private publish(entries: Map<string, InstalledPlugin>) {
    const changedIds = this.selection?.changed
      ? [...new Set([...this.#entries.keys(), ...entries.keys()])].filter(
        (id) => this.#entries.get(id) !== entries.get(id),
      )
      : undefined;
    const changed = !this.#initialized || entries.size !== this.#entries.size ||
      [...entries].some(([id, entry]) => this.#entries.get(id) !== entry);
    const next = [...entries.values()];
    // A targeted admission may discover an ID before the next ordered scan.
    // Adopt that scan's order without inventing another installed-source change.
    const reordered = this.#snapshot.some((entry, index) =>
      entry.id !== next[index]?.id
    );
    if (changed || reordered) {
      this.#entries = entries;
      this.#snapshot = Object.freeze(next);
    }
    if (changed) {
      this.#revision++;
      this.#initialized = true;
      this.#validationError = undefined;
      try {
        this.validate(this.#snapshot);
      } catch (error) {
        this.#validationError = error;
      }
    }
    this.assertValid();
    if (changedIds?.length) this.selection?.changed?.(changedIds);
  }
  refresh(): readonly InstalledPlugin[] {
    const selected = this.selection?.all() ?? this.legacySelection();
    const entries = new Map<string, InstalledPlugin>();
    for (const [id, location] of selected) {
      entries.set(id, this.read(id, location));
    }
    this.publish(entries);
    return this.#snapshot;
  }
  private legacySelection(): ReadonlyMap<string, InstalledLocation> {
    const selected = new Map<string, InstalledLocation>();
    for (const root of this.roots) {
      for (const dir of discoverPluginDirs(root.dir)) {
        selected.set(path.basename(dir), { dir, origin: root.origin });
      }
    }
    return selected;
  }
  current(id: string): InstalledPlugin | undefined {
    pluginId(id);
    this.ensure();
    const selected = this.selection
      ? this.selection.one(id)
      : this.legacyOne(id);
    const entry = selected ? this.read(id, selected) : undefined;
    if (entry !== this.#entries.get(id)) {
      const entries = new Map(this.#entries);
      if (entry) entries.set(id, entry);
      else entries.delete(id);
      this.publish(entries);
    }
    this.assertValid();
    return entry;
  }
  private legacyOne(id: string): InstalledLocation | undefined {
    let selected: InstalledLocation | undefined;
    for (const root of this.roots) {
      const dir = path.join(root.dir, id);
      try {
        if (Deno.lstatSync(dir).isDirectory) {
          selected = { dir, origin: root.origin };
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    return selected;
  }
  lease(id: string): InstalledPluginLease {
    const entry = this.current(id);
    const conflict = () =>
      new PluginContractError(
        409,
        "plugin_settings_source_conflict",
        "plugin installed configuration source changed",
      );
    if (!entry?.manifest || !entry.fingerprint) throw conflict();
    return {
      entry,
      assertCurrent: () => {
        try {
          if (this.current(id) === entry) return;
        } catch { /* fail closed */ }
        throw conflict();
      },
    };
  }
}
