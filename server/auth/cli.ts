// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import { createUuid } from "../../shared/uuid.ts";
import { snapshotEnvironment } from "../environment.ts";
import { BoundFileStore } from "../config/file_store.ts";
import { singleVaultSettings } from "../config/single_vault.ts";
import { captureSingleVaultBinding } from "../config/vault_binding.ts";
import {
  IdentityBootstrap,
  IdentityMigrationRequired,
  identityPaths,
  IdentityRecoveryError,
  openIdentityTransaction,
} from "./bootstrap.ts";
import {
  acquireOfflineRecovery,
  assertOfflineRecovery,
} from "./offline_recovery.ts";
import { AccountRepository, normalizeLogin } from "./accounts.ts";
import { InstanceSessions, SessionRepository } from "./sessions.ts";
import { AclRepository } from "./acl.ts";
import { createOperationLease } from "../operation_lease.ts";
import { isVaultName } from "../config/paths.ts";
import { observeRoot } from "../vaults/layout.ts";
import {
  matchesSavedBinding,
  openVaultRegistry,
  type VaultRegistry,
} from "../vaults/registry.ts";

/** Offline only. Acquire the real nonblocking owner before reading identities,
 * and let the aggregate own temporary passwords and authenticator transitions. */
export async function runIdentityCli(
  args: string[],
  env: Record<string, string>,
  password: () => Promise<string>,
  signal?: AbortSignal,
  // Host composition only; step 8 switches the executable to this target owner.
  layout: "legacy" | "registry" = "legacy",
) {
  const [scope, operation, ...flags] = args;
  const allowed = scope === "account" &&
      ["create", "reset-password", "disable-totp"].includes(operation)
    ? operation === "disable-totp"
      ? ["--login"]
      : ["--login", "--password-stdin"]
    : scope === "vault" && operation === "grant-admin"
    ? ["--login", "--vault"]
    : null;
  if (!allowed) throw new Error("Invalid identity command.");
  const options = new Map<string, string>();
  for (let i = 0; i < flags.length; i++) {
    const key = flags[i];
    if (!allowed.includes(key) || options.has(key)) {
      throw new Error("Invalid command option.");
    }
    const value = key === "--password-stdin" ? "true" : flags[++i];
    if (!value) {
      throw new Error("Missing command option.");
    }
    options.set(key, value);
  }
  if (allowed.some((key) => !options.has(key))) {
    throw new Error("Missing command option.");
  }
  const login = normalizeLogin(options.get("--login")!);
  const paths = identityPaths({ env }, layout);
  const name = options.get("--vault");
  if (
    scope === "vault" &&
    (typeof name !== "string" || !isVaultName(name) ||
      layout === "legacy" && name !== "globnotes")
  ) {
    throw new Error("Unknown or unsupported vault.");
  }
  const target = scope === "vault" && layout === "legacy"
    ? singleVaultSettings(paths.loaded, env)
    : undefined;
  signal?.throwIfAborted();
  const owner = acquireOfflineRecovery(paths.instance);
  let accounts: AccountRepository | undefined;
  let bootstrap: IdentityBootstrap | undefined;
  let transaction: ReturnType<typeof openIdentityTransaction>;
  let registry: VaultRegistry | undefined;
  let lifetime: ReturnType<typeof createOperationLease<"live">> | undefined;
  let recoveryLifetime: typeof lifetime;
  try {
    const recovery = assertOfflineRecovery(owner.authority, paths.instance);
    lifetime = createOperationLease("live", [() => {
      signal?.throwIfAborted();
      return undefined;
    }], [recovery]);
    accounts = new AccountRepository(paths.instance);
    const signing = new SessionRepository(paths.instance);
    const bindingBefore = layout === "legacy"
      ? captureSingleVaultBinding(
        paths.instance,
        lifetime.lease.assertCurrent,
      )
      : undefined;
    const aclFile = join(paths.vault, "access.json");
    // A persisted binding also constrains journal recovery. If absent, settle
    // any journal first so the binding owner can adopt the recovered ACL ID.
    recoveryLifetime = createOperationLease("live", [() => {
      bindingBefore?.assertUnchanged();
      return undefined;
    }], [lifetime.lease]);
    if (bindingBefore?.value) bindingBefore.bind(aclFile);
    if (layout === "legacy") {
      transaction = openIdentityTransaction(
        accounts,
        paths.vault,
        recoveryLifetime.lease,
        owner.authority,
        bindingBefore?.value?.id,
      );
    } else {
      registry = openVaultRegistry({
        config: paths.loaded.config,
        accounts,
        signing,
        authority: owner.authority,
        retainIdentityRecovery() {
          throw new IdentityRecoveryError();
        },
      });
    }
    const sessions = new InstanceSessions(accounts, signing, paths.sessions);
    bootstrap = new IdentityBootstrap(accounts, sessions, {
      lease: lifetime.lease,
      legacy: paths.legacy,
      transaction,
    });
    const state = bootstrap.state();
    const creating = scope === "account" && operation === "create";
    if (state !== "ready" && !creating) throw new IdentityRecoveryError();
    if (
      state === "incomplete" &&
      (new BoundFileStore(join(paths.instance, "accounts.json")).capture()
            .raw !== null || signing.capture().persistence.raw === null)
    ) throw new IdentityRecoveryError();
    const signingBefore = signing.capture();
    const expected = accounts.capture();
    const updateId = createUuid();
    let account = accounts.byLogin(login);
    if (creating) {
      if (account) throw new Error("Account already exists.");
      const prepared = await accounts.credentials.prepareOfflineAccount(
        owner.authority,
        { login, password: await password(), updateId },
        signal,
      );
      signal?.throwIfAborted();
      assertOfflineRecovery(owner.authority, paths.instance);
      accounts.assertUnchanged(expected);
      signing.assertUnchanged(signingBefore);
      if (state === "fresh") signing.initialize();
      account = accounts.credentials.publishPreparedAccount(prepared.prepared);
    } else {
      if (!account) throw new Error("Unknown account.");
      const request = {
        accountId: account.id,
        credentialRevision: account.credentialRevision,
        updateId,
      };
      if (operation === "reset-password") {
        account = await accounts.credentials.resetPassword(owner.authority, {
          ...request,
          password: await password(),
        }, signal);
      } else if (operation === "disable-totp") {
        account = await accounts.credentials.disableAuthenticator(
          owner.authority,
          request,
          signal,
        );
      } else if (target && bindingBefore || registry && name) {
        registry?.revalidate();
        const binding = target && bindingBefore
          ? bindingBefore.bind(
            join(target.statePath, "access.json"),
            accounts,
          )
          : undefined;
        const selected = name &&
          registry?.snapshot().active.find(({ record }) =>
            record.name === name
          );
        const acl = binding && target
          ? new AclRepository(target.statePath, binding.value.id, {
            accounts,
          })
          : selected && selected.available
          ? selected.acl
          : null;
        if (!acl) throw new Error("Unknown or unavailable vault.");
        const before = acl.capture();
        acl.save(
          {
            everybody: before.value.everybody,
            grants: { ...before.value.grants, [account.id]: "admin" },
          },
          before,
          { updateId, actorId: null },
          () => {
            binding?.assertCurrent();
            if (selected && registry) {
              const notes = observeRoot(selected.record.notes.configured);
              if (
                !registry.snapshot().active.includes(selected) ||
                !notes.readable ||
                !matchesSavedBinding(notes, selected.record.notes)
              ) {
                throw new IdentityRecoveryError();
              }
            }
            signing.assertUnchanged(signingBefore);
            accounts!.assertUnchanged(expected);
          },
        );
      } else {
        throw new Error("Invalid identity command.");
      }
    }
    return Object.freeze({
      operation: `${scope} ${operation}`,
      accountId: account.id,
      result: "committed",
      updateId,
    });
  } finally {
    try {
      bootstrap?.dispose();
      transaction?.close();
      registry?.close();
    } finally {
      accounts?.retireCredentials();
      recoveryLifetime?.retire();
      lifetime?.retire();
      owner.close();
    }
  }
}

if (import.meta.main) {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  Deno.addSignalListener("SIGTERM", cancel);
  Deno.addSignalListener("SIGINT", cancel);
  try {
    const result = await runIdentityCli(
      Deno.args,
      snapshotEnvironment(),
      async () => {
        const reader = Deno.stdin.readable.getReader();
        const cancelRead = () => {
          reader.cancel(abort.signal.reason).catch(() => {});
        };
        abort.signal.addEventListener("abort", cancelRead, { once: true });
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        try {
          abort.signal.throwIfAborted();
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            chunks.push(part.value);
          }
          abort.signal.throwIfAborted();
        } finally {
          abort.signal.removeEventListener("abort", cancelRead);
          reader.releaseLock();
        }
        const value = (await new Blob(chunks).text()).replace(/\r?\n$/, "");
        if (
          !value || value.includes("\n") || value.includes("\r")
        ) throw new Error("One nonempty password is required on stdin.");
        return value;
      },
      abort.signal,
    );
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(
      error instanceof IdentityMigrationRequired
        ? error.message
        : "Identity command refused; stop the instance and check command, configuration and identity state. No automatic repair was attempted.",
    );
    Deno.exitCode = 1;
  } finally {
    Deno.removeSignalListener("SIGTERM", cancel);
    Deno.removeSignalListener("SIGINT", cancel);
  }
}
