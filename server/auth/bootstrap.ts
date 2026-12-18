// SPDX-License-Identifier: LGPL-3.0-only
import { join, resolve } from "@std/path";
import { HttpError } from "@pathfinder/pathfinder";
import { AccountRepository } from "./accounts.ts";
import { AclRepository, type EverybodyLevel, isEverybodyLevel } from "./acl.ts";
import { InstanceSessions, type IssuedSession } from "./sessions.ts";
import { InstanceAuthority } from "./authority.ts";
import { bindAccountPreparationAuthority } from "./internal/account_credentials.ts";
import {
  IdentityTransaction,
  IdentityTransactionUnavailable,
} from "./transaction.ts";
import { BoundFileStore } from "../config/file_store.ts";
import { loadInstanceConfig, type Sources } from "../config/loader.ts";
import {
  singleVaultBindings,
  singleVaultPaths,
} from "../config/single_vault.ts";
import { serviceSettings } from "../config/consumers.ts";
import { createUuid } from "../../shared/uuid.ts";
import {
  assertOperationLease,
  createOperationLease,
  type OperationLease,
} from "../operation_lease.ts";
import { fields, identity, IdentityStateError, record } from "./records.ts";
import { readRequestJson } from "./request_json.ts";
import {
  assertOfflineRecovery,
  type OfflineRecoveryAuthority,
} from "./offline_recovery.ts";
import { parseLoginName } from "./login_name.ts";
import { logger } from "../logger.ts";

export class IdentityRecoveryError extends Error {
  constructor(
    message =
      "Identity state requires offline operator recovery or explicit migration; public setup is unavailable.",
  ) {
    super(message);
  }
}
export class IdentityMigrationRequired extends IdentityRecoveryError {
  constructor() {
    super("Account migration required; public setup is unavailable.");
  }
}
/** Inert configuration selection for the offline command. */
export function identityPaths(
  sources: Sources,
  layout: "legacy" | "registry" = "legacy",
) {
  const loaded = loadInstanceConfig({
    ...sources,
    vaults: layout === "legacy" ? singleVaultBindings : undefined,
  });
  const config = loaded.config;
  const paths = singleVaultPaths(config);
  return {
    loaded,
    instance: paths.instancePath,
    vault: paths.statePath,
    notes: paths.notesPath,
    legacy: legacyIdentityCheck(paths, config.metadata.path),
    sessions: serviceSettings(config).sessions,
  };
}

/** Bind the legacy locations once. v2 wrote directly into its configured state
 * directory or into <notes>/.globnotes, independent of where v3 puts state. */
export function legacyIdentityCheck(
  paths: ReturnType<typeof singleVaultPaths>,
  metadataBase: string,
  includeVaultSettings = false,
): () => boolean {
  const roots = [
    paths.instancePath,
    paths.statePath,
    join(paths.notesPath, ".globnotes"),
  ];
  if (metadataBase) roots.push(metadataBase);
  const files = new Set(roots.map((root) => resolve(root, "config.json")));
  return () => legacyIdentityPresent(files, includeVaultSettings);
}

/** Inspect names only. Legacy or malformed inputs are never imported or repaired. */
function legacyIdentityPresent(
  files: ReadonlySet<string>,
  includeVaultSettings: boolean,
): boolean {
  let recognized = false;
  for (const filename of files) {
    const raw = new BoundFileStore(filename).capture().raw;
    if (raw === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new IdentityRecoveryError();
    }
    if (!record(parsed)) throw new IdentityRecoveryError();
    recognized ||= [
      "auth_type",
      "username",
      "password_hash",
      "totp_key",
      "secret_key",
      ...(includeVaultSettings
        ? [
          "brand_name",
          "brand_accent",
          "read_only_settings",
          "access_revision",
          "access_update_id",
        ]
        : []),
    ].some((key) => Object.hasOwn(parsed, key));
  }
  return recognized;
}

/** Resolve only this configured target. A journal may supply its recorded opaque
 * vault ID before the first ACL exists, never a destination/root. Call under the
 * real offline owner, before exposing accounts or the target to consumers. */
export function openIdentityTransaction(
  accounts: AccountRepository,
  vaultRoot: string,
  lease: OperationLease<"live">,
  authority: OfflineRecoveryAuthority,
  vaultId?: string,
  options: {
    retain?: (transaction: IdentityTransaction) => void;
    checkpoint?: (phase: string) => void;
  } = {},
) {
  IdentityTransaction.assertUnowned(accounts.root);
  assertOfflineRecovery(authority, accounts.root);
  const saved = new BoundFileStore(
    join(accounts.root, "identity-transaction.json"),
  ).capture();
  const { raw } = saved;
  if (raw === null) {
    IdentityTransaction.recoverOrphans(
      accounts.root,
      vaultRoot,
      authority,
      saved,
    );
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new IdentityRecoveryError();
  }
  if (
    !record(value) || !identity(value.vaultId) ||
    (vaultId !== undefined && vaultId !== value.vaultId)
  ) throw new IdentityRecoveryError();
  const acl = new AclRepository(vaultRoot, vaultId ?? value.vaultId, {
    accounts,
  });
  const transaction = new IdentityTransaction(accounts, acl, {
    vaultRoot,
    lease,
    checkpoint: options.checkpoint,
  });
  try {
    transaction.recover(authority);
  } catch (cause) {
    try {
      transaction.close();
    } catch (cleanup) {
      options.retain?.(transaction);
      throw new IdentityTransactionUnavailable({
        cause: new AggregateError(
          [cause, cleanup],
          "Recovery could not close.",
        ),
      });
    }
    throw cause;
  }
  return transaction;
}

export class IdentityBootstrap {
  readonly transaction: IdentityTransaction | undefined;
  readonly #ownedTransaction: IdentityTransaction | undefined;
  readonly #lease: OperationLease<"live">;
  readonly #legacy: () => boolean;
  readonly #assertSeedTarget: () => void;
  readonly #onSetupCommitted: (() => Promise<void>) | undefined;
  readonly #first: Readonly<{ login: string; password: string }> | undefined;
  readonly #target: Readonly<{ acl: AclRepository; root: string }> | undefined;
  #source: ReturnType<typeof bindAccountPreparationAuthority> | undefined;
  #initial: ReturnType<typeof createOperationLease<"live">> | undefined;
  #completion: ReturnType<typeof createOperationLease<"live">> | undefined;
  #busy = false;
  #publishing = false;
  #configured = false;
  #signing: ReturnType<InstanceSessions["signing"]["capture"]> | undefined;
  #settled:
    | Readonly<
      {
        accounts: ReturnType<AccountRepository["capture"]>;
        acl?: ReturnType<AclRepository["capture"]>;
      }
    >
    | undefined;
  #signal: AbortSignal | undefined;
  constructor(
    readonly accounts: AccountRepository,
    readonly sessions: InstanceSessions,
    options: {
      lease: OperationLease<"live">;
      legacy: () => boolean;
      target?: { acl: AclRepository; root: string };
      first?: { login: string; password: string };
      transaction?: IdentityTransaction;
      assertSeedTarget?: () => void;
      onSetupCommitted?: () => Promise<void>;
    },
  ) {
    if (sessions.accounts !== accounts) throw new IdentityRecoveryError();
    this.#lease = options.lease;
    this.#legacy = options.legacy.bind(options);
    this.#assertSeedTarget = options.assertSeedTarget ?? (() => {});
    this.#onSetupCommitted = options.onSetupCommitted;
    this.#first = options.first
      ? Object.freeze(structuredClone(options.first))
      : undefined;
    if (
      this.#first &&
      (typeof this.#first.login !== "string" ||
        typeof this.#first.password !== "string" ||
        (this.#first.login === "") !== (this.#first.password === ""))
    ) throw new IdentityRecoveryError();
    this.#target = options.target
      ? Object.freeze({ ...options.target, root: resolve(options.target.root) })
      : undefined;
    this.#ownedTransaction = !options.transaction && this.#target
      ? new IdentityTransaction(accounts, this.#target.acl, {
        vaultRoot: this.#target.root,
        lease: this.#lease,
      })
      : undefined;
    this.transaction = options.transaction ?? this.#ownedTransaction;
  }
  state(): "fresh" | "ready" | "incomplete" {
    assertOperationLease(this.#lease, "live");
    this.transaction?.assertReady();
    this.accounts.assertUnchanged();
    this.sessions.signing.assertUnchanged();
    const account = this.accounts.capture();
    const signing = this.sessions.signing.capture();
    const acl = this.#target?.acl.capture();
    const initialized = account.value.initialized;
    const accountsAbsent =
      new BoundFileStore(join(this.accounts.root, "accounts.json")).capture()
        .raw === null;
    const signingAbsent = signing.persistence.raw === null;
    if ((!initialized || signingAbsent) && this.#legacy()) {
      throw new IdentityMigrationRequired();
    }
    if (accountsAbsent && signingAbsent) {
      if (acl && acl.persistence.raw !== null) {
        throw new IdentityRecoveryError();
      }
      assertOperationLease(this.#lease, "live");
      this.accounts.assertUnchanged(account);
      this.sessions.signing.assertUnchanged(signing);
      if (acl) this.#target!.acl.assertUnchanged(acl);
      return "fresh";
    }
    return !accountsAbsent && initialized && !signingAbsent
      ? "ready"
      : "incomplete";
  }
  status() {
    const state = this.state();
    if (state === "incomplete" || (state === "fresh" && this.#first?.login)) {
      throw new IdentityRecoveryError();
    }
    return Object.freeze({
      setupRequired: state === "fresh",
      vaultTarget: Boolean(this.#target),
    });
  }
  #fresh(): void {
    const state = this.state();
    if (state === "ready") {
      throw new HttpError(409, "Setup is already complete.");
    }
    if ((!this.#configured && this.#first?.login) || state !== "fresh") {
      throw new IdentityRecoveryError();
    }
  }
  #admitSetup(): void {
    this.#fresh();
    if (this.#busy) throw new HttpError(409, "Setup is already in progress.");
  }
  #authority() {
    if (this.#source) return this.#source;
    this.#completion = createOperationLease("live", [() => {
      this.#signal?.throwIfAborted();
      if (this.#signing) this.sessions.signing.assertUnchanged(this.#signing);
      if (this.#settled) {
        this.accounts.assertUnchanged(this.#settled.accounts);
        if (this.#settled.acl) {
          this.#target!.acl.assertUnchanged(this.#settled.acl);
        }
      }
      return undefined;
    }], [this.#lease]);
    this.#initial = createOperationLease("live", [() => {
      if (this.#publishing) {
        if (this.#signing) this.sessions.signing.assertUnchanged(this.#signing);
      } else this.#fresh();
      return undefined;
    }], [this.#lease]);
    this.#source = bindAccountPreparationAuthority(
      this.accounts.credentials,
      "initial",
      this.#initial.lease,
      this.#completion.lease,
    );
    return this.#source;
  }
  async enrolment(login: string, signal?: AbortSignal) {
    this.#admitSetup();
    const normalized = parseLoginName(login);
    if (normalized === null) throw new HttpError(422, "Invalid enrollment.");
    return await this.accounts.credentials.beginInitialEnrollment(
      this.#authority(),
      normalized,
      signal,
    );
  }
  async setup(input: unknown, signal?: AbortSignal) {
    this.#admitSetup();
    const { transaction } = this;
    const target = this.#target;
    const value: unknown = structuredClone(input);
    if (
      !record(value) ||
      !fields(value, [
        "username",
        "password",
        ...(target || Object.hasOwn(value, "everybody") ? ["everybody"] : []),
        "updateId",
        ...(Object.hasOwn(value, "totp") ? ["totp"] : []),
      ]) || typeof value.username !== "string" ||
      parseLoginName(value.username) === null ||
      typeof value.password !== "string" || !value.password ||
      !identity(value.updateId) ||
      ((target || Object.hasOwn(value, "everybody")) &&
        !isEverybodyLevel(value.everybody))
    ) throw new HttpError(422, "Invalid first-account setup.");
    if (
      Object.hasOwn(value, "totp") &&
      (!record(value.totp) || !fields(value.totp, ["key", "code"]) ||
        typeof value.totp.key !== "string" ||
        typeof value.totp.code !== "string")
    ) throw new HttpError(422, "Confirm the new authenticator.");
    if (!transaction || (!target && !transaction.journalsInitialSigning)) {
      throw new IdentityRecoveryError();
    }
    this.#busy = true;
    this.#signal = signal;
    let parts: import("./transaction.ts").IdentityParticipants | undefined;
    let failed = false, failure: unknown;
    const errors: unknown[] = [];
    let result:
      | Readonly<
        IssuedSession & {
          setupRequired: false;
          vaultId: string | null;
          everybody: EverybodyLevel | null;
        }
      >
      | undefined;
    try {
      this.accounts.prepareParents();
      this.sessions.signing.prepareParents();
      target?.acl.prepareParents();
      const source = this.#authority();
      const credentials = {
        login: value.username,
        password: value.password,
        updateId: value.updateId,
      };
      const prepared = await this.accounts.credentials.prepareInitialAccount(
        source,
        value.totp
          ? {
            ...credentials,
            authenticator: value.totp as { key: string; code: string },
          }
          : credentials,
        signal,
      ).catch((error) => {
        if (error instanceof IdentityStateError) {
          throw new HttpError(
            422,
            value.totp
              ? "Confirm the new authenticator."
              : "Invalid first-account setup.",
          );
        }
        throw error;
      });
      signal?.throwIfAborted();
      this.#fresh();
      if (!transaction.journalsInitialSigning) {
        this.sessions.signing.initialize();
        this.#signing = this.sessions.signing.capture();
      }
      this.#publishing = true;
      const everybody = target ? value.everybody as EverybodyLevel : null;
      const vaultId = target?.acl.vaultId ?? null;
      const lease = this.#initial!.lease;
      parts = target
        ? transaction.prepareInitial(
          prepared,
          everybody!,
          target.acl.capture(),
          lease,
          value.updateId,
        )
        : transaction.prepareAccountOnly(prepared, lease, value.updateId);
      transaction.commit(
        {
          kind: "setup",
          operationId: value.updateId,
          actorId: prepared.identity.id,
          vaultId,
        },
        parts,
        lease,
      );
      // Readiness belongs to the committed decision, not to this request's
      // ability to sign or deliver a token (nor to its cancellation signal).
      if (this.#onSetupCommitted) {
        void Promise.resolve().then(this.#onSetupCommitted).catch((error) =>
          logger.error("plugin owner reconciliation failed", error)
        );
      }
      this.#signing = this.sessions.signing.capture();
      this.#settled = Object.freeze({
        accounts: this.accounts.capture(),
        acl: target?.acl.capture(),
      });
      const proof = this.accounts.credentials.initialAccountProof(
        parts.account,
        parts.access ?? parts.signing!,
        parts.access ? parts.signing : undefined,
      );
      const issued = await this.sessions.issue(proof);
      try {
        const handoff = {
          setupRequired: false as const,
          vaultId,
          everybody,
        };
        // G2 signs and consumes its proof. G3 owns the final combined response;
        // exact account/ACL/signing/cancellation fences remain through enqueue.
        const disclosure = new InstanceAuthority(
          this.sessions,
          () => null,
          this.#completion!.lease,
        ).instanceLease(issued.principal, "manageOwnAccount");
        const body = disclosure.body(
          await disclosure.read(async () => ({
            ...await new Response(issued.body).json(),
            ...handoff,
          })),
        );
        result = Object.freeze({
          ...handoff,
          principal: issued.principal,
          body,
        });
      } finally {
        // G2's private body owns the issuance claim until consumed or cancelled.
        // If final handoff admission refused before reading, release that claim.
        if (!issued.body.locked) await issued.body.cancel();
      }
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      try {
        parts?.discard();
      } catch (error) {
        errors.push(error);
      }
      this.#busy = false;
      this.#publishing = false;
    }
    if (errors.length) {
      throw new AggregateError(
        failed ? [failure, ...errors] : errors,
        "Setup participant cleanup failed.",
        { cause: failure },
      );
    }
    if (failed) throw failure;
    return result!;
  }
  async provisionConfigured(
    checkpoint: (phase: "account" | "signing" | "active") => void = () => {},
  ): Promise<void> {
    const state = this.state();
    if (!this.#first?.login || state === "ready") return;
    if (this.#busy) throw new IdentityRecoveryError();
    this.#busy = true;
    this.#configured = true;
    try {
      const assertTarget = () => {
        this.transaction?.assertReady();
        if (
          this.#legacy() || this.#target?.acl.capture().persistence.raw != null
        ) throw new IdentityRecoveryError();
        this.#target?.acl.assertUnchanged();
        this.#assertSeedTarget();
      };
      assertTarget();
      const { login, password } = this.#first;
      const signing = this.sessions.signing;
      if (state === "fresh") {
        this.accounts.prepareParents();
        signing.prepareParents();
        const prepared = await this.accounts.credentials.prepareInitialAccount(
          this.#authority(),
          { login, password, updateId: createUuid() },
        );
        this.#fresh();
        assertTarget();
        this.accounts.credentials.publishPreparedAccount(
          prepared.prepared,
          true,
        );
        checkpoint("account");
      }
      const pending = await this.accounts.verifyConfiguredSeed(login, password);
      if (!pending) throw new IdentityRecoveryError();
      const lease = createOperationLease("live", [() => {
        assertTarget();
        pending.assertPending();
        return undefined;
      }], [this.#lease]);
      try {
        lease.lease.assertCurrent();
        if (signing.capture().persistence.raw === null) {
          signing.initialize(pending.id, lease.lease);
          checkpoint("signing");
        }
        const expected = signing.capture();
        if (expected.value.configuredSeedId !== pending.id) {
          throw new IdentityRecoveryError();
        }
        const activate = createOperationLease("live", [() => {
          signing.assertUnchanged(expected);
          return undefined;
        }], [lease.lease]);
        try {
          pending.activate(activate.lease);
        } finally {
          activate.retire();
        }
        checkpoint("active");
      } finally {
        lease.retire();
      }
    } finally {
      this.#busy = false;
      this.#publishing = false;
      this.#configured = false;
    }
  }
  dispose(): void {
    this.#initial?.retire();
    this.#completion?.retire();
    this.#ownedTransaction?.close();
  }
}
export function bootstrapHandlers(workflow: IdentityBootstrap) {
  return Object.freeze({
    get: () => workflow.status(),
    async post(request: Request) {
      const issued = await workflow.setup(
        await readRequestJson(request),
        request.signal,
      );
      return new Response(issued.body, {
        headers: { "content-type": "application/json" },
      });
    },
    async enrolment(request: Request) {
      const input = await readRequestJson(request);
      if (
        !record(input) || !fields(input, ["username"]) ||
        typeof input.username !== "string"
      ) throw new HttpError(422, "Invalid enrollment.");
      return await workflow.enrolment(input.username, request.signal);
    },
  });
}
