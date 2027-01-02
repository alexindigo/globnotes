// SPDX-License-Identifier: LGPL-3.0-only
import { AsyncLock, type PluginInvalidationDomain } from "./lifecycle.ts";

/** One catalog of optional contributions. Rendering is a lazy compatibility adapter. */
import * as path from "@std/path";
import { createUuid } from "../../shared/uuid.ts";
import type { PluginSettings } from "../config/consumers.ts";
import { pluginSettings } from "../config/consumers.ts";
import { config, loadVaultConfig } from "../config/loader.ts";
import { logger } from "../logger.ts";
import {
  type MonotonicScheduler,
  ObservedClock,
  processClock,
} from "../observed_time.ts";
import {
  PluginHost,
  type RenderRecoveryAdmission,
  type RpcAuthority,
  type RpcHandler,
} from "./host.ts";
import { guardsOf } from "./guards.ts";
import {
  pluginCodePath,
  type PluginManifest,
  STYLE_SHEET,
} from "./manifest.ts";
import type { InstalledPlugin } from "./inventory.ts";
import type { SharedPlugins } from "./catalog.ts";
import {
  isStoredEntry,
  type SourceVersionReader,
  type StoredEntry,
} from "./source_versions.ts";
import {
  sourceAddress,
  type SourceAddresses,
  sourceProblem,
} from "./sources/address.ts";
import { compareVersions } from "./sources/registry.ts";
import type { UpdateChecks } from "./update_checks.ts";
import {
  acceptedVersion,
  type VaultPlugin,
  VaultPlugins,
} from "./vault_plugins.ts";
import { type PluginReads, renderPluginRpc } from "./rpc.ts";
import { PluginRuntime, type RuntimeAdapters } from "./runtime.ts";
import { CHANGES_API_VERSION } from "./change_contract.ts";
import type { OperationFact, PluginLimits } from "./contracts.ts";
import {
  PLUGIN_CONTRACT_VERSION,
  PluginContractError,
  type PluginDiagnostic,
  type PluginStatus,
} from "./contracts.ts";
import {
  type AcceptedVersion,
  type ApprovalOrigin,
  type PersistenceAdapters,
  PluginDataStore,
  PluginPolicyStore,
  type PolicySelection,
} from "./data.ts";
import {
  type NetworkPlugin,
  type NetworkPolicy,
  PluginNetworkRequests,
  type SettingsOwnerRecovery,
  staticRequests,
} from "./network_requests.ts";
import {
  equalSource,
  intersectScopes,
  type PermissionDeclaration,
  type PermissionView,
  scopesCover,
  type Source,
} from "./network_contracts.ts";
import { permissionFingerprint } from "./network_permissions.ts";
import type { ApprovalMove } from "./network_store.ts";
import { PluginSettingsEnvironment } from "./settings_environment.ts";
import type { ViewerAuthority } from "../auth/authority.ts";
import {
  type Approvals,
  approvalsWith,
  isNone,
  moreAccess,
  noConnections,
  sameApprovals,
  uncovered,
} from "./access.ts";
import { type Failure, failureOf } from "./failures.ts";
import {
  StartFailure,
  startFailure,
  type StartFailureView,
  StartRetries,
} from "./start_policy.ts";

interface RenderOwner {
  id: string;
  epoch: number;
  state: "starting" | "ready" | "failed" | "retired";
  host: PluginHost | null;
  source?: Source;
  fingerprint?: string;
  starting?: Promise<RenderStartOutcome>;
  cancel: ReturnType<typeof Promise.withResolvers<void>>;
  diagnostic?: PluginDiagnostic;
  recoveryAdmission?: NetworkPolicy;
  /** A later attempt after a failed one. Nothing waits for it. */
  retrying: boolean;
  failure?: StartFailureView;
}
export interface RenderOwnerLease {
  pluginId: string;
  epoch: number;
  host: PluginHost;
  generations: readonly string[];
  source?: Source;
}
export type RenderStartOutcome =
  | { state: "ready"; lease: RenderOwnerLease }
  | { state: "failed"; diagnostic: PluginDiagnostic }
  | { state: "retired" };
/** The vault composes the driver owner; all server roles share policy retirement. */
export interface DriverOwners {
  ownerIds(): string[];
  ownerSources(id: string): Source[];
  retireOwner(id: string): void;
  reconcile(): Promise<void>;
  revokeNetworkReduced(id: string, next: PermissionDeclaration): void;
  captureSettingsRecovery(
    id: string,
    desired: NetworkPolicy,
  ): SettingsOwnerRecovery | undefined;
  reloadNetwork(id: string, desired: NetworkPolicy): Promise<void>;
  suspend(): void;
}
export interface PluginManagerOptions {
  /** Built-in plugins and operator folders. */
  shared: SharedPlugins;
  /** Source plugins stored on this server. */
  versions: SourceVersionReader;
  /** The sources the operator allows, and their addresses. */
  sources(): SourceAddresses;
  /** The server's daily check. It hears of each change in what this vault
   * updates by itself. */
  checks?: Pick<UpdateChecks, "changed" | "lastCheck">;
  settings?: PluginSettings;
  settingsEnvironment?: PluginSettingsEnvironment;
  persistence?: PersistenceAdapters;
  reservedRoots?: RuntimeAdapters["reservedRoots"];
  foreignVaultRoots?: RuntimeAdapters["foreignVaultRoots"];
  /** Evaluated at pool start/respawn: all worker roles get write:false
   * while setup is pending or the vault is read-only. */
  renderWritable?: () => boolean;
  admitted?: () => boolean;
  /** Names this vault in the log. */
  vaultName?: string;
  /** Test clock for Worker liveness, start limits and retry delays. */
  scheduler?: MonotonicScheduler;
}
export const vaultClosed = () =>
  new PluginContractError(503, "vault_closed", "The vault was closed.");
const APPROVAL_ATTEMPTS = 5;
export interface AcceptRequest {
  /** The policy as the Admin saw it. */
  readonly policy: { revision: number; signature: string };
  /** The addresses in the manifest that the Admin allows. */
  readonly allow: PermissionDeclaration;
  /** The approvals as the Admin saw them. */
  readonly shown: Approvals;
}
export interface AcceptOutcome {
  /** The vault runs exactly this version, turned on. */
  readonly accepted: boolean;
  /** The vault's policy was written. Without it, a failure changed nothing. */
  readonly changed: boolean;
  /** What the plugin may connect to now. */
  readonly allowed: PermissionDeclaration;
  /** What it could connect to before, and can't any more. */
  readonly dropped: PermissionDeclaration;
  /** The approvals now, for the next request. */
  readonly shown: Approvals;
  /** Why the approvals are not what the Admin asked for. */
  readonly failure?: Failure;
}
export type AcceptWithConnections = (
  id: string,
  fingerprint: string,
  request: AcceptRequest,
  /** The Admin's rights, checked at each write. */
  guard: () => void,
) => Promise<AcceptOutcome>;
const CONNECTIONS_CHANGED: Failure = {
  code: "plugin_connections_changed",
  detail: "The plugin's connections were changed meanwhile.",
};
const NOT_APPROVED: Failure = {
  code: "permission_update_failed",
  detail: "The plugin's connections could not be saved.",
};
type SelfUpdating = VaultPlugin & StoredEntry;
/** A plugin a vault updates without anyone looking: the setting is on, and the
 * plugin is on and runs intact code of a source. */
function isSelfUpdating(
  entry: VaultPlugin | undefined,
  { metadata }: PolicySelection,
): entry is SelfUpdating {
  return metadata.effectiveAutoUpdate && !!entry?.enabled &&
    isStoredEntry(entry);
}
/** What a vault runs, and the stored version it takes by itself. */
interface AutomaticUpdate {
  readonly present: SelfUpdating;
  readonly next: StoredEntry;
}
/** Somebody decided otherwise since the review. */
const isConflict = (error: unknown) =>
  error instanceof PluginContractError &&
  ["plugin_policy_conflict", CONNECTIONS_CHANGED.code].includes(error.code);
export class PluginManager {
  readonly hosts = new Map<string, PluginHost>();
  readonly policy: PluginPolicyStore;
  readonly network: PluginNetworkRequests;
  readonly settingsEnvironment: PluginSettingsEnvironment;
  /** What this vault may run. Nothing here reads the shared code or the
   * stored versions around it, except to accept a version. */
  readonly installed: VaultPlugins;
  /** Names this vault in the log. */
  readonly vaultName: string;
  private readonly vaultPath: string;
  private readonly statePath: string;
  private readonly workerCount: number;
  private readonly rpc?: RpcHandler;
  private renderRpc: ReturnType<typeof renderPluginRpc>;
  private readonly renderStarts = new Set<Promise<RenderStartOutcome>>();
  private closing?: Promise<void>;
  private closed = false;
  private readonly options: PluginManagerOptions;
  private startPromise: Promise<void> | null = null;
  /** One version change at a time, from storing to approving. */
  private readonly versionTurns = new AsyncLock();
  private serviceRuntime: PluginRuntime | null = null;
  private driverOwners: DriverOwners | null = null;
  private syncBoundary: Promise<void> = Promise.resolve();
  private renderRequested = false;
  private readonly renderOwners = new Map<string, RenderOwner>();
  private readonly ownerEpochs = new Map<string, number>();
  private readonly seenEnabled = new Map<string, boolean>();
  private readonly renderRetries: StartRetries;
  /** Changes when a render plugin comes back after a failure, so that open
   * notes rendered without it can be rendered again. */
  private readonly renderReturns = new Map<string, string>();
  private networkCommit: PersistenceAdapters["commit"];
  private inventoryChanged: (domain: PluginInvalidationDomain) => void =
    () => {};
  private readonly retirements = new Set<Promise<void>>();
  private releaseCatalog?: () => void;
  private sourceReconciliation?: Promise<void>;
  /** A look for updates waits for its turn. */
  private updatesQueued = false;
  /** Failed updates that are in the log, by version and reason. */
  private readonly updateFailures = new Set<string>();

  constructor(
    vaultPath: string,
    rpc: RpcHandler | undefined,
    workerCount: number | undefined,
    statePath: string | undefined,
    options: PluginManagerOptions,
  ) {
    const settings = options.settings ??
      pluginSettings(config(), loadVaultConfig("globnotes", null, {}));
    this.vaultPath = vaultPath;
    this.vaultName = options.vaultName ?? path.basename(vaultPath);
    this.statePath = statePath ?? path.join(vaultPath, ".globnotes");
    this.rpc = rpc;
    this.renderRpc = renderPluginRpc({
      vaultPath: this.vaultPath,
      statePath: this.statePath,
      reservedRoots: options.reservedRoots,
      foreignVaultRoots: options.foreignVaultRoots,
      mediatedRender: true,
    });
    this.workerCount = workerCount ?? settings.renderWorkers;
    this.options = options;
    this.renderRetries = new StartRetries(
      "render",
      this.vaultName,
      options.scheduler ? new ObservedClock(options.scheduler) : processClock,
    );
    this.settingsEnvironment = options.settingsEnvironment ??
      new PluginSettingsEnvironment(
        settings.addressed.raw,
        settings.addressed.source,
      );
    this.networkCommit = (effect) =>
      options.persistence?.commit(effect) ??
        Promise.reject(
          new Error(
            "permission persistence requires the owning host commit adapter",
          ),
        );
    this.policy = new PluginPolicyStore(
      this.statePath,
      {
        commit: (effect) => this.networkCommit(effect),
        plugins: {
          current: (id) => this.installed.current(id),
          all: () => this.installed.refresh(),
          stored: (id) => options.versions.has(id),
        },
        // Retire every server role of what the policy no longer runs.
        committed: (id) => {
          this.updatesChanged();
          if (id !== undefined) this.installed.current(id);
          this.retireUndesiredOwners();
        },
      },
      {
        autoEnable: settings.autoEnable,
        pin: settings.autoEnablePin,
        autoUpdate: settings.autoUpdate,
        autoUpdatePin: settings.autoUpdatePin,
      },
    );
    this.installed = new VaultPlugins(
      options.shared,
      options.versions,
      () => this.policy.selection(),
    );
    this.network = new PluginNetworkRequests(this.statePath, {
      settingsEnvironment: this.settingsEnvironment,
      codeBoundConsent: true,
      commit: (effect) => this.networkCommit(effect),
      plugins: () => this.networkPlugins(),
      plugin: (id) => {
        const entry = this.installed.current(id);
        return entry ? this.networkPlugin(entry) : undefined;
      },
      installedSource: (id) => this.installed.lease(id),
      approvalMove: (id) => this.approvalMove(id),
      changed: () => this.inventoryChanged("settings"),
      written: () => this.updatesChanged(),
      revokeReduced: (id, effective) => this.revokeReduced(id, effective),
      reload: (id, policy) => this.reloadPermissions(id, policy),
      sourceDurable: () => !!this.options.persistence || !!this.serviceRuntime,
      activeSources: (id) => {
        const render = this.renderOwners.get(id),
          service = this.serviceRuntime?.ownerSource(id);
        return [
          ...render?.source && ["starting", "ready"].includes(render.state)
            ? [render.source]
            : [],
          ...service ? [service] : [],
          ...this.driverOwners?.ownerSources(id) ?? [],
        ];
      },
      captureSettingsRecovery: (id, policy) =>
        this.captureSettingsRecovery(id, policy),
    });
  }

  private networkPlugins(): NetworkPlugin[] {
    return this.installed.view().plugins.map((entry) =>
      this.networkPlugin(entry)
    );
  }
  private networkPlugin(entry: InstalledPlugin): NetworkPlugin {
    return {
      id: entry.id,
      dir: entry.dir,
      manifest: entry.manifest,
      browserComponents: [
        ...entry.manifest?.hasClient ? ["editor" as const] : [],
        ...entry.manifest?.runtime.client ? ["runtime" as const] : [],
      ],
    };
  }
  /** Startup preflight seam; no workers, approvals or saved settings are created. */
  validateConfiguration(): void {
    this.validatePins(this.installed.refresh());
  }
  /** A pin for code this vault does not run is reported and ignored. One that
   * does not fit the code it runs keeps the vault closed. */
  private validatePins(entries: readonly InstalledPlugin[]): void {
    for (const [id, names] of this.settingsEnvironment.pinned()) {
      const entry = entries.find((entry) => entry.id === id);
      const reason = !entry
        ? `has no plugin '${id}'`
        : entry.origin.kind === "source" && !entry.manifest
        ? `cannot run the accepted version of plugin '${id}'`
        : undefined;
      if (reason) {
        logger.warning(
          `Vault '${this.vaultName}' ${reason} and ignores its pinned settings: ${
            names.join(", ")
          }`,
        );
      } else {
        this.settingsEnvironment.pages(id, entry!.manifest?.settings ?? []);
      }
    }
  }
  followCatalog(): void {
    if (this.closed || this.releaseCatalog) return;
    const releases = [
      this.installed.subscribe((ids) => this.sourceChanged(ids)),
      this.installed.follow(() => {
        this.updatesChanged();
        this.inventoryChanged("settings");
      }),
    ];
    this.releaseCatalog = () => releases.forEach((release) => release());
    this.updatesChanged();
  }
  private sourceChanged(ids: readonly string[]): void {
    if (!this.admitted()) return;
    this.updatesChanged();
    for (const id of ids) {
      this.advance(id);
      this.retireRender(id);
      this.driverOwners?.retireOwner(id);
      if (this.serviceRuntime) {
        this.track(this.serviceRuntime.retireOwner(id, undefined, true));
      }
    }
    this.reconcileSources();
    this.inventoryChanged("catalog");
  }
  /** Starts what the list now holds, after any earlier change. */
  private reconcileSources(): Promise<void> {
    const job = (this.sourceReconciliation ?? Promise.resolve()).then(
      async () => {
        if (!this.admitted()) return;
        await this.reconcileOwners();
      },
    ).catch((error) =>
      logger.error(`Installed source reconciliation failed: ${error}`)
    );
    this.sourceReconciliation = job;
    return job;
  }
  /** A stored version this vault can run as its settings are now. */
  private acceptable(id: string, fingerprint: string): AcceptedVersion {
    const { shared, versions } = this.options;
    const refuse = (code: string, detail: string): never => {
      throw new PluginContractError(409, code, detail);
    };
    versions.assertSettled();
    const entry = versions.get(id, fingerprint) ??
      refuse(
        "plugin_version_missing",
        "This version of the plugin is not stored on this server.",
      );
    // What the vault accepted keeps running, also turned off and on again.
    const accepted = acceptedVersion(this.policy.selection(), id);
    if (
      accepted?.fingerprint !== fingerprint && entry.origin.kind === "source"
    ) sourceAddress(this.options.sources(), entry.origin.stored!.sourceId);
    const manifest = entry.manifest ??
      refuse(
        "plugin_version_damaged",
        "The stored code of this version is damaged.",
      );
    const kind = shared.installed.current(id)?.origin.kind;
    // An app upgrade can add a built-in plugin with an ID that is installed.
    // Only a vault that accepted a version before keeps it and its updates.
    if (kind === "built-in" && !accepted) {
      refuse("plugin_built_in", `Plugin '${id}' is built in.`);
    }
    if (kind === "folder") {
      refuse(
        "plugin_folder_exists",
        `The operator placed a folder for plugin '${id}' on this server.`,
      );
    }
    this.settingsEnvironment.pages(id, manifest.settings);
    return { fingerprint, guards: guardsOf(manifest.hooks) };
  }
  /** Refuses a stored version that this vault could not accept now. */
  assertAcceptable(id: string, fingerprint: string): void {
    this.acceptable(id, fingerprint);
  }
  /** This vault runs exactly this stored version from now on. Its old owners of
   * the ID are gone before anything else can run. `approvalFrom` is for an
   * automatic update only: new code starts without approvals otherwise. */
  async accept(
    id: string,
    fingerprint: string,
    expected: { revision: number; signature: string },
    settingsGuard: () => void,
    approvalFrom?: ApprovalOrigin,
  ) {
    const version = {
      ...this.acceptable(id, fingerprint),
      ...approvalFrom ? { approvalFrom } : {},
    };
    const result = await this.policy.accept(id, version, expected, () => {
      this.acceptable(id, fingerprint);
      settingsGuard();
    });
    await this.reconcileSources();
    return result;
  }
  /** Whether the vault came to the code it runs now by an automatic update. An
   * operator's folder with the same ID is not that code. */
  private approvalMove(id: string): ApprovalMove | undefined {
    const entry = this.installed.current(id);
    const accepted = acceptedVersion(this.policy.selection(), id);
    return entry?.origin.kind === "source" && accepted?.approvalFrom &&
        entry.fingerprint === accepted.fingerprint
      ? { from: accepted.approvalFrom, to: accepted.fingerprint }
      : undefined;
  }
  /** Something changed that decides which versions this vault takes by itself:
   * the stored versions, its list, its policy or its approvals. Nothing waits
   * for the look but closing. Changes before its turn need only one. The daily
   * check hears of each at once: a turn can take long. */
  private updatesChanged(): void {
    if (!this.admitted()) return;
    this.options.checks?.changed();
    if (this.updatesQueued) return;
    this.updatesQueued = true;
    this.versionTurns.run(async () => {
      this.updatesQueued = false;
      await this.followUpdates();
    }).catch((error) =>
      this.updateFailed("", "Plugins were not updated automatically", error)
    );
  }
  /** Takes the newest stored version of each source plugin, if the vault's
   * setting allows it. Needs the turn for version changes. */
  private async followUpdates(): Promise<void> {
    if (
      !this.admitted() ||
      !this.policy.selection().metadata.effectiveAutoUpdate
    ) return;
    for (const { id } of this.installed.view().plugins) {
      if (!this.admitted()) return;
      const update = this.automaticUpdate(id);
      if (!update) continue;
      try {
        await this.takeUpdate(id, update);
      } catch (error) {
        const { version } = update.next.origin.stored;
        this.updateFailed(
          update.next.fingerprint,
          `Plugin '${id}' was not updated automatically to ${version}`,
          error,
        );
      }
    }
  }
  private selfUpdating(id: string): SelfUpdating | undefined {
    const present = this.installed.plugin(id);
    return isSelfUpdating(present, this.policy.selection())
      ? present
      : undefined;
  }
  /** Whether the server should look for newer versions of it. */
  updatesByItself(id: string): boolean {
    return this.admitted() && !!this.selfUpdating(id);
  }
  /** The limits of an update nobody looks at: the newest version this vault may
   * accept is from the same source, newer, and can do nothing more. */
  private automaticUpdate(id: string): AutomaticUpdate | undefined {
    const present = this.selfUpdating(id), next = this.offered(id);
    if (!present || !next) return undefined;
    const [before, after] = [present, next].map(({ origin }) => origin.stored);
    return before.sourceId === after.sourceId &&
        compareVersions(after.version, before.version) > 0 &&
        !moreAccess(present.manifest, next.manifest).length
      ? { present, next }
      : undefined;
  }
  /** Everything that allowed the update is read again right before the policy
   * is written, with the approval file as it is checked here. */
  private async takeUpdate(
    id: string,
    { present, next }: AutomaticUpdate,
  ): Promise<void> {
    // Brings the approval file up to the present code. They move only from there.
    const { revision } = await this.network.view(id);
    await this.accept(
      id,
      next.fingerprint,
      this.policy.selection().metadata,
      () => {
        const now = this.automaticUpdate(id);
        if (
          now?.present.fingerprint !== present.fingerprint ||
          now.next.fingerprint !== next.fingerprint ||
          this.network.store.approvals(id).revision !== revision
        ) {
          throw new PluginContractError(
            409,
            "plugin_update_changed",
            "The plugin, its connections or its stored versions changed meanwhile.",
          );
        }
      },
      { fingerprint: present.fingerprint, revision },
    );
  }
  /** Names each failure once. The vault keeps its version. */
  private updateFailed(version: string, what: string, error: unknown): void {
    // A closing vault ends its own work.
    if (!this.admitted()) return;
    const key = `${version} ${error}`;
    if (this.updateFailures.has(key)) return;
    this.updateFailures.add(key);
    logger.warning(`${what} in vault '${this.vaultName}': ${error}`);
  }
  /** Runs one version change of this vault, after any earlier one. Only here can
   * a version be accepted together with its connections, so nothing gets between
   * an Admin's storing, accepting and approving. Not for a download: it would
   * hold up the others. Never inside the commit gate. */
  changeVersion<T>(
    change: (accept: AcceptWithConnections) => Promise<T>,
  ): Promise<T> {
    return this.versionTurns.run(() => {
      if (!this.admitted()) throw vaultClosed();
      return change((...args) => this.acceptWithConnections(...args));
    });
  }
  /** What the vault approved for a plugin and what works now, also for one it
   * does not run or cannot read. */
  async connections(
    id: string,
  ): Promise<{ now: Approvals; allowed: PermissionDeclaration }> {
    if (this.installed.plugin(id)?.manifest) return await this.approvals(id);
    return { now: this.storedApprovals(id), allowed: noConnections() };
  }
  private storedApprovals(id: string): Approvals {
    const { allowNetwork, approvedNetwork, approvedImports } = this.network
      .store.approvals(id);
    return { allowNetwork, network: approvedNetwork, imports: approvedImports };
  }
  private async approvals(id: string) {
    const view = await this.network.view(id);
    const now: Approvals = {
      allowNetwork: view.allowNetwork,
      network: view.approvedNetwork,
      imports: view.approvedImports,
    };
    const allowed: PermissionDeclaration = {
      network: view.effectiveNetwork,
      imports: view.effectiveImports,
    };
    return { view, now, allowed };
  }
  private accepted(id: string, fingerprint: string): boolean {
    const accepted = acceptedVersion(this.policy.selection(), id);
    return accepted?.fingerprint === fingerprint && this.enabled(id);
  }
  private async acceptWithConnections(
    id: string,
    fingerprint: string,
    { policy, allow, shown }: AcceptRequest,
    guard: () => void,
  ): Promise<AcceptOutcome> {
    this.acceptable(id, fingerprint);
    const { manifest } = this.options.versions.get(id, fingerprint)!;
    if (!isNone(uncovered(allow, staticRequests(manifest)))) {
      throw new PluginContractError(
        422,
        "permission_not_requested",
        "This version of the plugin does not ask for an address in the request.",
      );
    }
    const present = this.installed.plugin(id);
    const before = (await this.connections(id)).allowed;
    const selection = this.policy.selection();
    const newCode = acceptedVersion(selection, id)?.fingerprint !== fingerprint;
    const changed = newCode || !present?.enabled;
    try {
      if (changed) {
        // Accepting new code ends the approvals. So a decision about them since
        // the review shows only here, right before the policy is written.
        await this.accept(id, fingerprint, policy, () => {
          if (!sameApprovals(this.storedApprovals(id), shown)) {
            const { code, detail } = CONNECTIONS_CHANGED;
            throw new PluginContractError(409, code, detail);
          }
          guard();
        });
      } else this.policy.assertUnchanged(policy);
    } catch (error) {
      if (!isConflict(error)) throw error;
      const { now, allowed } = await this.connections(id);
      return {
        accepted: this.accepted(id, fingerprint),
        changed: false,
        allowed,
        dropped: uncovered(before, allowed),
        shown: now,
        failure: failureOf(error, NOT_APPROVED),
      };
    }
    let failure: AcceptOutcome["failure"];
    let after: Pick<
      Awaited<ReturnType<PluginManager["approvals"]>>,
      "now" | "allowed"
    > = {
      now: { allowNetwork: false, ...noConnections() },
      allowed: noConnections(),
    };
    try {
      failure = await this.approve(
        id,
        fingerprint,
        { allow, shown, newCode, manifest: manifest! },
        guard,
      );
    } catch (error) {
      // Nothing was written, so this is an ordinary refusal.
      if (!changed) throw error;
      failure = failureOf(error, NOT_APPROVED);
      logger.warning(
        `Plugin '${id}' was turned on in vault '${this.vaultName}', but its connections were not approved: ${error}`,
      );
    }
    try {
      after = await this.approvals(id);
    } catch (error) {
      // Approvals that cannot be read allow nothing.
      if (!changed) throw error;
      failure ??= failureOf(error, NOT_APPROVED);
    }
    return {
      accepted: this.accepted(id, fingerprint),
      changed,
      allowed: after.allowed,
      dropped: uncovered(before, after.allowed),
      shown: after.now,
      ...failure ? { failure } : {},
    };
  }
  /** Sets the vault's approvals for exactly this code. Returns why it did not.
   * A plugin that says what it needs while it starts changes the file, but no
   * approval: look again. Any other difference is another Admin's decision. */
  private async approve(
    id: string,
    fingerprint: string,
    { allow, shown, newCode, manifest }: {
      allow: PermissionDeclaration;
      shown: Approvals;
      newCode: boolean;
      manifest: PluginManifest;
    },
    guard: () => void,
  ): Promise<AcceptOutcome["failure"]> {
    const expected = newCode ? { ...shown, ...noConnections() } : shown;
    for (let attempt = 1;; attempt++) {
      const { view, now } = await this.approvals(id);
      if (view.source.codeFingerprint !== fingerprint) {
        return {
          code: "plugin_version_changed",
          detail: "This vault runs another version of the plugin now.",
        };
      }
      if (!sameApprovals(now, expected)) {
        return CONNECTIONS_CHANGED;
      }
      const next = approvalsWith(now, allow, manifest);
      if (sameApprovals(now, next)) return undefined;
      try {
        await this.network.controls(
          id,
          {
            revision: view.revision,
            signature: view.signature,
            requestSourceKey: view.requestSourceKey,
            requestSourceRevision: view.requestSourceRevision,
            allowNetwork: next.allowNetwork,
            approvedNetwork: next.network,
            approvedImports: next.imports,
          },
          undefined,
          guard,
        );
        return undefined;
      } catch (error) {
        if (
          attempt === APPROVAL_ATTEMPTS ||
          !(error instanceof PluginContractError) ||
          error.code !== "permission_revision_conflict"
        ) throw error;
      }
    }
  }
  /** The stored version an Admin can turn on or update to. A source that is no
   * longer usable brings nothing new to a vault. */
  private offered(id: string): StoredEntry | undefined {
    const newest = this.options.versions.newest(id);
    return newest &&
        !sourceProblem(this.options.sources(), newest.origin.stored.sourceId)
      ? newest
      : undefined;
  }
  /** Where a vault's plugin came from, for a source plugin and for a folder
   * that hides one. */
  private sourceOf(
    { id, origin, manifest }: InstalledPlugin,
    selection: PolicySelection,
  ) {
    const accepted = acceptedVersion(selection, id);
    if (!accepted || origin.kind === "built-in") return undefined;
    const entry = this.options.versions.get(id, accepted.fingerprint);
    const stored = entry?.origin.kind === "source"
      ? entry.origin.stored
      : undefined;
    const code = origin.kind === "folder"
      ? "hidden" as const
      : !stored
      ? "missing" as const
      : manifest
      ? "ready" as const
      : "damaged" as const;
    const newest = code === "hidden" ? undefined : this.offered(id);
    const review = newest &&
        (!stored ||
          compareVersions(newest.origin.stored.version, stored.version) > 0)
      ? {
        version: newest.origin.stored.version,
        fingerprint: newest.fingerprint,
      }
      : null;
    return {
      id: stored?.sourceId ?? null,
      version: stored?.version ?? null,
      commit: stored?.commit ?? null,
      allowed: !!stored &&
        this.options.sources().allowedsources.includes(stored.sourceId),
      code,
      review,
    };
  }
  /** What the page needs to know of sources and stored versions. */
  private sourceCatalog(
    plugins: readonly VaultPlugin[],
    selection: PolicySelection,
  ) {
    const { checks, versions } = this.options;
    const addresses = this.options.sources();
    const listed = new Set(plugins.map(({ id }) => id));
    const checked = new Set(
      plugins.flatMap((entry) =>
        isSelfUpdating(entry, selection) ? [entry.origin.stored.sourceId] : []
      ),
    );
    return {
      notAccepted: versions.plugins().flatMap(({ id }) => {
        const entry = listed.has(id) ? undefined : this.offered(id);
        return entry
          ? [{
            id,
            name: entry.manifest.name,
            source: entry.origin.stored.sourceId,
            version: entry.origin.stored.version,
            fingerprint: entry.fingerprint,
          }]
          : [];
      }).sort((left, right) => left.id < right.id ? -1 : 1),
      sources: addresses.allowedsources.map((id) => {
        const usable = !sourceProblem(addresses, id);
        return {
          id,
          usable,
          ...checks && usable && checked.has(id)
            ? { lastCheck: checks.lastCheck(id) }
            : {},
        };
      }),
      storage: versions.settled() ? "ready" as const : "needs-restart" as const,
    };
  }
  private enabled(id: string): boolean {
    return !!this.installed.plugin(id)?.enabled;
  }
  private epoch(id: string): number {
    return this.ownerEpochs.get(id) ?? 0;
  }
  private advance(id: string): void {
    this.ownerEpochs.set(id, this.epoch(id) + 1);
    this.startPromise = null;
  }
  private current(owner: RenderOwner): boolean {
    const owns = () =>
      this.renderOwners.get(owner.id) === owner &&
      owner.epoch === this.epoch(owner.id) &&
      ["starting", "ready"].includes(owner.state);
    // Resolving enablement can observe a changed source and retire this owner.
    return owns() && this.enabled(owner.id) && owns();
  }
  private track(retirement: Promise<void>): Promise<void> {
    this.retirements.add(retirement);
    retirement.then(
      () => this.retirements.delete(retirement),
      () => this.retirements.delete(retirement),
    );
    return retirement;
  }
  private retireRender(id: string): void {
    this.renderRetries.forget(id);
    const owner = this.renderOwners.get(id);
    if (!owner || owner.state === "retired") return;
    owner.state = "retired";
    owner.cancel.resolve();
    this.hosts.delete(id);
    const host = owner.host;
    owner.host = null;
    host?.stop();
    this.startPromise = null;
  }
  private retireUndesiredOwners(): void {
    const ids = new Set([
      ...this.renderOwners.keys(),
      ...this.serviceRuntime?.ownerIds() ?? [],
      ...this.driverOwners?.ownerIds() ?? [],
      ...this.seenEnabled.keys(),
    ]);
    for (const id of ids) {
      if (!this.enabled(id) && this.seenEnabled.get(id) !== false) {
        this.seenEnabled.set(id, false);
        this.advance(id);
        this.retireRender(id);
        this.driverOwners?.retireOwner(id);
        if (this.serviceRuntime) {
          this.track(this.serviceRuntime.retireOwner(id, false));
        }
      }
    }
  }

  /** Authoritative inventory includes disabled/failed plugins and only public metadata. */
  async catalog() {
    const { selection, plugins } = this.installed.view();
    const sources = new Map(
      plugins.map((entry) => [entry.id, this.sourceOf(entry, selection)]),
    );
    const sourceCatalog = this.sourceCatalog(plugins, selection);
    return {
      contractVersion: PLUGIN_CONTRACT_VERSION,
      changesApiVersion: CHANGES_API_VERSION,
      policy: selection.metadata,
      ...sourceCatalog,
      plugins: await Promise.all(
        plugins.map(
          async (
            {
              id,
              origin,
              manifest,
              fingerprint,
              enabled,
              diagnostic,
              hooks: declaredHooks,
            },
          ) => {
            const guards = guardsOf(manifest?.hooks ?? declaredHooks);
            let permissions: PermissionView | null = null;
            let permissionDiagnostic: PluginDiagnostic | undefined;
            try {
              permissions = await this.network.view(id);
            } catch (error) {
              permissionDiagnostic = {
                code: error instanceof PluginContractError
                  ? error.code
                  : "permission_source_unavailable",
                detail: error instanceof Error
                  ? error.message
                  : "server permissions unavailable",
              };
            }
            const runtime = this.serviceRuntime?.status(id);
            const render = this.renderOwners.get(id);
            const failure = enabled
              ? runtime?.failure ?? render?.failure
              : undefined;
            const status: PluginStatus = !enabled
              ? "disabled"
              : diagnostic
              ? "failed"
              : render?.state === "failed"
              ? "failed"
              : render?.state === "starting" ||
                  (render?.state === "ready" && !render.host?.available)
              ? "starting"
              : this.hosts.has(id)
              ? "ready"
              : "discovered";
            const source = sources.get(id);
            return {
              id,
              origin: origin.kind,
              ...source ? { source } : {},
              name: manifest?.name ?? id,
              version: manifest?.version ?? "unknown",
              enabled,
              status: enabled && !diagnostic && runtime &&
                  (manifest?.runtime.server || manifest?.hasEndpoints ||
                    !manifest?.entry)
                ? runtime.status
                : status,
              ...failure ? { failure } : {},
              client: manifest?.hasClient ?? false,
              ...this.browserSource(manifest ? fingerprint : undefined),
              runsInBrowser: !!manifest?.hasClient ||
                !!manifest?.runtime.client,
              browserComponents: [
                ...manifest?.hasClient ? ["editor" as const] : [],
                ...manifest?.runtime.client ? ["runtime" as const] : [],
              ],
              runtime: {
                server: !!manifest?.runtime.server,
                client: !!manifest?.runtime.client,
              },
              rendering: !!manifest?.entry,
              ...this.renderReturn(id),
              changes: manifest?.changes ?? null,
              changesStatus: runtime?.changes ?? null,
              endpoints: manifest?.hasEndpoints ?? false,
              driver: manifest?.driver
                ? {
                  apiVersion: manifest.driver.apiVersion,
                  settings: manifest.driver.settings,
                  secrets: manifest.driver.secrets,
                  capabilities: manifest.driver.capabilities,
                }
                : null,
              capabilities: manifest?.capabilities ?? null,
              permissions,
              pages: manifest?.settings ?? [],
              hooks: manifest?.hooks ?? declaredHooks ?? [],
              blocking: {
                active: enabled && guards.length > 0,
                actions: guards.map((name) => name.slice(4)),
              },
              diagnostics: [
                ...diagnostic ? [diagnostic] : [],
                ...manifest?.capabilities.write.length &&
                    !manifest.runtime.server
                  ? [{
                    code: "plugin_write_grants_unused",
                    detail:
                      "Render code cannot write files (plugin contract 2): request writes from a server runtime with ctx.actions or ctx.files.requestWrite.",
                  }]
                  : [],
                ...this.renderOwners.get(id)?.diagnostic
                  ? [this.renderOwners.get(id)!.diagnostic!]
                  : [],
                ...runtime?.diagnostics ?? [],
                ...permissionDiagnostic ? [permissionDiagnostic] : [],
              ],
              degraded: runtime?.degraded ?? false,
              jobs: runtime?.jobs ?? [],
              work: runtime?.work ?? null,
              deliveryFailures: runtime?.deliveryFailures ?? 0,
              commands:
                this.serviceRuntime?.commands().filter((command) =>
                  command.pluginId === id
                ) ?? [],
            };
          },
        ),
      ),
    };
  }

  /** Reader contribution catalog, built from enabled descriptors rather than by
   * subtracting fields from the administrative inventory above. */
  readerCatalog() {
    const { selection: { metadata }, plugins } = this.installed.view();
    return {
      contractVersion: PLUGIN_CONTRACT_VERSION,
      changesApiVersion: CHANGES_API_VERSION,
      policy: { revision: metadata.revision },
      plugins: this.enabledSources(plugins).map((
        { manifest, fingerprint },
      ) => ({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        enabled: true,
        client: manifest.hasClient,
        runtime: { client: !!manifest.runtime.client },
        rendering: !!manifest.entry,
        ...this.renderReturn(manifest.id),
        ...this.browserSource(fingerprint),
        commands:
          this.serviceRuntime?.commands().filter((command) =>
            command.pluginId === manifest.id
          ).map((command) => ({
            id: command.id,
            label: command.label,
            target: command.target,
            context: command.context,
            description: command.description,
            pluginId: command.pluginId,
            fullId: command.fullId,
          })) ?? [],
      })),
    };
  }

  private browserSource(fingerprint: string | undefined): {
    sourceGeneration?: string;
  } {
    return fingerprint ? { sourceGeneration: fingerprint } : {};
  }

  private renderReturn(id: string): { renderReturn?: string } {
    const token = this.renderReturns.get(id);
    return token ? { renderReturn: token } : {};
  }

  /** Existing enabled-only API shape is retained for legacy editor loaders. */
  listPlugins(): {
    id: string;
    name: string;
    version: string;
    client: boolean;
  }[] {
    return this.orderedManifests().map((m) => ({
      id: m.id,
      name: m.name,
      version: m.version,
      client: m.hasClient,
    }));
  }
  getClientModule(id: string): string | null {
    return this.getModule(id, "editor");
  }
  getModule(
    id: string,
    role: "editor" | "application",
    fingerprint?: string,
  ): string | null {
    const source = this.orderedSources().find((entry) => entry.id === id);
    if (
      !source ||
      fingerprint !== undefined &&
        this.browserSource(source.fingerprint).sourceGeneration !== fingerprint
    ) return null;
    const { manifest } = source;
    const name = role === "editor"
      ? manifest.hasClient ? manifest.clientEntry : undefined
      : manifest.runtime.client;
    if (!name) return null;
    try {
      return Deno.readTextFileSync(pluginCodePath(manifest.dir, name));
    } catch {
      return null;
    }
  }
  getStyleContents(): { id: string; css: string }[] {
    const out: { id: string; css: string }[] = [];
    for (const manifest of this.orderedManifests()) {
      try {
        const file = pluginCodePath(manifest.dir, STYLE_SHEET);
        if (Deno.statSync(file).isFile) {
          out.push({ id: manifest.id, css: Deno.readTextFileSync(file) });
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) {
          logger.error(`plugin '${manifest.id}' stylesheet unavailable`);
        }
      }
    }
    return out;
  }
  enabledManifests(): PluginManifest[] {
    return this.orderedManifests();
  }
  /** A settings page is not itself a reader contribution. Only an enabled
   * browser component receives its own settings through the runtime view. */
  browserOwner(id: string): { epoch: number; manifest: PluginManifest } | null {
    const { epoch, enabled, manifest } = this.driverOwner(id);
    return enabled && manifest &&
        (manifest.hasClient || manifest.runtime.client)
      ? { epoch, manifest }
      : null;
  }
  configureRuntime(
    adapters: Omit<RuntimeAdapters, "vaultPath" | "statePath">,
    limits: Partial<PluginLimits> = {},
  ): PluginRuntime {
    if (this.serviceRuntime) {
      throw new Error("plugin runtime is already configured");
    }
    this.networkCommit = (effect) => adapters.commit(effect);
    this.inventoryChanged = (domain) => adapters.changed?.(domain);
    this.serviceRuntime = new PluginRuntime(
      () =>
        this.installed.view().plugins.map((entry) => ({
          ...entry,
          hooks: entry.manifest?.hooks ?? entry.hooks ?? [],
        })),
      {
        ...adapters,
        network: this.network,
        settingsEnvironment: this.settingsEnvironment,
        ownerEpoch: (id) => this.epoch(id),
        ownerEnabled: (id) => this.enabled(id),
        restarted: (id, fingerprint) => this.restarted(id, fingerprint),
        vaultName: this.vaultName,
        scheduler: this.options.scheduler,
        vaultPath: this.vaultPath,
        statePath: this.statePath,
      },
      limits,
    );
    return this.serviceRuntime;
  }
  get runtime(): PluginRuntime | null {
    return this.serviceRuntime;
  }
  bindRenderReads(reads: PluginReads): void {
    if (this.renderRequested || this.closed) {
      throw new Error("Render reads must be bound before admission");
    }
    this.renderRpc = renderPluginRpc({
      vaultPath: this.vaultPath,
      statePath: this.statePath,
      reads,
      reservedRoots: this.options.reservedRoots,
      foreignVaultRoots: this.options.foreignVaultRoots,
      mediatedRender: true,
    });
  }
  configureDrivers(owners: DriverOwners): void {
    if (this.driverOwners) {
      throw new Error("driver owners are already configured");
    }
    this.driverOwners = owners;
  }
  /** Synchronous admission identity, rechecked around asynchronous policy reads. */
  driverOwner(
    id: string,
  ): { epoch: number; enabled: boolean; manifest?: PluginManifest } {
    // Reading can observe a changed source and advance the epoch.
    const plugin = this.installed.plugin(id);
    return {
      epoch: this.epoch(id),
      enabled: !!plugin?.enabled,
      manifest: plugin?.manifest,
    };
  }
  private orderedManifests(): PluginManifest[] {
    return this.orderedSources().map(({ manifest }) => manifest);
  }
  private orderedSources() {
    return this.enabledSources(this.installed.view().plugins);
  }
  private enabledSources(
    plugins: readonly VaultPlugin[],
  ) {
    return plugins.filter(
      (entry): entry is typeof entry & { manifest: PluginManifest } =>
        entry.enabled && entry.manifest !== undefined,
    );
  }
  ensureStarted(): Promise<void> {
    if (!this.admitted()) {
      return Promise.reject(new Error("Plugin manager is not active"));
    }
    this.renderRequested = true;
    if (this.startPromise) return this.startPromise;
    const pending = this.start();
    this.startPromise = pending;
    pending.finally(() => {
      if (this.startPromise === pending) this.startPromise = null;
    }).catch(() => undefined);
    return pending;
  }
  start(): Promise<void> {
    if (!this.admitted()) {
      return Promise.reject(new Error("Plugin manager is not active"));
    }
    this.renderRequested = true;
    this.retireUndesiredOwners();
    return Promise.all(
      this.orderedManifests().filter((manifest) => manifest.entry).map(
        (manifest) => this.startRender(manifest.id),
      ),
    ).then(() => undefined);
  }
  private startRender(
    id: string,
    desired?: NetworkPolicy,
    ceiling?: PermissionDeclaration,
    retried?: RenderOwner,
  ): Promise<RenderStartOutcome> {
    if (!this.admitted()) return Promise.resolve({ state: "retired" });
    const existing = this.renderOwners.get(id);
    if (
      existing && existing.epoch === this.epoch(id) &&
      existing.state !== "retired"
    ) {
      return existing.starting && !existing.retrying
        ? existing.starting
        : Promise.resolve(this.renderOutcome(existing));
    }
    const owner: RenderOwner = {
      id,
      epoch: this.epoch(id),
      state: "starting",
      host: null,
      cancel: Promise.withResolvers<void>(),
      ...(desired && ceiling ? { recoveryAdmission: desired } : {}),
      retrying: !!retried,
      diagnostic: retried?.diagnostic,
      failure: retried?.failure,
    };
    let lost: StartFailure | undefined;
    this.renderOwners.set(id, owner);
    this.seenEnabled.set(id, true);
    const starting = (async (): Promise<RenderStartOutcome> => {
      let policy = desired ?? await this.network.policy(id);
      if (!this.current(owner)) return { state: "retired" };
      const latest = await this.network.policy(id);
      if (!this.current(owner)) return { state: "retired" };
      if (
        policy.source.codeFingerprint !== latest.source.codeFingerprint ||
        (ceiling && !equalSource(policy.source, latest.source))
      ) {
        throw new Error(
          "render desired source/permissions changed before construction",
        );
      }
      policy = latest;
      if (ceiling) {
        const rights = {
          network: intersectScopes(latest.effective.network, ceiling.network),
          imports: intersectScopes(latest.effective.imports, ceiling.imports),
        };
        policy = {
          ...latest,
          effective: rights,
          fingerprint: permissionFingerprint(rights.network, rights.imports),
        };
      }
      const manifest = this.orderedManifests().find((manifest) =>
        manifest.id === id
      );
      if (!manifest?.entry) {
        throw new Error("render contribution is unavailable");
      }
      owner.source = policy.source;
      owner.fingerprint = policy.fingerprint;
      const host: PluginHost = new PluginHost(
        manifest,
        this.vaultPath,
        (method, args, authority) => {
          if (
            !authority || !this.current(owner) || owner.host !== host
          ) return Promise.reject(new Error("render owner is retired"));
          const bound: RpcAuthority = {
            ...authority,
            current: () =>
              this.current(owner) && owner.host === host && authority.current(),
            generationCurrent: () =>
              this.current(owner) && owner.host === host &&
              authority.generationCurrent(),
          };
          if (method === "settings.read") {
            return new PluginDataStore(this.statePath, {
              commit: (effect) => this.networkCommit(effect),
              settingsSchema: (owner) => this.network.settingsSchema(owner),
              settingsContext: (owner) => this.network.settingsContext(owner),
              settingsEnvironment: this.settingsEnvironment,
            }).forPlugin(id).settings(manifest.settings);
          }
          return method.startsWith("permissions.")
            ? this.network.rpc(id, method, args, bound)
            : this.rpc
            ? this.rpc(method, args, bound)
            : this.renderRpc(manifest, method, args);
        },
        this.workerCount,
        {
          mediatedRender: true,
          liveness: this.options.scheduler,
          writable: this.options.renderWritable?.() ?? true,
          effective: policy.effective,
          source: policy.source,
          renderRecovery: (previous) =>
            this.admitRenderRecovery(owner, host, previous),
          registrationChanged: () => {
            if (this.renderOwners.get(id) === owner && owner.host === host) {
              this.inventoryChanged("settings");
            }
          },
          failed: (_detail, failure) => {
            if (!this.current(owner) || owner.host !== host) return;
            // An unfinished start has one failure path: the catch below.
            if (owner.state === "starting") lost = failure;
            else {
              this.renderFailed(
                owner,
                "plugin_render_recovery_failed",
                failure,
              );
            }
          },
        },
      );
      owner.host = host; // Starting actors may publish; pipeline selection still excludes them.
      try {
        await host.start();
        if (!this.current(owner)) {
          host.stop();
          return { state: "retired" };
        }
        const readyPolicy = await this.network.policy(id);
        if (!this.current(owner)) {
          host.stop();
          return { state: "retired" };
        }
        if (
          policy.source.codeFingerprint !==
            readyPolicy.source.codeFingerprint ||
          (ceiling && !equalSource(policy.source, readyPolicy.source)) ||
          ["network", "imports"].some((kind) =>
            host.delegated[kind as keyof PermissionDeclaration].some((scope) =>
              !scopesCover(
                readyPolicy.effective[kind as keyof PermissionDeclaration],
                scope,
              )
            )
          )
        ) {
          throw new Error(
            "render desired source/permissions changed before ready publication",
          );
        }
        if (!host.available) {
          // A qualified Worker was lost and its replacement is not ready yet.
          throw new StartFailure(
            "demanded render Worker unavailable before ready publication",
            "crashed",
          );
        }
        owner.state = "ready";
        owner.recoveryAdmission = undefined;
        owner.retrying = false;
        owner.diagnostic = owner.failure = undefined;
        this.hosts.set(id, host);
        logger.info(`plugin '${id}' loaded (${this.workerCount} workers)`);
        if (this.renderRetries.running(id)) {
          this.renderReturns.set(id, createUuid());
          this.restarted(id, policy.fingerprint);
          this.inventoryChanged("catalog");
        }
        return this.renderOutcome(owner);
      } catch (error) {
        host.stop();
        throw error;
      }
    })().catch((error): RenderStartOutcome => {
      if (!this.current(owner)) return { state: "retired" };
      this.renderFailed(
        owner,
        "plugin_render_activation_failed",
        lost ?? startFailure(error, "render activation failed"),
      );
      return this.renderOutcome(owner);
    });
    this.renderStarts.add(starting);
    const settled = () => this.renderStarts.delete(starting);
    starting.then(settled, settled);
    owner.starting = Promise.race([
      starting,
      owner.cancel.promise.then((): RenderStartOutcome => ({
        state: "retired",
      })),
    ]).finally(
      () => {
        if (this.renderOwners.get(id) === owner) owner.starting = undefined;
      },
    );
    return owner.starting;
  }
  /** A failed permission reload is over only when no half is still failed. */
  private restarted(id: string, fingerprint: string): void {
    const render = this.renderOwners.get(id);
    if (render?.failure || this.serviceRuntime?.status(id)?.failure) return;
    this.network.restarted(id, fingerprint);
  }
  /** Every failed start and lost pool ends here: stop it, say so, maybe retry. */
  private renderFailed(
    owner: RenderOwner,
    code: string,
    failure: StartFailure,
  ): void {
    owner.host?.stop();
    owner.host = null;
    owner.state = "failed";
    owner.diagnostic = { code, detail: failure.message };
    this.hosts.delete(owner.id);
    owner.failure = this.renderRetries.failed(
      owner.id,
      failure,
      () => this.retryRender(owner),
    );
    this.inventoryChanged("settings");
  }
  /** Only the failed owner of the current epoch may be replaced by a retry. */
  private async retryRender(owner: RenderOwner): Promise<void> {
    const { id } = owner;
    try {
      const failed = () =>
        this.admitted() && this.renderOwners.get(id) === owner &&
        owner.state === "failed" && owner.epoch === this.epoch(id);
      // Resolving enablement can observe a changed source and retire this owner.
      if (!failed() || !this.enabled(id) || !failed()) return;
    } catch (error) {
      logger.error(`plugin '${id}' retry was not admitted: ${error}`);
      return;
    }
    owner.state = "retired";
    await this.startRender(id, undefined, undefined, owner);
  }
  private renderLease(owner: RenderOwner): RenderOwnerLease {
    return {
      pluginId: owner.id,
      epoch: owner.epoch,
      host: owner.host!,
      generations: owner.host!.generations,
      source: owner.source,
    };
  }
  private renderOutcome(owner: RenderOwner): RenderStartOutcome {
    if (
      this.current(owner) && owner.state === "ready" && owner.host?.available
    ) return { state: "ready", lease: this.renderLease(owner) };
    if (
      this.renderOwners.get(owner.id) === owner &&
      (owner.state === "failed" ||
        owner.retrying && owner.state === "starting")
    ) {
      return {
        state: "failed",
        diagnostic: owner.diagnostic ??
          { code: "plugin_render_unavailable", detail: "render owner failed" },
      };
    }
    return { state: "retired" };
  }
  /** Sole asynchronous admission seam for one failed replica of this pool. */
  private async admitRenderRecovery(
    owner: RenderOwner,
    host: PluginHost,
    previous: RenderRecoveryAdmission,
  ): Promise<RenderRecoveryAdmission> {
    if (!this.current(owner) || owner.host !== host || !previous.source) {
      throw new Error("render recovery owner is retired or unavailable");
    }
    const policy = await this.network.policy(owner.id);
    if (!this.current(owner) || owner.host !== host) {
      throw new Error("render recovery owner was superseded");
    }
    if (previous.source.codeFingerprint !== policy.source.codeFingerprint) {
      throw new Error(
        "source-reload-required: render recovery cannot consume changed installed code",
      );
    }
    return {
      source: policy.source,
      effective: {
        network: intersectScopes(
          policy.effective.network,
          previous.effective.network,
        ),
        imports: intersectScopes(
          policy.effective.imports,
          previous.effective.imports,
        ),
      },
      writable: this.options.renderWritable?.() ?? true,
    };
  }
  readyRenderOwners(): RenderOwnerLease[] {
    return this.orderedManifests().flatMap((manifest) => {
      const owner = this.renderOwners.get(manifest.id);
      return owner?.state === "ready" && owner.host?.available &&
          this.current(owner)
        ? [this.renderLease(owner)]
        : [];
    });
  }
  renderOwnerCurrent(lease: RenderOwnerLease): boolean {
    const owner = this.renderOwners.get(lease.pluginId);
    return !!owner && this.current(owner) && owner.state === "ready" &&
      owner.host === lease.host && owner.epoch === lease.epoch &&
      JSON.stringify(lease.generations) ===
        JSON.stringify(lease.host.generations) &&
      lease.host.available;
  }
  /** Called after committed policy; synchronous retirement precedes all awaits. */
  async reconcileOwners(options: { replaceId?: string } = {}): Promise<void> {
    if (!this.admitted()) return;
    this.retireUndesiredOwners();
    for (const source of this.installed.view().plugins) {
      if (source.enabled && this.seenEnabled.get(source.id) === false) {
        this.advance(source.id);
        this.seenEnabled.set(source.id, true);
      }
    }
    if (options.replaceId && this.enabled(options.replaceId)) {
      const id = options.replaceId,
        epoch = this.epoch(id),
        policy = await this.network.policy(id);
      if (this.enabled(id) && this.epoch(id) === epoch) {
        const render = this.renderOwners.get(id),
          serviceSource = this.serviceRuntime?.ownerSource(id);
        const changed =
          (render?.source && !equalSource(render.source, policy.source)) ||
          (serviceSource && !equalSource(serviceSource, policy.source)) ||
          this.driverOwners?.ownerSources(id).some((source) =>
            !equalSource(source, policy.source)
          );
        if (changed) {
          this.advance(id);
          this.retireRender(id);
          this.driverOwners?.retireOwner(id);
          if (this.serviceRuntime) {
            this.track(this.serviceRuntime.retireOwner(id, true));
          }
        } else if (
          render?.state === "failed" ||
          (render?.state === "starting" && !render.source)
        ) this.retireRender(id);
      }
    }
    await this.serviceRuntime?.reconcile();
    await this.driverOwners?.reconcile();
    if (this.renderRequested) await this.ensureStarted();
    await Promise.all([...this.retirements]);
    this.inventoryChanged("catalog");
  }
  private revokeReduced(id: string, next: PermissionDeclaration): void {
    const owner = this.renderOwners.get(id), old = owner?.host?.delegated;
    if (
      old &&
      ["network", "imports"].some((kind) =>
        old[kind as keyof PermissionDeclaration].some((scope) =>
          !scopesCover(next[kind as keyof PermissionDeclaration], scope)
        )
      )
    ) this.retireRender(id);
    this.serviceRuntime?.revokeNetworkReduced(id, next);
    this.driverOwners?.revokeNetworkReduced(id, next);
  }
  /** One owner facade captures both roles before settings retirement. */
  private captureSettingsRecovery(
    id: string,
    desired: NetworkPolicy,
  ): SettingsOwnerRecovery {
    const service = this.serviceRuntime?.captureSettingsRecovery(id, desired);
    const drivers = this.driverOwners?.captureSettingsRecovery(id, desired);
    const owner = this.renderOwners.get(id), epoch = this.epoch(id);
    const originalSource = owner?.source ?? owner?.recoveryAdmission?.source;
    const old = owner?.host?.delegated ?? owner?.recoveryAdmission?.effective;
    const render = owner && originalSource && old && this.renderRequested &&
        (owner.recoveryAdmission ||
          ["network", "imports"].some((kind) =>
            old[kind as keyof PermissionDeclaration].some((scope) =>
              !scopesCover(
                desired.effective[kind as keyof PermissionDeclaration],
                scope,
              )
            )
          ))
      ? owner
      : undefined;
    const host = render?.host;
    let fenced = false;
    return {
      validate: () => {
        service?.validate();
        drivers?.validate();
        if (
          render &&
          (this.renderOwners.get(id) !== render || render.host !== host ||
            this.epoch(id) !== epoch)
        ) {
          throw new PluginContractError(
            409,
            "permission_source_conflict",
            "render owner changed before settings effect",
          );
        }
      },
      fence: () => {
        service?.fence();
        drivers?.fence();
        if (
          !fenced && render && this.renderOwners.get(id) === render &&
          render.host === host && this.epoch(id) === epoch
        ) {
          this.retireRender(id);
          fenced = true;
        }
      },
      admit: async () => {
        await service?.admit();
        await drivers?.admit();
        if (
          !fenced || !render || !originalSource || this.epoch(id) !== epoch ||
          !this.enabled(id) || this.renderOwners.get(id) !== render ||
          render.state !== "retired" || !this.renderRequested
        ) return;
        if (originalSource.codeFingerprint !== desired.source.codeFingerprint) {
          throw new Error(
            "source-reload-required: settings recovery cannot consume changed installed render code",
          );
        }
        const latest = await this.network.policy(id);
        if (!equalSource(latest.source, desired.source)) {
          throw new Error(
            latest.source.codeFingerprint !== desired.source.codeFingerprint
              ? "source-reload-required: installed render code changed during settings recovery"
              : "settings render recovery source changed before admission",
          );
        }
        if (
          this.epoch(id) !== epoch || !this.enabled(id) ||
          this.renderOwners.get(id) !== render || render.state !== "retired" ||
          !this.renderRequested
        ) return;
        // Start is admitted and internally contained; success ACK does not
        // await Worker initialization or initial onSync publications.
        this.startRender(id, desired, desired.effective).catch(() => undefined);
      },
    };
  }
  async reloadPermissions(id: string, desired: NetworkPolicy): Promise<void> {
    const epoch = this.epoch(id);
    if (!this.enabled(id)) return;
    const latest = await this.network.policy(id);
    if (
      epoch !== this.epoch(id) || !this.enabled(id) ||
      !equalSource(desired.source, latest.source) ||
      desired.fingerprint !== latest.fingerprint
    ) {
      throw new PluginContractError(
        409,
        "permission_reload_superseded",
        "permission replacement source or owner was superseded before admission",
      );
    }
    const owner = this.renderOwners.get(id);
    const shouldRender = !!owner && this.renderRequested;
    const existing = owner?.host?.delegated;
    if (
      owner &&
      (owner.state !== "ready" || !owner.source ||
        !equalSource(owner.source, desired.source) || !existing ||
        permissionFingerprint(existing.network, existing.imports) !==
          desired.fingerprint)
    ) this.retireRender(id);
    await this.serviceRuntime?.reloadNetwork(id, desired.effective);
    await this.driverOwners?.reloadNetwork(id, desired);
    if (epoch !== this.epoch(id) || !this.enabled(id)) {
      throw new PluginContractError(
        409,
        "permission_reload_superseded",
        "permission replacement owner was retired before readiness",
      );
    }
    if (shouldRender) {
      const outcome = await this.startRender(id, desired);
      if (outcome.state !== "ready") {
        throw new PluginContractError(
          503,
          "permission_reload_failed",
          outcome.state === "failed"
            ? outcome.diagnostic.detail
            : "demanded render replacement was retired or superseded before readiness",
        );
      }
      if (epoch !== this.epoch(id) || !this.renderOwnerCurrent(outcome.lease)) {
        throw new PluginContractError(
          409,
          "permission_reload_superseded",
          "demanded render replacement is no longer current",
        );
      }
    }
  }
  stop(): void {
    this.driverOwners?.suspend();
    for (const id of this.renderOwners.keys()) {
      this.advance(id);
      this.retireRender(id);
    }
    this.hosts.clear();
    this.renderRequested = false;
    this.startPromise = null;
  }
  private admitted(): boolean {
    return !this.closed && (this.options.admitted?.() ?? true);
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.releaseCatalog?.();
    this.serviceRuntime?.suspend();
    this.stop();
    const work = [
      this.syncBoundary,
      this.versionTurns.settle(),
      this.sourceReconciliation,
      ...this.renderStarts,
      ...this.retirements,
    ];
    this.closing = Promise.allSettled([this.serviceRuntime?.close(), ...work])
      .then((results) => {
        const errors = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : []
        );
        if (errors.length) {
          throw new AggregateError(errors, "Plugin shutdown failed");
        }
      });
    return this.closing;
  }
  /** Ordinary changes retain workers and broadcast legacy sync to every replica. */
  syncAll(snapshot?: OperationFact, viewer?: ViewerAuthority): Promise<void> {
    if (this.closed) return Promise.resolve();
    const next = this.syncBoundary.catch(() => undefined).then(async () => {
      if (this.closed) return;
      for (const owner of this.readyRenderOwners()) {
        if (this.renderOwnerCurrent(owner)) await owner.host.syncAll(viewer);
      }
      this.serviceRuntime?.post(
        "on-sync",
        snapshot ?? {
          operationId: createUuid(),
          action: "sync",
          origin: "external",
          timestamp: new Date().toISOString(),
          initial: false,
        },
        {},
        undefined,
        { viewer },
      );
    });
    this.syncBoundary = next;
    return next;
  }
}
