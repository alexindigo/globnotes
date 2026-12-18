// SPDX-License-Identifier: LGPL-3.0-only
import { directoryNames } from "./helpers/directory_names.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { dirname } from "@std/path";
import { identityFixture, identityScratch } from "./helpers/identity.ts";
import { transactionContext } from "./helpers/identity_transaction.ts";
import {
  type DurabilityEvent,
  observeDurability,
} from "./helpers/durability.ts";
import {
  IdentityTransaction,
  IdentityTransactionUnavailable,
} from "../server/auth/transaction.ts";
import { recoveryForRoot } from "./helpers/account_preparation.ts";
import {
  BoundFileStore,
  StoredConfigDurabilityError,
} from "../server/config/file_store.ts";
import {
  PublicationRecoveryRequired,
  PublicationSetUnavailable,
} from "../server/config/publication_outcome.ts";
import { openInstanceIdentity } from "../server/auth/instance.ts";
import { runIdentityCli } from "../server/auth/cli.ts";
import { GlobalConfig } from "./helpers/config.ts";
import { testEnvironment } from "./helpers/environment.ts";

const unavailable = new IdentityTransactionUnavailable().message;
const setUnavailable = new PublicationSetUnavailable().message;

// Actual entry points, not a mock recovery callback: every lane must leave
// the same journal and aliases intact when either fsync cannot be confirmed.
for (const lane of ["live", "offline", "startup", "cli"] as const) {
  for (const phase of ["prepared", "decided"] as const) {
    for (const failed of ["none", "file", "directory"] as const) {
      Deno.test(`journal durability: ${lane} ${phase} (${failed})`, () =>
        identityFixture(async (base, scope) => {
          const notes = `${base}/notes`, metadata = `${base}/state`;
          await Deno.mkdir(notes);
          const env = {
            GLOBNOTES__VAULTS_BASEPATH: base,
            GLOBNOTES_GLOBNOTES_PATH: notes,
            GLOBNOTES__METADATA_PATH: metadata,
          };
          const root = `${metadata}/_`, vault = `${metadata}/globnotes`;
          const config = new GlobalConfig(testEnvironment({
            ...env,
            fixtureStatePath: vault,
          }));
          assertEquals(config.resolved.instancePath, root);
          Deno.mkdirSync(root, { recursive: true });
          const journal = `${root}/identity-transaction.json`;
          const targets = [`${vault}/access.json`, `${root}/accounts.json`];
          const interrupted = new Error("fixture before journal effects");
          let arm: (() => void) | undefined;
          const seed = transactionContext(root, scope, (point) => {
            if (lane === "live" && point === phase) {
              arm?.();
              if (phase === "prepared" && failed === "none") throw interrupted;
            } else if (lane !== "live") {
              if (
                phase === "prepared" && point === "decision-attempt" ||
                phase === "decided" && point === "decided"
              ) throw interrupted;
            }
          }, vault);
          if (phase === "decided") seed.signing.initialize();
          const staged = await seed.stage();
          const start = () =>
            seed.transaction.commit(staged.meta, staged.parts, seed.lease);
          if (lane !== "live") {
            assertThrows(start, IdentityTransactionUnavailable, unavailable);
            seed.retire();
          }
          const aliases = [identityScratch(vault, root), identityScratch(root)]
            .map((dir) => {
              const names = directoryNames(dir);
              assertEquals(names.length, 1);
              const file = `${dir}/${names[0]}`;
              assert(Deno.lstatSync(file).isFile);
              return file;
            });
          const observe = (file: string) =>
            file === journal || aliases.includes(file);
          const bytes = aliases.map((file) => Deno.readTextFileSync(file));
          const recover = async () => {
            if (lane === "live") return start();
            if (lane === "offline") {
              const offline = recoveryForRoot(root);
              try {
                const next = transactionContext(root, scope, undefined, vault);
                next.transaction.recover(offline.authority);
              } finally {
                offline.close();
              }
            } else if (lane === "startup") {
              const opened = await openInstanceIdentity(config, () => {
                throw new Error("no plugin needed");
              }, { version: null, revision: null });
              await opened.close();
            } else {
              const cli = () =>
                runIdentityCli(
                  ["account", "disable-totp", "--login", "bob"],
                  env,
                  () => {
                    throw new Error("no password needed");
                  },
                );
              if (failed === "none") {
                await assertRejects(
                  cli,
                  Error,
                  phase === "decided"
                    ? "Unknown account."
                    : "Identity state requires offline operator recovery or explicit migration; public setup is unavailable.",
                );
              } else await cli();
            }
          };
          const read = (file: string) => new BoundFileStore(file).capture().raw;
          await observeDurability(async (events, failSync) => {
            // For entry points with startup IO, fail the exact journal file, or
            // its directory only after the journal's file sync has completed.
            const open = Deno.openSync;
            if (failed !== "none") {
              arm = () => failSync(failed === "file" ? journal : root, failed);
              if (lane !== "live") {
                Deno.openSync = ((file, options) => {
                  const handle = open(file, options);
                  if (String(file) === journal) {
                    const sync = handle.syncSync.bind(handle);
                    handle.syncSync = () => {
                      if (failed === "file") arm!();
                      sync();
                      if (failed === "directory") arm!();
                    };
                  }
                  return handle;
                }) as typeof open;
              }
            }
            try {
              if (failed !== "none") {
                const error = await assertRejects(
                  recover,
                  IdentityTransactionUnavailable,
                  unavailable,
                );
                assert(error.cause instanceof PublicationRecoveryRequired);
                assertEquals(
                  error.cause.outcome.warning,
                  "stored-durability-unconfirmed",
                );
              } else if (lane === "live" && phase === "prepared") {
                assertStrictEquals(
                  await assertRejects(recover, Error, interrupted.message),
                  interrupted,
                );
              } else await recover();
            } finally {
              Deno.openSync = open;
            }
            const confirm = (e: DurabilityEvent) =>
              e.kind === "file" && e.file === journal;
            const confirmation = failed === "none"
              ? events.findIndex(confirm)
              : events.findLastIndex(confirm);
            assert(confirmation >= 0);
            if (failed !== "file") {
              assertEquals(events[confirmation + 1], {
                kind: "directory",
                file: root,
              });
            }
            const settlement = events.slice(confirmation + 1);
            if (failed !== "none") {
              assertEquals(
                settlement.filter((e) =>
                  ["link", "rename", "unlink"].includes(e.kind) &&
                  (targets.includes(e.file) || observe(e.file))
                ),
                [],
              );
              assertEquals([
                JSON.parse(read(journal)!).phase,
                targets.map(read),
                aliases.map(read),
              ], [phase, [null, null], bytes]);
              return;
            }
            if (lane === "live" && phase === "decided") {
              const decide = index(settlement, "rename", journal);
              assert(decide > 0);
              const sourceSync = index(
                settlement,
                "file",
                settlement[decide].source!.slice(0, -".replace".length),
              );
              assert(sourceSync >= 0 && sourceSync < decide);
            }
            const lastConfirmation = events.findLastIndex((e) =>
              e.kind === "file" && e.file === journal
            );
            const afterJournal = events.slice(lastConfirmation + 2);
            const retire = index(afterJournal, "unlink", journal);
            for (const [i, file] of targets.entries()) {
              const unlink = index(afterJournal, "unlink", aliases[i]);
              assert(unlink >= 0 && unlink < retire);
              const sync = index(afterJournal, "directory", dirname(file));
              if (phase === "decided") {
                assert(
                  index(afterJournal, "link", file) >= 0 &&
                    index(afterJournal, "link", file) < sync,
                );
              }
              assert(sync >= 0 && sync < unlink);
              assert(
                afterJournal.slice(unlink + 1, retire).some((e) =>
                  e.kind === "directory" && e.file === dirname(aliases[i])
                ),
              );
            }
            assertEquals(afterJournal[retire + 1], {
              kind: "directory",
              file: root,
            });
            assertEquals([read(journal), aliases.map(read)], [null, [
              null,
              null,
            ]]);
          }, observe);
        }));
    }
  }
}

function index(events: readonly DurabilityEvent[], kind: string, file: string) {
  return events.findIndex((event) =>
    event.kind === kind && event.file === file
  );
}

for (
  const failure of [
    "none",
    "journal absence",
    "record file",
    "record directory",
  ] as const
) {
  Deno.test(`journal durability: orphan cleanup confirms absence and surviving records (${failure})`, () =>
    identityFixture(async (root, scope) => {
      const seed = transactionContext(root, scope);
      const staged = await seed.stage();
      seed.transaction.commit(staged.meta, staged.parts, seed.lease);
      seed.retire();
      const authority = recoveryForRoot(root);
      scope.defer(() => authority.close());
      const vault = `${root}/vault`;
      const file = `${vault}/access.json`;
      const scratch = identityScratch(vault, root);
      const alias = `${scratch}/.config-00000000-0000-4000-8000-000000000013`;
      Deno.linkSync(file, alias);
      const inode = Deno.statSync(file).ino;
      const journal = new BoundFileStore(`${root}/identity-transaction.json`);
      const absent = journal.capture();
      observeDurability((events, fail) => {
        if (failure === "journal absence") fail(root);
        else if (failure === "record file") fail(file, "file");
        else if (failure === "record directory") fail(vault);
        const recover = () =>
          IdentityTransaction.recoverOrphans(
            root,
            vault,
            authority.authority,
            absent,
          );
        if (failure !== "none") {
          assertThrows(
            recover,
            StoredConfigDurabilityError,
            "Stored configuration directory durability could not be confirmed.",
          );
          assertEquals(index(events, "unlink", alias), -1);
          assertEquals(Deno.statSync(alias).ino, inode);
          return;
        }
        recover();
        const cut = index(events, "unlink", alias);
        const confirm = index(events, "file", file);
        assertEquals(events[0], { kind: "directory", file: root });
        assert(confirm > 0 && confirm + 1 < cut);
        assertEquals(events[confirm + 1], { kind: "directory", file: vault });
        assertEquals(events[cut + 1], { kind: "directory", file: scratch });
        assertEquals(Deno.statSync(file).ino, inode);
      }, alias);
    }));
}

function ordinaryTargets(root: string) {
  return [
    new BoundFileStore(`${root}/accounts.json`),
    new BoundFileStore(`${root}/vault/access.json`),
  ];
}

function assertReserved(targets: readonly BoundFileStore[], raw: string) {
  for (const target of targets) {
    assertThrows(
      () => target.replace(raw),
      PublicationSetUnavailable,
      setUnavailable,
    );
  }
}

for (const phase of ["prepared", "decided"] as const) {
  for (const lane of ["commit", "recovery"] as const) {
    Deno.test(`identity transaction durability: ${phase} ${lane} keeps both writes reserved through failed retirement`, () =>
      identityFixture(async (root, scope) => {
        const retirement = new Error("fixture retirement refused");
        const beforeDecision = new Error("fixture before decision");
        const seed = transactionContext(root, scope, (point) => {
          if (phase === "prepared" && point === "prepared") {
            throw beforeDecision;
          }
          if (point === "retiring") throw retirement;
        });
        const staged = await seed.stage();
        const recovery = recoveryForRoot(root);
        scope.defer(() => recovery.close());

        const first = assertThrows(
          () => seed.transaction.commit(staged.meta, staged.parts, seed.lease),
          IdentityTransactionUnavailable,
          unavailable,
        );
        if (phase === "prepared") {
          assertEquals((first.cause as AggregateError).errors, [
            beforeDecision,
            retirement,
          ]);
        } else assertStrictEquals(first.cause, retirement);

        const journal = new BoundFileStore(`${root}/identity-transaction.json`);
        const saved = journal.capture().raw;
        const value = JSON.parse(saved!);
        assertEquals(value.phase, phase);
        const targets = ordinaryTargets(root);
        const expected = phase === "prepared" ? [null, null] : [
          value.participants[1].after.raw,
          value.participants[0].after.raw,
        ];
        let failed = seed;
        if (lane === "recovery") {
          seed.retire();
          failed = transactionContext(root, scope, (point) => {
            if (point === "retiring") throw retirement;
          });
          assertStrictEquals(
            assertThrows(
              () => failed.transaction.recover(recovery.authority),
              IdentityTransactionUnavailable,
              unavailable,
            ).cause,
            retirement,
          );
        }
        assertThrows(
          failed.transaction.assertReady,
          IdentityTransactionUnavailable,
          unavailable,
        );
        const nextBytes = '{"ordinary":"write"}\n';
        assertReserved(targets, nextBytes);
        assertEquals(journal.capture().raw, saved);
        assertEquals(targets.map((target) => target.capture().raw), expected);

        failed.retire();
        const next = transactionContext(root, scope);
        next.transaction.recover(recovery.authority);
        next.transaction.assertReady();
        assertEquals(journal.capture().raw, null);
        assertEquals(targets.map((target) => target.capture().raw), expected);
        for (const target of targets) target.replace(nextBytes);
        assertEquals(targets.map((target) => target.capture().raw), [
          nextBytes,
          nextBytes,
        ]);
      }));
  }
  Deno.test(`identity transaction durability: ${phase} directory sync failure after unlink retains custody`, () =>
    identityFixture(async (root, scope) => {
      let denySync: (() => void) | undefined;
      const beforeDecision = new Error("fixture before decision");
      const f = transactionContext(root, scope, (point) => {
        if (phase === "prepared" && point === "prepared") throw beforeDecision;
        if (point === "retiring") denySync!();
      });
      const staged = await f.stage();
      const recovery = recoveryForRoot(root);
      scope.defer(() => recovery.close());
      const journal = `${root}/identity-transaction.json`;
      const targets = ordinaryTargets(root);
      const nextBytes = '{"ordinary":"write"}\n';
      observeDurability((events, failDirectory) => {
        denySync = () => failDirectory(root);
        const { cause } = assertThrows(
          () => f.transaction.commit(staged.meta, staged.parts, f.lease),
          IdentityTransactionUnavailable,
          unavailable,
        );
        const syncFailure = phase === "prepared"
          ? (cause as AggregateError).errors[1]
          : cause;
        assertEquals([
          syncFailure instanceof StoredConfigDurabilityError,
          syncFailure.cause.message,
          new BoundFileStore(journal).capture().raw,
        ], [true, "fixture directory fsync failure", null]);
        assertReserved(targets, nextBytes);
        assertThrows(
          () => transactionContext(root, scope),
          IdentityTransactionUnavailable,
          unavailable,
        );
        assertThrows(
          () => f.transaction.close(),
          IdentityTransactionUnavailable,
          unavailable,
        );

        const retryStart = events.length;
        f.transaction.recover(recovery.authority);
        assertEquals(events.slice(retryStart), [{
          kind: "directory",
          file: root,
        }]);
        f.transaction.assertReady();
      }, journal);
      f.transaction.close();
      const next = transactionContext(root, scope);
      next.transaction.assertReady();
      for (const target of targets) target.replace(nextBytes);
      assertEquals(targets.map((target) => target.capture().raw), [
        nextBytes,
        nextBytes,
      ]);
    }));
}

Deno.test("identity transaction durability: journal retirement failure keeps the installed pair fenced", () =>
  identityFixture(async (root, scope) => {
    const f = transactionContext(root, scope);
    const staged = await f.stage();
    const remove = Deno.removeSync;
    const journal = `${root}/identity-transaction.json`;
    try {
      Deno.removeSync = (path, options) => {
        if (path === journal) throw new Error("fixture journal retirement");
        return remove(path, options);
      };
      assertThrows(
        () => f.transaction.commit(staged.meta, staged.parts, f.lease),
        IdentityTransactionUnavailable,
        "Identity publication requires recovery; no partial state is available.",
      );
    } finally {
      Deno.removeSync = remove;
    }
    assertThrows(
      () => f.transaction.assertReady(),
      IdentityTransactionUnavailable,
      "Identity publication requires recovery; no partial state is available.",
    );
    assertEquals(JSON.parse(Deno.readTextFileSync(journal)).phase, "decided");
    const recovery = recoveryForRoot(root);
    scope.defer(() => recovery.close());
    f.retire();
    const next = transactionContext(root, scope);
    next.transaction.recover(recovery.authority);
    next.transaction.assertReady();
    assertEquals([
      next.accounts.byLogin("alice")?.id,
      next.acl.capture().value.grants,
    ], [staged.identity.id, { [staged.identity.id]: "admin" }]);
  }));

/** Each notification records what a reader can observe at that moment. */
function observePair(
  f: ReturnType<typeof transactionContext>,
  root: string,
  observations: unknown[][],
) {
  const observe = (source: string) => () => {
    const account = f.accounts.byLogin("alice");
    observations.push([
      source,
      account?.id ?? null,
      f.acl.capture().value.grants,
      f.acl.capture().value.everybody,
      Deno.statSync(root).isDirectory &&
      directoryNames(root).includes("identity-transaction.json"),
    ]);
    return undefined;
  };
  return [
    f.accounts.subscribe(observe("accounts")),
    f.acl.subscribe(observe("access")),
  ];
}

Deno.test("identity transaction notifications: observers see the installed pair only after journal retirement", () =>
  identityFixture(async (root, scope) => {
    const f = transactionContext(root, scope);
    const observations: unknown[][] = [];
    for (const release of observePair(f, root, observations)) {
      scope.defer(release);
    }
    const staged = await f.stage();
    assertEquals(observations, []);
    const outcome = f.transaction.commit(staged.meta, staged.parts, f.lease);
    assertEquals([outcome.state, outcome.notificationFailed], [
      "committed",
      false,
    ]);
    const pair = [
      staged.identity.id,
      { [staged.identity.id]: "admin" },
      "view",
      false,
    ];
    assertEquals(observations, [["access", ...pair], ["accounts", ...pair]]);
  }));

for (const mode of ["throw", "return completion"] as const) {
  Deno.test(`identity transaction notifications: an observer that fails (${mode}) cannot turn the committed pair into a rejection`, () =>
    identityFixture(async (root, scope) => {
      const f = transactionContext(root, scope);
      const observations: unknown[][] = [];
      for (const release of observePair(f, root, observations)) {
        scope.defer(release);
      }
      const failure = new Error("fixture observer failure");
      const invalidObserver = mode === "throw"
        ? () => {
          throw failure;
        }
        : (() => Promise.reject(failure)) as unknown as () => undefined;
      scope.defer(f.acl.subscribe(invalidObserver));
      const staged = await f.stage();
      const outcome = f.transaction.commit(staged.meta, staged.parts, f.lease);
      assertEquals([outcome.state, outcome.notificationFailed], [
        "committed",
        true,
      ]);
      const pair = [
        staged.identity.id,
        { [staged.identity.id]: "admin" },
        "view",
        false,
      ];
      assertEquals(observations, [["access", ...pair], ["accounts", ...pair]]);
      f.transaction.assertReady();
      assertEquals(f.accounts.byLogin("alice"), staged.identity);
    }));
}

Deno.test("identity transaction notifications: retirement failure releases none; offline recovery notifies the recovered pair", () =>
  identityFixture(async (root, scope) => {
    const failing = transactionContext(root, scope, (phase) => {
      if (phase === "retiring") throw new Error("fixture journal retirement");
    });
    const before: unknown[][] = [];
    for (const release of observePair(failing, root, before)) {
      scope.defer(release);
    }
    const staged = await failing.stage();
    assertThrows(
      () =>
        failing.transaction.commit(staged.meta, staged.parts, failing.lease),
      IdentityTransactionUnavailable,
      "Identity publication requires recovery; no partial state is available.",
    );
    assertEquals(before, []);
    const recovery = recoveryForRoot(root);
    scope.defer(() => recovery.close());
    failing.retire();
    const next = transactionContext(root, scope);
    const after: unknown[][] = [];
    for (const release of observePair(next, root, after)) {
      scope.defer(release);
    }
    next.transaction.recover(recovery.authority);
    const pair = [
      staged.identity.id,
      { [staged.identity.id]: "admin" },
      "view",
      false,
    ];
    assertEquals(after, [["access", ...pair], ["accounts", ...pair]]);
  }));

Deno.test("identity transaction durability: every published file is synced before exact journal removal", () =>
  identityFixture(async (root, scope) => {
    const f = transactionContext(root, scope);
    const stage = await f.prepareStage();
    const vault = `${root}/vault`,
      scratch = identityScratch(root),
      aclScratch = identityScratch(vault, root),
      journal = `${root}/identity-transaction.json`;
    observeDurability(
      (events) => {
        const staged = stage();
        const result = f.transaction.commit(staged.meta, staged.parts, f.lease);
        assertEquals([result.state, result.warning], ["committed", null]);
        // Take only the identity of each random candidate from the native trace;
        // the expected effect order, kind and destination come from the fixture.
        const [prepared, decidedDelivery, access, accounts] = events.filter((
          e,
        ) =>
          (e.kind === "link" || e.kind === "rename") &&
          !e.file.endsWith(".replace")
        ).map((e) => e.source!);
        const decided = decidedDelivery.slice(0, -".replace".length);
        assertEquals([prepared, decided, access, accounts].map(dirname), [
          scratch,
          scratch,
          aclScratch,
          scratch,
        ]);
        assertEquals(events, [
          { kind: "directory", file: vault },
          { kind: "directory", file: vault },
          { kind: "directory", file: dirname(scratch) },
          { kind: "directory", file: root },
          { kind: "file", file: access },
          { kind: "directory", file: aclScratch },
          { kind: "directory", file: dirname(aclScratch) },
          { kind: "directory", file: vault },
          { kind: "directory", file: root },
          { kind: "directory", file: root },
          { kind: "directory", file: dirname(scratch) },
          { kind: "directory", file: root },
          { kind: "file", file: accounts },
          { kind: "directory", file: scratch },
          { kind: "directory", file: dirname(scratch) },
          { kind: "directory", file: root },
          { kind: "directory", file: root },
          { kind: "directory", file: root },
          { kind: "directory", file: dirname(scratch) },
          { kind: "directory", file: root },
          { kind: "file", file: prepared },
          { kind: "directory", file: scratch },
          { kind: "directory", file: dirname(scratch) },
          { kind: "directory", file: root },
          { kind: "link", file: journal, source: prepared },
          { kind: "directory", file: root },
          { kind: "unlink", file: prepared },
          { kind: "directory", file: scratch },
          { kind: "file", file: journal },
          { kind: "directory", file: root },
          { kind: "directory", file: root },
          { kind: "directory", file: root },
          { kind: "directory", file: dirname(scratch) },
          { kind: "directory", file: root },
          { kind: "file", file: decided },
          { kind: "directory", file: scratch },
          { kind: "directory", file: dirname(scratch) },
          { kind: "directory", file: root },
          { kind: "link", file: decidedDelivery, source: decided },
          { kind: "rename", file: journal, source: decidedDelivery },
          { kind: "directory", file: root },
          { kind: "unlink", file: decided },
          { kind: "directory", file: scratch },
          { kind: "file", file: journal },
          { kind: "directory", file: root },
          { kind: "link", file: `${vault}/access.json`, source: access },
          { kind: "directory", file: vault },
          { kind: "unlink", file: access },
          { kind: "directory", file: aclScratch },
          { kind: "link", file: `${root}/accounts.json`, source: accounts },
          { kind: "directory", file: root },
          { kind: "unlink", file: accounts },
          { kind: "directory", file: scratch },
          { kind: "unlink", file: journal },
          { kind: "directory", file: root },
        ]);
      },
      (file) =>
        file === journal || file.startsWith(`${scratch}/`) ||
        file.startsWith(`${aclScratch}/`),
    );
  }));
