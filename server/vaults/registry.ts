// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, isAbsolute, join, resolve } from "@std/path";
import { createUuid } from "../../shared/uuid.ts";
import {
  AclRepository,
  assertKnownAclGrantees,
  validateAcl,
} from "../auth/acl.ts";
import type { AccountRepository } from "../auth/accounts.ts";
import { openIdentityTransaction } from "../auth/bootstrap.ts";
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
import { createOperationLease } from "../operation_lease.ts";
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

interface UiRegistration {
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
  finishFailedOpen?: () => void;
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

function matchesSavedBinding(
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
  readonly authority: OfflineRecoveryAuthority;
  readonly retainIdentityRecovery: (
    transaction: NonNullable<ReturnType<typeof openIdentityTransaction>>,
    retireReplay: () => void,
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
    if (!existingOwner.finishFailedOpen) return invalid();
    existingOwner.finishFailedOpen();
  }

  const owner: RegistryOwner = { physical };
  const entries = structuredClone(config.vaults.entries);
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

  function withinOwner(snapshot: StoredConfigSnapshot): void {
    if (
      physicalStateRoot(instance) !== physical ||
      snapshot.binding.target !== join(physical, "vaults.json")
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
    const binding = Object.freeze({
      id: selected ?? createUuid(),
      name,
      notes: notesBinding,
      metadata: metadataBinding,
      origin: origin === "single-vault" ? origin : before?.origin ?? origin,
      state: "active" as const,
      metadataObserved,
    });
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
          declaredAdmin: entries[name]?.admin,
          lifetime: lifetime.lease,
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
    recoverIdentity(legacy.statePath, id, captured.assertUnchanged);
    return captured;
  }

  function recoverIdentity(
    statePath: string,
    id: string,
    assertCurrent: () => void,
  ): void {
    // Recovery can outlive a failed open; its lease borrows the instance
    // lock directly so the receiver can retain it with the transaction.
    const replay = createOperationLease("live", [() => {
      assertCurrent();
      return undefined;
    }], [offline]);
    let retained = false;
    function retain(
      transaction: NonNullable<ReturnType<typeof openIdentityTransaction>>,
    ) {
      retainIdentityRecovery(transaction, replay.retire);
      retained = blocked = true;
    }
    try {
      replay.lease.assertCurrent();
      const transaction = openIdentityTransaction(
        accounts,
        statePath,
        replay.lease,
        authority,
        id,
        { retain },
      );
      if (transaction) {
        try {
          transaction.close();
        } catch (error) {
          retain(transaction);
          throw error;
        }
      }
    } finally {
      if (!retained) replay.retire();
    }
  }

  function recoverImportedVault(
    vault: VaultRecord,
    captured: ReturnType<typeof captureLegacy>,
  ): void {
    const statePath = vault.metadata.configured;
    function assertCurrent(root: ReturnType<typeof observeRoot>): void {
      withinOwner(saved);
      publication.assertUnchanged(saved);
      captured.assertUnchanged();
      if (!matchesSavedBinding(root, vault.metadata)) {
        throw new VaultRootError();
      }
    }
    const root = observeRoot(statePath);
    if (!root.readable) {
      assertCurrent(root);
      const journal = new BoundFileStore(
        join(instance, "identity-transaction.json"),
      );
      const pending = journal.capture();
      if (pending.raw !== null) {
        throw new VaultRegistryError({
          message:
            `Identity transaction recovery requires vault "${vault.name}" metadata at "${statePath}". Restore access to the folder, then restart to finish recovery.`,
        });
      }
      if (
        pending.binding.target !== join(physical, "identity-transaction.json")
      ) {
        return invalid();
      }
      // Only orphan cleanup can be deferred. A published journal must settle
      // before startup can expose any part of the instance.
      journal.confirmDurable(pending);
      return;
    }
    recoverIdentity(statePath, vault.id, () => {
      assertCurrent(observeRoot(statePath));
    });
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
  ): PublicationOutcome {
    const operation = createOperationLease("live", [() => {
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
    for (const [name, { path }] of Object.entries(entries)) {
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
    if (changed) receipt = publish(next, future, candidates, imported);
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

  function prepareUi(input: UiRegistration, expectedRevision: number): void {
    assertLive();
    const { id, name, origin } = input;
    if (
      !identity(id) || typeof name !== "string" || !isVaultName(name) ||
      (origin !== "created" && origin !== "adopted") ||
      !integer(expectedRevision) || expectedRevision < 0
    ) return invalid();
    if (
      state.revision !== expectedRevision ||
      state.vaults.some((vault) => vault.name === name || vault.id === id)
    ) throw new StoredConfigConflict();
    const candidate = prepareRecord(name, join(base, name), origin, id);
    if (
      entries[name] &&
      !matchesSavedBinding(
        observeRoot(entries[name].path),
        candidate.binding.notes,
      )
    ) return invalid();
    if (!candidate.available) return invalid();
    const future = new VaultLayout(
      state.revision + 1,
      instance,
      metadata || null,
      [
        ...state.vaults,
        {
          ...candidate.binding,
          notesWitness: candidate.notesWitness,
          metadataWitness: candidate.metadataWitness,
        },
      ],
    );
    checkMetadataLocation(candidate.binding.metadata.configured);
    candidate.assertCurrent();
    future.assertUnchanged();
  }

  owners.add(owner);
  try {
    installing = true;
    saved = publication.capture();
    withinOwner(saved);
    state = readRegistry(saved);
    if (saved.raw !== null) publication.confirmDurable(saved);
    const captured = captureLegacy();
    const imported = state.vaults.find((vault) =>
      vault.origin === "single-vault"
    );
    if (imported) recoverImportedVault(imported, captured);
    reconcile(undefined, undefined, captured);
  } catch (error) {
    lifetime.retire();
    if (pendingCleanup) {
      // There is no public handle to close. Keep the exact candidate for the
      // next opener holding the instance lock; never reclaim it by pathname.
      owner.finishFailedOpen = () => {
        if (installing) return invalid();
        installing = true;
        try {
          retryCleanup();
          owners.delete(owner);
        } finally {
          installing = false;
        }
      };
    } else owners.delete(owner);
    throw error;
  } finally {
    installing = false;
  }

  return Object.freeze({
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
    protectedRoots(id: string) {
      assertLive();
      return layout.protectedRootsFor(id);
    },
    revalidate,
    /** The actor-bound creation/adoption workflow is a later step. */
    register(
      input: UiRegistration,
      operationId: string,
      expectedRevision: number,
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
        reconcile(registration, operationId);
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
        if (pendingCleanup) {
          offline.assertCurrent();
          retryCleanup();
        }
        owners.delete(owner);
        closed = true;
      } finally {
        installing = false;
      }
    },
  });
}

export type VaultRegistry = ReturnType<typeof openVaultRegistry>;
