// SPDX-License-Identifier: LGPL-3.0-only
/** Identity decisions and recovery. G1 owns every participant file effect. */
import { join, resolve } from "@std/path";
import {
  createOwnedPublication,
  createPublicationSet,
  type PublicationParticipant,
} from "../config/owned_publication.ts";
import {
  BoundFileStore,
  discardIdentityScratch,
  StoredConfigDurabilityError,
  type StoredConfigSnapshot,
} from "../config/file_store.ts";
import { PublicationRecoveryRequired } from "../config/publication_outcome.ts";
import { physicalStateRoot } from "../config/state_root.ts";
import {
  assertOperationLease,
  createOperationLease,
  type OperationLease,
} from "../operation_lease.ts";
import {
  assertOfflineRecovery,
  type OfflineRecoveryAuthority,
} from "./offline_recovery.ts";
import { type AccountIdentity, type AccountRepository } from "./accounts.ts";
import {
  type AccessLevel,
  type AclRepository,
  type AclSnapshot,
  type EverybodyLevel,
} from "./acl.ts";
import type { PreparedAccount } from "./account_credentials.ts";
import type { SessionRepository } from "./sessions.ts";
import {
  fields,
  identity,
  IdentityStateError,
  parseDenseArray,
  record,
} from "./records.ts";
import { IdentityTransactionUnavailable } from "./transaction_outcome.ts";
export { IdentityTransactionUnavailable } from "./transaction_outcome.ts";

export interface IdentityDecision {
  readonly kind: "setup" | "create-and-add";
  readonly operationId: string;
  readonly actorId: string;
  readonly vaultId: string | null;
}
export interface IdentityTransactionTarget {
  readonly acl: AclRepository;
  readonly vaultRoot: string;
  /** Live setup is allowed only for the registry's sole globnotes target. */
  readonly allowsSetup?: boolean;
  /** Old two-part setup decisions may replay under a persisted import. */
  readonly legacySetup?: boolean;
}
export type IdentityCheckpoint =
  | "staged-access"
  | "staged-signing"
  | "staged-accounts"
  | "prepared"
  | "decision-attempt"
  | "decided"
  | "published-access"
  | "published-signing"
  | "published-accounts"
  | "installed"
  | "retiring"
  | "journal-unlinked"
  | "retired";
interface Journal extends IdentityDecision {
  readonly version: 1;
  readonly phase: "prepared" | "decided";
  readonly participants: readonly unknown[];
}
type PublicationSet = ReturnType<typeof createPublicationSet>;
declare const identityParticipantsBrand: unique symbol;
export interface IdentityParticipants {
  readonly [identityParticipantsBrand]: true;
  readonly account: PublicationParticipant;
  readonly access?: PublicationParticipant;
  readonly signing?: PublicationParticipant;
  discard(): void;
}
const ownedRoots = new Set<string>();

/** Construct and recover before exposing the repositories to normal consumers.
 * Each physical root has one owner in this process. Close before reopening a
 * surviving journal under exclusive recovery authority. If the journal was
 * already unlinked, its owner must finish retirement before it can close. */
export class IdentityTransaction {
  /** A missing journal is not an admission check while a root is owned. */
  static assertUnowned(root: string): void {
    if (ownedRoots.has(physicalStateRoot(root))) {
      throw new IdentityTransactionUnavailable();
    }
  }

  static recoverOrphans(
    root: string,
    vaultRoot: string,
    authority: OfflineRecoveryAuthority,
    absent: StoredConfigSnapshot,
  ): void {
    this.assertUnowned(root);
    const offline = assertOfflineRecovery(authority, root);
    const journal = new BoundFileStore(join(root, "identity-transaction.json"));
    if (
      absent.raw !== null ||
      absent.binding.target !==
        join(physicalStateRoot(root), "identity-transaction.json")
    ) {
      throw new IdentityStateError();
    }
    // Confirm absence before discarding the evidence an interrupted retirement
    // could otherwise still need. Recheck it at every orphan-cleanup fence.
    const assertCurrent = () => {
      offline.assertCurrent();
      journal.assertUnchanged(absent);
    };
    discardIdentityScratch(root, vaultRoot, assertCurrent, [
      join(root, "accounts.json"),
      join(root, "sessions.json"),
      join(root, "single-vault.json"),
      join(vaultRoot, "access.json"),
    ], () => this.#confirm(offline, journal, absent));
  }

  /** The phase record (or its absence) must survive before it can authorize
   * the next filesystem effect. A quiet read or a successful rename is not proof. */
  static #confirm(
    lease: OperationLease<"live" | "recovery">,
    store: Pick<BoundFileStore, "confirmDurable">,
    saved: StoredConfigSnapshot,
  ): void {
    lease.assertCurrent();
    try {
      store.confirmDurable(saved);
    } catch (error) {
      if (
        !(error instanceof StoredConfigDurabilityError) || saved.raw === null
      ) throw error;
      throw new PublicationRecoveryRequired({
        operation: lease.identity,
        committed: true,
        state: "recovery-required",
        warning: "stored-durability-unconfirmed",
        destinationPending: true,
        notificationFailed: false,
      }, { cause: error });
    }
    lease.assertCurrent();
  }

  readonly #journal;
  readonly #accounts: AccountRepository;
  readonly #target: (vaultId: string) => IdentityTransactionTarget;
  readonly #assertRegistered: (vaultId: string) => void;
  readonly #setupTarget?: IdentityTransactionTarget;
  readonly #signing?: SessionRepository;
  readonly #root: string;
  readonly #physicalRoot: string;
  readonly #lease: OperationLease<"live">;
  readonly #recoveryLease: OperationLease<"live" | "recovery">;
  readonly #checkpoint: (phase: IdentityCheckpoint) => void;
  #saved: StoredConfigSnapshot;
  #unlinked?: { set: PublicationSet; phase: Journal["phase"] };
  #ready = false;
  #active = false;
  #closed = false;
  #staging = 0;
  /** Undecided reservations are retained here before discard starts. A failed
   * discard transfers cleanup to this owner even if no journal was written. */
  readonly #cleanup = new Set<(assertCurrent: () => void) => void>();
  readonly #participants = new Map<IdentityParticipants, {
    readonly decision: IdentityDecision;
    readonly target: IdentityTransactionTarget | null;
    readonly parts: readonly PublicationParticipant[];
    phase: "prepared" | "transferred" | "discarded";
  }>();
  constructor(
    accounts: AccountRepository,
    acl: AclRepository | ((vaultId: string) => IdentityTransactionTarget),
    options: {
      vaultRoot?: string;
      lease: OperationLease<"live">;
      /** For owners whose recovery custody can outlive request admission. */
      recoveryLease?: OperationLease<"recovery">;
      checkpoint?: (phase: IdentityCheckpoint) => void;
      assertRegistered?: (vaultId: string) => void;
      signing?: SessionRepository;
    },
  ) {
    const { lease, recoveryLease } = options;
    assertOperationLease(lease, "live");
    if (recoveryLease) assertOperationLease(recoveryLease, "recovery");
    this.#accounts = accounts;
    this.#signing = options.signing;
    this.#root = accounts.root;
    if (typeof acl === "function") {
      if (!options.assertRegistered) throw new IdentityStateError();
      this.#target = acl;
      this.#assertRegistered = options.assertRegistered;
    } else {
      if (!options.vaultRoot) throw new IdentityStateError();
      const target = { acl, vaultRoot: resolve(options.vaultRoot) };
      this.#setupTarget = target;
      this.#assertRegistered = (id) => {
        if (id !== target.acl.vaultId) throw new IdentityStateError();
      };
      this.#target = (id) => {
        this.#assertRegistered(id);
        return target;
      };
    }
    this.#lease = lease;
    this.#recoveryLease = recoveryLease ?? lease;
    const checkpoint = options.checkpoint?.bind(options);
    if (
      Object.prototype.toString.call(checkpoint) === "[object AsyncFunction]"
    ) {
      throw new TypeError("Identity checkpoints must be synchronous.");
    }
    this.#checkpoint = (phase) => {
      const result: unknown = checkpoint?.(phase);
      if (
        result != null &&
        typeof (result as { then?: unknown }).then === "function"
      ) {
        throw new TypeError("Identity checkpoints must be synchronous.");
      }
    };
    this.#physicalRoot = physicalStateRoot(this.#root);
    if (ownedRoots.has(this.#physicalRoot)) {
      throw new IdentityTransactionUnavailable();
    }
    ownedRoots.add(this.#physicalRoot);
    try {
      this.#journal = createOwnedPublication<Journal>(
        join(this.#root, "identity-transaction.json"),
        (_value, saved) => {
          this.#saved = saved;
          return undefined;
        },
        undefined,
        this.#root,
        "identity-scratch",
      );
      this.#saved = this.#journal.capture();
      this.#assertJournal(this.#saved);
      this.#ready = this.#saved.raw === null;
    } catch (cause) {
      ownedRoots.delete(this.#physicalRoot);
      throw cause;
    }
  }
  close(): void {
    if (this.#closed) return;
    if (
      this.#active || this.#staging || this.#participants.size ||
      this.#cleanup.size || this.#unlinked ||
      (!this.#ready && this.#saved.raw === null)
    ) throw new IdentityTransactionUnavailable();
    this.#closed = true;
    ownedRoots.delete(this.#physicalRoot);
  }
  readonly assertReady = () => {
    assertOperationLease(this.#lease, "live");
    if (this.#closed || !this.#ready || this.#active || this.#cleanup.size) {
      throw new IdentityTransactionUnavailable();
    }
    this.#journal.assertUnchanged(this.#saved);
  };
  #assertLiveCall(lease: OperationLease<"live">): void {
    assertOperationLease(lease, "live");
    this.assertReady();
  }
  get journalsInitialSigning(): boolean {
    return !!this.#signing && !this.#setupTarget;
  }
  recordProvisioningFailure(
    failure: Parameters<AccountRepository["recordProvisioningFailure"]>[0],
  ): void {
    this.#accounts.recordProvisioningFailure(
      failure,
      this.#lease,
      () => {
        this.assertReady();
        this.#assertRegistered(failure.vaultId);
      },
    );
  }
  #stage<T>(run: () => T): T {
    this.#staging++;
    try {
      return run();
    } finally {
      this.#staging--;
    }
  }
  #finishCleanup(
    release: (assertCurrent: () => void) => void,
    assertCurrent: () => void,
  ): void {
    release(assertCurrent);
    this.#cleanup.delete(release);
  }
  #discardOrRetain(
    release: (assertCurrent: () => void) => void,
    assertCurrent = this.#lease.assertCurrent,
  ): void {
    this.#cleanup.add(release);
    this.#finishCleanup(release, assertCurrent);
  }
  #discardParts(parts: readonly PublicationParticipant[]): unknown[] {
    const errors: unknown[] = [];
    for (const part of parts) {
      try {
        this.#discardOrRetain(() => part.discard());
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }
  /** Register participants by asking this transaction's exact repositories.
   * A matching pathname is not provenance for another repository's installer. */
  prepareInitial(
    prepared: Readonly<
      { prepared: PreparedAccount; identity: AccountIdentity }
    >,
    everybody: EverybodyLevel,
    expected: AclSnapshot,
    lease: OperationLease<"live">,
    operationId: string,
  ): IdentityParticipants {
    this.#assertLiveCall(lease);
    return this.#stage(() =>
      this.#prepareInitial(prepared, everybody, expected, lease, operationId)
    );
  }
  #prepareInitial(
    { prepared, identity: creator }: Readonly<
      { prepared: PreparedAccount; identity: AccountIdentity }
    >,
    everybody: EverybodyLevel,
    expected: AclSnapshot,
    lease: OperationLease<"live">,
    operationId: string,
  ): IdentityParticipants {
    const target = this.#target(expected.value.vaultId);
    const signing = this.journalsInitialSigning ? this.#signing : undefined;
    if (
      (!this.#setupTarget && (!target.allowsSetup || !signing)) ||
      !identity(operationId)
    ) throw new IdentityStateError();
    const access = target.acl.prepareInitialParticipant(
      creator,
      everybody,
      expected,
      lease,
      operationId,
    );
    return this.#group(
      target,
      { kind: "setup", operationId, actorId: creator.id },
      access,
      () =>
        this.#accounts.credentials.prepareAccountParticipant(
          prepared,
          operationId,
          undefined,
          signing ? "access-and-signing" : "access",
        ),
      signing && (() =>
        signing.prepareInitialParticipant(
          this.#accounts,
          creator,
          lease,
          operationId,
        )),
    );
  }
  prepareAccountOnly(
    { prepared, identity: creator }: Readonly<
      { prepared: PreparedAccount; identity: AccountIdentity }
    >,
    lease: OperationLease<"live">,
    operationId: string,
  ): IdentityParticipants {
    this.#assertLiveCall(lease);
    const signing = this.#signing;
    if (!signing || !identity(operationId)) throw new IdentityStateError();
    return this.#stage(() => {
      const peer = signing.prepareInitialParticipant(
        this.#accounts,
        creator,
        lease,
        operationId,
      );
      return this.#group(
        null,
        { kind: "setup", operationId, actorId: creator.id },
        peer,
        () =>
          this.#accounts.credentials.prepareAccountParticipant(
            prepared,
            operationId,
            undefined,
            "signing",
          ),
      );
    });
  }
  /** Create-and-add: the target ACL grant is staged first, then the temporary
   * recipient whose committed receipt names that exact grant participant. */
  prepareRecipient(
    acl: AclRepository,
    prepared: Readonly<
      { prepared: PreparedAccount; identity: AccountIdentity }
    >,
    level: AccessLevel,
    expected: AclSnapshot,
    receipt: Readonly<{ actorId: string; payloadHash: string }>,
    lease: OperationLease<"live">,
    operationId: string,
  ): IdentityParticipants {
    this.#assertLiveCall(lease);
    return this.#stage(() => {
      const target = this.#target(acl.vaultId);
      if (acl !== target.acl || !identity(operationId)) {
        throw new IdentityStateError();
      }
      const { prepared: candidate, identity: recipient } = prepared;
      const { actorId, payloadHash } = receipt;
      const access = acl.prepareGrantParticipant(
        recipient,
        level,
        expected,
        { updateId: operationId, actorId },
        lease,
        operationId,
      );
      return this.#group(
        target,
        { kind: "create-and-add", operationId, actorId },
        access,
        () =>
          this.#accounts.credentials.prepareAccountParticipant(
            candidate,
            operationId,
            { acl: access, operationId, actorId, payloadHash },
          ),
      );
    });
  }
  #group(
    target: IdentityTransactionTarget | null,
    decision: Omit<IdentityDecision, "vaultId">,
    peer: PublicationParticipant,
    prepareAccount: () => PublicationParticipant,
    prepareSigning?: () => PublicationParticipant,
  ): IdentityParticipants {
    let account: PublicationParticipant | undefined;
    let signing: PublicationParticipant | undefined = target ? undefined : peer;
    const parts = [peer];
    try {
      this.#checkpoint(target ? "staged-access" : "staged-signing");
      if (prepareSigning) {
        signing = prepareSigning();
        parts.push(signing);
        this.#checkpoint("staged-signing");
      }
      account = prepareAccount();
      parts.push(account);
      this.#checkpoint("staged-accounts");
    } catch (cause) {
      const errors = this.#discardParts(parts);
      if (errors.length) {
        throw new AggregateError(
          [cause, ...errors],
          "Identity participant preparation and cleanup failed.",
          { cause },
        );
      }
      throw cause;
    }
    const binding = {
      decision: Object.freeze({
        ...decision,
        vaultId: target?.acl.vaultId ?? null,
      }),
      target,
      parts: Object.freeze(parts),
      phase: "prepared" as "prepared" | "transferred" | "discarded",
    };
    const group = Object.freeze({
      account,
      access: target ? peer : undefined,
      signing,
      discard: () => {
        if (binding.phase !== "prepared") return;
        binding.phase = "discarded";
        const errors = this.#discardParts(binding.parts);
        this.#participants.delete(group);
        if (errors.length) {
          throw new AggregateError(
            errors,
            "Identity participant cleanup failed.",
          );
        }
      },
    }) as IdentityParticipants;
    this.#participants.set(group, binding);
    return group;
  }
  #assertJournal(saved: StoredConfigSnapshot): void {
    if (
      physicalStateRoot(this.#root) !== this.#physicalRoot ||
      saved.binding.target !==
        join(this.#physicalRoot, "identity-transaction.json")
    ) {
      throw new IdentityStateError();
    }
  }
  #read(input: unknown, expected?: IdentityTransactionTarget | null) {
    if (
      !record(input) ||
      !fields(input, [
        "version",
        "phase",
        "kind",
        "operationId",
        "actorId",
        "vaultId",
        "participants",
      ]) ||
      input.version !== 1 ||
      (input.phase !== "prepared" && input.phase !== "decided") ||
      (input.kind !== "setup" && input.kind !== "create-and-add") ||
      !identity(input.operationId) || !identity(input.actorId) ||
      !(identity(input.vaultId) || (input.vaultId === null &&
        input.kind === "setup" && this.#signing))
    ) throw new IdentityStateError();
    const target = input.vaultId === null ? null : this.#target(input.vaultId);
    if (
      (target && target.acl.vaultId !== input.vaultId) ||
      (expected !== undefined &&
        (expected?.acl !== target?.acl ||
          expected?.vaultRoot !== target?.vaultRoot)) ||
      (target && input.kind === "setup" && !this.#setupTarget &&
        !target.allowsSetup && !(expected === undefined && target.legacySetup))
    ) throw new IdentityStateError();
    function invalid(): never {
      throw new IdentityStateError();
    }
    const roles = new Set<string>();
    const expectsSigning = !target ||
      (input.kind === "setup" && !this.#setupTarget && target.allowsSetup &&
        !(expected === undefined && target.legacySetup &&
          Array.isArray(input.participants) &&
          input.participants.length === 2));
    if (expectsSigning && !this.#signing) return invalid();
    const expectedRoles = new Set(["accounts"]);
    if (target) expectedRoles.add("access");
    if (expectsSigning) expectedRoles.add("signing");
    const participants = parseDenseArray(input.participants, (part) => {
      if (
        !record(part) || typeof part.role !== "string" ||
        !expectedRoles.has(part.role) ||
        roles.has(part.role) || part.setId !== input.operationId ||
        part.root !== this.#root || !record(part.before) ||
        !record(part.after) ||
        !record(part.before.binding) || !record(part.after.binding)
      ) invalid();
      const filename = part.role === "access"
        ? join(target!.vaultRoot, "access.json")
        : join(
          this.#root,
          part.role === "accounts" ? "accounts.json" : "sessions.json",
        );
      if (
        part.before.binding.configured !== filename ||
        part.after.binding.configured !== filename
      ) invalid();
      roles.add(part.role);
      return part;
    }, invalid);
    if (participants.length !== expectedRoles.size) invalid();
    const value: Journal = {
      version: input.version,
      phase: input.phase,
      kind: input.kind,
      operationId: input.operationId,
      actorId: input.actorId,
      vaultId: input.vaultId,
      participants,
    };
    return { value, target, expectsSigning };
  }
  #write(value: Journal, lease: OperationLease<"live">): void {
    const operation = createOperationLease("live", [() => undefined], [
      this.#lease,
      lease,
    ]);
    try {
      const prepared = this.#journal.prepare(
        value,
        this.#saved,
        operation.lease,
      );
      const outcome = prepared.publish();
      if (outcome.state !== "committed" || outcome.destinationPending) {
        throw new PublicationRecoveryRequired(outcome);
      }
    } finally {
      operation.retire();
    }
  }
  #retire(
    set: PublicationSet,
    phase: Journal["phase"],
    assertCurrent: () => void,
  ): void {
    assertCurrent();
    this.#assertJournal(this.#saved);
    this.#journal.assertUnchanged(this.#saved);
    if (this.#saved.raw !== null) {
      this.#checkpoint("retiring");
      // This is the exact domain journal, not a participant or candidate writer.
      this.#journal.assertUnchanged(this.#saved);
      assertCurrent();
      const binding = this.#saved.binding;
      const absent = {
        raw: null,
        binding: {
          ...binding,
          nodes: binding.nodes.map((node) =>
            node.location === binding.target
              ? { ...node, identity: null }
              : node
          ),
        },
      };
      Deno.removeSync(this.#saved.binding.target);
      this.#saved = absent;
      this.#unlinked = { set, phase };
    }
    if (this.#unlinked) {
      this.#checkpoint("journal-unlinked");
      assertCurrent();
      this.#journal.confirmDurable(this.#saved);
      this.#checkpoint("retired");
    }
  }
  #discardPrepared(set: PublicationSet, assertCurrent: () => void): void {
    const release = (current: () => void) => {
      set.discard(() => this.#retire(set, "prepared", current));
      this.#unlinked = undefined;
    };
    if (this.#saved.raw !== null || this.#unlinked) {
      // A durable journal can be recovered by the next owner; after unlink,
      // #unlinked holds custody until directory sync and reservation release.
      release(assertCurrent);
    } else {
      this.#discardOrRetain(release, assertCurrent);
    }
    this.#ready = true;
  }
  #releaseDecided(set: PublicationSet, assertCurrent: () => void) {
    this.#retire(set, "decided", assertCurrent);
    const unlinked = this.#unlinked;
    this.#unlinked = undefined;
    this.#ready = true;
    this.#active = false;
    try {
      return set.release();
    } catch (cause) {
      this.#unlinked = unlinked;
      throw cause;
    }
  }

  /** The sole route from a journal phase to its effects and retirement. The set
   * owns participant durability: it cannot install a decided pair while a
   * destination is unconfirmed, or retire a prepared journal before cleanup. */
  #settleJournal(
    phase: Journal["phase"],
    lease: OperationLease<"live" | "recovery">,
    assertCurrent: () => void,
    getSet: () => PublicationSet,
    replay: boolean,
  ) {
    assertCurrent();
    if (phase === "decided" && this.#saved.raw === null) {
      throw new IdentityTransactionUnavailable();
    }
    if (this.#saved.raw !== null) {
      IdentityTransaction.#confirm(lease, this.#journal, this.#saved);
    }
    assertCurrent();
    const set = getSet();
    if (phase === "prepared") {
      if (this.#saved.raw !== null) {
        if (replay) set.validate();
        // A prepared journal describes a rollback. Confirm every preimage
        // before retiring any of the evidence, not one member at a time.
        for (const member of set.records) {
          const store = new BoundFileStore(member.before.binding.configured);
          IdentityTransaction.#confirm(lease, store, member.before);
        }
      }
      this.#discardPrepared(set, assertCurrent);
      return;
    }
    if (replay) set.decide();
    const outcome = set.publish(
      replay ? undefined : (role) =>
        this.#checkpoint(
          role === "accounts"
            ? "published-accounts"
            : role === "signing"
            ? "published-signing"
            : "published-access",
        ),
    );
    if (outcome.state !== "committed") {
      throw new PublicationRecoveryRequired(outcome);
    }
    if (!replay) this.#checkpoint("installed");
    return this.#releaseDecided(set, assertCurrent);
  }
  recover(authority: OfflineRecoveryAuthority): void {
    this.#recover(authority, false);
  }
  /** The instance has retired live admission and transferred its exact
   * recovery lease with this transaction. No live caller must release a group. */
  recoverAfterShutdown(
    authority: OfflineRecoveryAuthority,
    lease: OperationLease<"recovery">,
    successor: OperationLease<"recovery"> = lease,
  ): void {
    if (lease !== this.#recoveryLease) {
      throw new IdentityTransactionUnavailable();
    }
    // The original lease identifies the retained transaction. A successor
    // holding the exclusive instance lock can supply fresh recovery authority.
    assertOperationLease(successor, "recovery");
    this.#recover(authority, true, successor);
  }
  #recover(
    authority: OfflineRecoveryAuthority,
    afterShutdown: boolean,
    recovery = this.#recoveryLease,
  ): void {
    const offline = assertOfflineRecovery(authority, this.#root);
    const assertCurrent = () => {
      recovery.assertCurrent();
      offline.assertCurrent();
    };
    assertCurrent();
    if (
      this.#closed || this.#active || this.#staging ||
      (!afterShutdown && this.#participants.size)
    ) {
      throw new IdentityTransactionUnavailable();
    }
    this.#active = true;
    this.#ready = false;
    const parts: PublicationParticipant[] = [];
    try {
      this.#journal.assertUnchanged(this.#saved);
      for (const release of this.#cleanup) {
        this.#finishCleanup(release, assertCurrent);
      }
      // Only undecided groups remain registered here. Discard uses the same
      // owner as the live path and retains any failed cleanup for another join.
      for (const group of this.#participants.keys()) group.discard();
      if (this.#unlinked) {
        const { set, phase } = this.#unlinked;
        if (phase === "prepared") this.#discardPrepared(set, assertCurrent);
        else this.#releaseDecided(set, assertCurrent);
        return;
      }
      if (this.#saved.raw === null) {
        this.#ready = true;
        return;
      }
      const { value, target, expectsSigning } = this.#read(
        JSON.parse(this.#saved.raw),
      );
      this.#settleJournal(value.phase, offline, assertCurrent, () => {
        const part = (role: string) =>
          value.participants.find((p) => record(p) && p.role === role);
        const access = target?.acl.recoverParticipant(
          part("access"),
          authority,
          value.operationId,
          value.phase,
        );
        if (access) parts.push(access);
        const signing = expectsSigning
          ? this.#signing!.recoverParticipant(
            part("signing"),
            authority,
            value.operationId,
            value.phase,
            this.#accounts,
          )
          : undefined;
        if (signing) parts.push(signing);
        parts.push(this.#accounts.recoverParticipant(
          part("accounts"),
          authority,
          value.operationId,
          value.phase,
          access,
          signing,
        ));
        return createPublicationSet(
          value.operationId,
          parts,
          this.#saved.binding.configured,
        );
      }, true);
    } catch (cause) {
      this.#ready = false;
      const errors = [cause, ...this.#discardParts(parts)];
      throw new IdentityTransactionUnavailable({
        cause: errors.length === 1 ? cause : new AggregateError(
          errors,
          "Recovery admission and release failed.",
          { cause },
        ),
      });
    } finally {
      this.#active = false;
    }
  }
  commit(
    meta: IdentityDecision,
    group: IdentityParticipants,
    lease: OperationLease<"live">,
  ) {
    this.#assertLiveCall(lease);
    const captured = structuredClone(meta);
    const binding = this.#participants.get(group);
    if (
      !binding || binding.phase !== "prepared" ||
      !record(captured) ||
      !fields(captured, ["kind", "operationId", "actorId", "vaultId"]) ||
      Object.entries(binding.decision).some(([key, value]) =>
        captured[key as keyof IdentityDecision] !== value
      )
    ) {
      throw new IdentityStateError();
    }
    this.#active = true;
    this.#ready = false;
    let set: PublicationSet | undefined;
    let decisionAttempted = false;
    try {
      set = createPublicationSet(
        captured.operationId,
        binding.parts,
        this.#saved.binding.configured,
      );
      binding.phase = "transferred";
      this.#participants.delete(group);
      const { value } = this.#read({
        version: 1,
        phase: "prepared",
        ...captured,
        participants: set.records,
      }, binding.target);
      set.validate();
      this.#write(value, lease);
      this.#checkpoint("prepared");
      IdentityTransaction.#confirm(lease, this.#journal, this.#saved);
      set.decide();
      decisionAttempted = true;
      this.#checkpoint("decision-attempt");
      this.#write({ ...value, phase: "decided" }, lease);
      this.#checkpoint("decided");
      return this.#settleJournal(
        "decided",
        lease,
        this.#lease.assertCurrent,
        () => set!,
        false,
      )!;
    } catch (cause) {
      this.#ready = false;
      if (
        decisionAttempted || (this.#saved.raw !== null &&
          cause instanceof PublicationRecoveryRequired)
      ) {
        throw new IdentityTransactionUnavailable({ cause });
      }
      try {
        if (set) {
          this.#settleJournal(
            "prepared",
            this.#lease,
            this.#lease.assertCurrent,
            () => set!,
            false,
          );
        } else {
          group.discard();
          this.#ready = true;
        }
      } catch (cleanup) {
        throw new IdentityTransactionUnavailable({
          cause: new AggregateError(
            [cause, cleanup],
            "Identity preparation and cleanup failed.",
            { cause },
          ),
        });
      }
      throw cause;
    } finally {
      this.#active = false;
    }
  }
}
