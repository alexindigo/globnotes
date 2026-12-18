// SPDX-License-Identifier: LGPL-3.0-only
import { directoryNames } from "./helpers/directory_names.ts";
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { identityFixture, UPDATE, VAULT_A } from "./helpers/identity.ts";
import {
  identityRecoveryLease,
  transactionContext,
  transactionScratch,
} from "./helpers/identity_transaction.ts";
import {
  type IdentityCheckpoint,
  type IdentityParticipants,
  IdentityTransactionUnavailable,
} from "../server/auth/transaction.ts";
import { IdentityStateError } from "../server/auth/records.ts";
import { PublicationSetUnavailable } from "../server/config/publication_outcome.ts";
import { recoveryForRoot } from "./helpers/account_preparation.ts";
import { signIn } from "./helpers/session_delivery.ts";
import { spawnOwnedChild } from "./helpers/owned_child.ts";
import { DENO } from "./helpers/process_values.ts";
import { fromFileUrl } from "@std/path";
import {
  objectRecordSchema,
  openRecordDirectory,
  recordChannel,
  recordReader,
} from "./helpers/owned_record_channel.ts";
import { assert } from "@std/assert";
import { createUuid } from "../shared/uuid.ts";
import { bootServer } from "./helpers/boot.ts";
import { withFixtureDirectory } from "./helpers/fixture_layout.ts";
import type { FixtureScope } from "./helpers/fixture_scope.ts";
import { optionalBytes } from "./helpers/account_server_fixture.ts";
import {
  checkpointDirectory,
  checkpointFile,
  crashCheckpoint,
  type RegistryCrashMode,
} from "./helpers/identity_crash_protocol.ts";
import { done, pending, waitUntil } from "./helpers/wait.ts";

const unavailable =
  "Identity publication requires recovery; no partial state is available.";
const setUnavailable =
  "Publication set is unavailable; settlement or recovery is required.";
const schema = objectRecordSchema("identity transaction", (value) => value);

for (const fail of [false, true]) {
  Deno.test(`identity transaction: ${fail ? "failed" : "successful"} journal directory fsync gates reservation release`, () =>
    identityFixture(async (root, scope) => {
      const journal = `${root}/identity-transaction.json`;
      const recovery = recoveryForRoot(root);
      scope.defer(() => recovery.close());
      let armed = false, syncs = 0, successes = 0, failOnce = fail;
      const f = transactionContext(root, scope, (phase) => {
        if (phase === "retiring") armed = true;
      });
      const held = () => {
        assertThrows(
          () => f.accounts.capture(),
          PublicationSetUnavailable,
          setUnavailable,
        );
        assertThrows(
          () => f.acl.capture(),
          PublicationSetUnavailable,
          setUnavailable,
        );
      };
      const staged = await f.stage();
      const open = Deno.openSync;
      Deno.openSync = (filename, options) => {
        const fd = open(filename, options);
        if (String(filename) === root && armed) {
          const sync = fd.syncSync.bind(fd);
          fd.syncSync = () => {
            syncs++;
            assertThrows(() => Deno.statSync(journal), Deno.errors.NotFound);
            held();
            if (failOnce) {
              failOnce = false;
              throw new Deno.errors.PermissionDenied(
                "fixture journal directory fsync",
              );
            }
            sync();
            successes++;
          };
        }
        return fd;
      };
      try {
        if (fail) {
          assertThrows(
            () => f.transaction.commit(staged.meta, staged.parts, f.lease),
            IdentityTransactionUnavailable,
            unavailable,
          );
          assertEquals([syncs, successes], [1, 0]);
          held();
          assertThrows(
            f.transaction.assertReady,
            IdentityTransactionUnavailable,
            unavailable,
          );
          f.transaction.recover(recovery.authority);
        } else {
          assertEquals(
            f.transaction.commit(staged.meta, staged.parts, f.lease).state,
            "committed",
          );
        }
        assertEquals([syncs, successes], [fail ? 2 : 1, 1]);
        f.transaction.assertReady();
        assertEquals(f.accounts.byLogin("alice"), staged.identity);
        assertEquals(f.acl.capture().value.grants[staged.identity.id], "admin");
      } finally {
        Deno.openSync = open;
      }
    }));
}

for (
  const change of [
    "clone",
    "foreign-owner",
    "operation",
    "actor",
    "kind",
    "vault",
  ] as const
) {
  Deno.test(`identity transaction: ${change} cannot consume or discard another registered preparation`, () =>
    identityFixture(async (root, scope) => {
      const f = transactionContext(root, scope), staged = await f.stage();
      const before = directoryNames(root);
      const target = change === "foreign-owner"
        ? transactionContext(`${root}/other`, scope)
        : f;
      const group = change === "clone"
        ? { ...staged.parts } as IdentityParticipants
        : staged.parts;
      const meta = {
        ...staged.meta,
        ...(change === "operation"
          ? { operationId: VAULT_A }
          : change === "actor"
          ? { actorId: UPDATE }
          : change === "kind"
          ? { kind: "create-and-add" as const }
          : change === "vault"
          ? { vaultId: UPDATE }
          : {}),
      };
      assertThrows(
        () => target.transaction.commit(meta, group, target.lease),
        IdentityStateError,
        "Invalid identity state; original bytes retained.",
      );
      assertEquals(
        directoryNames(root),
        before,
      );
      assertEquals(
        f.transaction.commit(staged.meta, staged.parts, f.lease).state,
        "committed",
      );
      assertEquals(f.accounts.byLogin("alice"), staged.identity);
      const accountBytes = Deno.readTextFileSync(`${root}/accounts.json`),
        accessBytes = Deno.readTextFileSync(`${root}/vault/access.json`);
      assertThrows(
        () => f.transaction.commit(staged.meta, staged.parts, f.lease),
        IdentityStateError,
        "Invalid identity state; original bytes retained.",
      );
      assertEquals([
        Deno.readTextFileSync(`${root}/accounts.json`),
        Deno.readTextFileSync(`${root}/vault/access.json`),
      ], [accountBytes, accessBytes]);
    }));
}

Deno.test("identity transaction: aliases share the root owner until it closes", () =>
  identityFixture((root, scope) => {
    const directory = `${root}/physical`;
    const alias = `${root}/alias`;
    Deno.mkdirSync(directory);
    Deno.symlinkSync(directory, alias);
    const first = transactionContext(directory, scope).transaction;
    first.assertReady();
    assertThrows(
      () => transactionContext(alias, scope),
      IdentityTransactionUnavailable,
      unavailable,
    );
    first.close();
    assertThrows(
      first.assertReady,
      IdentityTransactionUnavailable,
      unavailable,
    );
    const next = transactionContext(alias, scope).transaction;
    next.assertReady();
    first.close();
    assertThrows(
      () => transactionContext(directory, scope),
      IdentityTransactionUnavailable,
      unavailable,
    );
  }));

Deno.test("identity transaction: an issued recovery lease cannot stage or consume a setup group", () =>
  identityFixture(async (root, scope) => {
    const f = transactionContext(root, scope);
    const stage = await f.prepareStage();
    const lease = identityRecoveryLease(scope) as unknown as typeof f.lease;
    const modeError = "Sink requires an issued operation lease of its mode";
    assertThrows(() => stage(lease), TypeError, modeError);
    assertEquals(directoryNames(root), [".identity-scratch", "vault"]);
    assertEquals(directoryNames(`${root}/vault`), [".identity-scratch"]);
    assertEquals(directoryNames(transactionScratch(root)), []);
    assertEquals(directoryNames(transactionScratch(`${root}/vault`, root)), []);
    const staged = stage();
    assertThrows(
      () => f.transaction.commit(staged.meta, staged.parts, lease),
      TypeError,
      modeError,
    );
    f.transaction.assertReady();
    assertEquals(
      f.transaction.commit(staged.meta, staged.parts, f.lease).state,
      "committed",
    );
  }));

Deno.test("identity transaction: exact account/marker and creator ACL settle before admission", () =>
  identityFixture(async (root, scope) => {
    const events: unknown[] = [];
    const f = transactionContext(root, scope, (phase) => {
      events.push(phase);
      if (phase === "staged-access" || phase === "staged-accounts") return;
      if (phase === "journal-unlinked") {
        assertThrows(
          () => Deno.statSync(`${root}/identity-transaction.json`),
          Deno.errors.NotFound,
        );
      }
      assertThrows(
        () => f.transaction.assertReady(),
        IdentityTransactionUnavailable,
        unavailable,
      );
      assertThrows(
        () => f.accounts.capture(),
        PublicationSetUnavailable,
        setUnavailable,
      );
      assertThrows(
        () => f.acl.capture(),
        PublicationSetUnavailable,
        setUnavailable,
      );
    });
    const staged = await f.stage();
    const result = f.transaction.commit(staged.meta, staged.parts, f.lease);
    assertEquals(result.state, "committed");
    assertEquals(events, [
      "staged-access",
      "staged-accounts",
      "prepared",
      "decision-attempt",
      "decided",
      "published-access",
      "published-accounts",
      "installed",
      "retiring",
      "journal-unlinked",
      "retired",
    ]);
    f.transaction.assertReady();
    assertEquals(f.accounts.capture().value, {
      version: 1,
      revision: 1,
      initialized: true,
      updateId: UPDATE,
      accounts: [staged.identity],
      provisioning: [],
    });
    assertEquals(f.acl.capture().value, {
      version: 1,
      vaultId: VAULT_A,
      revision: 1,
      updateId: f.acl.capture().value.updateId,
      updateActorId: staged.identity.id,
      everybody: "view",
      grants: { [staged.identity.id]: "admin" },
    });
    assertEquals(
      Deno.readTextFileSync(`${root}/vault/access.json`),
      JSON.stringify(f.acl.capture().value) + "\n",
    );
    f.signing.initialize();
    const session = await signIn(f.sessions, {
      username: "alice",
      password: "password",
    });
    assertEquals(
      (await f.sessions.validateToken(session.access_token)).accountId,
      staged.identity.id,
    );
    assertEquals(directoryNames(root), [
      ".identity-scratch",
      "accounts.json",
      "sessions.json",
      "vault",
    ]);
  }));

Deno.test("identity transaction: prepared rejection discards both without publication", () =>
  identityFixture(async (root, scope) => {
    const error = new Error("fixture before decision");
    const f = transactionContext(root, scope, (phase) => {
      if (phase === "prepared") throw error;
    });
    const staged = await f.stage();
    assertStrictEquals(
      assertThrows(
        () => f.transaction.commit(staged.meta, staged.parts, f.lease),
        Error,
        error.message,
      ),
      error,
    );
    assertStrictEquals(f.accounts.capture(), staged.before);
    assertEquals(f.acl.capture().persistence.raw, null);
    f.transaction.assertReady();
    assertEquals(directoryNames(root), [
      ".identity-scratch",
      "vault",
    ]);
    assertEquals(directoryNames(transactionScratch(root)), []);
    assertEquals(directoryNames(`${root}/vault`), [
      ".identity-scratch",
    ]);
    assertEquals(
      directoryNames(transactionScratch(`${root}/vault`, root)),
      [],
    );
  }));

for (
  const phase of [
    "decision-attempt",
    "cleanup-access",
    "cleanup-accounts",
    "cleanup-journal",
    "decided",
    "half",
    "installed",
    "retiring",
  ] as const
) {
  Deno.test(`identity transaction: ${phase} process loss recovers the recorded pair`, () =>
    identityFixture(async (root, scope) => {
      const child = (await spawnOwnedChild(scope, DENO, {
        args: [
          "run",
          "--allow-all",
          fromFileUrl(
            new URL("./helpers/identity_transaction_child.ts", import.meta.url),
          ),
          root,
          phase,
        ],
        stdout: "null",
        stderr: "piped",
      })).value;
      const stderr = new Response(child.stderr).text();
      const status = await child.exited;
      assertEquals([status.success, status.code, status.signal], [
        false,
        1,
        null,
      ]);
      // Inspect the actual terminal error, not process death as a cleanup claim.
      const error = await stderr;
      assertEquals(error.includes("IdentityTransactionUnavailable"), true);
      if (phase === "half") {
        assertEquals(
          error.split("\n")[0],
          "identity crash: first participant published",
        );
        assertEquals(Deno.statSync(`${root}/vault/access.json`).isFile, true);
        assertThrows(
          () => Deno.statSync(`${root}/accounts.json`),
          Deno.errors.NotFound,
          `${root}/accounts.json`,
        );
      }
      const undecided = phase === "decision-attempt" ||
        phase.startsWith("cleanup-");
      const saved = recordReader(
        openRecordDirectory(scope, root),
        "identity-transaction.json",
        schema,
      ).read()!.value;
      assertEquals(
        [saved.kind, saved.operationId, saved.vaultId, saved.phase],
        [
          "setup",
          UPDATE,
          VAULT_A,
          undecided ? "prepared" : "decided",
        ],
      );
      if (undecided) {
        assertEquals(error.includes(`identity crash: ${phase}`), true);
        const [access, accounts] =
          (saved.participants as { candidate: string }[])
            .map((participant) => participant.candidate);
        assertEquals(directoryNames(root), [
          ".identity-scratch",
          "identity-transaction.json",
          "vault",
        ]);
        assertEquals(
          directoryNames(transactionScratch(root)),
          phase === "decision-attempt" || phase === "cleanup-accounts"
            ? [accounts]
            : [],
        );
        assertEquals(directoryNames(`${root}/vault`), [".identity-scratch"]);
        assertEquals(
          directoryNames(transactionScratch(`${root}/vault`, root)),
          phase === "decision-attempt" || phase === "cleanup-access"
            ? [access]
            : [],
        );
      }
      const recovery = recoveryForRoot(root);
      scope.defer(() => recovery.close());
      const f = transactionContext(root, scope);
      assertThrows(
        () => f.transaction.assertReady(),
        IdentityTransactionUnavailable,
        unavailable,
      );
      f.transaction.recover(recovery.authority);
      f.transaction.assertReady();
      assertEquals(
        [
          f.accounts.initialized,
          f.accounts.capture().value.accounts.map((a) => a.login),
          f.acl.capture().value.everybody,
        ],
        undecided ? [false, [], "none"] : [true, ["alice"], "view"],
      );
      f.signing.initialize();
      if (undecided) {
        await assertRejects(
          () => signIn(f.sessions, { username: "alice", password: "password" }),
          Error,
          "Invalid authentication credentials.",
        );
      } else {
        const session = await signIn(f.sessions, {
          username: "alice",
          password: "password",
        });
        assertEquals([
          f.acl.effectiveLevel(session.principal),
          f.acl.effectiveLevel({ kind: "guest" }),
        ], ["admin", "view"]);
      }
      f.transaction.recover(recovery.authority);
      assertEquals(
        directoryNames(root),
        undecided
          ? [".identity-scratch", "identity.lock", "sessions.json", "vault"]
          : [
            ".identity-scratch",
            "accounts.json",
            "identity.lock",
            "sessions.json",
            "vault",
          ],
      );
      assertEquals(directoryNames(transactionScratch(root)), []);
      assertEquals(
        directoryNames(transactionScratch(`${root}/vault`, root)),
        [],
      );
      if (undecided) {
        assertEquals(directoryNames(`${root}/vault`), [".identity-scratch"]);
      }
    }));
}

Deno.test("identity transaction: forged recovery authority refuses even an absent journal", () =>
  identityFixture((root, scope) => {
    const f = transactionContext(root, scope);
    assertThrows(
      () => f.transaction.recover({} as never),
      IdentityStateError,
      "Invalid identity state; original bytes retained.",
    );
    f.transaction.assertReady();
  }));

for (
  const change of ["role", "root", "set", "vault", "foreign-access"] as const
) {
  Deno.test(`identity transaction: ${change} recovery conflict preserves exact evidence`, () =>
    identityFixture(async (root, scope) => {
      const f = transactionContext(root, scope, (point) => {
        if (point === "installed") {
          throw new Error("fixture installed interruption");
        }
      });
      const staged = await f.stage();
      assertThrows(
        () => f.transaction.commit(staged.meta, staged.parts, f.lease),
        IdentityTransactionUnavailable,
        unavailable,
      );
      const journal = `${root}/identity-transaction.json`;
      const accountBytes = Deno.readTextFileSync(`${root}/accounts.json`);
      const accessBytes = Deno.readTextFileSync(`${root}/vault/access.json`);
      const value = JSON.parse(Deno.readTextFileSync(journal));
      if (change === "role") value.participants[0].role = "other";
      if (change === "root") value.participants[0].root = `${root}/foreign`;
      if (change === "set") value.participants[0].setId = VAULT_A;
      if (change === "vault") value.vaultId = UPDATE;
      if (change === "foreign-access") {
        Deno.writeTextFileSync(`${root}/replacement`, accessBytes);
        Deno.renameSync(`${root}/replacement`, `${root}/vault/access.json`);
      } else Deno.writeTextFileSync(journal, JSON.stringify(value) + "\n");
      const journalBytes = Deno.readTextFileSync(journal);
      const accessInode = Deno.statSync(`${root}/vault/access.json`).ino;
      const recovery = recoveryForRoot(root);
      scope.defer(() => recovery.close());
      f.retire();
      const next = transactionContext(root, scope);
      assertThrows(
        () => next.transaction.recover(recovery.authority),
        IdentityTransactionUnavailable,
        unavailable,
      );
      assertThrows(
        () => next.transaction.assertReady(),
        IdentityTransactionUnavailable,
        unavailable,
      );
      assertEquals([
        Deno.readTextFileSync(`${root}/accounts.json`),
        Deno.readTextFileSync(`${root}/vault/access.json`),
        Deno.readTextFileSync(journal),
        Deno.statSync(`${root}/vault/access.json`).ino,
      ], [accountBytes, accessBytes, journalBytes, accessInode]);
    }));
}

async function interruptSetup(
  scope: FixtureScope,
  root: string,
  mode: RegistryCrashMode,
  phase: IdentityCheckpoint,
) {
  const operationId = createUuid();
  const child = (await spawnOwnedChild(scope, DENO, {
    args: [
      "run",
      "--allow-read",
      "--allow-write",
      "--allow-env",
      "--allow-net",
      fromFileUrl(
        new URL("./helpers/identity_crash_child.ts", import.meta.url),
      ),
      root,
      root,
      mode,
      phase,
      operationId,
    ],
    stdin: "piped",
    stdout: "null",
    stderr: "piped",
  })).value;
  const stderr = new Response(child.stderr).text();
  scope.defer(() => stderr);
  const reached = await waitUntil(async (signal) => {
    let directory;
    try {
      directory = openRecordDirectory(scope, `${root}/${checkpointDirectory}`);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return pending("checkpoint directory");
      }
      throw error;
    }
    return done(
      await recordChannel(directory, checkpointFile, crashCheckpoint, {
        label: "setup crash",
        exit: child.exited,
      }, { signal }).wait(),
    );
  }, { label: `setup ${phase}`, children: [child] });
  assertEquals(reached.value, { mode, phase, operationId });
  return {
    operationId,
    async kill() {
      assert(child.signal("SIGKILL"));
      assertEquals((await child.exited).signal, "SIGKILL");
      assertEquals(await stderr, "");
    },
  };
}

for (const mode of ["registry-setup", "account-only"] as const) {
  const sole = mode === "registry-setup";
  const firstWrite = sole ? "published-access" : "published-signing";
  for (const phase of ["prepared", "decided", firstWrite] as const) {
    Deno.test(`vault cutover: ${mode} restart after interruption at ${phase}`, () =>
      withFixtureDirectory(async (root, scope) => {
        const notes = `${root}/globnotes`;
        if (sole) await Deno.mkdir(notes);
        const stopped = await interruptSetup(scope, root, mode, phase);
        const journal = `${root}/.globnotes/identity-transaction.json`;
        const access = `${notes}/.globnotes/access.json`;
        const signing = `${root}/.globnotes/sessions.json`;
        const account = `${root}/.globnotes/accounts.json`;
        const decision = JSON.parse(await Deno.readTextFile(journal));
        assertEquals([decision.operationId, decision.phase], [
          stopped.operationId,
          phase === "prepared" ? "prepared" : "decided",
        ]);
        assertEquals(
          decision.participants.map(({ role }: { role: string }) => role),
          [
            ...(sole ? ["access"] : []),
            "signing",
            "accounts",
          ],
        );
        assertEquals(typeof decision.vaultId, sole ? "string" : "object");
        assertEquals(await optionalBytes(account), null);
        assertEquals(
          await optionalBytes(access) !== null,
          phase === firstWrite && sole,
        );
        assertEquals(
          await optionalBytes(signing) !== null,
          phase === firstWrite && !sole,
        );
        await stopped.kill();
        const server = (await scope.acquire(() =>
          bootServer({
            GLOBNOTES__VAULTS_BASEPATH: root,
            ...(sole ? { GLOBNOTES_GLOBNOTES_PATH: notes } : {}),
          }, { preserveVaultDeclarations: true }), (server) => server.close()))
          .value;
        async function request(route: string, data?: object, token?: string) {
          const response = await fetch(`${server.baseUrl}/_/api/${route}`, {
            ...(data === undefined
              ? {}
              : { method: "POST", body: JSON.stringify(data) }),
            headers: {
              "content-type": "application/json",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
          });
          const body = await response.json();
          assertEquals(response.status, 200, JSON.stringify(body));
          return body;
        }
        assertEquals(await optionalBytes(journal), null);
        const ready = await request("setup");
        assertEquals(ready.setupRequired, phase === "prepared");
        if (phase === "prepared") {
          assertEquals(
            await Promise.all([account, signing, access].map(optionalBytes)),
            [null, null, null],
          );
          await request("setup", {
            username: "vault-owner",
            password: "cutover-fixture-password",
            updateId: createUuid(),
            ...(sole ? { everybody: "none" } : {}),
          });
        }
        const usernameAfter = phase === "prepared" ? "vault-owner" : "alice";
        const secretAfter = phase === "prepared"
          ? "cutover-fixture-password"
          : "fixture-password";
        const authenticated = await request("token", {
          username: usernameAfter,
          password: secretAfter,
        });
        const { vaults } = await request(
          "vaults",
          undefined,
          authenticated.access_token,
        );
        assertEquals(vaults.length, sole ? 1 : 0);
        if (sole) assert(vaults[0].capabilities.canManageVault);
        else assertEquals(await optionalBytes(access), null);
      }));
  }
}
