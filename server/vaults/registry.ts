// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute, join, resolve } from "@std/path";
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
  type StoredConfigSnapshot,
} from "../config/file_store.ts";
import { createOwnedPublication } from "../config/owned_publication.ts";
import {
  instanceMetadataPath,
  isVaultName,
  vaultMetadataPath,
} from "../config/paths.ts";
import {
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
  observeRoot,
  type RootBinding,
  type VaultRootEntry,
  vaultRootPolicy,
  VaultTopology,
} from "./roots.ts";

export class VaultRegistryError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "Invalid or conflicting vault registry state; operator review required.",
      options,
    );
  }
}

export interface VaultRecord extends VaultRootEntry {
  readonly name: string;
  readonly origin: "declaration" | "created" | "adopted" | "single-vault";
  readonly state: "active" | "inactive";
}
interface RegistryState {
  readonly version: 1;
  readonly revision: number;
  readonly updateId: string | null;
  readonly vaults: readonly VaultRecord[];
}

const empty: RegistryState = Object.freeze({
  version: 1,
  revision: 0,
  updateId: null,
  vaults: Object.freeze([]),
});
const owners = new Set<string>();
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
  const ids = new Set<string>(),
    names = new Set<string>(),
    roots = new Set<string>();
  const vaults = parseDenseArray(input.vaults, (entry): VaultRecord => {
    if (
      !record(entry) ||
      !fields(entry, ["id", "name", "notes", "metadata", "origin", "state"]) ||
      !identity(entry.id) || typeof entry.name !== "string" ||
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
    const notes = pathBinding(entry.notes),
      metadata = pathBinding(entry.metadata);
    if (roots.has(notes.canonical)) return invalid();
    ids.add(id);
    names.add(name);
    roots.add(notes.canonical);
    return Object.freeze({ id, name, notes, metadata, origin, state });
  }, invalid);
  return Object.freeze({
    version: 1,
    revision: input.revision,
    updateId: input.updateId,
    vaults: Object.freeze(vaults),
  });
}

function readRegistry(saved: StoredConfigSnapshot) {
  try {
    return saved.raw === null ? empty : validateRegistry(JSON.parse(saved.raw));
  } catch (cause) {
    throw new VaultRegistryError({ cause });
  }
}

function matchesSavedBinding(
  root: ReturnType<typeof observeRoot>,
  saved: RootBinding,
): boolean {
  // A failed observation has no canonical evidence; only the previously
  // registered spelling can keep its reservation without that evidence.
  return root.binding
    ? matchesObservedRoot(saved.canonical, root)
    : root.configured === saved.configured;
}

function observedBinding(
  root: ReturnType<typeof observeRoot>,
  before?: RootBinding,
): RootBinding {
  if (before && !matchesSavedBinding(root, before)) {
    throw new VaultRegistryError();
  }
  return Object.freeze({
    configured: root.configured,
    canonical: before?.canonical ?? root.canonical,
  });
}

type UiRegistration = {
  readonly name: string;
  readonly id: string;
  readonly origin: "created" | "adopted";
};

/** Prepared composition only; the caller owns the existing exclusive instance
 * lock (including recovery custody) for the entire lifetime of this registry. */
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
  if (
    accounts.root !== instance ||
    [...owners].some((owner) =>
      directoryRelative(owner, physical, true) !== null
    )
  ) {
    throw new VaultRegistryError();
  }
  const entries = structuredClone(config.vaults.entries);
  const legacy = singleVaultPaths(config);
  const lifetime = createOperationLease("live", [() => undefined], [offline]);
  const filename = join(instance, "vaults.json");
  let saved: StoredConfigSnapshot,
    state: RegistryState,
    topology: VaultTopology;
  let installing = false, blocked = false, closed = false;
  type ActiveVault = {
    readonly record: VaultRecord;
    readonly available: boolean;
    readonly acl: AclRepository | null;
  };
  let active: readonly ActiveVault[] = [];
  // The installer only captures the exact native commit receipt. Public state
  // is not installed until directory durability has been confirmed.
  let delivered: StoredConfigSnapshot | undefined;
  const publication = createOwnedPublication<RegistryState>(
    filename,
    (_value, persistence) => {
      delivered = persistence;
      return undefined;
    },
  );
  const withinOwner = (snapshot: StoredConfigSnapshot) => {
    if (
      physicalStateRoot(instance) !== physical ||
      snapshot.binding.target !== join(physical, "vaults.json")
    ) throw new VaultRegistryError();
  };
  function assertLive() {
    lifetime.lease.assertCurrent();
    if (installing || blocked || closed) throw new VaultRegistryError();
    publication.assertUnchanged(saved);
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
    if (before && id !== undefined && id !== before.id) {
      throw new VaultRegistryError();
    }
    const aclFile = new BoundFileStore(join(statePath, "access.json"));
    // Only probe policy for paths we can consult. An inaccessible notes root
    // never causes an in-tree metadata directory to be created to replace it.
    let aclBefore: StoredConfigSnapshot | undefined;
    try {
      aclBefore = aclFile.capture();
    } catch (error) {
      if (
        !(error instanceof Deno.errors.NotFound ||
          error instanceof Deno.errors.PermissionDenied) || notes.readable
      ) throw error;
    }
    let selected = before?.id ?? id;
    if (aclBefore?.raw !== undefined && aclBefore.raw !== null) {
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
    });
    const existing = active.find(({ record }) =>
      record.id === binding.id &&
      record.metadata.configured === binding.metadata.configured
    );
    const acl = notes.readable && aclBefore
      ? existing?.acl ??
        new AclRepository(statePath, binding.id, {
          accounts,
          declaredAdmin: entries[name]?.admin,
        })
      : null;
    const aclSnapshot = acl?.capture();
    if (
      aclSnapshot &&
      JSON.stringify(aclSnapshot.persistence) !== JSON.stringify(aclBefore)
    ) throw new StoredConfigConflict();
    return {
      binding,
      available: notes.readable && acl !== null,
      acl,
      assertCurrent() {
        if (aclBefore) aclFile.assertUnchanged(aclBefore);
      },
    };
  }

  function reconcile(
    imported?: { id: string; assertUnchanged(): void },
    ui?: UiRegistration,
    updateId?: string,
  ) {
    const records = new Map(state.vaults.map((vault) => [vault.name, vault]));
    const candidates = new Map<string, ReturnType<typeof prepareRecord>>();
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
    if (imported) {
      add("globnotes", legacy.notesPath, "single-vault", imported.id);
    }
    if (ui) {
      add(ui.name, join(base, ui.name), ui.origin, ui.id);
      if (!candidates.get(ui.name)?.available) throw new VaultRegistryError();
    }
    for (const [name, { path }] of Object.entries(entries)) {
      const old = records.get(name);
      if (old && old.origin !== "declaration") {
        const declared = observeRoot(path);
        if (!matchesSavedBinding(declared, old.notes)) {
          throw new VaultRegistryError();
        }
        if (!candidates.has(name)) add(name, old.notes.configured, old.origin);
      } else add(name, path, "declaration");
    }
    for (const old of records.values()) {
      if (candidates.has(old.name)) continue;
      if (old.origin === "declaration") {
        records.set(old.name, Object.freeze({ ...old, state: "inactive" }));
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
    const future = new VaultTopology(
      next.revision,
      instance,
      next.vaults,
      !metadata,
    );
    if (changed) {
      const operation = createOperationLease("live", [() => {
        withinOwner(saved);
        imported?.assertUnchanged();
        future.assertUnchanged();
        for (const candidate of candidates.values()) candidate.assertCurrent();
        return undefined;
      }], [lifetime.lease]);
      delivered = undefined;
      try {
        const receipt = publication.prepare(next, saved, operation.lease)
          .publish();
        if (receipt.state !== "committed" || !delivered) {
          throw new PublicationRecoveryRequired(receipt);
        }
        if (receipt.destinationPending) {
          try {
            publication.confirmDurable(delivered);
          } catch (cause) {
            throw new PublicationRecoveryRequired({
              ...receipt,
              state: "recovery-required",
            }, { cause });
          }
        }
        saved = delivered;
      } catch (error) {
        if (delivered) blocked = true;
        throw error;
      } finally {
        operation.retire();
      }
    }
    active = Object.freeze(
      [...candidates.values()].sort((a, b) =>
        a.binding.name.localeCompare(b.binding.name)
      ).map(({ binding, available, acl }) =>
        Object.freeze({ record: binding, available, acl })
      ),
    );
    state = next;
    topology = future;
  }

  owners.add(physical);
  try {
    installing = true;
    saved = publication.capture();
    withinOwner(saved);
    state = readRegistry(saved);
    if (saved.raw !== null) publication.confirmDurable(saved);
    let imported: ReturnType<typeof captureSingleVaultBinding> | undefined;
    if (!state.vaults.some((vault) => vault.origin === "single-vault")) {
      const captured = captureSingleVaultBinding(
        instance,
        lifetime.lease.assertCurrent,
      );
      if (captured.value) {
        const id = captured.value.id;
        const registered = state.vaults.find((vault) =>
          vault.name === "globnotes"
        );
        if (
          state.vaults.some((vault) =>
            vault.name !== "globnotes" && vault.id === id
          ) || registered && (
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
        ) throw new VaultRegistryError();
        captured.bind(join(legacy.statePath, "access.json"));
        // Same legacy custody and destination as active v3.0.x startup.
        // Recovery can outlive this failed open, so attach only to the lock.
        const replay = createOperationLease("live", [() => {
          captured.assertUnchanged();
          return undefined;
        }], [offline]);
        let retained = false;
        try {
          openIdentityTransaction(
            accounts,
            legacy.statePath,
            replay.lease,
            authority,
            id,
            {
              retain(transaction) {
                retained = true;
                retainIdentityRecovery(transaction, replay.retire);
              },
            },
          )?.close();
        } finally {
          if (!retained) replay.retire();
        }
        imported = captured;
      }
    }
    reconcile(
      imported?.value
        ? { id: imported.value.id, assertUnchanged: imported.assertUnchanged }
        : undefined,
    );
  } catch (error) {
    lifetime.retire();
    owners.delete(physical);
    throw error;
  } finally {
    installing = false;
  }

  return Object.freeze({
    snapshot() {
      assertLive();
      return Object.freeze({ ...state, active });
    },
    roots(id: string) {
      return vaultRootPolicy(id, () => {
        assertLive();
        return topology;
      });
    },
    /** Only a prepared host operation may call this; the user workflow and
     * actor-bound journal are intentionally not implemented here. */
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
        (origin !== "created" && origin !== "adopted") || !identity(operationId)
      ) return invalid();
      const existing = state.vaults.find((vault) => vault.name === name);
      if (
        state.updateId === operationId && existing?.id === id &&
        existing.origin === origin
      ) return existing;
      if (
        existing || state.updateId === operationId ||
        state.revision !== expectedRevision
      ) throw new StoredConfigConflict();
      installing = true;
      try {
        reconcile(undefined, registration, operationId);
        return state.vaults.find((vault) => vault.id === id)!;
      } finally {
        installing = false;
      }
    },
    close() {
      if (installing) throw new VaultRegistryError();
      if (closed) return;
      closed = true;
      lifetime.retire();
      owners.delete(physical);
    },
  });
}
