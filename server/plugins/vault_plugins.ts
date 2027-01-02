// SPDX-License-Identifier: LGPL-3.0-only
/** The plugins of one vault. This is the only place that chooses whose code a
 * vault runs for an ID. Code that is not in this list has no hooks, settings
 * page, commands, endpoints, sync driver or browser files in the vault. */
import type { SharedPlugins } from "./catalog.ts";
import { PluginContractError, pluginId } from "./contracts.ts";
import {
  type AcceptedVersion,
  policyEnables,
  type PolicySelection,
} from "./data.ts";
import type { InstalledPlugin, InstalledPluginLease } from "./inventory.ts";
import type { SourceVersionReader } from "./source_versions.ts";

/** A vault's plugin with its on/off state, from one read of the policy. */
export type VaultPlugin = InstalledPlugin & { readonly enabled: boolean };
export interface VaultPluginView {
  readonly selection: PolicySelection;
  /** In the vault's saved order. */
  readonly plugins: readonly VaultPlugin[];
}
type Observer = (ids: readonly string[]) => void;

const byId = (left: InstalledPlugin, right: InstalledPlugin) =>
  left.id < right.id ? -1 : 1;

/** Which version the vault accepted. IDs are names a source chose. */
export function acceptedVersion(
  { policy: { accepted = {} } }: PolicySelection,
  id: string,
): AcceptedVersion | undefined {
  return Object.hasOwn(accepted, id) ? accepted[id] : undefined;
}

export class VaultPlugins {
  readonly #entries = new Map<string, InstalledPlugin>();
  /** Goes up with every change of an ID, so a lease cannot come back to life
   * when the same code returns. */
  readonly #changes = new Map<string, number>();
  readonly #observers = new Set<Observer>();
  #revision = 0;

  constructor(
    private readonly shared: SharedPlugins,
    private readonly versions: SourceVersionReader,
    /** Reads the vault's policy now. A policy that can't be read throws; it
     * never means that nothing was accepted. */
    private readonly select: () => PolicySelection,
  ) {}

  get revision(): number {
    return this.#revision;
  }

  /** The rule: the operator's folder, else the version this vault accepted,
   * else the built-in plugin, else nothing. */
  #choose(
    id: string,
    shared: InstalledPlugin | undefined,
    selection: PolicySelection,
  ): InstalledPlugin | undefined {
    if (shared?.origin.kind === "folder") return shared;
    const accepted = acceptedVersion(selection, id);
    return accepted ? this.#acceptedEntry(id, accepted) : shared;
  }

  /** An accepted version that is missing or damaged is a failed entry. Its
   * guards come from the policy, so saves stay guarded without the code. */
  #acceptedEntry(
    id: string,
    { fingerprint, guards }: AcceptedVersion,
  ): InstalledPlugin {
    const stored = this.versions.get(id, fingerprint);
    if (stored?.manifest) return stored;
    const identity = JSON.stringify([fingerprint, guards, stored?.identity]);
    const before = this.#entries.get(id);
    if (before?.identity === identity) return before;
    return Object.freeze({
      id,
      origin: stored?.origin ?? Object.freeze({ kind: "source" }),
      dir: stored?.dir ?? "",
      identity,
      hooks: [...guards],
      diagnostic: stored?.diagnostic ?? {
        code: "plugin_version_missing",
        detail: "The accepted version is not stored on this server.",
      },
    });
  }

  /** Stores what was just read and tells the vault what changed. Reading the
   * shared code can move this list too, so compare with its state now. */
  #advance(read: ReadonlyMap<string, InstalledPlugin | undefined>): void {
    const changed = [...read].flatMap(([id, entry]) =>
      this.#entries.get(id) === entry ? [] : [id]
    );
    if (!changed.length) return;
    for (const id of changed) {
      const entry = read.get(id);
      if (entry) this.#entries.set(id, entry);
      else this.#entries.delete(id);
    }
    this.#moved(changed);
  }

  #moved(ids: readonly string[]): void {
    for (const id of ids) {
      this.#changes.set(id, (this.#changes.get(id) ?? 0) + 1);
    }
    this.#revision++;
    for (const observer of [...this.#observers]) observer(ids);
  }

  /** One plugin and its on/off state, from one read of the policy. */
  plugin(id: string): VaultPlugin | undefined {
    pluginId(id);
    const selection = this.select();
    const entry = this.#choose(
      id,
      this.shared.installed.current(id),
      selection,
    );
    this.#advance(new Map([[id, entry]]));
    return entry && this.#withState(entry, selection);
  }

  /** The whole list with the policy it was read with. */
  view(): VaultPluginView {
    const selection = this.select();
    const entries = this.#all(selection);
    const order = selection.policy.order ?? [];
    const ordered = new Set(order);
    return {
      selection,
      plugins: [
        ...order.flatMap((id) => entries.get(id) ?? []),
        ...[...entries.values()].filter(({ id }) => !ordered.has(id)),
      ].map((entry) => this.#withState(entry, selection)),
    };
  }

  #withState(
    entry: InstalledPlugin,
    { policy, automatic }: PolicySelection,
  ): VaultPlugin {
    return { ...entry, enabled: policyEnables(policy, entry, automatic) };
  }

  /** Source plugins follow the others, by ID. */
  #all(selection: PolicySelection): ReadonlyMap<string, InstalledPlugin> {
    const shared = new Map(
      this.shared.installed.refresh().map((entry) => [entry.id, entry]),
    );
    const ids = new Set([
      ...shared.keys(),
      ...Object.keys(selection.policy.accepted ?? {}),
    ]);
    const entries = [...ids].flatMap((id) =>
      this.#choose(id, shared.get(id), selection) ?? []
    );
    const isSource = ({ origin }: InstalledPlugin) => origin.kind === "source";
    const read = new Map(
      [
        ...entries.filter((entry) => !isSource(entry)),
        ...entries.filter(isSource).sort(byId),
      ].map((entry) => [entry.id, entry]),
    );
    const gone = [...this.#entries.keys()].filter((id) => !read.has(id));
    this.#advance(
      new Map<string, InstalledPlugin | undefined>([
        ...read,
        ...gone.map((id) => [id, undefined] as const),
      ]),
    );
    return read;
  }

  current(id: string): InstalledPlugin | undefined {
    this.plugin(id);
    return this.#entries.get(id);
  }
  get(id: string): InstalledPlugin | undefined {
    return this.current(id);
  }
  refresh(): readonly InstalledPlugin[] {
    return [...this.#all(this.select()).values()];
  }
  snapshot(): readonly InstalledPlugin[] {
    return this.refresh();
  }

  /** Valid until the ID changes in this vault, whatever it changes to. */
  lease(id: string): InstalledPluginLease {
    const entry = this.current(id), change = this.#changes.get(id);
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
          this.current(id);
          if (this.#changes.get(id) === change) return;
        } catch { /* fail closed */ }
        throw conflict();
      },
    };
  }

  subscribe(observer: Observer): () => void {
    this.#observers.add(observer);
    return () => void this.#observers.delete(observer);
  }

  /** From here the list also hears of changes that others notice. `stored` is
   * called after any version was stored. */
  follow(stored: () => void): () => void {
    const releases = [
      this.shared.subscribe((ids) => this.#sharedChanged(ids)),
      this.versions.subscribe((id) => {
        // Changes this list only if it accepted exactly that missing code.
        this.current(id);
        stored();
      }),
    ];
    return () => releases.forEach((release) => release());
  }

  #sharedChanged(ids: readonly string[]): void {
    try {
      for (const id of ids) this.current(id);
    } catch (error) {
      // What the vault runs is unknown now. Retire it, as for any change.
      this.#moved(ids);
      throw error;
    }
  }
}
