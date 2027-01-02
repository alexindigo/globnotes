// SPDX-License-Identifier: LGPL-3.0-only
/** The version store of one instance with a real account, vault policy and
 * session: the facts its publications depend on can change under a test. */
import { AclRepository } from "../../server/auth/acl.ts";
import { InstanceAuthority } from "../../server/auth/authority.ts";
import {
  type AccountPrincipal,
  GUEST,
  InstanceSessions,
} from "../../server/auth/sessions.ts";
import { createOperationLease } from "../../server/operation_lease.ts";
import { openSharedPlugins } from "../../server/plugins/catalog.ts";
import {
  adminAuthority,
  type StoreAuthority,
} from "../../server/plugins/installation_policy.ts";
import {
  openSourceVersions,
  VERSION_FILES,
  type VersionFiles,
} from "../../server/plugins/source_versions.ts";
import { createUuid } from "../../shared/uuid.ts";
import {
  importFixtureAccount,
  preparationContext,
} from "./account_preparation.ts";
import { fixtureGate } from "./fixture_coordination.ts";
import type { FixtureScope } from "./fixture_scope.ts";
import {
  ACCOUNT_B,
  identityAccount,
  identityFixture,
  VAULT_A,
} from "./identity.ts";

export type VersionsFixture = Awaited<ReturnType<typeof openFixture>>;

export function withSourceVersions(
  body: (f: VersionsFixture) => Promise<void> | void,
): Promise<void> {
  return identityFixture(async (root, scope) =>
    await body(await openFixture(root, scope))
  );
}

/** The real file calls, with the first one of this kind for a file of this name
 * held. A read has its bytes by then; a write has not begun. */
export function holdFileCall(
  scope: FixtureScope,
  call: "createFile" | "readFile",
  name: string,
) {
  const entered = fixtureGate(scope), released = fixtureGate(scope);
  let waiting = true;
  async function hold(file: string) {
    if (!waiting || !file.endsWith(`/${name}`)) return;
    waiting = false;
    entered.resolve();
    await released.promise;
  }
  const files: VersionFiles = {
    ...VERSION_FILES,
    async createFile(file, bytes) {
      if (call === "createFile") await hold(file);
      await VERSION_FILES.createFile(file, bytes);
    },
    async readFile(file) {
      const bytes = await VERSION_FILES.readFile(file);
      if (call === "readFile") await hold(file);
      return bytes;
    },
  };
  return { files, entered: entered.promise, release: released.resolve };
}

async function openFixture(root: string, scope: FixtureScope) {
  Deno.mkdirSync(`${root}/instance`);
  const context = preparationContext(`${root}/instance`, {});
  scope.defer(context.retire);
  scope.defer(() => context.accounts.retireCredentials());
  await context.createInitial();
  context.signing.initialize();
  const alice = context.accounts.byLogin("alice")!;
  importFixtureAccount(
    context.accounts,
    identityAccount({
      id: ACCOUNT_B,
      login: "recipient",
      passwordChangeRequired: true,
    }),
  );
  const clock = { now: 1 };
  const sessions = new InstanceSessions(context.accounts, context.signing, {
    expirySeconds: 1000,
  }, { now: () => clock.now });
  const acl = new AclRepository(`${root}/vault-meta`, VAULT_A, {
    accounts: context.accounts,
  });
  /** What the first account may do in the vault. */
  function level(value: "admin" | "edit") {
    acl.save(
      {
        everybody: "edit",
        grants: { [alice.id]: value, [ACCOUNT_B]: "admin" },
      },
      acl.capture(),
      { updateId: createUuid(), actorId: alice.id },
    );
  }
  level("admin");
  const lifetime = createOperationLease("live", [() => undefined]);
  scope.defer(lifetime.retire);
  const target = {
    id: VAULT_A,
    identity: {},
    acl,
    lifecycle: { epoch: 0, operational: () => true },
  };
  const authority = new InstanceAuthority(
    sessions,
    () => target,
    lifetime.lease,
  );
  const principal = (
    accountId: string,
    expiresAt: number,
    passwordChangeRequired = false,
  ): AccountPrincipal => ({
    kind: "account",
    accountId,
    credentialRevision: 0,
    signingRevision: context.signing.capture().value.signingRevision,
    expiresAt,
    passwordChangeRequired,
  });
  const session = (expiresAt = Number.MAX_SAFE_INTEGER) =>
    authority.lease(principal(alice.id, expiresAt), "manageVault");
  const admin = (expiresAt?: number) => adminAuthority(session(expiresAt));
  const instancePath = Deno.realPathSync(context.accounts.root);
  const bundledRoot = `${root}/built-in`,
    operatorRoot = `${instancePath}/plugins`;
  /** The operator's plugin source settings, live. */
  const sources = {
    allowedsources: ["official", "lab"],
    sources: {
      official: { url: "http://git.test/official" },
      lab: { url: "http://git.test/lab" },
    } as Record<string, { url: string }>,
  };
  function addPlugin(parent: string, id: string) {
    Deno.mkdirSync(`${parent}/${id}`, { recursive: true });
    Deno.writeTextFileSync(
      `${parent}/${id}/manifest.json`,
      JSON.stringify({ id, version: "1.0.0" }),
    );
    Deno.writeTextFileSync(`${parent}/${id}/client.js`, "export {};");
  }
  return {
    scope,
    instancePath,
    record: `${instancePath}/plugin-versions.json`,
    folders: `${instancePath}/.plugin-versions`,
    clock,
    sources,
    level,
    admin,
    /** Every caller that may not install anything. */
    refused(): Record<string, () => StoreAuthority> {
      return {
        guest: () => adminAuthority(authority.lease(GUEST, "editNotes")),
        "another operation": () =>
          adminAuthority(authority.lease(
            principal(alice.id, Number.MAX_SAFE_INTEGER),
            "editNotes",
          )),
        "a password to change": () =>
          adminAuthority(authority.lease(
            principal(ACCOUNT_B, Number.MAX_SAFE_INTEGER, true),
            "manageVault",
          )),
        "a copied lease": () => adminAuthority({ ...session() }),
        "a copied authority": () => ({ ...admin() }),
      };
    },
    addBuiltIn: (id: string) => addPlugin(bundledRoot, id),
    addFolder: (id: string) => addPlugin(operatorRoot, id),
    open(files?: VersionFiles) {
      const reads = createOperationLease("live", [() => undefined], [
        lifetime.lease,
      ]);
      const admission = createOperationLease("live", [() => undefined], [
        reads.lease,
      ]);
      const shared = openSharedPlugins({
        operatorRoot,
        bundledRoot,
        reads: reads.lease,
        admission: admission.lease,
      });
      const versions = openSourceVersions({
        instancePath: context.accounts.root,
        sessions,
        shared: shared.reader.installed,
        sources: () => sources,
        reads: reads.lease,
        admission: admission.lease,
        files,
      });
      const opened = {
        ...versions,
        shared: shared.reader,
        close() {
          admission.retire();
          shared.close();
          return versions.close(Promise.resolve()).finally(reads.retire);
        },
      };
      scope.defer(opened.close);
      return opened;
    },
  };
}
