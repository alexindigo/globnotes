// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, isAbsolute, join, resolve } from "@std/path";
import { createUuid } from "../../shared/uuid.ts";
import {
  AclRepository,
  assertKnownAclGrantees,
  validateAcl,
} from "../auth/acl.ts";
import type { AccountRepository } from "../auth/accounts.ts";
import { IdentityRecoveryError } from "../auth/bootstrap.ts";
import {
  type IdentityCheckpoint,
  IdentityTransaction,
  type IdentityTransactionTarget,
} from "../auth/transaction.ts";
import { IdentityTransactionUnavailable } from "../auth/transaction_outcome.ts";
import { AccountProvisioning } from "../auth/provisioning.ts";
import type { VaultAccess } from "../auth/access.ts";
import {
  assertOfflineRecovery,
  type OfflineRecoveryAuthority,
} from "../auth/offline_recovery.ts";
import {
  fields,
  identity,
  integer,
  parseDenseArray,
  record,
} from "../auth/records.ts";
import {
  BoundFileStore,
  ConfigBindingError,
  type StoredConfigSnapshot,
} from "../config/file_store.ts";
import { createOwnedPublication } from "../config/owned_publication.ts";
import {
  instanceMetadataPath,
  isVaultName,
  vaultMetadataPath,
} from "../config/paths.ts";
import {
  type PublicationOutcome,
  PublicationRecoveryRequired,
  StoredConfigConflict,
} from "../config/publication_outcome.ts";
import type { InstanceConfig } from "../config/schema.ts";
import { singleVaultPaths } from "../config/single_vault.ts";
import { physicalStateRoot } from "../config/state_root.ts";
import { captureSingleVaultBinding } from "../config/vault_binding.ts";
import {
  createOperationLease,
  type OperationLease,
} from "../operation_lease.ts";
import {
  directoryRelative,
  matchesObservedRoot,
  matchingDirectory,
  observeRoot,
  type RootBinding,
  VaultLayout,
  type VaultRootEntry,
  VaultRootError,
} from "./layout.ts";

export class VaultRegistryError extends Error {
  constructor(options?: ErrorOptions & { message?: string }) {
    super(
      options?.message ??
        "Invalid or conflicting vault registry state; operator review required.",
      options,
    );
  }
}

export interface VaultRecord extends VaultRootEntry {
  readonly name: string;
  readonly origin: "declaration" | "created" | "adopted" | "single-vault";
  readonly state: "active" | "inactive";
  readonly metadataObserved: boolean;
}

interface RegistryState {
  readonly version: 1;
  readonly revision: number;
  readonly updateId: string | null;
  readonly vaults: readonly VaultRecord[];
}

interface ActiveVault {
  readonly record: VaultRecord;
  readonly available: boolean;
  readonly acl: AclRepository | null;
}

export interface UiRegistration {
  readonly name: string;
  readonly id: string;
  readonly origin: "created" | "adopted";
}

const empty: RegistryState = Object.freeze({
  version: 1,
  revision: 0,
  updateId: null,
  vaults: Object.freeze([]),
});
interface RegistryOwner {
  readonly physical: string;
  finishFailedOpen?: (authority: OfflineRecoveryAuthority) => void;
}

const owners = new Set<RegistryOwner>();
const invalid = (): never => {
  throw new VaultRegistryError();
};

function pathBinding(input: unknown): RootBinding {
  if (!record(input) || !fields(input, ["configured", "canonical"])) {
    return invalid();
  }
  const { configured, canonical } = input;
  if (
    ![configured, canonical].every((value) =>
      typeof value === "string" && !value.includes("\0") && isAbsolute(value) &&
      resolve(value) === value
    )
  ) return invalid();
  return Object.freeze({
    configured: configured as string,
    canonical: canonical as string,
  });
}

function validateRegistry(input: unknown): RegistryState {
  if (
    !record(input) ||
    !fields(input, ["version", "revision", "updateId", "vaults"]) ||
    input.version !== 1 || !integer(input.revision) || input.revision < 1 ||
    !identity(input.updateId)
  ) return invalid();
  const ids = new Set<string>(), names = new Set<string>();
  const vaults = parseDenseArray(input.vaults, (entry): VaultRecord => {
    if (
      !record(entry) ||
      !fields(entry, [
        "id",
        "name",
        "notes",
        "metadata",
        "origin",
        "state",
        "metadataObserved",
      ]) ||
      !identity(entry.id) || typeof entry.name !== "string" ||
      typeof entry.metadataObserved !== "boolean" ||
      !isVaultName(entry.name) || ids.has(entry.id) || names.has(entry.name)
    ) return invalid();
    const { id, name, origin, state } = entry;
    if (
      origin !== "declaration" && origin !== "created" &&
      origin !== "adopted" && origin !== "single-vault"
    ) return invalid();
    if (
      state !== "active" && (state !== "inactive" || origin !== "declaration")
    ) return invalid();
    if (origin === "single-vault" && name !== "globnotes") return invalid();
    ids.add(id);
    names.add(name);
    return Object.freeze({
      id,
      name,
      notes: pathBinding(entry.notes),
      metadata: pathBinding(entry.metadata),
      origin,
      state,
      metadataObserved: entry.metadataObserved,
    });
  }, invalid);
  return Object.freeze({
    version: 1,
    revision: input.revision,
    updateId: input.updateId,
    vaults: Object.freeze(vaults),
  });
}

function readRegistry(saved: StoredConfigSnapshot): RegistryState {
  try {
    return saved.raw === null ? empty : validateRegistry(JSON.parse(saved.raw));
  } catch (cause) {
    throw new VaultRegistryError({ cause });
  }
}

export function matchesSavedBinding(
  root: ReturnType<typeof observeRoot>,
  saved: RootBinding,
) {
  return root.binding
    ? matchesObservedRoot(saved.canonical, root)
    : root.configured === saved.configured;
}

function observedBinding(
  root: ReturnType<typeof observeRoot>,
  before?: RootBinding,
): RootBinding {
  if (before && !matchesSavedBinding(root, before)) throw new VaultRootError();
  return Object.freeze({
    configured: root.configured,
    canonical: before?.canonical ?? root.canonical,
  });
}

/** Permission probe only, including for a not-yet-created metadata directory. */
export function checkMetadataLocation(root: string): void {
  const { binding } = observeRoot(root);
  if (!binding) throw new VaultRegistryError();
  for (let at = binding.target;; at = dirname(at)) {
    const saved = binding.nodes.find((node) => node.location === at)?.identity;
    if (saved?.kind === "directory") {
      Deno.statSync(`${at}/.`);
      Deno.openSync(at, { read: true }).close();
      // Refuse obviously unusable modes without writing a probe file. The
      // writable open, not preflight, settles ACLs, mounts and later changes.
      const mode = saved.mode;
      if (
        (mode !== null &&
          [0, 3, 6].every((shift) => ((mode >> shift) & 3) !== 3)) ||
        Deno.permissions.querySync({ name: "write", path: binding.target })
            .state !== "granted"
      ) {
        throw new Deno.errors.PermissionDenied(
          "Vault metadata is not writable",
        );
      }
      return;
    }
    if (dirname(at) === at) throw new VaultRegistryError();
  }
}

/** The caller owns the exclusive instance lock, including recovery custody,
 * for the lifetime of this prepared composition. */
export function openVaultRegistry(options: {
  readonly config: InstanceConfig;
  readonly accounts: AccountRepository;
  readonly signing?: import("../auth/sessions.ts").SessionRepository;
  readonly authority: OfflineRecoveryAuthority;
  readonly transactionCheckpoint?: (phase: IdentityCheckpoint) => void;
  readonly assertRecoveredIdentity?: (hasPersistedAcl: () => boolean) => void;
  readonly retainIdentityRecovery: (
    transaction: IdentityTransaction,
    retireReplay: () => void,
    shutdownLease?: OperationLease<"recovery">,
  ) => void;
}) {
  const { config, accounts, authority, retainIdentityRecovery } = options;
  const base = resolve(config.vaults.basepath),
    metadata = config.metadata.path && resolve(config.metadata.path);
  const instance = instanceMetadataPath(base, metadata);
  const physical = physicalStateRoot(instance);
  const offline = assertOfflineRecovery(authority, instance);
  if (accounts.root !== instance) return invalid();
  const existingOwner = [...owners].find((owner) =>
    directoryRelative(owner.physical, physical, true) !== null
  );
  if (existingOwner) {
    if (
      existingOwner.physical !== physical || !existingOwner.finishFailedOpen
    ) {
      return invalid();
    }
    existingOwner.finishFailedOpen(authority);
  }

  const owner: RegistryOwner = { physical };
  const entries = new Map(
    Object.entries(structuredClone(config.vaults.entries)),
  );
  const legacy = singleVaultPaths(config);
  const lifetime = createOperationLease("live", [() => undefined], [offline]);
  const filename = join(instance, "vaults.json");
  let saved: StoredConfigSnapshot, state: RegistryState, layout: VaultLayout;
  let installing = false, blocked = false, closed = false;
  let active: readonly ActiveVault[] = [];
  // Directory identities fence replacements for this process only.
  const acceptedMetadata = new Map<
    string,
    NonNullable<ReturnType<typeof observeRoot>["identity"]>
  >();
  let transaction: IdentityTransaction | undefined;
  let replayTarget: IdentityTransactionTarget | undefined;
  let legacyAtStartup: ReturnType<typeof captureSingleVaultBinding> | undefined;
  let assertRecoveryBinding: (() => void) | undefined;
  function recoveryUnder(parent: OperationLease<"recovery">) {
    return createOperationLease("recovery", [() => {
      assertRecoveryBinding?.();
      return undefined;
    }], [parent]);
  }
  const recovery = recoveryUnder(offline);
  let replayLease = recovery.lease;
  // Hold the native commit receipt until directory durability is confirmed.
  let delivered: StoredConfigSnapshot | undefined;
  let pendingCleanup: (() => void) | undefined;
  const publication = createOwnedPublication<RegistryState>(
    filename,
    (_value, persistence) => {
      delivered = persistence;
      return undefined;
    },
  );
  function withinOwner(
    snapshot: StoredConfigSnapshot,
    name = "vaults.json",
  ): void {
    if (
      physicalStateRoot(instance) !== physical ||
      snapshot.binding.target !== join(physical, name)
    ) throw new VaultRegistryError();
  }

  function assertLive(): void {
    lifetime.lease.assertCurrent();
    if (installing || blocked || closed) throw new VaultRegistryError();
    publication.assertUnchanged(saved);
  }

  function retryCleanup(): void {
    pendingCleanup?.();
    pendingCleanup = undefined;
  }

  function observeAclPublication(acl: AclRepository): undefined {
    const current = active.find((vault) => vault.acl === acl);
    if (!current || current.record.metadataObserved) return undefined;
    // The ACL receipt names the directory that actually received the write,
    // even if it is no longer reachable by the time the observer runs.
    const { binding } = acl.capture().persistence;
    const root = dirname(binding.target);
    const observed = binding.nodes.find((node) => node.location === root)
      ?.identity;
    if (observed?.kind !== "directory") return invalid();
    const { id } = current.record;
    if (!acceptedMetadata.has(id)) acceptedMetadata.set(id, observed);
    revalidate();
    return undefined;
  }

  function prepareRecord(
    name: string,
    configured: string,
    origin: VaultRecord["origin"],
    id?: string,
    before?: VaultRecord,
  ) {
    const notes = observeRoot(configured);
    const statePath = vaultMetadataPath(notes.configured, metadata, name);
    const stateRoot = observeRoot(statePath);
    const notesBinding = observedBinding(notes, before?.notes);
    const metadataBinding = observedBinding(stateRoot, before?.metadata);
    if (before && id !== undefined && id !== before.id) return invalid();
    const aclFile = new BoundFileStore(join(statePath, "access.json"));
    const previousMetadata = before && acceptedMetadata.get(before.id);
    const metadataObserved = before?.metadataObserved === true ||
      previousMetadata !== undefined || stateRoot.identity !== null;
    // An unavailable notes mount must not be created to probe its ACL.
    // A known metadata directory must be back before we read or default its ACL.
    let aclBefore: StoredConfigSnapshot | undefined;
    if (
      !metadataObserved ||
      (stateRoot.readable &&
        (!previousMetadata ||
          matchingDirectory(previousMetadata, stateRoot.identity)))
    ) {
      try {
        aclBefore = aclFile.capture();
      } catch (error) {
        if (
          notes.readable || !(error instanceof Deno.errors.NotFound ||
            error instanceof Deno.errors.PermissionDenied)
        ) throw error;
      }
    }
    let selected = before?.id ?? id;
    if (aclBefore && aclBefore.raw !== null) {
      try {
        const decoded: unknown = JSON.parse(aclBefore.raw);
        if (!record(decoded) || !identity(decoded.vaultId)) return invalid();
        selected ??= decoded.vaultId;
        assertKnownAclGrantees(accounts, validateAcl(decoded, selected).grants);
      } catch (cause) {
        throw new VaultRegistryError({ cause });
      }
    }
    const nextBinding = Object.freeze({
      id: selected ?? createUuid(),
      name,
      notes: notesBinding,
      metadata: metadataBinding,
      origin: origin === "single-vault" ? origin : before?.origin ?? origin,
      state: "active" as const,
      metadataObserved,
    });
    const binding =
      before && JSON.stringify(before) === JSON.stringify(nextBinding)
        ? before
        : nextBinding;
    const existing = active.find(({ record }) =>
      record.id === binding.id &&
      record.metadata.configured === binding.metadata.configured
    );
    let acl: AclRepository | null = null;
    // Relocated policy can establish visibility without a readable notes mount.
    if (aclBefore && (notes.readable || (metadata && stateRoot.readable))) {
      // The first observed directory supersedes a fresh ACL's missing-root
      // capture. Once bound, the repository must keep its exact file witness.
      if (
        existing?.acl &&
        (before?.metadataObserved || previousMetadata || !stateRoot.identity)
      ) acl = existing.acl;
      else {
        const repository = new AclRepository(statePath, binding.id, {
          accounts,
          declaredAdmin: entries.get(name)?.admin,
          parentLease: lifetime.lease,
        });
        repository.subscribe(() => observeAclPublication(repository));
        acl = repository;
      }
    }
    const aclSnapshot = acl?.capture();
    if (
      aclSnapshot &&
      JSON.stringify(aclSnapshot.persistence) !== JSON.stringify(aclBefore)
    ) throw new StoredConfigConflict();
    return {
      binding,
      notesWitness: notes,
      metadataWitness: stateRoot,
      available: notes.readable && acl !== null,
      acl,
      assertCurrent() {
        if (aclBefore) aclFile.assertUnchanged(aclBefore);
      },
    };
  }

  function captureLegacy() {
    const captured = captureSingleVaultBinding(
      instance,
      lifetime.lease.assertCurrent,
    );
    if (!captured.value) return captured;
    const { id } = captured.value;
    const imported = state.vaults.find((vault) =>
      vault.origin === "single-vault"
    );
    if (imported) {
      if (imported.id !== id) return invalid();
      return captured;
    }
    const registered = state.vaults.find((vault) => vault.name === "globnotes");
    if (
      state.vaults.some((vault) =>
        vault.name !== "globnotes" && vault.id === id
      ) ||
      registered && (
          registered.id !== id ||
          !matchesSavedBinding(
            observeRoot(legacy.notesPath),
            registered.notes,
          ) ||
          !matchesSavedBinding(
            observeRoot(legacy.statePath),
            registered.metadata,
          )
        )
    ) return invalid();
    captured.bind(join(legacy.statePath, "access.json"));
    transaction?.assertReady();
    return captured;
  }

  function rootMatchesAtInstall(
    savedRoot: RootBinding,
    prepared: ReturnType<typeof observeRoot>,
  ): boolean {
    try {
      const current = observeRoot(savedRoot.configured);
      if (!current.binding || !matchesSavedBinding(current, savedRoot)) {
        return false;
      }
      if (!prepared.identity) {
        // Accept only the same observed absence for a new metadata directory.
        return prepared.binding !== null && current.identity === null &&
          JSON.stringify(current.binding) === JSON.stringify(prepared.binding);
      }
      return current.readable &&
        matchingDirectory(current.identity, prepared.identity);
    } catch (error) {
      if (error instanceof ConfigBindingError) return false;
      throw error;
    }
  }

  function publish(
    next: RegistryState,
    future: VaultLayout,
    candidates: ReadonlyMap<string, ReturnType<typeof prepareRecord>>,
    legacy: ReturnType<typeof captureLegacy>,
    guard?: () => void,
  ): PublicationOutcome {
    const operation = createOperationLease("live", [() => {
      guard?.();
      withinOwner(saved);
      legacy.assertUnchanged();
      future.assertUnchanged();
      for (const candidate of candidates.values()) candidate.assertCurrent();
      return undefined;
    }], [lifetime.lease]);
    delivered = undefined;
    try {
      const prepared = publication.prepare(next, saved, operation.lease);
      pendingCleanup = prepared.discard;
      let receipt;
      try {
        receipt = prepared.publish();
      } catch (error) {
        try {
          retryCleanup();
        } catch (cleanup) {
          blocked = true;
          throw new AggregateError(
            [error, cleanup],
            "Vault registry publication and cleanup failed.",
            { cause: error },
          );
        }
        throw error;
      }
      if (!receipt.warning) pendingCleanup = undefined;
      if (receipt.state !== "committed" || !delivered) {
        throw new PublicationRecoveryRequired(receipt);
      }
      if (pendingCleanup) {
        try {
          if (receipt.destinationPending) publication.confirmDurable(delivered);
          retryCleanup();
        } catch (cause) {
          throw new PublicationRecoveryRequired({
            ...receipt,
            state: "recovery-required",
          }, { cause });
        }
      }
      saved = delivered;
      return receipt;
    } catch (error) {
      if (delivered) blocked = true;
      throw error;
    } finally {
      operation.retire();
    }
  }

  function reconcile(
    ui?: UiRegistration,
    updateId?: string,
    imported = captureLegacy(),
    guard?: () => void,
  ): void {
    const records = new Map(state.vaults.map((vault) => [vault.name, vault]));
    const candidates = new Map<string, ReturnType<typeof prepareRecord>>();
    const inactiveMetadata = new Map<
      string,
      { root: ReturnType<typeof observeRoot>; matchesSaved: boolean }
    >();
    function add(
      name: string,
      notes: string,
      origin: VaultRecord["origin"],
      id?: string,
    ) {
      const candidate = prepareRecord(
        name,
        notes,
        origin,
        id,
        records.get(name),
      );
      candidates.set(name, candidate);
      records.set(name, candidate.binding);
    }
    if (imported.value && records.get("globnotes")?.origin !== "single-vault") {
      add("globnotes", legacy.notesPath, "single-vault", imported.value.id);
    }
    if (ui) {
      if (records.has(ui.name)) throw new StoredConfigConflict();
      add(ui.name, join(base, ui.name), ui.origin, ui.id);
      if (!candidates.get(ui.name)?.available) return invalid();
    }
    for (const [name, { path }] of entries) {
      const old = records.get(name);
      if (old && old.origin !== "declaration") {
        if (!matchesSavedBinding(observeRoot(path), old.notes)) {
          return invalid();
        }
        if (!candidates.has(name)) add(name, old.notes.configured, old.origin);
      } else add(name, path, "declaration");
    }
    for (const old of records.values()) {
      if (candidates.has(old.name)) continue;
      if (old.origin === "declaration") {
        const root = observeRoot(old.metadata.configured, true);
        const matchesSaved = root.identity !== null &&
          matchesObservedRoot(old.metadata.canonical, root);
        inactiveMetadata.set(old.name, { root, matchesSaved });
        records.set(
          old.name,
          Object.freeze({
            ...old,
            state: "inactive",
            metadataObserved: old.metadataObserved || matchesSaved,
          }),
        );
      } else add(old.name, old.notes.configured, old.origin);
    }
    const vaults = [...records.values()].sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    const changed = JSON.stringify(state.vaults) !== JSON.stringify(vaults);
    const next = changed
      ? validateRegistry({
        version: 1,
        revision: state.revision + 1,
        updateId: updateId ?? createUuid(),
        vaults,
      })
      : state;
    const future = new VaultLayout(
      next.revision,
      instance,
      metadata || null,
      next.vaults.map((vault) => {
        const candidate = candidates.get(vault.name);
        return {
          ...vault,
          notesWitness: candidate?.notesWitness,
          metadataWitness: candidate?.metadataWitness ??
            inactiveMetadata.get(vault.name)?.root,
        };
      }),
    );
    let receipt: PublicationOutcome | undefined;
    if (changed) receipt = publish(next, future, candidates, imported, guard);
    else {
      withinOwner(saved);
      publication.assertUnchanged(saved);
      imported.assertUnchanged();
      future.assertUnchanged();
      for (const candidate of candidates.values()) candidate.assertCurrent();
    }
    try {
      active = Object.freeze(next.vaults.flatMap((record) => {
        const candidate = candidates.get(record.name);
        if (!candidate) return [];
        // A fresh observation can withdraw a prepared ACL. Only a readable,
        // witnessed relocated directory can keep it without the notes root.
        const acl = candidate.acl &&
            rootMatchesAtInstall(record.metadata, candidate.metadataWitness)
          ? candidate.acl
          : null;
        const available = candidate.available && acl !== null &&
          rootMatchesAtInstall(record.notes, candidate.notesWitness);
        return [Object.freeze({
          record,
          available,
          acl: available || (metadata && candidate.metadataWitness.readable)
            ? acl
            : null,
        })];
      }));
    } catch (cause) {
      if (!receipt) throw cause;
      blocked = true;
      throw new PublicationRecoveryRequired({
        ...receipt,
        state: "recovery-required",
      }, { cause });
    }
    // Keep the layout-validated identity even if the final observation made
    // the vault unavailable. Missing or replacement paths cannot erase it.
    for (const vault of next.vaults) {
      const inactive = inactiveMetadata.get(vault.name);
      const root = candidates.get(vault.name)?.metadataWitness ??
        (inactive?.matchesSaved ? inactive.root : undefined);
      if (
        root?.identity && !acceptedMetadata.has(vault.id)
      ) {
        acceptedMetadata.set(vault.id, root.identity);
      }
    }
    state = next;
    layout = future;
  }

  function revalidate(): void {
    assertLive();
    installing = true;
    try {
      reconcile();
    } finally {
      installing = false;
    }
  }

  function prepareUi(
    input: Omit<UiRegistration, "id"> & { id?: string },
    expectedRevision: number,
    allowMissing = false,
  ) {
    assertLive();
    const { id, name, origin } = input;
    if (
      (id !== undefined && !identity(id)) || typeof name !== "string" ||
      !isVaultName(name) ||
      (origin !== "created" && origin !== "adopted") ||
      !integer(expectedRevision) || expectedRevision < 0
    ) return invalid();
    if (
      state.revision !== expectedRevision ||
      state.vaults.some((vault) => vault.name === name || vault.id === id)
    ) throw new StoredConfigConflict();
    const folder = join(base, name),
      root = vaultMetadataPath(folder, metadata, name);
    const notes = observeRoot(folder), stateRoot = observeRoot(root);
    if (!notes.binding || !stateRoot.binding) {
      throw new Deno.errors.PermissionDenied(
        "Cannot inspect vault destination",
      );
    }
    // An unobservable existing registration is not evidence that this physical
    // folder/metadata is free. A witnessed absent root is different.
    for (const { notes, metadata, state: status } of state.vaults) {
      if (
        !observeRoot(notes.configured, status === "inactive").binding ||
        !observeRoot(metadata.configured, status === "inactive").binding
      ) {
        throw new Deno.errors.PermissionDenied(
          "Cannot inspect vault ownership",
        );
      }
    }
    // Establish disjoint ownership before reading private files in the target.
    const tentativeId = id ?? createUuid();
    const prospective = {
      id: tentativeId,
      notes,
      metadata: stateRoot,
      metadataObserved: stateRoot.readable,
      notesWitness: notes,
      metadataWitness: stateRoot,
    };
    const future = new VaultLayout(
      state.revision + 1,
      instance,
      metadata || null,
      [...state.vaults, prospective],
    );
    checkMetadataLocation(root);
    const candidate = prepareRecord(name, folder, origin, id);
    const declaration = entries.get(name);
    if (
      declaration &&
      !matchesSavedBinding(
        observeRoot(declaration.path),
        candidate.binding.notes,
      )
    ) return invalid();
    if (state.vaults.some((vault) => vault.id === candidate.binding.id)) {
      throw new StoredConfigConflict();
    }
    if (!candidate.available && !allowMissing) return invalid();
    candidate.assertCurrent();
    future.assertUnchanged();
    return {
      ...candidate,
      assertCurrent() {
        assertLive();
        candidate.assertCurrent();
        future.assertUnchanged();
      },
    };
  }

  function liveTarget(id: string): IdentityTransactionTarget {
    assertLive();
    const entry = active.find(({ record }) => record.id === id);
    if (!entry?.available || !entry.acl) throw new VaultRegistryError();
    // No public ACL read here: the exact participant may already be reserved.
    const notes = observeRoot(entry.record.notes.configured);
    const metadata = observeRoot(entry.record.metadata.configured);
    const previousMetadata = acceptedMetadata.get(id);
    if (
      !notes.readable || !matchesSavedBinding(notes, entry.record.notes) ||
      !metadata.readable ||
      !matchesSavedBinding(metadata, entry.record.metadata) ||
      (previousMetadata &&
        !matchingDirectory(previousMetadata, metadata.identity))
    ) {
      throw new VaultRegistryError();
    }
    return {
      acl: entry.acl,
      vaultRoot: entry.record.metadata.configured,
      allowsSetup: active.length === 1 && entry.record.name === "globnotes",
    };
  }

  function setupTarget() {
    function soleAcl() {
      const entry = active[0];
      return active.length === 1 && entry.record.name === "globnotes" &&
          entry.available && entry.acl?.capture().persistence.raw === null
        ? { acl: entry.acl, root: entry.record.metadata.configured }
        : undefined;
    }
    assertLive();
    const target = soleAcl();
    if (!target) return undefined;
    // Observing a newly prepared directory may replace its absent-root owner.
    target.acl.prepareParents();
    revalidate();
    return soleAcl();
  }

  function hasPersistedAcl(): boolean {
    const roots = new Set(
      state.vaults.map(({ metadata }) => metadata.configured),
    );
    if (legacyAtStartup) roots.add(legacy.statePath);
    for (const [name, { path }] of entries) {
      roots.add(vaultMetadataPath(path, metadata, name));
    }
    // Persisted policy is evidence even when its vault is unavailable or its
    // grantees cannot be resolved against the missing account directory.
    return [...roots].some((root) =>
      new BoundFileStore(join(root, "access.json")).capture().raw !== null
    );
  }

  function recoverTarget(id: string): IdentityTransactionTarget {
    replayLease.assertCurrent();
    withinOwner(saved);
    publication.assertUnchanged(saved);
    if (replayTarget?.acl.vaultId === id) return replayTarget;
    const target = state.vaults.find((record) => record.id === id);
    const legacyBinding = legacyAtStartup?.value?.id === id
      ? legacyAtStartup
      : undefined;
    if (!target && !legacyBinding) throw new VaultRegistryError();
    assertRecoveryBinding = legacyBinding?.assertUnchanged;
    assertRecoveryBinding?.();
    const root = target?.metadata.configured ?? legacy.statePath;
    const notesPath = target?.notes.configured ?? legacy.notesPath;
    const name = target?.name ?? "globnotes";
    const legacySetup = !!legacyBinding || target?.origin === "single-vault";
    function missing(path: string) {
      try {
        Deno.statSync(path);
        return false;
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return true;
        throw error;
      }
    }
    if (missing(root)) {
      const folder = !metadata && missing(notesPath) ? notesPath : root;
      throw new IdentityRecoveryError(
        `Cannot finish the recorded identity transaction for vault ${name}: ` +
          `storage at ${folder} is missing. Restore the folder or mount and start again to finish the transaction.`,
      );
    }
    const location = observeRoot(root);
    if (!location.readable && legacySetup) {
      throw new VaultRegistryError({
        message:
          `Identity transaction recovery requires vault "${name}" metadata at "${root}". Restore access to the folder, then restart to finish recovery.`,
      });
    }
    if (
      !location.readable ||
      target && !matchesSavedBinding(location, target.metadata)
    ) {
      throw new VaultRegistryError();
    }
    return replayTarget = {
      vaultRoot: root,
      legacySetup,
      allowsSetup: target?.state === "active" && name === "globnotes" &&
        state.vaults.filter((record) => record.state === "active").length === 1,
      acl: new AclRepository(root, id, {
        accounts,
        declaredAdmin: entries.get(name)?.admin,
        parentLease: replayLease,
      }),
    };
  }

  // During startup (and any retained shutdown recovery) resolve the persisted
  // vault ID, never a path nominated by the journal and never the first vault.
  let replaying = true;
  let retained = false;
  function closeTransaction() {
    if (!transaction) return;
    try {
      transaction.close();
    } catch (cause) {
      replaying = true;
      try {
        retainIdentityRecovery(transaction, recovery.retire, recovery.lease);
      } catch (handoffError) {
        // A rejected handoff leaves both the transaction and its recovery
        // lease with this registry. A later close can retry under this owner.
        throw new AggregateError(
          [cause, handoffError],
          "Identity transaction close and recovery handoff failed.",
          { cause },
        );
      }
      retained = true;
      transaction = undefined;
      throw cause;
    }
    transaction = undefined;
  }

  function finishClose(cleanupLease = offline) {
    try {
      closeTransaction();
    } finally {
      if (!transaction) {
        if (!retained) recovery.retire();
        if (pendingCleanup) {
          cleanupLease.assertCurrent();
          retryCleanup();
        }
        owners.delete(owner);
        closed = true;
      }
    }
  }

  function finishFailedOpen(successor: OfflineRecoveryAuthority) {
    if (installing) return invalid();
    installing = true;
    try {
      const successorOffline = assertOfflineRecovery(successor, instance);
      withinOwner(saved);
      if (transaction) {
        // Rebuild the replay target under the successor's actual lock. The
        // old lease identifies custody but may no longer authorize effects.
        const nextRecovery = recoveryUnder(successorOffline);
        replayTarget = undefined;
        replayLease = nextRecovery.lease;
        try {
          transaction.recoverAfterShutdown(
            successor,
            recovery.lease,
            replayLease,
          );
          transaction.close();
          transaction = undefined;
        } finally {
          replayTarget = undefined;
          replayLease = recovery.lease;
          nextRecovery.retire();
        }
      }
      finishClose(successorOffline);
    } finally {
      installing = false;
    }
  }

  owners.add(owner);
  try {
    installing = true;
    saved = publication.capture();
    withinOwner(saved);
    state = readRegistry(saved);
    if (saved.raw !== null) publication.confirmDurable(saved);
    const captured = captureLegacy();
    const previouslyImported = state.vaults.some((vault) =>
      vault.origin === "single-vault"
    );
    if (!previouslyImported && captured.value) legacyAtStartup = captured;
    const journalBefore = new BoundFileStore(
      join(instance, "identity-transaction.json"),
    ).capture();
    withinOwner(journalBefore, "identity-transaction.json");
    if (journalBefore.raw === null) {
      const roots = new Set(state.vaults.flatMap(({ metadata, state }) => {
        const root = observeRoot(metadata.configured, state === "inactive");
        return root.readable && matchesSavedBinding(root, metadata)
          ? [root.configured]
          : [];
      }));
      roots.add(instance);
      if (legacyAtStartup) roots.add(legacy.statePath);
      for (const root of roots) {
        IdentityTransaction.recoverOrphans(
          instance,
          root,
          authority,
          journalBefore,
        );
      }
    }
    transaction = new IdentityTransaction(
      accounts,
      (id) => replaying ? recoverTarget(id) : liveTarget(id),
      {
        lease: lifetime.lease,
        recoveryLease: recovery.lease,
        checkpoint: options.transactionCheckpoint,
        signing: options.signing,
        assertRegistered(id) {
          assertLive();
          if (!state.vaults.some((vault) => vault.id === id)) return invalid();
        },
      },
    );
    try {
      transaction.recover(authority);
    } catch (error) {
      if (
        error instanceof IdentityTransactionUnavailable &&
        (error.cause instanceof IdentityRecoveryError ||
          error.cause instanceof VaultRegistryError)
      ) {
        throw error.cause;
      }
      throw error;
    }
    options.assertRecoveredIdentity?.(hasPersistedAcl);
    reconcile(undefined, undefined, captured);
    replaying = false;
    replayTarget = undefined;
    legacyAtStartup = undefined;
    assertRecoveryBinding = undefined;
  } catch (error) {
    lifetime.retire();
    try {
      closeTransaction();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        "Vault registry startup and transaction cleanup failed.",
        { cause: error },
      );
    } finally {
      if (!retained && !transaction) recovery.retire();
      if (transaction || pendingCleanup) {
        // Keep the exact transaction or publication for the next opener
        // under the instance lock until it closes or custody is accepted.
        owner.finishFailedOpen = finishFailedOpen;
      } else owners.delete(owner);
    }
    throw error;
  } finally {
    installing = false;
  }

  return Object.freeze({
    instancePath: instance,
    assertWithinInstance: withinOwner,
    // No config entry or client value can override these two locations.
    uiPaths(name: string) {
      assertLive();
      if (!isVaultName(name)) return invalid();
      const folder = join(base, name);
      return { folder, metadata: vaultMetadataPath(folder, metadata, name) };
    },
    inspectUi(
      name: string,
      origin: UiRegistration["origin"],
      id?: string,
      allowMissing = false,
    ) {
      return prepareUi(
        { name, origin, id },
        state.revision,
        allowMissing,
      );
    },
    identityLease: lifetime.lease,
    setupTarget,
    identityTransaction() {
      assertLive();
      transaction!.assertReady();
      return transaction!;
    },
    provisioning(access: VaultAccess) {
      if (
        access.authority.sessions.accounts !== accounts ||
        liveTarget(access.vault.id).acl !== access.vault.acl
      ) throw new VaultRegistryError();
      return new AccountProvisioning(access, transaction!);
    },
    assertAccounts(owner: AccountRepository) {
      assertLive();
      if (owner !== accounts) throw new VaultRegistryError();
    },
    preflight(input: UiRegistration, expectedRevision: number) {
      prepareUi(structuredClone(input), expectedRevision);
    },
    snapshot() {
      assertLive();
      return Object.freeze({ ...state, active });
    },
    reservedRoots() {
      assertLive();
      return layout.reservedRoots();
    },
    foreignVaultRoots(id: string) {
      assertLive();
      return layout.foreignVaultRootsFor(id);
    },
    protectedRoots(id: string) {
      assertLive();
      return layout.protectedRootsFor(id);
    },
    revalidate,
    /** Only a prepared host operation may call this. */
    register(
      input: UiRegistration,
      operationId: string,
      expectedRevision: number,
      guard?: () => void,
    ) {
      assertLive();
      const registration = structuredClone(input);
      const { id, name, origin } = registration;
      if (
        !identity(id) || typeof name !== "string" || !isVaultName(name) ||
        (origin !== "created" && origin !== "adopted") ||
        !identity(operationId) ||
        !integer(expectedRevision) || expectedRevision < 0
      ) return invalid();
      const existing = state.vaults.find((vault) => vault.name === name);
      if (
        state.updateId === operationId && existing?.id === id &&
        existing.origin === origin
      ) return existing;
      if (
        existing || state.updateId === operationId ||
        state.revision !== expectedRevision
      ) {
        throw new StoredConfigConflict();
      }
      prepareUi(registration, expectedRevision);
      installing = true;
      try {
        reconcile(registration, operationId, undefined, guard);
        return state.vaults.find((vault) => vault.id === id)!;
      } finally {
        installing = false;
      }
    },
    close() {
      if (installing) throw new VaultRegistryError();
      if (closed) return;
      installing = true;
      blocked = true;
      try {
        // Cleanup retains custody under the offline lease, even after live
        // authority has been revoked from previously returned ACLs.
        lifetime.retire();
        finishClose();
      } finally {
        installing = false;
      }
    },
  });
}

export type VaultRegistry = ReturnType<typeof openVaultRegistry>;
