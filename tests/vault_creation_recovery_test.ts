// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { HttpError, pathfinder } from "@pathfinder/pathfinder";
import { fromFileUrl } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { createUuid } from "../shared/uuid.ts";
import { IdentityRecoveryError } from "../server/auth/bootstrap.ts";
import { VaultHub } from "../server/hub/hub.ts";
import { OperationError } from "../server/plugins/errors.ts";
import { ACCOUNT_A, identityFixture, VAULT_A } from "./helpers/identity.ts";
import { directoryNames } from "./helpers/directory_names.ts";
import { fixtureScope } from "./helpers/fixture_scope.ts";
import { fixturePasswordHash } from "./helpers/fixture_password.ts";
import { spawnOwnedChild } from "./helpers/owned_child.ts";
import { DENO } from "./helpers/process_values.ts";
import { prepareCreation } from "./helpers/vault_creation.ts";

const createInput = (name: string) => ({
  action: "create",
  name,
  operationId: createUuid(),
  everybodyElse: "view",
});

for (
  const phase of [
    "reserved",
    "mkdir",
    "metadata-pending",
    "directory",
    "acl-staged",
    "acl-installed",
    "acl",
    "registry-installed",
    "published",
  ] as const
) {
  Deno.test(`vault creation reopens exact receipt after interruption at ${phase}`, () =>
    identityFixture(async (root) => {
      const input = createInput("workbench"), operationId = input.operationId;
      const query = { action: "status", operationId };
      const inst = `${root}/.globnotes`;
      const file = `${inst}/vault-creation.json`,
        acl = `${root}/workbench/.globnotes/access.json`;
      let vaultId = "";
      await fixtureScope(async (scope) => {
        const f = await prepareCreation(root, scope, {
          checkpoint(point) {
            if (point === phase) throw new Error(`interrupted at ${phase}`);
          },
        });
        await assertRejects(
          () => f.post(input),
          Error,
          `interrupted at ${phase}`,
        );
        const saved = JSON.parse(Deno.readTextFileSync(file)).operations[0];
        vaultId = saved.vaultId;
        assertEquals(
          saved.phase,
          phase === "mkdir"
            ? "reserved"
            : phase === "acl-installed" || phase === "acl-staged"
            ? "directory"
            : phase === "registry-installed"
            ? "acl"
            : phase,
        );
        assertEquals(
          directoryNames(root).includes("workbench"),
          phase !== "reserved",
        );
        assertEquals(
          f.registry.snapshot().active.length,
          ["registry-installed", "published"].includes(phase) ? 1 : 0,
        );
        if (
          ["acl-installed", "acl", "registry-installed", "published"].includes(
            phase,
          )
        ) {
          assertEquals(
            JSON.parse(Deno.readTextFileSync(acl)).updateId,
            operationId,
          );
        } else assertThrows(() => Deno.statSync(acl), Deno.errors.NotFound);
      });
      await fixtureScope(async (scope) => {
        const f = await prepareCreation(root, scope, { reopen: true });
        const journal = Deno.readTextFileSync(file);
        const status = await (await f.post(query)).json();
        assertEquals(status.effects.available, false);
        assertEquals(Deno.readTextFileSync(file), journal);
        const bob = await f.credentials("bob", "other-password");
        assertEquals(
          (await assertRejects(() => f.post(query, bob), HttpError)).status,
          404,
        );
        const first = await (await f.post(input)).json();
        const done = phase === "mkdir"
          ? await (await f.post({
            ...input,
            action: "adopt",
            confirmation: first.confirmation,
          })).json()
          : first;
        assertEquals([done.vaultId, done.status], [vaultId, "available"]);
        const installed = Deno.readTextFileSync(acl);
        assertEquals([
          JSON.parse(installed).revision,
          JSON.parse(installed).grants,
        ], [1, { [ACCOUNT_A]: "admin" }]);
        assertEquals(await (await f.post(input)).json(), done);
        assertEquals(Deno.readTextFileSync(acl), installed);
      });
    }));
}

for (const relocated of [false, true]) {
  Deno.test(`vault creation requires reconciliation after an unrecorded metadata mkdir (${relocated ? "relocated" : "colocated"})`, () =>
    identityFixture(async (root) => {
      const input = createInput("workbench");
      const metadata = relocated
        ? `${root}/state/workbench`
        : `${root}/workbench/.globnotes`;
      const moveAside = `${root}/retained-metadata`;
      const { journal, saved, id } = await fixtureScope(async (scope) => {
        const f = await prepareCreation(root, scope, {
          relocated: relocated || undefined,
        });
        const journal = `${f.instancePath}/vault-creation.json`;
        const mkdir = Deno.mkdirSync;
        Deno.mkdirSync = (path, options) => {
          mkdir(path, options);
          if (path === metadata) {
            throw new Error("interrupted after metadata mkdir");
          }
        };
        try {
          await assertRejects(
            () => f.post(input),
            Error,
            "interrupted after metadata mkdir",
          );
        } finally {
          Deno.mkdirSync = mkdir;
        }
        const saved = Deno.readTextFileSync(journal);
        const [entry] = JSON.parse(saved).operations;
        assertEquals([entry.phase, entry.aclPersistence], [
          "metadata-pending",
          null,
        ]);
        assertEquals(directoryNames(metadata), []);
        assertEquals(f.registry.snapshot().vaults, []);
        return { journal, saved, id: entry.vaultId };
      });
      await fixtureScope(async (scope) => {
        const f = await prepareCreation(root, scope, {
          relocated: relocated || undefined,
          reopen: true,
        });
        const query = { action: "status", operationId: input.operationId };
        const pending = await (await f.post(query)).json();
        assertEquals([pending.status, pending.effects], [
          "pending",
          { directory: true, acl: false, registered: false, available: false },
        ]);
        for (const observed of ["original", "replacement"]) {
          const error = await assertRejects(() => f.post(input), HttpError);
          assertEquals([error.status, error.detail], [
            409,
            "Vault metadata requires explicit reconciliation; restore the previously approved storage state before retrying.",
          ]);
          assertEquals(Deno.readTextFileSync(journal), saved);
          assertEquals(directoryNames(metadata), []);
          Deno.renameSync(metadata, `${moveAside}-${observed}`);
          if (observed === "original") Deno.mkdirSync(metadata);
        }
        const receipt = await (await f.post(input)).json();
        assertEquals([receipt.vaultId, receipt.status], [id, "available"]);
        assertEquals(directoryNames(`${moveAside}-original`), []);
        assertEquals(directoryNames(`${moveAside}-replacement`), []);
      });
    }));
}

Deno.test("directory-phase recovery rejects a same-byte replacement of the installed ACL", () =>
  identityFixture(async (root) => {
    const input = createInput("workbench");
    const filename = `${root}/workbench/.globnotes/access.json`;
    const journal = `${root}/.globnotes/vault-creation.json`;
    await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope, {
        checkpoint(phase) {
          if (phase === "acl-installed") {
            throw new Error("interrupted after ACL write");
          }
        },
      });
      await assertRejects(
        () => f.post(input),
        Error,
        "interrupted after ACL write",
      );
      const [entry] = JSON.parse(Deno.readTextFileSync(journal)).operations;
      assertEquals(entry.phase, "directory");
      assertEquals(entry.aclPersistence?.length, 64);
    });
    const bytes = Deno.readTextFileSync(filename);
    Deno.renameSync(filename, `${root}/original-access.json`);
    Deno.writeTextFileSync(filename, bytes, { mode: 0o600 });
    assertNotEquals(
      Deno.statSync(filename).ino,
      Deno.statSync(`${root}/original-access.json`).ino,
    );
    const saved = Deno.readTextFileSync(journal);
    await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope, { reopen: true });
      const error = await assertRejects(() => f.post(input), HttpError);
      assertEquals(error.status, 409);
      assertEquals(f.registry.snapshot().vaults, []);
      assertEquals(Deno.readTextFileSync(filename), bytes);
      assertEquals(Deno.readTextFileSync(journal), saved);
    });
  }));

for (const phase of ["directory", "acl"] as const) {
  Deno.test(`adoption refuses compatibility changes at the ${phase} boundary`, () =>
    identityFixture(async (root) => {
      const input = createInput("workbench");
      const metadata = `${root}/workbench/.globnotes`;
      const config = `${metadata}/config.toml`;
      const plugin = `${metadata}/plugin-data/sample/data.json`;
      const acl = `${metadata}/access.json`;
      Deno.mkdirSync(`${metadata}/plugin-data/sample`, { recursive: true });
      Deno.writeTextFileSync(config, '[brand]\nname = "Approved"\n');
      Deno.writeTextFileSync(
        plugin,
        '{"schemaVersion":1,"revision":1,"values":{"color":"blue"}}',
      );
      const approved = await fixtureScope(async (scope) => {
        const f = await prepareCreation(root, scope, {
          checkpoint(point) {
            if (point !== phase) return;
            if (phase === "directory") {
              Deno.writeTextFileSync(config, '[brand]\nname = "Changed"\n');
            } else {
              Deno.writeTextFileSync(
                plugin,
                '{"schemaVersion":1,"revision":2,"values":{"color":"red"}}',
              );
            }
          },
        });
        const prompt = await (await f.post(input)).json();
        const approved = {
          ...input,
          action: "adopt",
          confirmation: prompt.confirmation,
        };
        assertEquals(
          (await assertRejects(() => f.post(approved), HttpError)).status,
          409,
        );
        assertEquals(f.registry.snapshot().vaults, []);
        if (phase === "directory") {
          assertThrows(() => Deno.statSync(acl), Deno.errors.NotFound);
        } else {
          assertEquals(JSON.parse(Deno.readTextFileSync(acl)).grants, {
            [ACCOUNT_A]: "admin",
          });
        }
        return approved;
      });
      await fixtureScope(async (scope) => {
        const f = await prepareCreation(root, scope, { reopen: true });
        assertEquals(
          (await assertRejects(() => f.post(approved), HttpError)).status,
          409,
        );
        assertEquals(f.registry.snapshot().vaults, []);
      });
    }));
}

Deno.test("retry refuses replacement metadata for a published vault after restart", () =>
  identityFixture(async (root) => {
    const input = createInput("studio");
    const metadata = `${root}/state/studio`;
    const id = await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope, { relocated: true });
      const outcome = await (await f.post(input)).json();
      assertEquals(outcome.status, "available");
      return outcome.vaultId;
    });
    const acl = Deno.readTextFileSync(`${metadata}/access.json`);
    Deno.renameSync(metadata, `${root}/original-state`);
    Deno.mkdirSync(metadata);
    Deno.writeTextFileSync(`${metadata}/access.json`, acl, { mode: 0o600 });
    await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope, {
        relocated: true,
        reopen: true,
      });
      const result = await (await f.post(input)).json();
      assertEquals([result.vaultId, result.status], [
        id,
        "registered_unavailable",
      ]);
      assertEquals(f.services.activeBundle(id), undefined);
      assertEquals(directoryNames(metadata), ["access.json"]);
    });
    Deno.renameSync(metadata, `${root}/replacement-state`);
    Deno.renameSync(`${root}/original-state`, metadata);
    await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope, {
        relocated: true,
        reopen: true,
      });
      const target = f.registry.snapshot().active.find(({ record }) =>
        record.id === id
      );
      assert(target?.acl);
      const before = target.acl.capture();
      target.acl.save(
        { everybody: "none", grants: before.value.grants },
        before,
        { updateId: createUuid(), actorId: ACCOUNT_A },
      );
      const changed = Deno.readTextFileSync(`${metadata}/access.json`);
      assertNotEquals(changed, acl);
      const result = await (await f.post(input)).json();
      assertEquals([result.vaultId, result.status], [id, "available"]);
      assertEquals(Deno.readTextFileSync(`${metadata}/access.json`), changed);
    });
  }));

Deno.test("provisioning settles an account-only failure after its registered vault disappears", () =>
  identityFixture(async (root, scope) => {
    const notes = `${root}/bravo`;
    const acl = `${notes}/.globnotes/access.json`;
    const events: string[] = [];
    let missing = false, missedLookups = 0;
    const f = await prepareCreation(root, scope, {
      hash(password) {
        // Recipient hashing starts only after the admitted Admin and ACL CAS
        // checks. Withdraw the path before preparation can publish anything.
        assertEquals(Deno.statSync(acl).isFile, true);
        events.push("admitted");
        missing = true;
        return Promise.resolve(fixturePasswordHash(password));
      },
    });
    const created = await (await f.post(createInput("bravo"))).json();
    const context = await f.routes.bind(
      f.request("/_/api/access", { headers: f.headers }),
      "bravo",
    );
    const { revision, signature } = await context.access.vault.acl.view();
    const accounts = f.sessions.accounts;
    const before = accounts.capture().value;
    const operationId = createUuid();
    const bytes = Deno.readTextFileSync(acl);
    const provisioning = context.provisioning();
    const request = {
      login: "teammate",
      temporaryPassword: "temporary-teammate-password",
      level: "view",
      operationId,
      revision,
      signature,
    };
    const lstat = Deno.lstatSync;
    Deno.lstatSync = (path) => {
      if (
        missing && typeof path === "string" &&
        (path === notes || path.startsWith(`${notes}/`))
      ) {
        missedLookups++;
        throw new Deno.errors.NotFound("Fixture vault storage unavailable");
      }
      return lstat(path);
    };
    try {
      const error = await assertRejects(
        () => provisioning.createAndAdd(context.principal, request),
        OperationError,
        "Access policy changed while this operation was pending; it was not applied.",
      );
      assertEquals([error.status, error.code, error.operationId], [
        409,
        "operation_conflict",
        operationId,
      ]);
      assertEquals(events, ["admitted"]);
      assert(missedLookups > 0);
      assertThrows(
        () => Deno.lstatSync(acl),
        Deno.errors.NotFound,
        "Fixture vault storage unavailable",
      );
      assertEquals(accounts.capture().value, {
        ...before,
        revision: before.revision + 1,
        updateId: operationId,
        provisioning: [...before.provisioning, {
          operationId,
          actorId: ACCOUNT_A,
          vaultId: created.vaultId,
          committed: false,
        }],
      });
    } finally {
      Deno.lstatSync = lstat;
    }
    assertEquals(Deno.readTextFileSync(acl), bytes);
    const replay = await assertRejects(
      () => provisioning.createAndAdd(context.principal, request),
      HttpError,
    );
    assertEquals([replay.status, replay.detail], [
      409,
      "This account creation failed; use a new operation ID.",
    ]);
    assertEquals(events, ["admitted"]);
    assertThrows(
      () => Deno.statSync(`${f.instancePath}/identity-transaction.json`),
      Deno.errors.NotFound,
    );
  }));

Deno.test("published creation reopens a clean store failure in the same process", () =>
  identityFixture(async (root, scope) => {
    const input = createInput("studio");
    const metadata = `${root}/studio/.globnotes`;
    const obstruction = `${metadata}/index.sqlite`;
    const access = `${metadata}/access.json`;
    const f = await prepareCreation(root, scope, {
      checkpoint(phase) {
        if (phase === "published") Deno.mkdirSync(obstruction);
      },
    });
    const failed = await (await f.post(input)).json();
    assertEquals([failed.status, failed.reason], [
      "registered_unavailable",
      "open_failed",
    ]);
    const bytes = Deno.readTextFileSync(access);
    Deno.renameSync(obstruction, `${metadata}/retained_directory`);
    const status = { action: "status", operationId: input.operationId };
    assertEquals(await (await f.post(status)).json(), failed);
    assertEquals(f.services.activeBundle(failed.vaultId), undefined);

    const retried = await (await f.post(input)).json();
    assertEquals([retried.status, retried.vaultId, retried.effects], [
      "available",
      failed.vaultId,
      { directory: true, acl: true, registered: true, available: true },
    ]);
    assert(f.services.activeBundle(failed.vaultId));
    assertEquals(Deno.readTextFileSync(access), bytes);
  }));

Deno.test("published retry recovers a clean activation failure in the same process", () =>
  identityFixture(async (root, scope) => {
    const input = createInput("studio");
    const access = `${root}/studio/.globnotes/access.json`;
    const handles: DatabaseSync[] = [];
    const f = await prepareCreation(root, scope, {
      index: {
        openDatabase(path) {
          const db = new DatabaseSync(path);
          handles.push(db);
          return db;
        },
      },
    });
    const start = VaultHub.prototype.start;
    VaultHub.prototype.start = function () {
      if (this.root === `${root}/studio`) {
        throw new Error("fixture activation failure before clean close");
      }
      start.call(this);
    };
    const failed = await f.post(input).then((response) => response.json())
      .finally(() => {
        VaultHub.prototype.start = start;
      });
    const id = failed.vaultId;
    assertEquals([failed.status, failed.reason, failed.effects], [
      "registered_unavailable",
      "activation_failed",
      { directory: true, acl: true, registered: true, available: false },
    ]);
    assertEquals(handles.map((db) => db.isOpen), [false]);
    assertEquals(f.services.activeBundle(id), undefined);
    const bytes = Deno.readTextFileSync(access);
    const status = { action: "status", operationId: input.operationId };
    assertEquals(await (await f.post(status)).json(), failed);
    assertEquals(handles.map((db) => db.isOpen), [false]);

    const retried = await (await f.post(input)).json();
    assertEquals([retried.status, retried.vaultId, retried.effects], [
      "available",
      id,
      { directory: true, acl: true, registered: true, available: true },
    ]);
    assertEquals(handles.map((db) => db.isOpen), [false, true]);
    assert(f.services.activeBundle(id));
    assertEquals(Deno.readTextFileSync(access), bytes);
  }));

for (const failure of ["activation", "open"] as const) {
  Deno.test(`${failure} and failed cleanup still deliver the durable registration receipt`, async () => {
    const activationFault = new Error("fixture activation failure");
    const closeFault = new Error("fixture close failure");
    const shutdown = await assertRejects(
      () =>
        identityFixture(async (root, scope) => {
          const input = createInput("studio");
          const metadata = `${root}/studio/.globnotes`;
          const obstruction = `${metadata}/hub.sqlite`;
          let opens = 0;
          const f = await prepareCreation(root, scope, {
            index: {
              openDatabase(path) {
                opens++;
                const db = new DatabaseSync(path);
                const close = db.close.bind(db);
                db.close = () => {
                  close();
                  throw closeFault;
                };
                return db;
              },
            },
            checkpoint(phase) {
              if (phase === "published" && failure === "open") {
                Deno.mkdirSync(obstruction);
              }
            },
          });
          const start = VaultHub.prototype.start;
          VaultHub.prototype.start = function () {
            if (failure === "activation" && this.root === `${root}/studio`) {
              throw activationFault;
            }
            start.call(this);
          };
          try {
            const receipt = await (await f.post(input)).json();
            const [entry] = f.registry.snapshot().active;
            const id = entry.record.id;
            assertEquals([receipt.status, receipt.reason, receipt.vaultId], [
              "registered_unavailable",
              `${failure}_failed`,
              id,
            ]);
            assertEquals(receipt.effects, {
              directory: true,
              acl: true,
              registered: true,
              available: false,
            });
            const cleanup = await assertRejects(
              () => f.services.closeVault(id),
              AggregateError,
              failure === "open"
                ? "Vault open cleanup failed"
                : "Vault shutdown failed",
            );
            if (failure === "open") {
              assertStringIncludes(cleanup.errors[0].message, "unable to open");
              assertEquals(cleanup.errors[1], closeFault);
              Deno.renameSync(obstruction, `${metadata}/retained_directory`);
            } else assertEquals(cleanup.errors, [closeFault]);
            VaultHub.prototype.start = start;
            assertThrows(
              () => f.services.open(id),
              Error,
              "Vault services are retiring",
            );
            assertEquals(await (await f.post(input)).json(), receipt);
            assertEquals(opens, 1);
            assertEquals(f.services.activeBundle(id), undefined);
          } finally {
            VaultHub.prototype.start = start;
          }
        }),
      AggregateError,
      "Registry service shutdown failed",
    );
    assertEquals(shutdown.errors[0].errors.at(-1), closeFault);
  });
}

for (const change of ["bytes", "inode"] as const) {
  Deno.test(`adoption rejects ACL ${change} changed after approval but before directory journaling`, () =>
    identityFixture(async (root, scope) => {
      const f = await prepareCreation(root, scope);
      const input = createInput("studio");
      const folder = `${root}/studio`;
      const metadata = `${folder}/.globnotes`;
      const acl = `${metadata}/access.json`;
      const journal = `${f.instancePath}/vault-creation.json`;
      const policy = {
        version: 1,
        vaultId: VAULT_A,
        revision: 3,
        updateId: null,
        updateActorId: null,
        everybody: "none",
        grants: {},
      };
      const before = JSON.stringify(policy);
      const changed = change === "bytes"
        ? JSON.stringify({ ...policy, everybody: "edit" })
        : before;
      Deno.mkdirSync(metadata, { recursive: true });
      Deno.writeTextFileSync(acl, before);
      const { confirmation } = await (await f.post(input)).json();
      const adopt = { ...input, action: "adopt", confirmation };
      const open = Deno.openSync;
      let reserved: string | undefined;
      Deno.openSync = (path, options) => {
        const handle = open(path, options);
        if (path === folder) {
          const sync = handle.syncSync.bind(handle);
          handle.syncSync = () => {
            sync();
            if (reserved !== undefined) return;
            // This fsync follows the approved preflight and precedes the
            // fresh directory-phase inspection.
            reserved = Deno.readTextFileSync(journal);
            if (change === "inode") {
              Deno.renameSync(acl, `${root}/original-access.json`);
            }
            Deno.writeTextFileSync(acl, changed);
          };
        }
        return handle;
      };
      try {
        assertEquals(
          (await assertRejects(() => f.post(adopt), HttpError)).status,
          409,
        );
      } finally {
        Deno.openSync = open;
      }
      assert(reserved);
      assertEquals(JSON.parse(reserved).operations[0].phase, "reserved");
      assertEquals(Deno.readTextFileSync(journal), reserved);
      assertEquals(Deno.readTextFileSync(acl), changed);
      assertEquals(f.registry.snapshot().vaults, []);
    }));
}

for (const replaced of ["notes", "metadata"] as const) {
  Deno.test(`published retry refuses a replacement ${replaced} root while its old bundle is active`, () =>
    identityFixture(async (root, scope) => {
      const f = await prepareCreation(root, scope, { relocated: true });
      const input = createInput("studio");
      const metadata = `${root}/state/studio`;
      const path = replaced === "notes" ? `${root}/studio` : metadata;
      Deno.mkdirSync(metadata, { mode: 0o700 });
      // Unrelated plugin workers must not race this active-bundle receipt test.
      Deno.writeTextFileSync(
        `${metadata}/config.toml`,
        "[plugins]\nautoenable = false\n",
      );
      const created = await (await f.post(input)).json();
      assertEquals(created.status, "available");
      const id = created.vaultId;
      const bundle = f.services.activeBundle(id);
      assert(bundle);
      const status = { action: "status", operationId: input.operationId };
      if (replaced === "metadata") {
        const { dev, ino, mode } = Deno.statSync(path);
        assertEquals(mode! & 0o777, 0o700);
        Deno.chmodSync(path, 0o750);
        const changed = Deno.statSync(path);
        assertEquals([changed.dev, changed.ino, changed.mode! & 0o777], [
          dev,
          ino,
          0o750,
        ]);
        assertEquals(await (await f.post(status)).json(), created);
        assertEquals(await (await f.post(input)).json(), created);
      }
      const moved = `${root}/original`;
      const replacement = `${root}/replacement`;
      Deno.renameSync(path, moved);
      Deno.mkdirSync(path);
      try {
        assertEquals(f.services.status(id), { state: "active" });
        const unavailable = {
          ...created,
          status: "registered_unavailable",
          reason: "storage_unavailable",
          effects: { ...created.effects, available: false },
        };
        assertEquals(await (await f.post(input)).json(), unavailable);
        assertEquals(await (await f.post(status)).json(), unavailable);
        assertEquals(directoryNames(path), []);
      } finally {
        Deno.renameSync(path, replacement);
        Deno.renameSync(moved, path);
      }
      assertEquals(await (await f.post(input)).json(), created);
      assert(f.services.activeBundle(id) === bundle);
    }));
}

Deno.test("published retry opens the restored original mount without restarting again", () =>
  identityFixture(async (root) => {
    const input = createInput("studio");
    const folder = `${root}/studio`, moved = `${root}/offline`;
    const created = await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope);
      return (await f.post(input)).json();
    });
    assertEquals(created.status, "available");
    const acl = `${folder}/.globnotes/access.json`;
    const bytes = Deno.readTextFileSync(acl);
    Deno.renameSync(folder, moved);
    await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope, { reopen: true });
      const status = { action: "status", operationId: input.operationId };
      const unavailable = {
        ...created,
        status: "registered_unavailable",
        reason: "storage_unavailable",
        effects: { ...created.effects, available: false },
      };
      assertEquals(await (await f.post(input)).json(), unavailable);
      Deno.mkdirSync(folder);
      assertEquals(await (await f.post(input)).json(), unavailable);
      assertEquals(directoryNames(folder), []);
      Deno.renameSync(folder, `${root}/replacement`);
      Deno.renameSync(moved, folder);
      assertEquals(await (await f.post(status)).json(), unavailable);
      assertEquals(f.services.activeBundle(created.vaultId), undefined);
      assertEquals(await (await f.post(input)).json(), created);
      assert(f.services.activeBundle(created.vaultId));
      assertEquals(Deno.readTextFileSync(acl), bytes);
    });
  }));

Deno.test("vault creation reports a failed post-publication open without replaying the ACL", () =>
  identityFixture(async (root) => {
    const input = createInput("broken_store");
    const metadata = `${root}/broken_store/.globnotes`;
    let id = "";
    await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope, {
        checkpoint(phase) {
          if (phase === "published") Deno.mkdirSync(`${metadata}/index.sqlite`);
        },
      });
      const result = await (await f.post(input)).json();
      id = result.vaultId;
      assertEquals([result.status, result.reason, result.effects], [
        "registered_unavailable",
        "open_failed",
        {
          directory: true,
          acl: true,
          registered: true,
          available: false,
        },
      ]);
      assertEquals(f.services.activeBundle(id), undefined);
      assert(
        f.registry.snapshot().active.some(({ record }) => record.id === id),
      );
    });
    const bytes = Deno.readTextFileSync(`${metadata}/access.json`);
    Deno.renameSync(
      `${metadata}/index.sqlite`,
      `${metadata}/retained_directory`,
    );
    await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope, { reopen: true });
      assertEquals((await (await f.post(input)).json()).vaultId, id);
      assert(f.services.activeBundle(id));
      assertEquals(Deno.readTextFileSync(`${metadata}/access.json`), bytes);
    });
  }));

Deno.test("vault create retry does not open a same-spelling replacement for its registered folder", () =>
  identityFixture(async (root) => {
    const input = createInput("studio");
    const folder = `${root}/studio`;
    const id = await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope);
      return (await (await f.post(input)).json()).vaultId;
    });
    Deno.renameSync(folder, `${root}/original`);
    Deno.mkdirSync(folder);
    await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope, { reopen: true });
      const result = await (await f.post(input)).json();
      assertEquals([result.vaultId, result.status], [
        id,
        "registered_unavailable",
      ]);
      assertEquals(directoryNames(folder), []);
      assertEquals(f.services.activeBundle(id), undefined);
    });
  }));

Deno.test("registry identity recovery: missing exact ACL blocks startup only while shared provisioning is unfinished", () =>
  identityFixture(async (root, parent) => {
    const operationId = createUuid();
    const env = { GLOBNOTES_BRAVO_PATH: `${root}/bravo` };
    Deno.mkdirSync(`${root}/bravo`);
    let alpha = "", bravo = "";
    await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope, { env });
      alpha = (await (await f.post(createInput("alpha"))).json()).vaultId;
      const entry = f.registry.snapshot().active.find(({ record }) =>
        record.name === "bravo"
      )!;
      bravo = entry.record.id;
      entry.acl!.save(
        { everybody: "none", grants: { [ACCOUNT_A]: "admin" } },
        undefined,
        { updateId: createUuid(), actorId: null },
      );
      Deno.writeTextFileSync(`${root}/alpha/one.md`, "alpha bytes");
      Deno.writeTextFileSync(`${root}/bravo/one.md`, "bravo bytes");
    });
    const file = `${root}/.globnotes/identity-transaction.json`;
    const accountFile = `${root}/.globnotes/accounts.json`;
    const alphaAcl = `${root}/alpha/.globnotes/access.json`;
    const bravoAcl = `${root}/bravo/.globnotes/access.json`;
    const read = (file: string) => Deno.readTextFileSync(file);
    const get = await (async () => {
      const child = (await spawnOwnedChild(parent, DENO, {
        args: [
          "run",
          "--unstable-worker-options",
          "--allow-all",
          fromFileUrl(
            new URL("./helpers/vault_provisioning_child.ts", import.meta.url),
          ),
          root,
          operationId,
        ],
        stdout: "null",
        stderr: "piped",
      })).value;
      const stderr = new Response(child.stderr).text();
      assertEquals((await child.exited).code, 1);
      return stderr;
    })();
    assertStringIncludes(get, "IdentityTransactionUnavailable");
    const journal = read(file),
      account = read(accountFile),
      left = read(alphaAcl),
      right = read(bravoAcl);
    assertEquals([JSON.parse(journal).phase, JSON.parse(journal).vaultId], [
      "decided",
      bravo,
    ]);
    assert(
      JSON.parse(account).provisioning.some((p: { operationId: string }) =>
        p.operationId === operationId
      ),
    );
    const legacyId = createUuid();
    Deno.mkdirSync(`${root}/globnotes`);
    Deno.writeTextFileSync(
      `${root}/.globnotes/single-vault.json`,
      JSON.stringify({
        version: 1,
        id: legacyId,
        createdAt: "2026-11-17T11:22:00.000Z",
      }),
    );
    Deno.renameSync(`${root}/bravo`, `${root}/offline`);
    await assertRejects(
      () =>
        fixtureScope((scope) =>
          prepareCreation(root, scope, { reopen: true, env })
        ),
      IdentityRecoveryError,
      `${root}/bravo`,
    );
    assertEquals([
      read(file),
      read(accountFile),
      read(alphaAcl),
      read(`${root}/offline/.globnotes/access.json`),
    ], [journal, account, left, right]);
    assert(!directoryNames(root).includes("bravo"));
    Deno.renameSync(`${root}/offline`, `${root}/bravo`);

    // Interrupt the first owner that can recover the decided transaction.
    // Its lock is released by the fixture, but the unlinked journal still
    // needs to be synced and its exact participant reservations released.
    let interrupted = false;
    const startup = await assertRejects(
      () =>
        fixtureScope((scope) =>
          prepareCreation(root, scope, {
            reopen: true,
            env,
            transactionCheckpoint(phase) {
              if (phase === "journal-unlinked" && !interrupted) {
                interrupted = true;
                throw new Error(
                  "interrupted identity journal retirement on open",
                );
              }
            },
          })
        ),
      AggregateError,
      "Vault registry startup and transaction cleanup failed.",
    );
    assert(interrupted);
    assertStringIncludes(
      startup.errors[0].cause.message,
      "interrupted identity journal retirement on open",
    );
    assertThrows(() => Deno.statSync(file), Deno.errors.NotFound);

    async function verify(
      scope: Parameters<typeof prepareCreation>[1],
      mounted: boolean,
    ) {
      const f = await prepareCreation(root, scope, { reopen: true, env });
      const imported = f.registry.snapshot().vaults.find(({ name }) =>
        name === "globnotes"
      );
      assertEquals([imported?.id, imported?.origin], [
        legacyId,
        "single-vault",
      ]);
      await f.openRegistered();
      const app = await pathfinder({
        roots: [new URL("../server/api/endpoints/", import.meta.url)],
        app: { vaultRoutes: f.routes },
      });
      const fetch = async (path: string) =>
        await app(f.request(path, { headers: f.headers }));
      assertEquals(
        (await (await fetch("/_/api/account")).json()).login,
        "alice",
      );
      assertEquals(
        (await (await fetch("/_/api/notes/one?vault=alpha")).json()).content,
        "alpha bytes",
      );
      assertEquals(f.services.activeBundle(alpha)?.identity.vault.id, alpha);
      assertEquals(read(alphaAcl), left);
      assertThrows(() => Deno.statSync(file), Deno.errors.NotFound);
      if (mounted) {
        const response = await fetch("/_/api/notes/one?vault=bravo");
        assertEquals((await response.json()).content, "bravo bytes");
        const recipient = f.sessions.accounts.byLogin("teammate")!;
        assertEquals(
          f.services.activeBundle(bravo)!.identity.vault.acl.capture().value
            .grants[recipient.id],
          "view",
        );
        assertEquals(read(bravoAcl), right);
      } else {
        assertEquals(f.services.status(bravo), {
          state: "unavailable",
          reason: "storage_unavailable",
        });
        assertEquals((await fetch("/_/api/notes/one?vault=bravo")).status, 404);
      }
    }
    await fixtureScope((scope) => verify(scope, true));
    Deno.renameSync(`${root}/bravo`, `${root}/offline`);
    await fixtureScope((scope) => verify(scope, false));
  }));
