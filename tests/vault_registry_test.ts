// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { OwnershipError } from "../shared/ownership.js";
import { AccountRepository } from "../server/auth/accounts.ts";
import { GUEST } from "../server/auth/sessions.ts";
import { IdentityTransactionUnavailable } from "../server/auth/transaction_outcome.ts";
import { loadInstanceConfig } from "../server/config/loader.ts";
import {
  PublicationRecoveryRequired,
  StoredConfigConflict,
} from "../server/config/publication_outcome.ts";
import { singleVaultPaths } from "../server/config/single_vault.ts";
import {
  openSingleVaultBinding,
  VaultBindingError,
} from "../server/config/vault_binding.ts";
import { VaultRootError } from "../server/vaults/layout.ts";
import {
  openVaultRegistry,
  VaultRegistryError,
} from "../server/vaults/registry.ts";
import { recoveryForRoot } from "./helpers/account_preparation.ts";
import { directoryNames } from "./helpers/directory_names.ts";
import { observeDurability } from "./helpers/durability.ts";
import {
  identityFixture,
  UPDATE,
  VAULT_A,
  VAULT_B,
} from "./helpers/identity.ts";
import {
  transactionContext,
  withIdentityCloseFailure,
} from "./helpers/identity_transaction.ts";

const storageConflict = "Stored configuration changed";
const registryConflict =
  "Invalid or conflicting vault registry state; operator review required.";

function config(root: string, env: Record<string, string> = {}) {
  return loadInstanceConfig({
    env: { GLOBNOTES__VAULTS_BASEPATH: root, ...env },
  }).config;
}

function open(root: string, env: Record<string, string> = {}) {
  const settings = config(root, env);
  const { instancePath } = singleVaultPaths(settings);
  const ownership = recoveryForRoot(instancePath);
  const accounts = new AccountRepository(instancePath);
  try {
    const registry = openVaultRegistry({
      config: settings,
      accounts,
      authority: ownership.authority,
      retainIdentityRecovery() {
        throw new Error("Unexpected retained recovery");
      },
    });
    return Object.freeze({
      ...registry,
      close() {
        registry.close();
        accounts.retireCredentials();
        ownership.close();
      },
    });
  } catch (error) {
    accounts.retireCredentials();
    ownership.close();
    throw error;
  }
}

function seedBinding(instance: string, metadata: string) {
  const owner = recoveryForRoot(instance);
  try {
    return openSingleVaultBinding(
      instance,
      `${metadata}/access.json`,
      () => undefined,
    );
  } finally {
    owner.close();
  }
}

const rawBinding = (id: string) =>
  JSON.stringify({
    version: 1,
    id,
    createdAt: "2026-11-17T11:22:00.000Z",
  });

const rawAcl = (id: string) =>
  JSON.stringify({
    version: 1,
    vaultId: id,
    revision: 1,
    updateId: null,
    updateActorId: null,
    everybody: "view",
    grants: {},
  });

Deno.test("registry is empty on a fresh instance and refuses a corrupt binding", () =>
  identityFixture((root, scope) => {
    Deno.mkdirSync(`${root}/globnotes`);
    Deno.mkdirSync(`${root}/spare`);
    const registry = open(root);
    scope.defer(() => registry.close());
    assertEquals(registry.snapshot(), {
      version: 1,
      revision: 0,
      updateId: null,
      vaults: [],
      active: [],
    });
    registry.close();
    const instance = `${root}/.globnotes`;
    assertEquals(directoryNames(instance), ["identity.lock"]);
    Deno.writeTextFileSync(`${instance}/single-vault.json`, "null");
    assertThrows(
      () => open(root),
      VaultBindingError,
      "Single-vault binding requires operator recovery",
    );
    assertEquals(directoryNames(instance), [
      "identity.lock",
      "single-vault.json",
    ]);
    assertEquals(
      Deno.readTextFileSync(`${instance}/single-vault.json`),
      "null",
    );
  }));

for (const relocated of [false, true]) {
  for (const withAcl of [false, true]) {
    Deno.test(`registry imports the exact legacy ID (${relocated ? "relocated" : "in-tree"}, ${withAcl ? "ACL" : "no ACL"})`, () =>
      identityFixture((root, scope) => {
        const env: Record<string, string> = {
          GLOBNOTES_GLOBNOTES_PATH: `${root}/external`,
        };
        if (relocated) env.GLOBNOTES__METADATA_PATH = `${root}/metadata`;
        const { notesPath, instancePath, statePath } = singleVaultPaths(
          config(root, env),
        );
        Deno.mkdirSync(notesPath);
        const access = `${statePath}/access.json`,
          bindingFile = `${instancePath}/single-vault.json`;
        if (withAcl) {
          Deno.mkdirSync(statePath, { recursive: true });
          Deno.writeTextFileSync(access, rawAcl(VAULT_A));
        }
        const binding = seedBinding(instancePath, statePath);
        const before = Deno.readTextFileSync(bindingFile);
        const registry = open(root, env);
        scope.defer(() => registry.close());
        const [vault] = registry.snapshot().active;
        assertEquals(vault.record, {
          id: binding.id,
          name: "globnotes",
          notes: { configured: notesPath, canonical: notesPath },
          metadata: { configured: statePath, canonical: statePath },
          state: "active",
          origin: "single-vault",
          metadataObserved: withAcl,
        });
        assertEquals(vault.available, true);
        assertEquals(
          vault.acl?.effectiveLevel(GUEST),
          withAcl ? "view" : "none",
        );
        assertEquals(Deno.readTextFileSync(bindingFile), before);
        if (withAcl) {
          assertEquals(Deno.readTextFileSync(access), rawAcl(binding.id));
        } else {
          assertThrows(() => Deno.statSync(access), Deno.errors.NotFound);
        }
        const reserved = registry.reservedRoots();
        assertEquals([
          reserved.containsCanonical(`${notesPath}/note.md`),
          reserved.containsCanonical(access),
          reserved.containsCanonical(bindingFile),
          reserved.containsCanonical(`${root}/metadata/other`),
        ], [false, true, true, relocated]);
        assertEquals(registry.protectedRoots(binding.id), [
          instancePath,
          ...(relocated ? [`${root}/metadata`] : []),
          statePath,
        ]);
        registry.close();
        const reopened = open(root, env);
        scope.defer(() => reopened.close());
        assertEquals(reopened.snapshot().vaults, [vault.record]);
      }));
  }
}

Deno.test("declarations and UI registrations coexist and retain IDs and data on restart", () =>
  identityFixture((root, scope) => {
    const team = `${root}/team`, local = `${root}/local`;
    Deno.mkdirSync(`${team}/.globnotes`, { recursive: true });
    Deno.mkdirSync(`${local}/.globnotes`, { recursive: true });
    Deno.writeTextFileSync(`${team}/note.md`, "team note");
    Deno.writeTextFileSync(`${local}/.globnotes/access.json`, rawAcl(VAULT_A));
    const env = { GLOBNOTES_TEAM__NOTES_PATH: team };
    const first = open(root, env);
    scope.defer(() => first.close());
    const initial = first.snapshot();
    const [declared] = initial.vaults;
    assertEquals(declared.name, "team_notes");
    const input = { name: "local", id: VAULT_A, origin: "adopted" as const };
    const registered = first.register(input, UPDATE, initial.revision);
    assertEquals(first.register(input, UPDATE, initial.revision), registered);
    assertEquals(first.snapshot().revision, initial.revision + 1);
    first.close();

    const removed = open(root, { GLOBNOTES_LOCAL_PATH: local });
    scope.defer(() => removed.close());
    const snapshot = removed.snapshot();
    assertEquals(snapshot.vaults, [registered, {
      ...declared,
      state: "inactive",
    }]);
    assertEquals(
      snapshot.active.map((
        { record, available, acl },
      ) => [record.name, available, acl?.effectiveLevel(GUEST)]),
      [["local", true, "view"]],
    );
    assertEquals([
      removed.reservedRoots().containsCanonical(
        `${team}/.globnotes/config.toml`,
      ),
      removed.reservedRoots().containsCanonical(`${team}/note.md`),
      Deno.readTextFileSync(`${team}/note.md`),
      Deno.readTextFileSync(`${local}/.globnotes/access.json`),
    ], [true, false, "team note", rawAcl(VAULT_A)]);
    removed.close();
    const restored = open(root, env);
    scope.defer(() => restored.close());
    assertEquals(restored.snapshot().vaults, [registered, declared]);
  }));

Deno.test("registry admits returned storage only after validating it against the other roots", () =>
  identityFixture((root, scope) => {
    const alpha = `${root}/alpha`, beta = `${root}/beta`;
    Deno.mkdirSync(alpha);
    const registry = open(root, {
      GLOBNOTES_ALPHA_PATH: alpha,
      GLOBNOTES_BETA_PATH: beta,
    });
    scope.defer(() => registry.close());
    const view = () =>
      registry.snapshot().active.map((
        { record, available },
      ) => [record.name, available]);
    const initial = registry.snapshot();
    const persistence = `${root}/.globnotes/vaults.json`;
    const original = Deno.readTextFileSync(persistence);
    assertEquals(view(), [["alpha", true], ["beta", false]]);
    Deno.symlinkSync(alpha, beta);
    assertThrows(
      () => registry.revalidate(),
      VaultRootError,
      "Conflicting or changed vault filesystem roots.",
    );
    assertEquals(registry.snapshot(), initial);
    Deno.removeSync(beta);
    Deno.mkdirSync(beta);
    registry.revalidate();
    assertEquals(view(), [["alpha", true], ["beta", true]]);
    assertEquals(registry.snapshot().vaults, initial.vaults);
    assertEquals(registry.snapshot().revision, initial.revision);
    assertEquals(Deno.readTextFileSync(persistence), original);
  }));

Deno.test("preflight checks inactive metadata and does not publish on conflict", () =>
  identityFixture((root, scope) => {
    const newcomer = `${root}/local`;
    const declaredPath = `${newcomer}/.globnotes/retired`;
    Deno.mkdirSync(declaredPath, { recursive: true });
    const declared = open(root, { GLOBNOTES_RETIRED_PATH: declaredPath });
    scope.defer(() => declared.close());
    declared.close();

    const registry = open(root);
    scope.defer(() => registry.close());
    const before = registry.snapshot();
    assertEquals(before.vaults.map(({ state }) => state), ["inactive"]);
    assertEquals(before.active, []);
    const input = { name: "local", id: VAULT_B, origin: "adopted" } as const;
    assertThrows(
      () => registry.preflight(input, before.revision),
      VaultRootError,
      "Conflicting or changed vault filesystem roots.",
    );
    assertEquals(registry.snapshot(), before);
    assertEquals(directoryNames(`${newcomer}/.globnotes`), ["retired"]);
  }));

Deno.test("registry imports a matching binding that appears after the first write", () =>
  identityFixture((root, scope) => {
    const env = { GLOBNOTES_GLOBNOTES_PATH: `${root}/notes` };
    const { notesPath, instancePath, statePath } = singleVaultPaths(
      config(root, env),
    );
    Deno.mkdirSync(statePath, { recursive: true });
    const aclFile = `${statePath}/access.json`,
      bindingFile = `${instancePath}/single-vault.json`;
    Deno.writeTextFileSync(aclFile, rawAcl(VAULT_A));
    const registry = open(root, env);
    scope.defer(() => registry.close());
    const initial = registry.snapshot();
    assertEquals(initial.vaults.map(({ id, origin }) => [id, origin]), [[
      VAULT_A,
      "declaration",
    ]]);
    assertThrows(() => Deno.statSync(bindingFile), Deno.errors.NotFound);
    Deno.writeTextFileSync(bindingFile, rawBinding(VAULT_A));
    registry.revalidate();
    const imported = registry.snapshot();
    assertEquals(imported.vaults, [{
      ...initial.vaults[0],
      origin: "single-vault",
    }]);
    assertEquals(imported.revision, initial.revision + 1);
    assertEquals(imported.active[0].record.notes.configured, notesPath);
    assertEquals(imported.active[0].acl?.effectiveLevel(GUEST), "view");
    assertEquals([
      Deno.readTextFileSync(aclFile),
      Deno.readTextFileSync(bindingFile),
    ], [
      rawAcl(VAULT_A),
      rawBinding(VAULT_A),
    ]);
    registry.close();
    const reopened = open(root);
    scope.defer(() => reopened.close());
    assertEquals(reopened.snapshot().vaults, imported.vaults);
  }));

Deno.test("registry refuses a late binding that contradicts the registered ID", () =>
  identityFixture((root, scope) => {
    const { notesPath, instancePath } = singleVaultPaths(config(root));
    Deno.mkdirSync(notesPath);
    const registry = open(root);
    scope.defer(() => registry.close());
    registry.register(
      { name: "globnotes", id: VAULT_B, origin: "adopted" },
      UPDATE,
      0,
    );
    const filename = `${instancePath}/vaults.json`;
    const original = Deno.readTextFileSync(filename);
    registry.close();
    Deno.writeTextFileSync(
      `${instancePath}/single-vault.json`,
      rawBinding(VAULT_A),
    );
    assertThrows(() => open(root), VaultRegistryError, registryConflict);
    assertEquals(Deno.readTextFileSync(filename), original);
    assertEquals(
      Deno.readTextFileSync(`${instancePath}/single-vault.json`),
      rawBinding(VAULT_A),
    );
  }));

Deno.test("registry rejects a conflicting binding restored after legacy import", () =>
  identityFixture((root, scope) => {
    const { notesPath, instancePath } = singleVaultPaths(config(root));
    Deno.mkdirSync(notesPath);
    Deno.mkdirSync(instancePath);
    const binding = `${instancePath}/single-vault.json`;
    const filename = `${instancePath}/vaults.json`;
    Deno.writeTextFileSync(binding, rawBinding(VAULT_A));
    const imported = open(root);
    scope.defer(() => imported.close());
    const [saved] = imported.snapshot().vaults;
    const original = Deno.readTextFileSync(filename);
    imported.close();

    Deno.removeSync(binding);
    const reopened = open(root);
    scope.defer(() => reopened.close());
    assertEquals(reopened.snapshot().vaults, [saved]);
    Deno.writeTextFileSync(binding, rawBinding(VAULT_A));
    reopened.revalidate();
    assertEquals(Deno.readTextFileSync(filename), original);

    Deno.writeTextFileSync(binding, rawBinding(VAULT_B));
    assertThrows(
      () => reopened.revalidate(),
      VaultRegistryError,
      registryConflict,
    );
    reopened.close();
    assertThrows(() => open(root), VaultRegistryError, registryConflict);
    assertEquals(Deno.readTextFileSync(filename), original);
  }));

Deno.test("registry retries directory durability and retires the exact publication candidate", () =>
  identityFixture((root, scope) => {
    const registry = open(root);
    scope.defer(() => registry.close());
    Deno.mkdirSync(`${root}/local`);
    const instance = `${root}/.globnotes`, file = `${instance}/vaults.json`;
    observeDurability((events, failSync) => {
      const link = Deno.linkSync;
      Deno.linkSync = (from, to) => {
        link(from, to);
        if (to === file) failSync(instance);
      };
      const registered = registry.register(
        { name: "local", id: VAULT_A, origin: "created" },
        UPDATE,
        0,
      );
      const committed = events.findIndex(({ kind, file: at }) =>
        kind === "link" && at === file
      );
      const candidate = events[committed].source;
      assertEquals(
        events.slice(committed).map(({ kind, file }) => [kind, file]),
        [
          ["link", file],
          ["directory", instance],
          ["file", file],
          ["directory", instance],
          ["directory", instance],
          ["unlink", candidate],
        ],
      );
      assertEquals(registry.snapshot().vaults, [registered]);
    }, (name) => name.startsWith(`${instance}/.config-`));
    registry.close();
    assertEquals(directoryNames(instance), ["identity.lock", "vaults.json"]);
  }));

for (const lostRoot of ["notes", "metadata"]) {
  Deno.test(`registry installs a vault as unavailable if its ${lostRoot} disappear during the durability retry`, () =>
    identityFixture((root, scope) => {
      const registry = open(root);
      scope.defer(() => registry.close());
      const notes = `${root}/local`, offline = `${root}/offline`;
      const metadata = `${notes}/.globnotes`;
      const unavailable = lostRoot === "notes" ? notes : metadata;
      const instance = `${root}/.globnotes`, file = `${instance}/vaults.json`;
      Deno.mkdirSync(notes);
      Deno.writeTextFileSync(`${notes}/note.md`, "note on removable storage");
      if (lostRoot === "metadata") {
        Deno.mkdirSync(metadata);
        Deno.writeTextFileSync(`${metadata}/access.json`, rawAcl(VAULT_A));
      }
      const registered = observeDurability((events, failSync) => {
        const link = Deno.linkSync, openFile = Deno.openSync;
        let linked = false, directorySyncs = 0;
        Deno.linkSync = (from, to) => {
          link(from, to);
          if (to === file) {
            linked = true;
            failSync(instance);
          }
        };
        Deno.openSync = (at, options) => {
          const handle = openFile(at, options);
          if (linked && at === instance) {
            const sync = handle.syncSync.bind(handle);
            handle.syncSync = () => {
              if (++directorySyncs === 2) Deno.renameSync(unavailable, offline);
              sync();
            };
          }
          return handle;
        };
        const record = registry.register(
          { name: "local", id: VAULT_A, origin: "created" },
          UPDATE,
          0,
        );
        const committed = events.findIndex(({ kind, file: at }) =>
          kind === "link" && at === file
        );
        assertEquals(
          events.slice(committed).map(({ kind, file }) => [kind, file]),
          [
            ["link", file],
            ["directory", instance],
            ["file", file],
            ["rename", offline],
            ["directory", instance],
            ["directory", instance],
          ],
        );
        assertThrows(() => Deno.statSync(unavailable), Deno.errors.NotFound);
        assertEquals(registry.snapshot().active, [
          { record, available: false, acl: null },
        ]);
        return record;
      });
      assertEquals(registry.snapshot().vaults, [registered]);
      registry.revalidate();
      assertEquals(registry.snapshot().active, [
        { record: registered, available: false, acl: null },
      ]);
      if (lostRoot === "metadata") {
        // The same pathname with a different inode does not restore the ACL.
        Deno.mkdirSync(metadata);
        registry.revalidate();
        assertEquals(registry.snapshot().active, [
          { record: registered, available: false, acl: null },
        ]);
        Deno.removeSync(metadata);
      }
      Deno.renameSync(offline, unavailable);
      registry.revalidate();
      assertEquals(
        registry.snapshot().active.map((
          { record, available, acl },
        ) => [record, available, acl?.effectiveLevel(GUEST)]),
        [[registered, true, lostRoot === "metadata" ? "view" : "none"]],
      );
      assertEquals(registry.snapshot().revision, 1);
      assertEquals(
        Deno.readTextFileSync(`${notes}/note.md`),
        "note on removable storage",
      );
    }));
}

Deno.test("registry distinguishes missing known metadata from a vault that never had metadata", () =>
  identityFixture((root, scope) => {
    const known = `${root}/known`, fresh = `${root}/fresh`;
    const metadata = `${known}/.globnotes`, offline = `${root}/offline`;
    Deno.mkdirSync(metadata, { recursive: true });
    Deno.writeTextFileSync(`${metadata}/access.json`, rawAcl(VAULT_A));
    Deno.mkdirSync(fresh);
    const registry = open(root, {
      GLOBNOTES_KNOWN_PATH: known,
      GLOBNOTES_FRESH_PATH: fresh,
    });
    scope.defer(() => registry.close());
    const initial = registry.snapshot();
    function availability() {
      return registry.snapshot().active.map((
        { record, available, acl },
      ) => [record.name, available, acl?.effectiveLevel(GUEST) ?? null]);
    }
    const available = [["fresh", true, "none"], ["known", true, "view"]];
    assertEquals(availability(), available);

    Deno.renameSync(metadata, offline);
    registry.revalidate();
    assertEquals(availability(), [["fresh", true, "none"], [
      "known",
      false,
      null,
    ]]);
    assertEquals(registry.snapshot().active[1].acl, null);
    assertEquals(registry.snapshot().vaults, initial.vaults);

    Deno.renameSync(offline, metadata);
    registry.revalidate();
    assertEquals(availability(), available);
    assertEquals(registry.snapshot().revision, initial.revision);
    assertEquals(
      Deno.readTextFileSync(`${metadata}/access.json`),
      rawAcl(VAULT_A),
    );

    const freshMetadata = `${fresh}/.globnotes`;
    Deno.mkdirSync(freshMetadata);
    registry.revalidate();
    assertEquals(availability(), available);
    const [nowObserved, stillKnown] = registry.snapshot().vaults;
    assertEquals([nowObserved, stillKnown], [
      { ...initial.vaults[0], metadataObserved: true },
      initial.vaults[1],
    ]);
    Deno.renameSync(freshMetadata, `${root}/fresh-offline`);
    registry.revalidate();
    assertEquals(availability(), [
      ["fresh", false, null],
      ["known", true, "view"],
    ]);
  }));

Deno.test("registry keeps missing observed metadata unavailable after restart", () =>
  identityFixture((root, scope) => {
    const notes = `${root}/local`, metadata = `${notes}/.globnotes`;
    const offline = `${root}/offline`;
    const env = { GLOBNOTES_LOCAL_PATH: notes };
    Deno.mkdirSync(metadata, { recursive: true });
    Deno.writeTextFileSync(`${metadata}/access.json`, rawAcl(VAULT_A));
    const registry = open(root, env);
    scope.defer(() => registry.close());
    const [{ record, acl }] = registry.snapshot().active;
    assertEquals(record.metadataObserved, true);
    assertEquals(acl?.effectiveLevel(GUEST), "view");
    Deno.renameSync(metadata, offline);
    registry.revalidate();
    assertEquals(registry.snapshot().active, [{
      record,
      available: false,
      acl: null,
    }]);
    registry.close();

    const reopened = open(root, env);
    scope.defer(() => reopened.close());
    assertEquals(reopened.snapshot().active, [{
      record,
      available: false,
      acl: null,
    }]);
    Deno.renameSync(offline, metadata);
    reopened.revalidate();
    assertEquals(
      reopened.snapshot().active.map((vault) => [
        vault.record,
        vault.available,
        vault.acl?.effectiveLevel(GUEST),
      ]),
      [[record, true, "view"]],
    );
  }));

Deno.test("registry remembers metadata created by the first ACL save before revalidation", () =>
  identityFixture((root, scope) => {
    const notes = `${root}/local`, metadata = `${notes}/.globnotes`;
    const offline = `${root}/offline`;
    const registryFile = `${root}/.globnotes/vaults.json`;
    const env = { GLOBNOTES_LOCAL_PATH: notes };
    Deno.mkdirSync(notes);
    const registry = open(root, env);
    scope.defer(() => registry.close());
    const [{ record, available, acl }] = registry.snapshot().active;
    assertEquals(record.metadataObserved, false);
    assertEquals(available, true);
    assert(acl);
    acl.save({ everybody: "view", grants: {} }, acl.capture(), {
      updateId: UPDATE,
      actorId: null,
    });
    assertEquals(acl.effectiveLevel(GUEST), "view");
    const observed = { ...record, metadataObserved: true };
    assertEquals(JSON.parse(Deno.readTextFileSync(registryFile)).vaults, [
      observed,
    ]);
    Deno.renameSync(metadata, offline);
    registry.revalidate();
    assertEquals(registry.snapshot().active, [{
      record: observed,
      available: false,
      acl: null,
    }]);

    Deno.mkdirSync(metadata);
    registry.revalidate();
    assertEquals(registry.snapshot().active, [{
      record: observed,
      available: false,
      acl: null,
    }]);
  }));

Deno.test("registry retires retained ACL mutations even when a successor opens the unchanged ACL", () =>
  identityFixture((root, scope) => {
    const notes = `${root}/local`, metadata = `${notes}/.globnotes`;
    const file = `${metadata}/access.json`;
    Deno.mkdirSync(metadata, { recursive: true });
    Deno.writeTextFileSync(file, rawAcl(VAULT_A));
    const env = { GLOBNOTES_LOCAL_PATH: notes };
    const registry = open(root, env);
    scope.defer(() => registry.close());
    const { acl } = registry.snapshot().active[0];
    assert(acl);
    const update = { updateId: UPDATE, actorId: null };
    acl.save({ everybody: "edit", grants: {} }, acl.capture(), update);
    const cached = acl.capture(), stored = Deno.readTextFileSync(file);
    assertEquals(acl.effectiveLevel(GUEST), "edit");
    registry.close();

    const staleSave = () =>
      acl.save({ everybody: "none", grants: {} }, cached, update);
    assertThrows(staleSave, OwnershipError, "Owner is retired");
    assertThrows(
      () => acl.prepareParents(),
      OwnershipError,
      "Owner is retired",
    );
    assertEquals(Deno.readTextFileSync(file), stored);

    const successor = open(root, env);
    scope.defer(() => successor.close());
    const current = successor.snapshot().active[0].acl;
    assert(current);
    assertEquals(current.capture().persistence, cached.persistence);
    assertThrows(staleSave, OwnershipError, "Owner is retired");
    assertEquals(Deno.readTextFileSync(file), stored);
    let staged = false, retiredDuringValidation = false;
    assertThrows(
      () =>
        current.save(
          { everybody: "none", grants: {} },
          current.capture(),
          update,
          () => {
            if (staged) {
              successor.close();
              retiredDuringValidation = true;
            }
          },
          () => {
            staged = true;
            return undefined;
          },
        ),
      OwnershipError,
      "Owner is retired",
    );
    assertEquals(retiredDuringValidation, true);
    assertEquals(Deno.readTextFileSync(file), stored);
  }));

Deno.test("registry keeps the same transaction and recovery lease when shutdown handoff rejects", () =>
  identityFixture((root, scope) => {
    const instance = `${root}/.globnotes`;
    const offline = recoveryForRoot(instance);
    scope.defer(offline.close);
    const accounts = new AccountRepository(instance);
    scope.defer(() => accounts.retireCredentials());
    const closeError = new IdentityTransactionUnavailable();
    const handoffError = new Error("fixture handoff rejected");
    const handoffs: Parameters<
      Parameters<typeof openVaultRegistry>[0]["retainIdentityRecovery"]
    >[] = [];
    const options: Parameters<typeof openVaultRegistry>[0] = {
      config: config(root),
      accounts,
      authority: offline.authority,
      retainIdentityRecovery(...transfer) {
        handoffs.push(transfer);
        throw handoffError;
      },
    };
    const registry = openVaultRegistry(options);
    scope.defer(registry.close);
    withIdentityCloseFailure(closeError, () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const error = assertThrows(
          registry.close,
          AggregateError,
          "Identity transaction close and recovery handoff failed.",
        );
        assertEquals(error.errors.length, 2);
        assertStrictEquals(error.errors[0], closeError);
        assertStrictEquals(error.errors[1], handoffError);
      }
      assertEquals(handoffs.length, 2);
      const [[transaction, retire, lease], [retried, retryRetire, retryLease]] =
        handoffs;
      assert(lease);
      assertStrictEquals(retried, transaction);
      assertStrictEquals(retryRetire, retire);
      assertStrictEquals(retryLease, lease);
      lease.assertCurrent();
      assertThrows(
        () => openVaultRegistry(options),
        VaultRegistryError,
        registryConflict,
      );
    });
    registry.close();
    assertThrows(
      handoffs[0][2]!.assertCurrent,
      OwnershipError,
      "Owner is retired",
    );
    const successor = openVaultRegistry(options);
    scope.defer(successor.close);
    assertEquals(successor.snapshot().vaults, []);
  }));

Deno.test("registry startup preserves its error with and without a rejected recovery handoff", () =>
  identityFixture((root, scope) => {
    const instance = `${root}/.globnotes`;
    const notes = `${root}/local`;
    const access = `${notes}/.globnotes/access.json`;
    Deno.mkdirSync(`${notes}/.globnotes`, { recursive: true });
    Deno.writeTextFileSync(access, rawAcl(VAULT_A));
    const offline = recoveryForRoot(instance);
    scope.defer(offline.close);
    const accounts = new AccountRepository(instance);
    scope.defer(() => accounts.retireCredentials());
    const startupError = new Error(
      "fixture ACL read failed during reconciliation",
    );
    const closeError = new IdentityTransactionUnavailable();
    const handoffError = new Error("fixture handoff rejected");
    let recoveryLease: Parameters<
      Parameters<typeof openVaultRegistry>[0]["retainIdentityRecovery"]
    >[2];
    const options: Parameters<typeof openVaultRegistry>[0] = {
      config: config(root, { GLOBNOTES_LOCAL_PATH: notes }),
      accounts,
      authority: offline.authority,
      retainIdentityRecovery(_transaction, _retire, lease) {
        recoveryLease = lease;
        throw handoffError;
      },
    };
    const read = Deno.readTextFileSync;
    Deno.readTextFileSync = (path) => {
      if (path === access) throw startupError;
      return read(path);
    };
    try {
      const original = assertThrows(
        () => openVaultRegistry(options),
        Error,
        startupError.message,
      );
      assertStrictEquals(original, startupError);
      assertEquals(recoveryLease, undefined);
      withIdentityCloseFailure(closeError, () => {
        const error = assertThrows(
          () => openVaultRegistry(options),
          AggregateError,
          "Vault registry startup and transaction cleanup failed.",
        );
        assertEquals(error.errors.length, 2);
        assertStrictEquals(error.errors[0], startupError);
        const cleanup = error.errors[1];
        assert(cleanup instanceof AggregateError);
        assertEquals(cleanup.errors.length, 2);
        assertStrictEquals(cleanup.errors[0], closeError);
        assertStrictEquals(cleanup.errors[1], handoffError);
        assert(recoveryLease);
        recoveryLease.assertCurrent();
      });
    } finally {
      Deno.readTextFileSync = read;
    }
    const successor = openVaultRegistry(options);
    scope.defer(successor.close);
    assertThrows(
      recoveryLease!.assertCurrent,
      OwnershipError,
      "Owner is retired",
    );
    assertEquals(successor.snapshot().vaults.map(({ id }) => id), [VAULT_A]);
  }));

Deno.test("registry close retires ACL writes even when publication cleanup must be retried", () =>
  identityFixture((root, scope) => {
    const anchor = `${root}/anchor`, metadata = `${anchor}/.globnotes`;
    const access = `${metadata}/access.json`, bytes = rawAcl(VAULT_A);
    const instance = `${root}/.globnotes`, file = `${instance}/vaults.json`;
    Deno.mkdirSync(metadata, { recursive: true });
    Deno.writeTextFileSync(access, bytes);
    Deno.mkdirSync(`${root}/local`);
    const offline = recoveryForRoot(instance);
    scope.defer(() => offline.close());
    const accounts = new AccountRepository(instance);
    scope.defer(() => accounts.retireCredentials());
    const options = {
      config: config(root, { GLOBNOTES_ANCHOR_PATH: anchor }),
      accounts,
      authority: offline.authority,
      retainIdentityRecovery() {
        throw new Error("Unexpected retained recovery");
      },
    };
    const registry = openVaultRegistry(options);
    scope.defer(() => registry.close());
    const initial = registry.snapshot();
    const acl = initial.active[0].acl;
    assert(acl);
    const cached = acl.capture();
    const rename = Deno.renameSync, lstat = Deno.lstatSync;
    const denial = "injected candidate inspection failure";
    let candidate: string | undefined;
    try {
      Deno.renameSync = (from, to) => {
        rename(from, to);
        if (to === file) candidate = String(from);
      };
      Deno.lstatSync = (at) => {
        if (at === candidate) throw new Deno.errors.PermissionDenied(denial);
        return lstat(at);
      };
      const error = assertThrows(
        () =>
          registry.register(
            { name: "local", id: VAULT_B, origin: "created" },
            UPDATE,
            initial.revision,
          ),
        PublicationRecoveryRequired,
        "Stored state was published; runtime recovery is required.",
      );
      assertEquals(error.outcome.committed, true);
      assert(candidate);
      assertThrows(
        () => registry.close(),
        Deno.errors.PermissionDenied,
        denial,
      );
      assertThrows(
        () => openVaultRegistry(options),
        VaultRegistryError,
        registryConflict,
      );
      assertThrows(
        () =>
          acl.save(
            { everybody: "none", grants: {} },
            cached,
            { updateId: UPDATE, actorId: null },
          ),
        OwnershipError,
        "Owner is retired",
      );
      assertEquals(Deno.readTextFileSync(access), bytes);
    } finally {
      Deno.renameSync = rename;
      Deno.lstatSync = lstat;
    }
    registry.close();
    const successor = openVaultRegistry(options);
    scope.defer(() => successor.close());
    assertEquals(
      successor.snapshot().active.map(({ record, acl }) => [
        record.name,
        record.id,
        acl?.effectiveLevel(GUEST),
      ]),
      [["anchor", VAULT_A, "view"], ["local", VAULT_B, "none"]],
    );
    assertEquals(directoryNames(instance), ["identity.lock", "vaults.json"]);
    assertEquals(Deno.readTextFileSync(access), bytes);
  }));

for (const initialOpen of [false, true]) {
  Deno.test(`registry retains a candidate across failed ${initialOpen ? "open" : "close"} until cleanup can finish`, () =>
    identityFixture((root, scope) => {
      const instance = `${root}/.globnotes`, file = `${instance}/vaults.json`;
      const notes = `${root}/local`;
      Deno.mkdirSync(notes);
      const offline = recoveryForRoot(instance);
      scope.defer(() => offline.close());
      const accounts = new AccountRepository(instance);
      scope.defer(() => accounts.retireCredentials());
      const options = {
        config: config(
          root,
          initialOpen ? { GLOBNOTES_LOCAL_PATH: notes } : {},
        ),
        accounts,
        authority: offline.authority,
        retainIdentityRecovery() {
          throw new Error("Unexpected retained recovery");
        },
      };
      const existing = initialOpen ? undefined : openVaultRegistry(options);
      scope.defer(() => existing?.close());
      const link = Deno.linkSync, remove = Deno.removeSync;
      const denial = "injected candidate unlink failure";
      let candidate: string | undefined;
      let published: string;
      try {
        Deno.linkSync = (from, to) => {
          link(from, to);
          if (to === file) candidate = String(from);
        };
        Deno.removeSync = (at, options) => {
          if (at === candidate) throw new Deno.errors.PermissionDenied(denial);
          remove(at, options);
        };
        const error = assertThrows(
          () =>
            initialOpen ? openVaultRegistry(options) : existing!.register(
              { name: "local", id: VAULT_B, origin: "created" },
              UPDATE,
              0,
            ),
          PublicationRecoveryRequired,
          "Stored state was published; runtime recovery is required.",
        );
        assertEquals([error.outcome.committed, error.outcome.state], [
          true,
          "recovery-required",
        ]);
        assert(candidate);
        published = Deno.readTextFileSync(file);
        assertEquals(Deno.readTextFileSync(candidate), published);
        if (existing) {
          assertThrows(
            () => existing.close(),
            Deno.errors.PermissionDenied,
            denial,
          );
          assertThrows(
            () => existing.snapshot(),
            OwnershipError,
            "Owner is retired",
          );
          // The same offline authority still cannot admit a second in-process owner.
          assertThrows(
            () => openVaultRegistry(options),
            VaultRegistryError,
            registryConflict,
          );
        } else {
          assertThrows(
            () => openVaultRegistry(options),
            Deno.errors.PermissionDenied,
            denial,
          );
        }
        assertEquals(Deno.readTextFileSync(candidate), published);
      } finally {
        Deno.linkSync = link;
        Deno.removeSync = remove;
      }
      existing?.close();
      // The failing CLI or server can release its lock before the next opener.
      // Pending publication custody must accept the new exclusive authority.
      offline.close();
      const successorLock = recoveryForRoot(instance);
      scope.defer(successorLock.close);
      const successorAccounts = new AccountRepository(instance);
      scope.defer(() => successorAccounts.retireCredentials());
      const reopened = openVaultRegistry({
        ...options,
        authority: successorLock.authority,
        accounts: successorAccounts,
      });
      scope.defer(() => reopened.close());
      assertEquals(directoryNames(instance), ["identity.lock", "vaults.json"]);
      assertEquals(Deno.readTextFileSync(file), published);
      assertEquals(reopened.snapshot().vaults, JSON.parse(published).vaults);
    }));
}

Deno.test("registry rejects stale revisions and storage edits during staging before publishing", () =>
  identityFixture((root, scope) => {
    Deno.mkdirSync(`${root}/declared`);
    Deno.mkdirSync(`${root}/local`);
    const registry = open(root, {
      GLOBNOTES_DECLARED_PATH: `${root}/declared`,
    });
    scope.defer(() => registry.close());
    const initial = registry.snapshot();
    const input = { name: "local", id: VAULT_B, origin: "created" as const };
    assertThrows(
      () => registry.register(input, UPDATE, 0),
      StoredConfigConflict,
      storageConflict,
    );
    const instance = `${root}/.globnotes`, file = `${instance}/vaults.json`;
    const original = Deno.readTextFileSync(file);
    const opened = Deno.openSync;
    let staged = false;
    try {
      Deno.openSync = (filename, options) => {
        const handle = opened(filename, options);
        if (
          options?.createNew &&
          String(filename).startsWith(`${instance}/.config-`)
        ) {
          const sync = handle.syncSync.bind(handle);
          handle.syncSync = () => {
            sync();
            staged = true;
            Deno.writeTextFileSync(file, original + "\n");
          };
        }
        return handle;
      };
      assertThrows(
        () => registry.register(input, UPDATE, initial.revision),
        StoredConfigConflict,
        storageConflict,
      );
    } finally {
      Deno.openSync = opened;
    }
    assertEquals(staged, true);
    assertEquals(Deno.readTextFileSync(file), original + "\n");
    Deno.writeTextFileSync(file, original);
    assertEquals(registry.snapshot(), initial);
    observeDurability((events) => {
      const installed = registry.register(input, UPDATE, initial.revision);
      assertEquals(registry.snapshot().vaults, [...initial.vaults, installed]);
      const effect = events.findIndex((event) =>
        event.kind === "rename" && event.file === file
      );
      assertEquals(
        events.slice(effect - 1, effect + 2).map((
          { kind, file },
        ) => [kind, file]),
        [
          ["file", events[effect].source],
          ["rename", file],
          ["directory", instance],
        ],
      );
    });
    assertEquals(Deno.statSync(file).mode! & 0o777, 0o600);
    registry.close();
    Deno.writeTextFileSync(file, "null");
    assertThrows(() => open(root), VaultRegistryError, registryConflict);
    assertEquals(Deno.readTextFileSync(file), "null");
  }));

Deno.test("an unobservable adopted alias coalesces only with its saved spelling and witnessed relocated policy", () =>
  identityFixture((root, scope) => {
    const parent = `${root}/mounted`, target = `${parent}/notes`;
    const alias = `${root}/local`, other = `${root}/other`;
    const metadata = `${root}/state`, policy = `${metadata}/local`;
    const offline = `${root}/offline-policy`;
    const env = { GLOBNOTES__METADATA_PATH: metadata };
    Deno.mkdirSync(target, { recursive: true });
    Deno.symlinkSync(target, alias);
    Deno.symlinkSync(target, other);
    Deno.mkdirSync(policy, { recursive: true });
    Deno.writeTextFileSync(`${policy}/access.json`, rawAcl(VAULT_A));
    const initial = open(root, env);
    scope.defer(() => initial.close());
    const installed = initial.register(
      { name: "local", id: VAULT_A, origin: "adopted" },
      UPDATE,
      initial.snapshot().revision,
    );
    const revision = initial.snapshot().revision;
    assertEquals(installed.metadataObserved, true);
    initial.close();

    const lstat = Deno.lstatSync;
    try {
      Deno.lstatSync = (filename) => {
        if (filename === target) {
          throw new Deno.errors.PermissionDenied("unavailable mount fixture");
        }
        return lstat(filename);
      };
      assertThrows(
        () => open(root, { ...env, GLOBNOTES_LOCAL_PATH: other }),
        VaultRegistryError,
      );
      const matching = open(root, { ...env, GLOBNOTES_LOCAL_PATH: alias });
      scope.defer(() => matching.close());
      assertEquals(matching.snapshot().revision, revision);
      const [{ record, available, acl }] = matching.snapshot().active;
      assertEquals([record, available, acl?.vaultId], [
        installed,
        false,
        installed.id,
      ]);
      assertEquals(acl?.effectiveLevel(GUEST), "view");

      Deno.renameSync(policy, offline);
      matching.revalidate();
      assertEquals(matching.snapshot().active, [{
        record: installed,
        available: false,
        acl: null,
      }]);
      Deno.mkdirSync(policy);
      Deno.writeTextFileSync(`${policy}/access.json`, rawAcl(VAULT_A));
      matching.revalidate();
      assertEquals(matching.snapshot().active, [{
        record: installed,
        available: false,
        acl: null,
      }]);
      matching.close();
    } finally {
      Deno.lstatSync = lstat;
    }
    Deno.removeSync(alias);
    Deno.mkdirSync(`${root}/different`);
    Deno.symlinkSync(`${root}/different`, alias);
    assertThrows(
      () => open(root, { ...env, GLOBNOTES_LOCAL_PATH: alias }),
      VaultRegistryError,
    );
  }));

for (
  const phase of ["first import", "late import", "reopening the imported vault"]
) {
  Deno.test(`registry settles a decided identity journal before ${phase}`, () =>
    identityFixture(async (root, scope) => {
      const reopening = phase === "reopening the imported vault";
      const env: Record<string, string> = phase === "late import"
        ? { GLOBNOTES_TEAM_PATH: `${root}/team` }
        : reopening
        ? { GLOBNOTES_GLOBNOTES_PATH: `${root}/legacy-notes` }
        : {};
      const { notesPath, instancePath, statePath } = singleVaultPaths(
        config(root, env),
      );
      Deno.mkdirSync(notesPath);
      Deno.mkdirSync(statePath);
      Deno.mkdirSync(instancePath);
      const bindingFile = `${instancePath}/single-vault.json`;
      const registryFile = `${instancePath}/vaults.json`;
      const binding = rawBinding(VAULT_A);
      if (reopening) Deno.writeTextFileSync(bindingFile, binding);
      let prior: ReturnType<ReturnType<typeof open>["snapshot"]> | undefined;
      if (phase !== "first import") {
        const initial = open(root, env);
        scope.defer(() => initial.close());
        prior = initial.snapshot();
        assertEquals(
          prior.vaults.map(({ name, origin }) => [name, origin]),
          reopening
            ? [["globnotes", "single-vault"]]
            : [["team", "declaration"]],
        );
        initial.close();
      }
      if (!reopening) Deno.writeTextFileSync(bindingFile, binding);
      const before = reopening && {
        raw: Deno.readTextFileSync(registryFile),
        inode: Deno.statSync(registryFile).ino,
      };
      const fixture = transactionContext(instancePath, scope, (phase) => {
        if (phase === "decided") throw new Error("interrupted after decision");
      }, statePath);
      fixture.signing.initialize();
      const staged = await fixture.stage();
      const journal = `${instancePath}/identity-transaction.json`;
      assertThrows(
        () =>
          fixture.transaction.commit(staged.meta, staged.parts, fixture.lease),
        Error,
        "Identity publication requires recovery",
      );
      fixture.retire();
      const saved = JSON.parse(Deno.readTextFileSync(journal));
      assertEquals(saved.phase, "decided");
      const [access, accounts] = ["access", "accounts"].map((role) =>
        saved.participants.find((participant: { role: string }) =>
          participant.role === role
        )
          .after.raw
      );
      assertThrows(
        () => Deno.statSync(`${statePath}/access.json`),
        Deno.errors.NotFound,
      );
      // Once imported, the recorded roots win even if the old override is gone.
      const reopenEnv = reopening ? {} : env;
      if (reopening) {
        const journalBefore = Deno.readTextFileSync(journal);
        const mode = Deno.statSync(statePath).mode!;
        Deno.chmodSync(statePath, 0o000);
        try {
          assertThrows(
            () => open(root, reopenEnv),
            VaultRegistryError,
            `Identity transaction recovery requires vault "globnotes" metadata at "${statePath}". Restore access to the folder, then restart to finish recovery.`,
          );
          assertEquals(Deno.readTextFileSync(journal), journalBefore);
        } finally {
          Deno.chmodSync(statePath, mode & 0o777);
        }
      }
      const registry = open(root, reopenEnv);
      scope.defer(() => registry.close());
      const [vault] = registry.snapshot().active;
      assert(vault.acl);
      assertEquals(vault.record.id, VAULT_A);
      assertEquals(vault.acl.effectiveLevel(GUEST), "view");
      assertEquals([
        Deno.readTextFileSync(bindingFile),
        Deno.readTextFileSync(`${statePath}/access.json`),
        Deno.readTextFileSync(`${instancePath}/accounts.json`),
      ], [binding, access, accounts]);
      assertThrows(() => Deno.statSync(journal), Deno.errors.NotFound);
      const snapshot = registry.snapshot();
      if (before) {
        assertEquals(snapshot.vaults, prior!.vaults);
        assertEquals(snapshot.revision, prior!.revision);
        assertEquals({
          raw: Deno.readTextFileSync(registryFile),
          inode: Deno.statSync(registryFile).ino,
        }, before);
      } else {
        assertEquals(snapshot.vaults, [vault.record, ...(prior?.vaults ?? [])]);
        assertEquals(snapshot.revision, (prior?.revision ?? 0) + 1);
      }
      registry.close();
      const reopened = open(root, reopenEnv);
      scope.defer(() => reopened.close());
      assertEquals(reopened.snapshot().vaults, snapshot.vaults);
      assertEquals(reopened.snapshot().revision, snapshot.revision);
    }));
}

Deno.test("registry refuses a decided legacy setup journal for a non-imported vault", () =>
  identityFixture(async (root, scope) => {
    const { instancePath } = singleVaultPaths(config(root));
    const metadata = `${root}/ordinary/.globnotes`;
    Deno.mkdirSync(metadata, { recursive: true });
    const registry = open(root);
    scope.defer(registry.close);
    registry.register(
      { name: "ordinary", id: VAULT_A, origin: "created" },
      UPDATE,
      0,
    );
    registry.close();

    const fixture = transactionContext(instancePath, scope, (phase) => {
      if (phase === "decided") throw new Error("interrupted after decision");
    }, metadata);
    fixture.signing.initialize();
    const staged = await fixture.stage();
    assertThrows(
      () =>
        fixture.transaction.commit(staged.meta, staged.parts, fixture.lease),
      IdentityTransactionUnavailable,
    );
    fixture.retire();
    const journal = `${instancePath}/identity-transaction.json`;
    const saved = Deno.readTextFileSync(journal);
    const { kind, phase, vaultId } = JSON.parse(saved);
    assertEquals([kind, phase, vaultId], ["setup", "decided", VAULT_A]);

    assertThrows(
      () => open(root),
      IdentityTransactionUnavailable,
      "Identity publication requires recovery",
    );
    assertEquals(Deno.readTextFileSync(journal), saved);
    assertThrows(
      () => Deno.statSync(`${metadata}/access.json`),
      Deno.errors.NotFound,
    );
    assertThrows(
      () => Deno.statSync(`${instancePath}/accounts.json`),
      Deno.errors.NotFound,
    );
  }));

Deno.test("registry reopens an imported vault with unreadable metadata and no pending journal", () =>
  identityFixture((root, scope) => {
    const { notesPath, instancePath, statePath } = singleVaultPaths(
      config(root),
    );
    Deno.mkdirSync(notesPath);
    Deno.mkdirSync(instancePath);
    Deno.writeTextFileSync(
      `${instancePath}/single-vault.json`,
      rawBinding(VAULT_A),
    );
    const initial = open(root);
    scope.defer(() => initial.close());
    const [{ acl }] = initial.snapshot().active;
    assert(acl);
    acl.save({ everybody: "view", grants: {} }, acl.capture(), {
      updateId: UPDATE,
      actorId: null,
    });
    const [saved] = initial.snapshot().vaults;
    assertEquals(saved.metadataObserved, true);
    assertThrows(
      () => Deno.statSync(`${instancePath}/identity-transaction.json`),
      Deno.errors.NotFound,
    );
    initial.close();

    const mode = Deno.statSync(statePath).mode!;
    Deno.chmodSync(statePath, 0o000);
    try {
      const reopened = open(root);
      scope.defer(() => reopened.close());
      assertEquals(reopened.snapshot().active, [{
        record: saved,
        available: false,
        acl: null,
      }]);
      reopened.close();
    } finally {
      Deno.chmodSync(statePath, mode & 0o777);
    }
    const restored = open(root);
    scope.defer(() => restored.close());
    assertEquals(
      restored.snapshot().active.map((vault) => [
        vault.record,
        vault.available,
        vault.acl?.effectiveLevel(GUEST),
      ]),
      [[saved, true, "view"]],
    );
  }));
