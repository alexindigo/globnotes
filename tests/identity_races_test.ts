// SPDX-License-Identifier: LGPL-3.0-only
import { directoryNames } from "./helpers/directory_names.ts";
import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertMatch,
  assertRejects,
} from "@std/assert";
import { basename, dirname, fromFileUrl, join } from "@std/path";
import { createUuid } from "../shared/uuid.ts";
import { AclRepository } from "../server/auth/acl.ts";
import { OwnAccount } from "../server/auth/account.ts";
import { InstanceAuthority } from "../server/auth/authority.ts";
import { AdmissionRefusal } from "../server/auth/admission_refusal.ts";
import { OperationError } from "../server/plugins/errors.ts";
import { type FixtureScope, fixtureScope } from "./helpers/fixture_scope.ts";
import { fixtureLayout } from "./helpers/fixture_layout.ts";
import { identityWorkflows } from "./helpers/identity_workflows.ts";
import { heldOperation } from "./helpers/owned_operation.ts";
import { ownedContenders } from "./helpers/owned_contenders.ts";
import { spawnOwnedChild } from "./helpers/owned_child.ts";
import { DENO } from "./helpers/process_values.ts";
import { done, pending, waitUntil } from "./helpers/wait.ts";
import {
  openRecordDirectory,
  recordChannel,
} from "./helpers/owned_record_channel.ts";
import {
  checkpointDirectory,
  checkpointFile,
  crashCheckpoint,
  type CrashMode,
  crashPhases,
} from "./helpers/identity_crash_protocol.ts";
import { fixtureSignIn } from "./helpers/boot.ts";
import { signedInScenario } from "./helpers/fixture_scenarios.ts";
import { identityScratch } from "./helpers/identity_scratch.ts";
import {
  accountServerFixture,
  completePassword,
  hiddenVault,
  initialNote,
  login,
  offlineRecovery,
  optionalBytes,
  refusedSignIn,
  request,
  restrictedAccount,
  saveNote,
} from "./helpers/account_server_fixture.ts";

const changeMessage =
  "Access policy changed while this operation was pending; it was not applied.";
const externallyHeld = { kind: "controlled", clock: "external" } as const;

async function twoVaults(scope: FixtureScope) {
  const a = await fixtureLayout(scope, {}), b = await fixtureLayout(scope, {});
  const f = await identityWorkflows(a.instance, scope);
  f.policy({ [f.alice.id]: "admin", [f.bob.id]: "edit" });
  const secondId = createUuid();
  const acl = new AclRepository(b.metadata, secondId, { accounts: f.accounts });
  acl.initializeForCreator(f.alice, "none");
  acl.save(
    {
      everybody: "none",
      grants: { [f.alice.id]: "admin", [f.bob.id]: "edit" },
    },
    acl.capture(),
    { updateId: createUuid(), actorId: f.alice.id },
  );
  const second = {
    identity: {},
    id: secondId,
    acl,
    lifecycle: { epoch: 0, operational: () => true },
  };
  const authorityB = new InstanceAuthority(f.sessions, () => second, f.lease);
  const paths = ["same.md", "plugins/same-plugin/settings.json"];
  for (const [layout, bytes] of [[a, "private A"], [b, "private B"]] as const) {
    await Deno.mkdir(`${layout.vault}/plugins/same-plugin`, {
      recursive: true,
    });
    for (const path of paths) {
      await Deno.writeTextFile(`${layout.vault}/${path}`, bytes);
    }
  }
  const disclose = async (
    authority: InstanceAuthority,
    root: string,
    hold: () => Promise<void>,
    onDelivered: (bytes: string[]) => void,
    principal = f.b,
  ) => {
    const read = authority.lease(principal, "readVault");
    const body = read.body(
      await read.read(() =>
        Promise.all(
          paths.map((path) => Deno.readTextFile(`${root}/${path}`)),
        )
      ),
    );
    // Reached means the zero-buffer body exists under valid authority. The
    // original consumer has not pulled it yet.
    await hold();
    const bytes = await new Response(body).json() as string[];
    onDelivered(bytes);
    return bytes;
  };
  return { ...f, aRoot: a.vault, bRoot: b.vault, authorityB, disclose };
}

for (const first of ["accessEdit", "vaultARead"] as const) {
  Deno.test(`account isolation: ${first} completes first; equal note and plugin IDs keep separate final disclosure`, () =>
    fixtureScope(async (scope) => {
      const f = await twoVaults(scope);
      const delivered: string[] = [];
      await heldOperation(
        {
          owner: () => f.authorityB,
          signal: scope.signal,
          progress: externallyHeld,
          label: "vault B private read",
        },
        (hold) =>
          f.disclose(f.authorityB, f.bRoot, hold, () => delivered.push("B")),
        async (readB) => {
          await readB.reached();
          assertEquals(delivered, []);
          const outcome = await ownedContenders({
            vaultARead: {
              owner: () => f.authority,
              signal: scope.signal,
              progress: externallyHeld,
              start: (hold) =>
                f.disclose(
                  f.authority,
                  f.aRoot,
                  hold,
                  () => delivered.push("A"),
                ),
            },
            accessEdit: {
              owner: () => f.access,
              signal: scope.signal,
              progress: externallyHeld,
              start: async (hold) => {
                const admitted = f.access.admit(f.a);
                const { revision, signature } = await f.acl.view();
                await hold();
                admitted.assertCurrent();
                return await f.read(f.access.update(f.a, {
                  everybody: "none",
                  grants: { [f.alice.id]: "admin", [f.bob.id]: "none" },
                  revision,
                  signature,
                  updateId: createUuid(),
                }));
              },
            },
          }, first);
          assertEquals(outcome.accessEdit.status, "fulfilled");
          assert(outcome.accessEdit.status === "fulfilled");
          assertEquals(outcome.accessEdit.value.committed, true);
          if (first === "accessEdit") {
            assert(outcome.vaultARead.status === "rejected");
            const error = outcome.vaultARead.reason;
            assertInstanceOf(error, OperationError);
            assertEquals([error.status, error.code, error.message], [
              409,
              "operation_conflict",
              changeMessage,
            ]);
          } else {
            assertEquals(outcome.vaultARead, {
              status: "fulfilled",
              value: ["private A", "private A"],
            });
          }
          assertEquals(await readB.result(), ["private B", "private B"]);
          assertEquals(delivered, first === "accessEdit" ? ["B"] : ["A", "B"]);
          assertEquals([
            f.authority.capabilities(f.b).canRead,
            f.authorityB.capabilities(f.b).canEdit,
          ], [false, true]);
        },
      );
    }));
}

Deno.test("account isolation: a password change refuses both held private reads without stopping another account", () =>
  fixtureScope(async (scope) => {
    const f = await twoVaults(scope);
    const delivered: string[] = [];
    const holdRead = (
      label: string,
      authority: InstanceAuthority,
      root: string,
      principal = f.b,
    ) =>
    (use: Parameters<typeof heldOperation<string[], void>>[2]) =>
      heldOperation(
        {
          label,
          owner: () => authority,
          signal: scope.signal,
          progress: externallyHeld,
        },
        (hold) =>
          f.disclose(authority, root, hold, () =>
            delivered.push(label), principal),
        use,
      );
    await holdRead("A", f.authority, f.aRoot)(async (a) => {
      await holdRead("B", f.authorityB, f.bRoot)(async (b) => {
        await holdRead("unrelated", f.authority, f.aRoot, f.a)(
          async (unrelated) => {
            await Promise.all([a.reached(), b.reached(), unrelated.reached()]);
            assertEquals(delivered, []);
            const changed = await f.read(
              new OwnAccount(f.authority).change(f.b, {
                revision: f.b.credentialRevision,
                currentPassword: "password",
                newPassword: "new-private-password",
                updateId: createUuid(),
              }),
            );
            assertEquals(changed.requiresLogin, true);
            for (const read of [a, b]) {
              const error = await assertRejects(
                () => read.result(),
                AdmissionRefusal,
                "HTTP 401",
              );
              assertEquals([error.status, error.code, error.detail], [
                401,
                "credentials_refused",
                "Invalid authentication credentials.",
              ]);
            }
            assertEquals(await unrelated.result(), ["private A", "private A"]);
            assertEquals(delivered, ["unrelated"]);
          },
        );
      });
    });
  }));

const alice = { login: "alice", password: "fixture-password" };
type Layout = Awaited<ReturnType<typeof accountServerFixture>>;
type Phase = keyof typeof crashPhases;
const phases = Object.keys(crashPhases) as Phase[];

async function candidates(directory: string) {
  const matches: string[] = [];
  try {
    for (const name of directoryNames(directory)) {
      const file = join(directory, name);
      if (
        /^\.config-[0-9a-f-]{36}$/.test(name) && (await Deno.lstat(file)).isFile
      ) {
        matches.push(file);
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return matches;
}

/** Observe the files before SIGKILL or replay can make an early checkpoint
 * look like the intended interruption. */
async function assertInterruptedFiles(
  f: Layout,
  mode: CrashMode,
  phase: Phase,
  operationId: string,
  before: readonly (string | null)[],
) {
  const rank = phases.indexOf(phase);
  const files = [f.accessFile, f.accountFile];
  const installed = [
    rank >= phases.indexOf("published-access"),
    rank >= phases.indexOf("published-accounts"),
  ];
  const raw = await optionalBytes(f.journalFile);
  const journalPhase = rank < phases.indexOf("prepared") ||
      rank >= phases.indexOf("journal-unlinked")
    ? null
    : crashPhases[phase]
    ? "decided"
    : "prepared";
  assertEquals(raw === null, journalPhase === null);
  const journal = raw === null ? null : JSON.parse(raw);
  if (journal) {
    assertEquals([
      journal.version,
      journal.kind,
      journal.phase,
      journal.operationId,
    ], [
      1,
      mode === "setup" ? "setup" : "create-and-add",
      journalPhase,
      operationId,
    ]);
    assertEquals(
      journal.participants.map((entry: { role: string }) => entry.role),
      ["access", "accounts"],
    );
  }
  const stagedFiles: string[] = [];
  let futureAcl;
  for (const [index, file] of files.entries()) {
    const entry = journal?.participants[index];
    const scratch = identityScratch(dirname(file), f.paths.instance);
    const expectedCandidate = !installed[index] &&
      !(index === 1 && phase === "staged-access");
    const owned = await candidates(scratch);
    assertEquals(owned.length, expectedCandidate ? 1 : 0);
    const [staged] = owned;
    stagedFiles.push(...owned);
    const actual = await optionalBytes(file);
    if (!installed[index]) assertEquals(actual, before[index]);
    if (entry) {
      // The final file may not exist yet, but its staged parent does.
      const target = join(await Deno.realPath(dirname(file)), basename(file));
      assertEquals(
        [entry.before.raw, entry.after.binding.target, entry.setId],
        [before[index], target, operationId],
      );
      if (expectedCandidate) {
        assertEquals(staged, join(scratch, entry.candidate));
      }
    }
    const next = installed[index]
      ? actual
      : staged
      ? await optionalBytes(staged)
      : null;
    if (entry) assertEquals(next, entry.after.raw);
    if (installed[index] || expectedCandidate) {
      assert(next);
      const value = JSON.parse(next);
      if (index === 0) {
        futureAcl = value;
        // Setup's initial ACL has its own update ID; the journal set ID is
        // the correlation with the account operation, not the ACL update ID.
        if (mode === "provision") assertEquals(value.updateId, operationId);
        assertEquals([value.everybody, Object.values(value.grants).sort()], [
          "none",
          mode === "setup" ? ["admin"] : ["admin", "edit"],
        ]);
      } else {
        assertEquals(value.updateId, operationId);
        assertEquals([
          value.initialized,
          value.accounts.map((person: { login: string }) => person.login),
        ], [true, mode === "setup" ? ["alice"] : ["alice", "jordan"]]);
        assertEquals(
          futureAcl.grants,
          Object.fromEntries(
            value.accounts.map((
              person: { id: string; login: string },
            ) => [person.id, person.login === "alice" ? "admin" : "edit"]),
          ),
        );
        assertEquals(futureAcl.updateActorId, value.accounts[0].id);
      }
    }
  }
  assertEquals(await optionalBytes(f.note), initialNote);
  return stagedFiles;
}

async function crash(
  scope: FixtureScope,
  f: Layout,
  mode: CrashMode,
  phase: Phase,
) {
  const operationId = createUuid();
  const before = await Promise.all(
    [f.accessFile, f.accountFile].map(optionalBytes),
  );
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
      f.layout.instance,
      f.layout.artifacts,
      mode,
      phase,
      operationId,
    ],
    cwd: f.layout.cwd,
    stdin: "piped",
    stdout: "null",
    stderr: "piped",
  })).value;
  const stderr = new Response(child.stderr).text();
  scope.defer(() => stderr);
  const checkpoint = await waitUntil(async (signal) => {
    let directory;
    try {
      directory = openRecordDirectory(
        scope,
        `${f.layout.artifacts}/${checkpointDirectory}`,
      );
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return pending("checkpoint directory not created");
      }
      throw error;
    }
    const record = recordChannel(directory, checkpointFile, crashCheckpoint, {
      label: "crash child",
      exit: child.exited,
    }, { signal });
    return done(await record.wait());
  }, { label: `transaction checkpoint ${phase}`, children: [child] });
  assertEquals(
    checkpoint.value,
    { mode, phase, operationId },
  );
  const stagedFiles = await assertInterruptedFiles(
    f,
    mode,
    phase,
    operationId,
    before,
  );
  assertEquals(child.signal("SIGKILL"), true);
  const status = await child.exited;
  assertEquals([status.success, status.signal, await stderr], [
    false,
    "SIGKILL",
    "",
  ]);
  return { operationId, stagedFiles };
}

async function preexistingProvisioner(f: Layout, mode: CrashMode) {
  if (mode !== "provision") return undefined;
  const server = await f.open({ fixtureScenario: signedInScenario(alice) });
  const token = await fixtureSignIn(server.baseUrl, alice);
  await server.close();
  return token;
}

async function refusedStartup(f: Layout, message: string) {
  const error = await assertRejects(() => f.open(), Error, message);
  assertMatch(
    error.message,
    /server exited before it was healthy \(pid \d+, exit code 1\)/,
  );
}

for (const mode of ["setup", "provision"] as const) {
  for (const phase of phases) {
    Deno.test(`account process recovery: ${mode} killed at ${phase}; restart never exposes a partial account or grant`, () =>
      fixtureScope(async (scope) => {
        const f = await accountServerFixture(scope);
        const previousToken = await preexistingProvisioner(f, mode);
        const unrelated = join(
          dirname(f.accessFile),
          `.config-${createUuid()}`,
        );
        await Deno.mkdir(dirname(f.accessFile), { recursive: true });
        await Deno.writeTextFile(unrelated, "unrelated candidate");
        const unrelatedInode = (await Deno.lstat(unrelated)).ino;
        const { operationId, stagedFiles } = await crash(scope, f, mode, phase);
        const retired = async () => {
          for (const file of stagedFiles) {
            assertEquals(await optionalBytes(file), null);
          }
          assertEquals(
            await Promise.all([f.paths.vault, f.paths.instance].map(
              (root) => candidates(identityScratch(root, f.paths.instance)),
            )),
            [[], []],
          );
          assertEquals(
            await Deno.readTextFile(unrelated),
            "unrelated candidate",
          );
          assertEquals((await Deno.lstat(unrelated)).ino, unrelatedInode);
        };
        if (mode === "setup" && !crashPhases[phase]) {
          // The signing record already exists: setup cannot be offered again.
          await refusedStartup(f, offlineRecovery);
          assertEquals(
            await Promise.all(
              [f.accountFile, f.accessFile, f.journalFile, f.note].map(
                optionalBytes,
              ),
            ),
            [null, null, null, initialNote],
          );
          assert(await optionalBytes(f.signingFile));
          await retired();
          return;
        }
        const server = await f.open();
        await retired();
        const admin = await fixtureSignIn(server.baseUrl, alice);
        const own = await request(server, "account", admin);
        assertEquals([
          own.status,
          own.body.login,
          own.body.passwordChangeRequired,
        ], [200, alice.login, false]);
        const view = await request(server, "access", admin);
        assertEquals([view.status, view.body.everybody], [200, "none"]);
        assertEquals(await request(server, "setup"), {
          status: 200,
          body: { setupRequired: false, vaultTarget: false },
        });
        const accounts = JSON.parse(await Deno.readTextFile(f.accountFile));
        const recipientCommitted = mode === "provision" && crashPhases[phase];
        assertEquals([
          accounts.initialized,
          accounts.accounts.map((person: { login: string }) => person.login),
          accounts.provisioning.map((entry: { operationId: string }) =>
            entry.operationId
          ),
        ], [
          true,
          recipientCommitted ? ["alice", "jordan"] : ["alice"],
          recipientCommitted ? [operationId] : [],
        ]);
        const namedAdmin = {
          id: own.body.id,
          login: alice.login,
          level: "admin",
        };
        if (mode === "provision") {
          const old = await request(server, "account", previousToken);
          assertEquals([old.status, old.body.id], [200, own.body.id]);
          const receipt = await request(
            server,
            `accounts?operationId=${operationId}`,
            admin,
          );
          if (recipientCommitted) {
            const token = await fixtureSignIn(server.baseUrl, {
              login: "jordan",
              password: "temporary-password",
            });
            const own = await request(server, "account", token);
            assertEquals([
              own.status,
              own.body.login,
              own.body.passwordChangeRequired,
            ], [200, "jordan", true]);
            assertEquals(view.body.named, [namedAdmin, {
              id: own.body.id,
              login: "jordan",
              level: "edit",
            }]);
            assertEquals(receipt, {
              status: 200,
              body: { operationId, accountId: own.body.id, committed: true },
            });
            assertEquals(
              await request(server, "notes/Victim", token),
              restrictedAccount,
            );
            assertEquals(
              await saveNote(server, token, initialNote, "forbidden"),
              restrictedAccount,
            );
            assertEquals(await Deno.readTextFile(f.note), initialNote);
            await completePassword(
              server,
              token,
              "temporary-password",
              "private-password",
              createUuid(),
            );
            const signedIn = await fixtureSignIn(server.baseUrl, {
              login: "jordan",
              password: "private-password",
            });
            const read = await request(server, "notes/Victim", signedIn);
            assertEquals([read.status, read.body.content], [200, initialNote]);
            const bytes = "# Victim\n\nRecovered recipient\n";
            assertEquals(
              (await saveNote(server, signedIn, initialNote, bytes)).status,
              200,
            );
            assertEquals(await Deno.readTextFile(f.note), bytes);
          } else {
            assertEquals(view.body.named, [namedAdmin]);
            assertEquals(
              await login(server, "jordan", "temporary-password"),
              refusedSignIn,
            );
            assertEquals(receipt, {
              status: 200,
              body: { operationId, committed: false },
            });
            assertEquals(await request(server, "notes/Victim"), hiddenVault);
            assertEquals(
              await saveNote(server, undefined, initialNote, "forbidden"),
              hiddenVault,
            );
            assertEquals(await Deno.readTextFile(f.note), initialNote);
            const bytes = "# Victim\n\nUnrelated Admin saved\n";
            assertEquals(
              (await saveNote(server, previousToken, initialNote, bytes))
                .status,
              200,
            );
            assertEquals(await Deno.readTextFile(f.note), bytes);
          }
        } else {
          assertEquals(view.body.named, [namedAdmin]);
          const bytes = "# Victim\n\nRecovered first owner\n";
          assertEquals(
            (await saveNote(server, admin, initialNote, bytes)).status,
            200,
          );
          assertEquals(await Deno.readTextFile(f.note), bytes);
        }
        assertEquals(await optionalBytes(f.journalFile), null);
        assertEquals(
          await Promise.all(
            [f.accountFile, f.accessFile].map(async (file) =>
              (await Deno.stat(file)).mode! & 0o777
            ),
          ),
          [0o600, 0o600],
        );
      }));
  }

  Deno.test(`account process recovery: ${mode} foreign equal-byte record blocks restart without overwriting evidence`, () =>
    fixtureScope(async (scope) => {
      const f = await accountServerFixture(scope);
      await preexistingProvisioner(f, mode);
      await crash(scope, f, mode, "published-accounts");
      const evidence = [f.accountFile, f.journalFile, f.accessFile, f.note];
      const snapshot = await Promise.all(evidence.map(optionalBytes));
      assert(snapshot[0] && snapshot[1]);
      const replacement = `${f.paths.instance}/foreign-record`;
      await Deno.writeTextFile(replacement, snapshot[0]);
      await Deno.rename(replacement, f.accountFile);
      const inode = (await Deno.stat(f.accountFile)).ino;
      await refusedStartup(
        f,
        "Identity publication requires recovery; no partial state is available.",
      );
      assertEquals(await Promise.all(evidence.map(optionalBytes)), snapshot);
      assertEquals([(await Deno.stat(f.accountFile)).ino, snapshot[3]], [
        inode,
        initialNote,
      ]);
    }));
}
