// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { AccountRepository } from "../server/auth/accounts.ts";
import { GUEST } from "../server/auth/sessions.ts";
import {
  openSingleVaultBinding,
  VaultBindingError,
} from "../server/config/vault_binding.ts";
import { singleVaultPaths } from "../server/config/single_vault.ts";
import { loadInstanceConfig } from "../server/config/loader.ts";
import { StoredConfigConflict } from "../server/config/publication_outcome.ts";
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
import { transactionContext } from "./helpers/identity_transaction.ts";
import { deniedPath, ownedPath } from "../server/vaults/roots.ts";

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

Deno.test("registry final CAS rejects an edit after staging and installs only after durable replacement", () =>
  identityFixture((root, scope) => {
    Deno.mkdirSync(`${root}/declared`);
    Deno.mkdirSync(`${root}/local`);
    const registry = open(root, {
      GLOBNOTES_DECLARED_PATH: `${root}/declared`,
    });
    scope.defer(() => registry.close());
    const initial = registry.snapshot(),
      input = { name: "local", id: VAULT_B, origin: "created" as const };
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
        "Stored configuration changed",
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
          { kind, file: at },
        ) => [kind, at]),
        [
          ["file", events[effect].source],
          ["rename", file],
          ["directory", instance],
        ],
      );
    });
  }));

for (const relocated of [false, true]) {
  for (const withAcl of [false, true]) {
    Deno.test(`registry imports exact v3 identity (${relocated ? "relocated" : "in-tree"}, ${withAcl ? "ACL" : "no ACL"})`, () =>
      identityFixture((root, scope) => {
        const env: Record<string, string> = {
          GLOBNOTES_GLOBNOTES_PATH: `${root}/external`,
        };
        if (relocated) env.GLOBNOTES__METADATA_PATH = `${root}/metadata`;
        const { notesPath, statePath, instancePath } = singleVaultPaths(
          config(root, env),
        );
        Deno.mkdirSync(notesPath);
        if (withAcl) {
          Deno.mkdirSync(statePath, { recursive: true });
          Deno.writeTextFileSync(`${statePath}/access.json`, rawAcl(VAULT_A));
        }
        const binding = seedBinding(instancePath, statePath);
        const bindingFile = `${instancePath}/single-vault.json`;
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
        });
        assertEquals(
          vault.acl!.effectiveLevel(GUEST),
          withAcl ? "view" : "none",
        );
        assertEquals(Deno.readTextFileSync(bindingFile), before);
        if (withAcl) {
          assertEquals(
            Deno.readTextFileSync(`${statePath}/access.json`),
            rawAcl(binding.id),
          );
        } else {assertThrows(() =>
            Deno.statSync(`${statePath}/access.json`), Deno.errors.NotFound);}
        registry.close();
        const reopened = open(root, env);
        scope.defer(() => reopened.close());
        assertEquals(reopened.snapshot().vaults, [vault.record]);
      }));
  }
}

Deno.test("registry does not discover folders or invent a legacy registration; corrupt binding refuses import", () =>
  identityFixture((root, scope) => {
    Deno.mkdirSync(`${root}/globnotes`);
    Deno.mkdirSync(`${root}/spare`);
    const registry = open(root);
    scope.defer(() => registry.close());
    assertEquals(registry.snapshot().vaults, []);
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

Deno.test("registry declaration identities survive removal/restart; UI origin coalesces and preserves ACL", () =>
  identityFixture((root, scope) => {
    Deno.mkdirSync(`${root}/local/.globnotes`, { recursive: true });
    Deno.writeTextFileSync(
      `${root}/local/.globnotes/access.json`,
      rawAcl(VAULT_A),
    );
    const env = { GLOBNOTES_TEAM__NOTES_PATH: `${root}/missing` };
    const first = open(root, env);
    scope.defer(() => first.close());
    assertEquals(
      first.snapshot().active.map((
        { record, available },
      ) => [record.name, available]),
      [["team_notes", false]],
    );
    const declared = first.snapshot().active[0].record.id;
    const input = { name: "local", id: VAULT_A, origin: "adopted" as const };
    const local = first.register(input, UPDATE, first.snapshot().revision);
    assertEquals(first.register(input, UPDATE, 0), local);
    first.close();
    const removed = open(root, {
      GLOBNOTES_LOCAL_PATH: `${root}/local`,
      GLOBNOTES_LOCAL_ADMIN: "future",
    });
    scope.defer(() => removed.close());
    const snapshot = removed.snapshot();
    assertEquals(
      snapshot.vaults.map((
        entry,
      ) => [entry.name, entry.id, entry.origin, entry.state]),
      [["local", VAULT_A, "adopted", "active"], [
        "team_notes",
        declared,
        "declaration",
        "inactive",
      ]],
    );
    assertEquals(
      snapshot.active.map((
        { record, acl },
      ) => [
        record.name,
        acl!.declaredAdmin.pending,
        acl!.effectiveLevel(GUEST),
      ]),
      [["local", true, "view"]],
    );
    assertEquals(directoryNames(root), [".globnotes", "local"]);
    assertEquals(
      Deno.readTextFileSync(`${root}/local/.globnotes/access.json`),
      rawAcl(VAULT_A),
    );
    removed.close();
    const restored = open(root, env);
    scope.defer(() => restored.close());
    assertEquals(
      restored.snapshot().active.map(({ record }) => [record.name, record.id]),
      [["local", VAULT_A], ["team_notes", declared]],
    );
  }));

Deno.test("PR168 registry: an unobservable adopted alias only coalesces with its saved spelling", () =>
  identityFixture((root, scope) => {
    const parent = `${root}/mounted`,
      target = `${parent}/notes`,
      alias = `${root}/local`;
    const other = `${root}/other`, metadata = `${root}/state`;
    const env = { GLOBNOTES__METADATA_PATH: metadata };
    Deno.mkdirSync(target, { recursive: true });
    Deno.symlinkSync(target, alias);
    Deno.symlinkSync(target, other);
    const initial = open(root, env);
    scope.defer(() => initial.close());
    const installed = initial.register(
      { name: "local", id: VAULT_A, origin: "adopted" },
      UPDATE,
      initial.snapshot().revision,
    );
    const revision = initial.snapshot().revision;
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

Deno.test("PR168-R4: an inactive declaration still reserves its metadata but not its notes", () =>
  identityFixture((root, scope) => {
    const parent = `${root}/parent`, child = `${parent}/child`;
    const state = `${child}/.globnotes`;
    Deno.mkdirSync(state, { recursive: true });
    Deno.writeTextFileSync(`${child}/note.md`, "ordinary notes");
    Deno.writeTextFileSync(`${state}/private.md`, "vault state");
    const env = { GLOBNOTES_PARENT_PATH: parent };
    const first = open(root, { ...env, GLOBNOTES_CHILD_PATH: child });
    scope.defer(() => first.close());
    const childId = first.snapshot().active[0].record.id;
    const parentId = first.snapshot().active[1].record.id;
    assertEquals(
      first.roots(parentId).inspect(`${state}/private.md`),
      deniedPath,
    );
    first.close();

    const next = open(root, env);
    scope.defer(() => next.close());
    assertEquals(next.snapshot().active.map(({ record }) => record.id), [
      parentId,
    ]);
    assertEquals(next.snapshot().vaults.map(({ id, state }) => [id, state]), [
      [childId, "inactive"],
      [parentId, "active"],
    ]);
    const policy = next.roots(parentId);
    assertEquals(
      policy.inspect(`${child}/note.md`),
      ownedPath(`${child}/note.md`),
    );
    assertEquals(policy.inspect(`${state}/private.md`), deniedPath);
    assertEquals(Deno.readTextFileSync(`${state}/private.md`), "vault state");
  }));

Deno.test("PR168-R4: reopen refuses redirection of the saved canonical coordinate", () =>
  identityFixture((root, scope) => {
    const notes = `${root}/notes`, alias = `${root}/alias`;
    const env = {
      GLOBNOTES_NOTES_PATH: notes,
      GLOBNOTES__METADATA_PATH: `${root}/state`,
    };
    Deno.mkdirSync(notes);
    Deno.symlinkSync(notes, alias);
    const first = open(root, env);
    scope.defer(() => first.close());
    const id = first.snapshot().active[0].record.id;
    const filename = `${root}/state/_/vaults.json`;
    first.close();
    const viaAlias = open(root, { ...env, GLOBNOTES_NOTES_PATH: alias });
    scope.defer(() => viaAlias.close());
    assertEquals(
      viaAlias.snapshot().active.map((
        { record },
      ) => [record.id, record.notes.canonical]),
      [[id, notes]],
    );
    viaAlias.close();
    const saved = Deno.readTextFileSync(filename);

    const moved = `${root}/moved`;
    Deno.renameSync(notes, moved);
    Deno.symlinkSync(moved, notes);
    assertThrows(
      () => {
        const reopened = open(root, env);
        reopened.close();
      },
      VaultRegistryError,
      "Invalid or conflicting vault registry state; operator review required.",
    );
    assertEquals(Deno.readTextFileSync(filename), saved);
  }));

Deno.test("PR168 registry: a late legacy binding cannot overwrite a conflicting registration", () =>
  identityFixture((root, scope) => {
    const { notesPath, instancePath, statePath } = singleVaultPaths(
      config(root),
    );
    Deno.mkdirSync(notesPath);
    const initial = open(root);
    scope.defer(() => initial.close());
    initial.register(
      { name: "globnotes", id: VAULT_B, origin: "adopted" },
      UPDATE,
      initial.snapshot().revision,
    );
    initial.close();
    Deno.mkdirSync(statePath);
    Deno.writeTextFileSync(`${statePath}/access.json`, rawAcl(VAULT_A));
    const binding = seedBinding(instancePath, statePath);
    assertEquals(binding.id, VAULT_A);
    // No ACL mismatch can mask the actual conflict with the registered ID.
    Deno.removeSync(`${statePath}/access.json`);
    const registryPath = `${instancePath}/vaults.json`,
      bindingPath = `${instancePath}/single-vault.json`;
    const originals = [registryPath, bindingPath].map((at) =>
      Deno.readTextFileSync(at)
    );
    assertThrows(() => open(root), VaultRegistryError);
    assertEquals(
      [registryPath, bindingPath].map((at) => Deno.readTextFileSync(at)),
      originals,
    );
  }));

Deno.test("PR168 registry: a matching late legacy binding keeps the declaration ID and becomes a durable import", () =>
  identityFixture((root, scope) => {
    const env = { GLOBNOTES_GLOBNOTES_PATH: `${root}/notes` };
    const { notesPath, instancePath, statePath } = singleVaultPaths(
      config(root, env),
    );
    Deno.mkdirSync(statePath, { recursive: true });
    const aclPath = `${statePath}/access.json`,
      bindingPath = `${instancePath}/single-vault.json`;
    const acl = rawAcl(VAULT_A);
    Deno.writeTextFileSync(aclPath, acl);
    const initial = open(root, env);
    scope.defer(() => initial.close());
    const prior = initial.snapshot();
    assertEquals(
      prior.vaults.map(({ name, id, origin }) => [name, id, origin]),
      [["globnotes", VAULT_A, "declaration"]],
    );
    initial.close();
    const withoutBinding = open(root, env);
    scope.defer(() => withoutBinding.close());
    assertEquals(withoutBinding.snapshot().vaults, prior.vaults);
    assertEquals(withoutBinding.snapshot().revision, prior.revision);
    assertThrows(() => Deno.statSync(bindingPath), Deno.errors.NotFound);
    withoutBinding.close();
    assertEquals(seedBinding(instancePath, statePath).id, VAULT_A);
    const binding = Deno.readTextFileSync(bindingPath);
    const imported = open(root, env);
    scope.defer(() => imported.close());
    const snapshot = imported.snapshot();
    assertEquals(snapshot.vaults, [{
      ...prior.vaults[0],
      origin: "single-vault",
    }]);
    assertEquals(snapshot.active[0].record.notes.configured, notesPath);
    assertEquals(snapshot.active[0].acl?.effectiveLevel(GUEST), "view");
    assertEquals(snapshot.revision, prior.revision + 1);
    assertEquals([
      Deno.readTextFileSync(aclPath),
      Deno.readTextFileSync(bindingPath),
    ], [acl, binding]);
    imported.close();
    const restarted = open(root);
    scope.defer(() => restarted.close());
    assertEquals(restarted.snapshot().vaults, snapshot.vaults);
  }));

Deno.test("registry does not overwrite external bytes, reuse physical roots, or reset invalid records", () =>
  identityFixture((root, scope) => {
    Deno.mkdirSync(`${root}/first`);
    Deno.symlinkSync(`${root}/first`, `${root}/second`);
    assertThrows(
      () =>
        open(root, {
          GLOBNOTES_FIRST_PATH: `${root}/first`,
          GLOBNOTES_SECOND_PATH: `${root}/second`,
        }),
      VaultRegistryError,
      "Invalid or conflicting vault registry",
    );
    const registry = open(root, { GLOBNOTES_FIRST_PATH: `${root}/first` });
    scope.defer(() => registry.close());
    const snapshot = registry.snapshot();
    const filename = `${root}/.globnotes/vaults.json`;
    assertEquals(Deno.statSync(filename).mode! & 0o777, 0o600);
    Deno.writeTextFileSync(filename, "null");
    assertThrows(
      () =>
        registry.register(
          { name: "second", id: VAULT_B, origin: "created" },
          UPDATE,
          snapshot.revision,
        ),
      StoredConfigConflict,
      "Stored configuration changed",
    );
    registry.close();
    assertThrows(
      () => open(root),
      VaultRegistryError,
      "Invalid or conflicting vault registry",
    );
    assertEquals(Deno.readTextFileSync(filename), "null");
  }));

for (const late of [false, true]) {
  Deno.test(`${late ? "PR168 registry: late binding with prior registry" : "registry: first legacy binding"} settles a decided journal before importing`, () =>
    identityFixture(async (root, scope) => {
      const env: Record<string, string> = late
        ? { GLOBNOTES_TEAM_PATH: `${root}/team` }
        : {};
      const { notesPath, instancePath, statePath } = singleVaultPaths(
        config(root, env),
      );
      Deno.mkdirSync(notesPath);
      Deno.mkdirSync(statePath);
      Deno.mkdirSync(instancePath);
      let prior: ReturnType<ReturnType<typeof open>["snapshot"]> | undefined;
      if (late) {
        const initial = open(root, env);
        scope.defer(() => initial.close());
        prior = initial.snapshot();
        assertEquals(prior.vaults.map(({ name }) => name), ["team"]);
        initial.close();
      }
      const bindingFile = `${instancePath}/single-vault.json`;
      const binding = JSON.stringify({
        version: 1,
        id: VAULT_A,
        createdAt: "2026-11-17T11:22:00.000Z",
      });
      Deno.writeTextFileSync(bindingFile, binding);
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
        ).after.raw
      );
      assertThrows(
        () => Deno.statSync(`${statePath}/access.json`),
        Deno.errors.NotFound,
      );
      const registry = open(root, env);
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
      assertEquals(snapshot.vaults, [vault.record, ...(prior?.vaults ?? [])]);
      assertEquals(snapshot.revision, (prior?.revision ?? 0) + 1);
      registry.close();
      const reopened = open(root, env);
      scope.defer(() => reopened.close());
      assertEquals(reopened.snapshot().vaults, snapshot.vaults);
      assertEquals(reopened.snapshot().revision, snapshot.revision);
    }));
}
