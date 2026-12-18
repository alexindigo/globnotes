// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, join } from "@std/path";
import { HttpError } from "@pathfinder/pathfinder";
import { createHash } from "node:crypto";
import { createUuid } from "../../shared/uuid.ts";
import {
  isVaultName,
  vaultLayout,
  vaultUrls,
} from "../../shared/vault_urls.ts";
import {
  type AclState,
  type EverybodyLevel,
  isEverybodyLevel,
} from "../auth/acl.ts";
import type { AccountRepository } from "../auth/accounts.ts";
import type { InstanceAuthorityLease } from "../auth/authority.ts";
import {
  IdentityMigrationRequired,
  IdentityRecoveryError,
  legacyIdentityCheck,
} from "../auth/bootstrap.ts";
import { fields, identity, parseDenseArray, record } from "../auth/records.ts";
import type { InstanceSessions } from "../auth/sessions.ts";
import {
  type BeforeStoredPublication,
  BoundFileStore,
  ConfigBindingError,
  type StoredConfigSnapshot,
  syncStoredDirectory,
} from "../config/file_store.ts";
import { ConfigError, vaultEnvironment } from "../config/loader.ts";
import { createOwnedPublication } from "../config/owned_publication.ts";
import {
  PublicationRecoveryRequired,
  StoredConfigConflict,
} from "../config/publication_outcome.ts";
import { VaultConfigStore } from "../config/vault.ts";
import { NATIVE_SCHEDULER } from "../observed_time.ts";
import { createOperationLease } from "../operation_lease.ts";
import { PluginDataStore } from "../plugins/data.ts";
import { PluginNetworkStore } from "../plugins/network_store.ts";
import { PluginContractError } from "../plugins/contracts.ts";
import {
  type UiRegistration,
  type VaultRegistry,
  VaultRegistryError,
} from "./registry.ts";
import { matchingDirectory, observeRoot, VaultRootError } from "./layout.ts";
import type { createVaultServiceRegistry } from "./services.ts";

type Payload = {
  readonly operationId: string;
  readonly name: string;
  readonly everybodyElse: EverybodyLevel;
};
type Change =
  & Payload
  & ({ action: "create" } | { action: "adopt"; confirmation: string });
type Input = Change | { action: "status"; operationId: string };
type Phase =
  | "reserved"
  | "metadata-pending"
  | "directory"
  | "acl"
  | "published";
type Operation = Payload & {
  readonly actorId: string;
  readonly vaultId: string;
  readonly origin: UiRegistration["origin"];
  readonly phase: Phase;
  readonly folder: string;
  // These witnesses are compared, never used as paths or file contents.
  readonly folderWitness: string;
  readonly preflight: string;
  readonly compatibilityWitness: string;
  readonly metadataWitness: string | null;
  readonly aclBefore: string | null;
  readonly aclAfter: string | null;
  readonly aclPersistence: string | null;
  readonly publishedRoots?: string;
};
type Journal = {
  readonly version: 1;
  readonly operations: readonly Operation[];
};
type Runtime = Pick<
  ReturnType<typeof createVaultServiceRegistry>,
  "open" | "activate" | "status"
>;
type Checkpoint =
  | Phase
  | "mkdir"
  | "acl-staged"
  | "acl-installed"
  | "registry-installed";
const receiptFile = "vault-creation.json";
const confirmationTtlMs = 10 * 60 * 1000;
const maxConfirmations = 64;
const fieldsOfPayload = ["operationId", "name", "everybodyElse"];
const phases = [
  "reserved",
  "metadata-pending",
  "directory",
  "acl",
  "published",
] as const;
const owners = new WeakSet<VaultRegistry>();
const unavailableOperation = () =>
  new HttpError(404, "Vault creation operation not found.");
const conflict = () =>
  new HttpError(
    409,
    "Vault creation conflicts with the current operation or folder.",
  );
const metadataReconciliation = () =>
  new HttpError(
    409,
    "Vault metadata requires explicit reconciliation; restore the previously approved storage state before retrying.",
  );
const witness = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
function publishedRootsWitness(
  ...roots: [ReturnType<typeof observeRoot>, ReturnType<typeof observeRoot>]
): string | null {
  if (
    roots.some(({ readable, identity }) => !readable || identity?.ino == null)
  ) {
    return null;
  }
  return witness(roots.map(({ configured, canonical, identity }) => [
    configured,
    canonical,
    identity!.dev,
    identity!.ino,
  ]));
}
const fingerprint = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function parseVaultCreation(input: unknown): Input {
  const invalid = (): never => {
    throw new HttpError(422, "Invalid vault creation request.");
  };
  if (!record(input) || !identity(input.operationId)) return invalid();
  const { action, operationId, name, everybodyElse, confirmation } = input;
  if (action === "status" && fields(input, ["action", "operationId"])) {
    return { action, operationId };
  }
  if (
    typeof name !== "string" || !isVaultName(name) ||
    !isEverybodyLevel(everybodyElse)
  ) return invalid();
  if (action === "create" && fields(input, ["action", ...fieldsOfPayload])) {
    return { action, operationId, name, everybodyElse };
  }
  if (
    action === "adopt" && identity(confirmation) &&
    fields(input, ["action", ...fieldsOfPayload, "confirmation"])
  ) {
    return { action, operationId, name, everybodyElse, confirmation };
  }
  return invalid();
}

function readJournal(saved: StoredConfigSnapshot): Journal {
  if (saved.raw === null) return { version: 1, operations: [] };
  const invalid = (): never => {
    throw new VaultRegistryError();
  };
  const input: unknown = JSON.parse(saved.raw);
  if (
    !record(input) || !fields(input, ["version", "operations"]) ||
    input.version !== 1
  ) return invalid();
  const ids = new Set<string>(),
    vaults = new Set<string>(),
    names = new Set<string>();
  const operations = parseDenseArray(input.operations, (entry): Operation => {
    if (
      !record(entry) ||
      !fields(entry, [
        ...fieldsOfPayload,
        "actorId",
        "vaultId",
        "origin",
        "phase",
        "folder",
        "folderWitness",
        "preflight",
        "compatibilityWitness",
        "metadataWitness",
        "aclBefore",
        "aclAfter",
        "aclPersistence",
        ...(Object.hasOwn(entry, "publishedRoots") ? ["publishedRoots"] : []),
      ])
    ) return invalid();
    const {
      operationId,
      name,
      everybodyElse,
      actorId,
      vaultId,
      origin,
      phase,
      folder,
      folderWitness,
      preflight,
      compatibilityWitness,
      metadataWitness,
      aclBefore,
      aclAfter,
      aclPersistence,
      publishedRoots,
    } = entry;
    if (
      !identity(operationId) || !identity(actorId) || !identity(vaultId) ||
      typeof name !== "string" || !isVaultName(name) ||
      !isEverybodyLevel(everybodyElse) ||
      (origin !== "created" && origin !== "adopted") || !phases.some((p) =>
        p === phase
      ) ||
      typeof folder !== "string" || !fingerprint(folderWitness) ||
      !fingerprint(preflight) || !fingerprint(compatibilityWitness) ||
      (phase === "reserved"
        ? aclBefore !== null || aclAfter !== null || metadataWitness !== null
        : !fingerprint(aclBefore) || !fingerprint(aclAfter) ||
          !fingerprint(metadataWitness)) ||
      (phase === "acl" || phase === "published"
        ? !fingerprint(aclPersistence)
        : aclPersistence !== null &&
          (phase !== "directory" || !fingerprint(aclPersistence))) ||
      (Object.hasOwn(entry, "publishedRoots") &&
        ((phase !== "acl" && phase !== "published") ||
          !fingerprint(publishedRoots))) ||
      ids.has(operationId) || vaults.has(vaultId) || names.has(name)
    ) return invalid();
    ids.add(operationId);
    vaults.add(vaultId);
    names.add(name);
    return Object.freeze({
      operationId,
      name,
      everybodyElse,
      actorId,
      vaultId,
      origin,
      phase: phase as Phase,
      folder,
      folderWitness,
      preflight,
      compatibilityWitness,
      metadataWitness,
      aclBefore,
      aclAfter,
      aclPersistence,
      ...(publishedRoots === undefined ? {} : { publishedRoots }),
    }) as Operation;
  }, invalid);
  return Object.freeze({ version: 1, operations: Object.freeze(operations) });
}

function uiFolder(path: string) {
  try {
    const result = observeRoot(path);
    if (!result.binding || (result.identity && !result.readable)) {
      throw new Deno.errors.PermissionDenied("Cannot inspect vault folder");
    }
    if (
      result.binding.nodes.some((node) =>
        node.location === path && node.identity?.kind === "link"
      )
    ) {
      throw new ConfigBindingError("Expected an ordinary directory");
    }
    return result;
  } catch (error) {
    if (error instanceof ConfigBindingError) {
      throw new HttpError(
        409,
        "Vault destination is not an ordinary directory.",
      );
    }
    throw error;
  }
}

function samePayload(a: Payload, b: Payload) {
  return a.operationId === b.operationId && a.name === b.name &&
    a.everybodyElse === b.everybodyElse;
}

/** Construct under the registry's existing exclusive instance owner. Startup
 * validates the journal but never resumes a caller-authorized mutation. */
export function openVaultCreation(options: {
  registry: VaultRegistry;
  runtime: Runtime;
  sessions: InstanceSessions;
  env: Record<string, string>;
  metadataBase: string;
  prefix: string;
  /** Monotonic milliseconds; defaults to elapsed time in this process. */
  now?(): number;
  checkpoint?(phase: Checkpoint): void;
}) {
  const { registry, runtime, sessions, metadataBase, prefix, checkpoint } =
    options;
  const now = options.now ?? NATIVE_SCHEDULER.now;
  const env = { ...options.env };
  const { accounts } = sessions;
  registry.assertAccounts(accounts);
  if (owners.has(registry)) throw new VaultRegistryError();
  const file = join(registry.instancePath, receiptFile);
  let delivered: StoredConfigSnapshot | undefined;
  const publication = createOwnedPublication<Journal>(file, (_value, saved) => {
    delivered = saved;
    return undefined;
  });
  let saved = publication.capture(),
    journal = readJournal(saved),
    blocked = false,
    mutating = false;
  registry.assertWithinInstance(saved, receiptFile);
  if (saved.raw !== null) publication.confirmDurable(saved);
  for (const entry of journal.operations) {
    if (entry.folder !== registry.uiPaths(entry.name).folder) {
      throw new VaultRegistryError();
    }
  }
  const confirmations = new Map<string, {
    payload: Payload;
    actorId: string;
    token: string;
    witness: string;
    expiresAt: number;
  }>();
  owners.add(registry);

  function assertCurrent() {
    registry.identityLease.assertCurrent();
    registry.assertWithinInstance(saved, receiptFile);
    if (blocked) throw new VaultRegistryError();
    publication.assertUnchanged(saved);
  }
  function persist(
    next: Operation,
    guard: () => void,
    point: Checkpoint = next.phase,
  ) {
    const operations = journal.operations.filter((p) =>
      p.operationId !== next.operationId
    );
    if (
      operations.some((p) => p.vaultId === next.vaultId || p.name === next.name)
    ) throw conflict();
    const value = { version: 1 as const, operations: [...operations, next] };
    const scope = createOperationLease("live", [() => {
      guard();
      assertCurrent();
    }], [registry.identityLease]);
    delivered = undefined;
    try {
      const receipt = publication.prepare(value, saved, scope.lease).publish();
      if (!delivered || receipt.state !== "committed") {
        throw new PublicationRecoveryRequired(receipt);
      }
      if (receipt.destinationPending) publication.confirmDurable(delivered);
      saved = delivered;
      journal = value;
    } catch (cause) {
      if (delivered) blocked = true;
      throw cause;
    } finally {
      scope.retire();
    }
    checkpoint?.(point);
    return next;
  }
  function find(operationId: string, actorId: string) {
    assertCurrent();
    const entry = journal.operations.find((p) => p.operationId === operationId);
    if (entry && entry.actorId !== actorId) throw unavailableOperation();
    return entry;
  }
  function registration(entry: Operation) {
    const snapshot = registry.snapshot();
    const record = snapshot.active.find(({ record }) =>
      record.id === entry.vaultId
    )?.record;
    if (
      record &&
      (record.name !== entry.name || record.origin !== entry.origin ||
        record.notes.configured !== entry.folder)
    ) throw new VaultRegistryError();
    const layout = vaultLayout(
      snapshot.active.map(({ record }) => record),
      snapshot.revision,
    );
    return { record, layout };
  }
  function matchesRecordedRoots(entry: Operation): boolean {
    const notes = observeRoot(entry.folder, true);
    const metadata = observeRoot(registry.uiPaths(entry.name).metadata, true);
    if (entry.publishedRoots !== undefined) {
      return publishedRootsWitness(notes, metadata) === entry.publishedRoots;
    }
    // Older receipts recorded only the strict evidence hash. Do not learn a
    // directory identity from the current path without that original proof.
    return notes.readable && witness(notes) === entry.folderWitness &&
      metadata.readable && witness(metadata) === entry.metadataWitness;
  }
  function result(operationId: string, actorId: string) {
    const entry = find(operationId, actorId);
    if (!entry) throw unavailableOperation();
    const { record, layout } = registration(entry);
    if (entry.phase === "published" && !record) throw new VaultRegistryError();
    const current = record && runtime.status(record.id);
    // Service status is cached. The receipt must reflect the recorded storage
    // at delivery even if an old bundle is still active for the same ID.
    const rootsCurrent = !!record && matchesRecordedRoots(entry);
    const active = rootsCurrent && current?.state === "active";
    const reason = !rootsCurrent
      ? "storage_unavailable"
      : current?.state === "unavailable"
      ? current.reason
      : "services_not_active";
    return {
      operationId,
      status: !record
        ? "pending"
        : active
        ? "available"
        : "registered_unavailable",
      effects: {
        directory: entry.phase !== "reserved",
        acl: entry.phase === "acl" || entry.phase === "published",
        registered: !!record,
        available: active,
      },
      layoutRevision: layout.revision,
      ...(record
        ? {
          vaultId: record.id,
          canonicalUrl: vaultUrls(prefix, layout, record.name).note(),
          ...(!active ? { reason } : {}),
        }
        : {}),
    };
  }
  function inspect(
    name: string,
    origin: UiRegistration["origin"],
    id: string | undefined,
    folder: ReturnType<typeof uiFolder>,
  ) {
    const paths = registry.uiPaths(name);
    const compatibility = legacyIdentityCheck(
      {
        notesPath: paths.folder,
        statePath: paths.metadata,
        instancePath: registry.instancePath,
      },
      metadataBase,
      true,
    );
    function readCompatibility(): string {
      if (compatibility()) throw new IdentityMigrationRequired();
      const { persistence } = new VaultConfigStore(
        name,
        join(paths.metadata, "config.toml"),
        { env: vaultEnvironment(name, env) },
      ).capture();
      // Preparing a fresh ACL may create an absent metadata directory.
      // The directory is witnessed separately; absence of config stays absence.
      const config = persistence.raw === null
        ? [persistence.binding.configured, persistence.binding.target]
        : persistence;
      return witness([
        config,
        PluginDataStore.inspectState(paths.metadata),
        PluginNetworkStore.inspectState(paths.metadata),
      ]);
    }
    try {
      const candidate = registry.inspectUi(
        name,
        origin,
        id,
        !folder.identity,
      );
      const compatibilityWitness = readCompatibility();
      const policy = candidate.acl?.capture();
      if (
        policy &&
        dirname(policy.persistence.binding.target) !==
          candidate.binding.metadata.canonical
      ) {
        throw new VaultRegistryError();
      }
      const preflight = witness([
        folder,
        candidate.binding.metadata,
        policy?.persistence,
        compatibilityWitness,
      ]);
      return {
        candidate,
        policy,
        preflight,
        compatibilityWitness,
        metadataWitness: witness(candidate.metadataWitness),
        witness: witness([registry.snapshot().revision, preflight]),
        assertCompatible(expected = compatibilityWitness) {
          if (readCompatibility() !== expected) {
            throw new StoredConfigConflict();
          }
        },
      };
    } catch (error) {
      if (error instanceof IdentityMigrationRequired) {
        throw new HttpError(409, "Vault requires explicit v2 import.");
      }
      if (
        error instanceof ConfigError || error instanceof PluginContractError ||
        error instanceof IdentityRecoveryError ||
        error instanceof VaultRegistryError
      ) {
        throw new HttpError(
          409,
          "Vault state requires reconciliation before adoption.",
        );
      }
      throw error;
    }
  }
  function checkActor(admission: InstanceAuthorityLease) {
    admission.assertCurrent();
    const actor = admission.principal;
    if (
      admission.operation !== "createVault" || actor.kind !== "account" ||
      actor.passwordChangeRequired
    ) {
      throw new HttpError(
        403,
        "Vault creation requires an unrestricted account.",
      );
    }
    sessions.assertCurrent(actor);
    return actor;
  }
  function afterAcl(before: AclState, operation: Operation): AclState {
    return {
      ...before,
      revision: before.revision + 1,
      updateId: operation.operationId,
      updateActorId: operation.actorId,
      everybody: before.revision ? before.everybody : operation.everybodyElse,
      grants: { ...before.grants, [operation.actorId]: "admin" },
    };
  }
  function ensureFree(payload: Payload, folder: ReturnType<typeof uiFolder>) {
    const ours = observeRoot(registry.uiPaths(payload.name).metadata);
    function assertDifferent(
      a: ReturnType<typeof observeRoot>,
      b: ReturnType<typeof observeRoot>,
    ) {
      if (!a.binding || !b.binding) {
        throw new Deno.errors.PermissionDenied(
          "Cannot inspect vault reservation",
        );
      }
      if (
        a.canonical === b.canonical || a.identity && b.identity &&
          a.identity.ino !== null && a.identity.ino === b.identity.ino &&
          a.identity.dev === b.identity.dev
      ) throw conflict();
    }
    for (const p of journal.operations) {
      if (p.operationId === payload.operationId || p.phase === "published") {
        continue;
      }
      const paths = registry.uiPaths(p.name);
      assertDifferent(folder, observeRoot(paths.folder));
      assertDifferent(ours, observeRoot(paths.metadata));
    }
    if (registry.snapshot().vaults.some((v) => v.name === payload.name)) {
      throw conflict();
    }
  }
  function confirmAdoption(
    payload: Payload,
    actorId: string,
    evidence: string,
    issuedAt: number,
  ): string {
    const issued = confirmations.get(payload.operationId);
    if (
      issued?.actorId === actorId && samePayload(issued.payload, payload) &&
      issued.witness === evidence && issued.expiresAt > issuedAt
    ) return issued.token;
    const token = createUuid();
    // Replacing the evidence issues a fresh token at the back of the queue.
    confirmations.delete(payload.operationId);
    if (confirmations.size >= maxConfirmations) {
      const oldest = confirmations.keys().next();
      if (!oldest.done) confirmations.delete(oldest.value);
    }
    confirmations.set(payload.operationId, {
      payload,
      actorId,
      token,
      witness: evidence,
      expiresAt: issuedAt + confirmationTtlMs,
    });
    return token;
  }
  function resume(
    input: Change,
    actorId: string,
    accounts: AccountRepository,
    guard: () => void,
  ) {
    const { operationId, name, everybodyElse } = input;
    const payload = { operationId, name, everybodyElse };
    const observedAt = now();
    for (const [id, confirmation] of confirmations) {
      if (confirmation.expiresAt > observedAt) break;
      confirmations.delete(id);
    }
    let entry = find(operationId, actorId);
    const issued = confirmations.get(operationId);
    if (
      entry && !samePayload(entry, input) ||
      issued &&
        (issued.actorId !== actorId || !samePayload(issued.payload, input))
    ) throw conflict();
    if (entry && registration(entry).record) {
      if (entry.phase !== "acl" && entry.phase !== "published") {
        throw new VaultRegistryError();
      }
      if (entry.phase !== "published") {
        entry = persist({ ...entry, phase: "published" }, guard);
      }
      return entry;
    }
    const { folder: path, metadata } = registry.uiPaths(name);
    let folder = uiFolder(path);
    ensureFree(payload, folder);
    const assertFolder = (expected: string) => {
      guard();
      if (witness(uiFolder(path)) !== expected) {
        throw new StoredConfigConflict();
      }
    };
    if (
      entry &&
      (entry.folder !== path ||
        entry.phase !== "reserved" && entry.folderWitness !== witness(folder))
    ) throw conflict();

    if (
      folder.identity &&
      (!entry || entry.phase === "reserved" && entry.origin === "created")
    ) {
      // No durable claim in the inspection-only lane. An exclusive mkdir
      // whose receipt was lost has the same safe outcome as an intervening
      // external mkdir: require confirmation instead of inferring ownership.
      const evidence = inspect(
        name,
        "adopted",
        entry?.vaultId ?? undefined,
        folder,
      );
      if (input.action === "create") {
        return {
          operationId,
          status: "adoption_required" as const,
          name,
          confirmation: confirmAdoption(
            payload,
            actorId,
            evidence.witness,
            now(),
          ),
        };
      }
      if (
        !issued || input.confirmation !== issued.token ||
        issued.witness !== evidence.witness || issued.expiresAt <= now()
      ) throw conflict();
      const folderWitness = witness(folder);
      entry = persist({
        ...payload,
        actorId,
        vaultId: evidence.candidate.binding.id,
        origin: "adopted",
        phase: "reserved",
        folder: path,
        folderWitness,
        preflight: evidence.preflight,
        compatibilityWitness: evidence.compatibilityWitness,
        metadataWitness: null,
        aclBefore: null,
        aclAfter: null,
        aclPersistence: null,
      }, () => {
        assertFolder(folderWitness);
        evidence.assertCompatible();
        evidence.candidate.assertCurrent();
      });
      confirmations.delete(operationId);
    } else if (!entry) {
      if (input.action !== "create") throw conflict();
      const evidence = inspect(name, "created", undefined, folder);
      const folderWitness = witness(folder);
      entry = persist({
        ...payload,
        actorId,
        vaultId: evidence.candidate.binding.id,
        origin: "created",
        phase: "reserved",
        folder: path,
        folderWitness,
        preflight: evidence.preflight,
        compatibilityWitness: evidence.compatibilityWitness,
        metadataWitness: null,
        aclBefore: null,
        aclAfter: null,
        aclPersistence: null,
      }, () => {
        assertFolder(folderWitness);
        evidence.candidate.assertCurrent();
        evidence.assertCompatible();
      });
      confirmations.delete(operationId);
    }
    if (!entry) throw conflict();
    if (entry.phase === "reserved") {
      if (entry.origin === "created" && uiFolder(path).identity) {
        return resume(input, actorId, accounts, guard);
      }
      assertFolder(entry.folderWitness);
      const approved = inspect(name, entry.origin, entry.vaultId, folder);
      if (approved.preflight !== entry.preflight) throw conflict();
      if (!folder.identity) {
        if (entry.origin !== "created" || input.action !== "create") {
          throw conflict();
        }
        try {
          Deno.mkdirSync(path, { mode: 0o700 });
        } catch (error) {
          if (error instanceof Deno.errors.AlreadyExists) {
            return resume(input, actorId, accounts, guard);
          }
          throw error;
        }
        folder = uiFolder(path);
        if (!folder.identity) throw new StoredConfigConflict();
        checkpoint?.("mkdir");
      }
      const folderWitness = witness(folder);
      assertFolder(folderWitness);
      syncStoredDirectory(folder.canonical, dirname(folder.canonical));
      const evidence = inspect(name, entry.origin, entry.vaultId, folder);
      // For adoption the preflight includes the approved ACL's binding and
      // bytes. Only a newly created folder can acquire a fresh preflight here.
      if (
        entry.origin === "adopted" && evidence.preflight !== approved.preflight
      ) {
        throw conflict();
      }
      const policy = evidence.policy!;
      const { compatibilityWitness } = entry;
      entry = persist({
        ...entry,
        phase: evidence.candidate.metadataWitness.identity
          ? "directory"
          : "metadata-pending",
        folderWitness,
        metadataWitness: evidence.metadataWitness,
        aclBefore: witness([policy.value, policy.persistence]),
        aclAfter: witness(afterAcl(policy.value, entry)),
      }, () => {
        assertFolder(folderWitness);
        evidence.assertCompatible(compatibilityWitness);
        // Keep the same exact ACL checked by preflight through journal commit.
        evidence.candidate.assertCurrent();
      });
    }
    if (
      entry.phase !== "metadata-pending" &&
      entry.phase !== "directory" && entry.phase !== "acl"
    ) {
      throw new VaultRegistryError();
    }
    assertFolder(entry.folderWitness);
    if (
      entry.phase === "metadata-pending" &&
      witness(observeRoot(metadata, true)) !== entry.metadataWitness
    ) throw metadataReconciliation();
    const evidence = inspect(name, entry.origin, entry.vaultId, folder);
    const { acl } = evidence.candidate;
    const policy = evidence.policy;
    if (!acl || !policy) throw new VaultRegistryError();
    let before = policy;
    function assertApproved(operation: Operation) {
      assertFolder(operation.folderWitness);
      const root = observeRoot(metadata, true);
      if (witness(root) !== operation.metadataWitness) {
        throw metadataReconciliation();
      }
      evidence.assertCompatible(operation.compatibilityWitness);
      return root;
    }
    const metadataBefore = assertApproved(entry);
    if (
      entry.phase === "metadata-pending" ||
      entry.phase === "directory" && !metadataBefore.identity
    ) {
      // No ACL candidate may be staged until the metadata root has its own
      // durable witness. An unrecorded mkdir is not ownership evidence.
      if (
        metadataBefore.identity || before.persistence.raw !== null ||
        witness([before.value, before.persistence]) !== entry.aclBefore
      ) throw metadataReconciliation();
      acl.prepareParents(false);
      const prepared = acl.capture();
      const root = observeRoot(metadata);
      const parent = prepared.persistence.binding.nodes.find((node) =>
        node.location === dirname(prepared.persistence.binding.target)
      )?.identity ?? null;
      if (!root.readable || !matchingDirectory(root.identity, parent)) {
        throw metadataReconciliation();
      }
      const preparedDirectory = {
        ...entry,
        phase: "directory" as const,
        metadataWitness: witness(root),
        aclBefore: witness([prepared.value, prepared.persistence]),
      };
      entry = persist(preparedDirectory, () => {
        assertApproved(preparedDirectory);
        acl.assertUnchanged(prepared);
      });
      before = prepared;
    }
    const active = entry;
    if (witness(before.value) !== entry.aclAfter) {
      if (
        entry.phase !== "directory" ||
        witness([before.value, before.persistence]) !== entry.aclBefore
      ) throw conflict();
      const final = () => assertApproved(entry!);
      const stage: BeforeStoredPublication = (preimage, installed) => {
        if (witness([before.value, preimage]) !== active.aclBefore) {
          throw new StoredConfigConflict();
        }
        const staged = {
          ...active,
          aclPersistence: witness(installed),
        };
        entry = persist(staged, () => {
          assertApproved(staged);
          acl.assertUnchanged(before);
        }, "acl-staged");
        return undefined;
      };
      if (before.persistence.raw === null) {
        const actor = accounts.byId(actorId);
        if (!actor) throw unavailableOperation();
        acl.initializeForCreator(
          actor,
          everybodyElse,
          before,
          final,
          operationId,
          stage,
        );
      } else {
        const { everybody, grants } = afterAcl(before.value, entry);
        acl.save(
          { everybody, grants },
          before,
          {
            updateId: operationId,
            actorId,
          },
          final,
          stage,
        );
      }
    }
    const after = acl.capture();
    if (witness(after.value) !== entry.aclAfter) throw new VaultRegistryError();
    if (entry.aclPersistence !== witness(after.persistence)) {
      throw conflict();
    }
    const guardAcl = () => {
      assertApproved(entry!);
      acl.assertUnchanged(after);
    };
    guardAcl();
    new BoundFileStore(after.persistence.binding.configured).confirmDurable(
      after.persistence,
    );
    if (entry.phase === "directory") {
      checkpoint?.("acl-installed");
      const publishedRoots = publishedRootsWitness(
        folder,
        assertApproved(entry),
      );
      if (publishedRoots === null) throw conflict();
      entry = persist({ ...entry, phase: "acl", publishedRoots }, guardAcl);
    }
    registry.register(
      { name, id: entry.vaultId, origin: entry.origin },
      operationId,
      registry.snapshot().revision,
      guardAcl,
    );
    checkpoint?.("registry-installed");
    return persist({ ...entry, phase: "published" }, guard);
  }

  const executing = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  async function execute(
    input: Input,
    admission: InstanceAuthorityLease,
    signal: AbortSignal,
  ) {
    const actor = checkActor(admission);
    const guard = () => {
      signal.throwIfAborted();
      checkActor(admission);
      assertCurrent();
    };
    const read = () => {
      guard();
      return result(input.operationId, actor.accountId);
    };
    if (input.action === "status") return { body: read(), read };
    guard();
    if (mutating) throw conflict();
    mutating = true;
    let resumed: ReturnType<typeof resume>;
    try {
      resumed = resume(input, actor.accountId, accounts, guard);
    } catch (error) {
      if (
        error instanceof StoredConfigConflict ||
        error instanceof VaultRootError
      ) throw conflict();
      throw error;
    } finally {
      mutating = false;
    }
    if ("confirmation" in resumed) {
      const body = resumed;
      return {
        body,
        read: () => {
          guard();
          return body;
        },
      };
    }
    // Bundle acquisition is downstream of durable registration. Its failure
    // is availability, not authority to delete anything or repeat ACL setup.
    const current = runtime.status(resumed.vaultId);
    const retryable = current?.state === "unavailable" &&
      (current.reason === "open_failed" ||
        current.reason === "storage_unavailable" ||
        current.reason === "activation_failed");
    if (
      (current?.state === "registered" || current?.state === "open" ||
        retryable) &&
      matchesRecordedRoots(resumed)
    ) {
      try {
        // open owns the retirement fence, including failed activation cleanup.
        if (
          await runtime.open(resumed.vaultId) &&
          runtime.status(resumed.vaultId)?.state === "open" &&
          matchesRecordedRoots(resumed)
        ) {
          await runtime.activate(resumed.vaultId);
        }
      } catch {
        // The service owner retains runtime failures and enforces retirement.
        // Registration is already durable; the guarded read reports availability.
      }
    }
    return { body: read(), read };
  }
  return Object.freeze({
    execute(...args: Parameters<typeof execute>) {
      if (closing) throw new VaultRegistryError();
      const job = execute(...args);
      executing.add(job);
      const remove = () => executing.delete(job);
      job.then(remove, remove);
      return job;
    },
    close() {
      return closing ??= Promise.allSettled(executing).then(() => {
        confirmations.clear();
        owners.delete(registry);
      });
    },
  });
}

export type VaultCreation = ReturnType<typeof openVaultCreation>;
