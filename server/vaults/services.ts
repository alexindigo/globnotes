// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import { createOwnershipScope } from "../../shared/ownership.js";
import { createIdentityComposition } from "../auth/composition.ts";
import type { InstanceSessions } from "../auth/sessions.ts";
import { GlobalConfig } from "../config.ts";
import { pluginSettings, serviceSettings } from "../config/consumers.ts";
import { vaultEnvironment } from "../config/loader.ts";
import type { InstanceConfig } from "../config/schema.ts";
import { physicalStateRoot } from "../config/state_root.ts";
import { VaultConfigStore } from "../config/vault.ts";
import { FileServing } from "../files/file_serving.ts";
import { DriverSupervisor } from "../hub/drivers/supervisor.ts";
import { VaultEffects } from "../hub/effects.ts";
import { HubGate } from "../hub/gate.ts";
import { VaultHub } from "../hub/hub.ts";
import { ReservedRoots } from "../hub/reserved_roots.ts";
import {
  type IndexSubscription,
  subscribeExternalFacts,
  subscribeIndex,
} from "../hub/subscribers.ts";
import { VaultFs, VaultRoot } from "../hub/vault_fs.ts";
import { logger } from "../logger.ts";
import { MetadataProjection } from "../metadata/projection.ts";
import { FileSystemNotes } from "../notes/file_system.ts";
import { NoteOperations } from "../notes/operations.ts";
import {
  createOperationLease,
  type OperationLease,
} from "../operation_lease.ts";
import { PluginActions } from "../plugins/actions.ts";
import { AuxiliaryFilesystem } from "../plugins/auxiliary_fs.ts";
import { openSharedPlugins } from "../plugins/catalog.ts";
import { PluginDataStore } from "../plugins/data.ts";
import { PluginEndpoints } from "../plugins/endpoints.ts";
import {
  AsyncLock,
  type ForeignVaultRoots,
  type PluginLifecycle,
} from "../plugins/lifecycle.ts";
import {
  PluginManager,
  type PluginManagerOptions,
} from "../plugins/manager.ts";
import { type PluginReads, servicePluginRpc } from "../plugins/rpc.ts";
import { openSourceVersions } from "../plugins/source_versions.ts";
import {
  createPluginSourceReader,
  type PluginSourceReader,
} from "../plugins/sources/reader.ts";
import {
  createUpdateChecks,
  type UpdateCheckClock,
} from "../plugins/update_checks.ts";
import {
  createVaultSources,
  type VaultSources,
} from "../plugins/vault_sources.ts";
import { Fts5Indexer, type IndexerAdapters } from "../search/fts5.ts";
import { acceptedVersions } from "./accepted_versions.ts";
import type { VaultRegistry } from "./registry.ts";

/** Shared single-vault and registry preflight. No work or store writes here. */
export function prepareVaultServices(config: GlobalConfig, options: {
  /** The code this vault's plugin list is made from. */
  code: Pick<
    PluginManagerOptions,
    "shared" | "versions" | "sources" | "checks"
  >;
  /** What is shared by the whole server to read and store more of it. */
  store: {
    reader: PluginSourceReader;
    publish: Parameters<typeof createVaultSources>[0]["publish"];
  };
  reservedRoots?: ReservedRoots;
  foreignVaultRoots?: ForeignVaultRoots;
  protectedRoots?: () => readonly string[];
  pathPrefix?: () => string;
  index?: Partial<IndexerAdapters>;
  scheduler?: PluginManagerOptions["scheduler"];
}) {
  const settings = serviceSettings(config.resolved.instance);
  const vaultPath = config.notesPath, statePath = config.statePath;
  const {
    reservedRoots = new ReservedRoots({
      stateRoots: [statePath, config.resolved.instancePath],
    }),
    protectedRoots,
    foreignVaultRoots,
    index,
    pathPrefix = () => config.pathPrefix,
  } = options;
  const root = new VaultRoot(
    vaultPath,
    reservedRoots.withAdditional(statePath),
  );
  const effects = new VaultEffects(root, { protectedRoots });
  let lifecycle: PluginLifecycle | undefined;
  let phase: "prepared" | "open" | "active" | "closing" | "closed" = "prepared";
  let opening = false;
  // Legacy boot prevalidates every addressed pin before opening identity stores.
  // Policy persistence still runs through the same short gate after admission.
  const commit = <T>(effect: () => T | Promise<T>) =>
    lifecycle!.gate.run(() => {
      if (phase !== "active") throw new Error("Vault admission is closed");
      return effect();
    });
  const plugins = new PluginManager(
    vaultPath,
    undefined,
    undefined,
    statePath,
    {
      ...options.code,
      reservedRoots,
      foreignVaultRoots,
      admitted: () => phase === "active",
      vaultName: config.resolved.vault.name,
      scheduler: options.scheduler,
      renderWritable: () => phase === "active" && !!lifecycle?.writable(),
      persistence: { commit },
      settings: pluginSettings(
        config.resolved.instance,
        config.resolved.vault.capture().resolved,
      ),
    },
  );
  plugins.validateConfiguration();

  async function openVaultServices(
    identity: ReturnType<typeof createIdentityComposition>,
    retirement: { retire(): unknown },
  ) {
    if (phase !== "prepared" || opening) {
      throw new Error("Vault was already opened");
    }
    opening = true;
    const policy = identity.lifecycle;
    lifecycle = policy;
    const custody = createOwnershipScope();
    try {
      reservedRoots.refreshIdentities();
      const fs = new VaultFs(
        root.withReservedState(Deno.realPathSync(statePath)),
      );
      const notes = new FileSystemNotes(
        vaultPath,
        {},
        settings.notes,
        effects,
        reservedRoots,
        fs,
      );
      const indexer = new Fts5Indexer(statePath, settings.index, index, {
        fs,
        inventory: () =>
          fs.root.verifyHealthy({ requireReadable: true }).ok
            ? { ok: true, files: hub.store.files() }
            : { ok: false },
        syncCompleted: (fact) => policy.syncCompleted(fact),
      });
      custody.defer(() => indexer.close());
      const files = new FileServing(vaultPath, effects, reservedRoots, fs);
      const hub = new VaultHub(fs, statePath, settings.hub);
      custody.defer(() => hub.stop());
      const gate = new HubGate({ hub, versioning: () => plugins.runtime });
      const operationLock = new AsyncLock();
      const operations = new NoteOperations({
        notes,
        files,
        indexer,
        hub,
        gate,
        lock: operationLock,
        runtime: () => plugins.runtime,
        lifecycle: policy,
      });
      const actions = new PluginActions({
        operations,
        runtime: () => plugins.runtime,
        vaultPath,
        statePath,
        reservedRoots,
        foreignVaultRoots,
      });
      const pluginData = new PluginDataStore(statePath, {
        commit,
        settingsSchema: (id) => plugins.network.settingsSchema(id),
        settingsContext: (id) => plugins.network.settingsContext(id),
        settingsEnvironment: plugins.settingsEnvironment,
        prepareSettingsCommit: (change) =>
          plugins.network.prepareSettingsCommit(change),
        settingsChanged: (id, page, revision) =>
          plugins.runtime?.settingsChanged(id, page, revision),
      });
      const filesystem = new AuxiliaryFilesystem({
        vaultPath,
        statePath,
        reservedRoots,
        foreignVaultRoots,
        operational: () => policy.operational(),
        writable: () => policy.writable(),
        settings: (manifest) =>
          pluginData.forPlugin(manifest.id).settingsLease(manifest.settings),
        commit,
        effects,
        gate,
      });
      const pluginSources: VaultSources = createVaultSources({
        ...options.code,
        ...options.store,
        plugins,
      });
      const pluginEndpoints = new PluginEndpoints(() => plugins.runtime);
      const metadata = new MetadataProjection(hub, { deferred: true });
      custody.defer(() => metadata.stop());
      const drivers = new DriverSupervisor({
        hub,
        operations,
        plugins,
        lifecycle: policy,
        deferred: true,
      });
      custody.defer(() => drivers.close());
      const reads: PluginReads = { notes, indexer, files, pathPrefix };
      plugins.bindRenderReads(reads);
      plugins.configureRuntime({
        hub,
        metadata,
        reservedRoots,
        foreignVaultRoots,
        operational: () => policy.operational(),
        writable: () => policy.writable(),
        commit,
        sanitizeFact: (manifest, fact) =>
          policy.applyReadGrants(
            manifest,
            fact as never,
            reservedRoots,
            foreignVaultRoots,
          ),
        changed: (domain) => policy.notifyInvalidation(domain),
        rpc: servicePluginRpc({
          vaultPath,
          statePath,
          actions: () => actions,
          filesystem,
          metadata,
          reads,
          reservedRoots,
          foreignVaultRoots,
        }),
      });
      custody.defer(() => plugins.close());
      phase = "open";
      let reconciliation: Promise<void> | undefined;
      let indexSubscription: IndexSubscription | undefined;
      let closing: Promise<void> | undefined;

      const reconcileOwners = function reconcileOwners() {
        if (phase !== "active") return Promise.resolve();
        const job = (reconciliation ?? Promise.resolve()).catch(() => undefined)
          .then(() =>
            phase === "active" ? plugins.reconcileOwners() : undefined
          );
        reconciliation = job;
        return job;
      };
      const activate = function activate() {
        if (phase === "active") return;
        if (phase !== "open") throw new Error("Vault stores are not open");
        // Nothing reads or writes this vault yet.
        const remaining = effects.discardLeftovers(fs.stagingFiles());
        if (remaining.length) {
          logger.warning(
            `Could not remove ${remaining.length} leftover temporary files, such as '${
              remaining[0]
            }'`,
          );
        }
        policy.onFact((fact, viewer) =>
          plugins.runtime?.post(
            `on-${fact.action}` as never,
            fact,
            { operationId: fact.operationId, action: fact.action },
            undefined,
            { viewer },
          )
        );
        policy.onSync((fact, viewer) => {
          plugins.syncAll(fact, viewer).catch((error) =>
            logger.error(`plugin sync delivery failed: ${error}`)
          );
        });
        // Preserve the delivered initial scan and subscriber order.
        metadata.start();
        hub.start();
        phase = "active";
        indexSubscription = subscribeIndex(hub, indexer);
        custody.defer(subscribeExternalFacts(hub, policy));
        drivers.start();
        plugins.configureDrivers(drivers);
        plugins.followCatalog();
        if (policy.operational()) {
          reconcileOwners().catch(() =>
            logger.error("plugin owner reconciliation failed")
          );
        }
      };
      const close = function close(): Promise<void> {
        if (closing) return closing;
        const settled = Promise.withResolvers<void>();
        closing = settled.promise;
        phase = "closing";
        const jobs = [
          () => retirement.retire(),
          () => hub.retireBackground(),
          () => indexer.retire(),
          () => indexSubscription?.(),
          () => drivers.close(),
          () => policy.retire(),
          () => pluginSources.close(),
          () => plugins.close(),
          () => actions.close(),
          () => metadata.stop(),
          () => operationLock.settle(),
          () => policy.gate.settle(),
          () => indexer.settle(),
          () => metadata.settle(),
          () => reconciliation,
        ].map((start) => {
          try {
            return Promise.resolve(start());
          } catch (error) {
            return Promise.reject(error);
          }
        });
        (async () => {
          const results = await Promise.allSettled(jobs);
          const released = await custody.releaseAll();
          phase = "closed";
          const errors = [
            ...results.flatMap((result) =>
              result.status === "rejected" ? [result.reason] : []
            ),
            ...released.errors,
          ];
          if (errors.length) {
            throw new AggregateError(
              [...new Set(errors)],
              "Vault shutdown failed",
            );
          }
        })().then(settled.resolve, settled.reject);
        return closing;
      };
      return Object.freeze({
        config,
        identity,
        effects,
        notes,
        files,
        indexer,
        hub,
        gate,
        operations,
        actions,
        plugins,
        pluginData,
        filesystem,
        pluginEndpoints,
        pluginSources,
        pluginNetwork: plugins.network,
        lifecycle: policy,
        metadata,
        drivers,
        active: () => phase === "active",
        reconcileOwners,
        activate,
        close,
      });
    } catch (error) {
      phase = "closed";
      retirement.retire();
      policy.retire();
      const released = await custody.releaseAll();
      if (released.errors.length) {
        throw new VaultCleanupError(
          [error, ...released.errors],
          "Vault open cleanup failed",
          { cause: error },
        );
      }
      throw error;
    }
  }
  return Object.freeze({
    plugins,
    open: openVaultServices,
    active: () => phase === "active",
  });
}

export type VaultServices = Awaited<
  ReturnType<ReturnType<typeof prepareVaultServices>["open"]>
>;

class VaultCleanupError extends AggregateError {}

type OwnedVaultServices = {
  bundle: VaultServices;
  drain: VaultServices["close"];
  unobserve?: () => void;
  retirement?: Promise<void>;
};

const runtimeOwners = new WeakSet<VaultRegistry>();
export function createVaultServiceRegistry(registry: VaultRegistry, options: {
  readonly config: InstanceConfig;
  readonly instancePath: string;
  readonly env: Record<string, string>;
  readonly sessions: InstanceSessions;
  readonly lifetime: OperationLease<"live">;
  readonly release: { version: string | null; revision: string | null };
  setupStatus(): { setupRequired: boolean };
  pathPrefix?(vault: string): string;
  readonly index?: Partial<IndexerAdapters>;
  /** Test clock for plugin starts, liveness and retries. */
  readonly scheduler?: PluginManagerOptions["scheduler"];
  /** Test clock for the daily check of plugin sources. */
  readonly updateClock?: UpdateCheckClock;
  /** Where a test keeps its built-in plugins. */
  readonly bundledRoot?: string;
  onAccessChanged?(): void;
}) {
  const {
    config,
    instancePath,
    sessions,
    lifetime,
    release,
    setupStatus,
    pathPrefix,
    index,
  } = options;
  const env = { ...options.env };
  registry.assertAccounts(sessions.accounts);
  lifetime.assertCurrent();
  if (runtimeOwners.has(registry)) {
    throw new Error("Registry already owns vault services");
  }
  // Installed code accepts nothing new once closing starts, but stays readable
  // for policy reads and ownership checks until every vault has drained.
  const codeReads = createOperationLease("live", [() => undefined], [lifetime]);
  const codeAdmission = createOperationLease("live", [() => undefined], [
    codeReads.lease,
  ]);
  const sharedPlugins = openSharedPlugins({
    operatorRoot: join(physicalStateRoot(instancePath), "plugins"),
    bundledRoot: options.bundledRoot,
    admission: codeAdmission.lease,
    reads: codeReads.lease,
  });
  const sources = () => config.plugins;
  const sourceVersions = openSourceVersions({
    instancePath,
    sessions,
    shared: sharedPlugins.reader.installed,
    sources,
    admission: codeAdmission.lease,
    reads: codeReads.lease,
  });
  /** Sends nothing by itself: each step is one request of an Admin, or of the
   * daily check. */
  const sourceReader = createPluginSourceReader(config.plugins);
  removeUnusedVersions();
  runtimeOwners.add(registry);
  const bundles = new Map<string, OwnedVaultServices>();
  const failures = new Map<
    string,
    "storage_unavailable" | "open_failed" | "activation_failed" | "close_failed"
  >();
  const pending = new Map<string, Promise<VaultServices | null>>();
  const retiring = new Map<string, Promise<void>>();
  let closing: Promise<void> | undefined;
  const updateChecks = createUpdateChecks({
    instancePath,
    vaults: () => [...bundles.values()].map(({ bundle }) => bundle.plugins),
    versions: sourceVersions.reader,
    publish: sourceVersions.publish,
    reader: sourceReader,
    sources,
    admission: codeAdmission.lease,
    clock: options.updateClock,
  });

  /** Before any vault opens. */
  function removeUnusedVersions(): void {
    const accepted = acceptedVersions(registry.snapshot());
    if ("fingerprints" in accepted) {
      sourceVersions.removeUnused(accepted.fingerprints);
    } else if (sourceVersions.snapshot().length) {
      logger.warning(
        `Old plugin versions are kept: the plugin choices of vault '${accepted.unreadable}' cannot be read.`,
      );
    }
  }

  function registeredEntry(id: string) {
    return registry.snapshot().active.find(({ record }) => record.id === id);
  }

  function open(id: string): Promise<VaultServices | null> {
    if (closing) throw new Error("Vault services are closed");
    if (retiring.has(id)) throw new Error("Vault services are retiring");
    const existing = bundles.get(id);
    if (existing) return Promise.resolve(existing.bundle);
    const joining = pending.get(id);
    if (joining) return joining;
    registry.revalidate();
    const entry = registeredEntry(id);
    if (!entry) throw new Error("Vault is not registered");
    if (!entry.available || !entry.acl) {
      failures.set(id, "storage_unavailable");
      return Promise.resolve(null);
    }
    const { acl: parentOwner } = entry;
    const opening = Promise.withResolvers<VaultServices | null>();
    pending.set(id, opening.promise);
    const clear = () => pending.delete(id);
    opening.promise.then(clear, clear);

    async function openRegisteredVault(): Promise<VaultServices | null> {
      let bundle: VaultServices;
      try {
        lifetime.assertCurrent();
        parentOwner.assertUnchanged();
        // Both config and ACL bind the metadata parent. Let the existing ACL
        // owner prepare it once, before capturing a config snapshot there.
        // This is reachable only after durable registration.
        parentOwner.prepareParents();
        // Observing the prepared directory can replace the fresh ACL owner.
        // Bind services to the entry and reserved roots from that observation.
        registry.revalidate();
        const observed = registeredEntry(id);
        if (!observed?.available || !observed.acl) {
          failures.set(id, "storage_unavailable");
          return null;
        }
        const { record, acl } = observed;
        const vault = new VaultConfigStore(
          record.name,
          join(record.metadata.configured, "config.toml"),
          {
            env: vaultEnvironment(record.name, env),
          },
        );
        const resolved = new GlobalConfig({
          instance: config,
          instancePath,
          vault,
          notesPath: record.notes.configured,
          statePath: record.metadata.configured,
        });
        const prepared = prepareVaultServices(resolved, {
          reservedRoots: registry.reservedRoots(),
          foreignVaultRoots: () => registry.foreignVaultRoots(id),
          protectedRoots: () => registry.protectedRoots(id),
          code: {
            shared: sharedPlugins.reader,
            versions: sourceVersions.reader,
            sources,
            checks: updateChecks,
          },
          store: { reader: sourceReader, publish: sourceVersions.publish },
          index,
          scheduler: options.scheduler,
          pathPrefix: pathPrefix && (() => pathPrefix(record.name)),
        });
        const retirement = createOperationLease("live", [() => undefined], [
          lifetime,
        ]);
        const identity = createIdentityComposition({
          sessions,
          acl,
          vaultId: id,
          config: resolved,
          plugins: () => prepared.plugins,
          lifetime: retirement.lease,
          setupStatus,
          release,
          admission: prepared.active,
        });
        bundle = await prepared.open(identity, retirement);
      } catch (error) {
        failures.set(id, "open_failed");
        logger.error(`Vault store open failed: ${error}`);
        if (error instanceof VaultCleanupError) {
          // Keep failed-release custody in this registry; do not authorize a
          // second set of handles over the same state during this process.
          if (retiring.has(id)) throw error;
          const release = Promise.reject(error);
          release.catch(() => {});
          retiring.set(id, release);
        }
        return null;
      }
      if (closing || retiring.has(id)) {
        // The close waiter owns this outcome. A failed release must reject
        // that waiter so the retiring entry continues to fence later opens.
        await bundle.close();
        return null;
      }
      const owned: OwnedVaultServices = {
        bundle: Object.freeze({
          ...bundle,
          close: function closeRegisteredBundle() {
            return owned.retirement ?? closeVault(id);
          },
        }),
        drain: bundle.close,
      };
      bundles.set(id, owned);
      failures.delete(id);
      return owned.bundle;
    }
    openRegisteredVault().then(opening.resolve, opening.reject);
    return opening.promise;
  }

  function closeVault(id: string): Promise<void> {
    const existing = retiring.get(id);
    if (existing) return existing;
    const owned = bundles.get(id);
    bundles.delete(id);
    updateChecks.changed();
    const retirement = Promise.withResolvers<void>();
    const job = retirement.promise;
    // The drain notifies policy listeners synchronously, after admission closes.
    retiring.set(id, job);
    // If cleanup failed, do not open a second owner over uncertain handles.
    job.then(() => {
      if (retiring.get(id) === job) retiring.delete(id);
    }, () => {
      if (!failures.has(id)) failures.set(id, "close_failed");
    });
    retirement.resolve(drainVault());
    return job;

    async function drainVault() {
      if (!owned) {
        await pending.get(id);
        return;
      }
      owned.retirement = job;
      owned.unobserve?.();
      await owned.drain();
    }
  }

  return Object.freeze({
    preflight: registry.preflight,
    sharedPlugins: sharedPlugins.reader,
    sourceVersions: Object.freeze({
      snapshot: sourceVersions.snapshot,
      publish: sourceVersions.publish,
    }),
    open,
    async activate(id: string) {
      const owned = bundles.get(id);
      if (!owned || closing || retiring.has(id)) {
        throw new Error("Vault stores are not open");
      }
      const { bundle } = owned;
      try {
        bundle.activate();
        if (!owned.unobserve && options.onAccessChanged) {
          owned.unobserve = bundle.identity.vault.acl.subscribe(() => {
            options.onAccessChanged!();
            return undefined;
          });
          options.onAccessChanged();
        }
        return bundle;
      } catch (error) {
        failures.set(id, "activation_failed");
        logger.error(`Vault activation failed: ${error}`);
        await closeVault(id);
        return null;
      }
    },
    status(id: string) {
      const entry = registeredEntry(id);
      if (!entry) return null;
      const bundle = entry.available ? bundles.get(id)?.bundle : undefined;
      if (bundle) {
        return { state: bundle.active() ? "active" : "open" } as const;
      }
      const reason = failures.get(id) ??
        (!entry.available ? "storage_unavailable" : null);
      return reason
        ? { state: "unavailable", reason } as const
        : { state: "registered" } as const;
    },
    /** Lookup only: HTTP admission never opens an unavailable target. */
    activeBundle(id: string): VaultServices | undefined {
      if (closing || !registeredEntry(id)?.available) return undefined;
      const bundle = bundles.get(id)?.bundle;
      return bundle?.active() ? bundle : undefined;
    },
    closeVault,
    close() {
      return closing ??= Promise.resolve().then(async () => {
        const consumersClosed = Promise.allSettled([
          updateChecks.close(),
          ...[
            ...new Set([
              ...bundles.keys(),
              ...pending.keys(),
              ...retiring.keys(),
            ]),
          ].map(closeVault),
        ]).then((results) => {
          const errors = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : []
          );
          if (errors.length) {
            throw new AggregateError(
              errors,
              "Registry service shutdown failed",
            );
          }
        });
        codeAdmission.retire();
        sharedPlugins.close();
        await sourceVersions.close(consumersClosed.finally(codeReads.retire));
        runtimeOwners.delete(registry);
      });
    },
  });
}
