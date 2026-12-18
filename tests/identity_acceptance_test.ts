// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertMatch,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import { fromFileUrl } from "@std/path";
import { createUuid } from "../shared/uuid.ts";
import { createNativeTotpClock } from "../client/tests/e2e/native-totp-fixture.mjs";
import { fixtureSignIn, type TestServer } from "./helpers/boot.ts";
import { type FixtureScope, fixtureScope } from "./helpers/fixture_scope.ts";
import {
  accountScenario,
  signedInScenario,
} from "./helpers/fixture_scenarios.ts";
import { spawnOwnedChild } from "./helpers/owned_child.ts";
import { DENO } from "./helpers/process_values.ts";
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

const alice = { login: "alice", password: "alice-password" };
const temporary = "temporary-password", privatePassword = "private-password";

async function setup(scope: FixtureScope, everybody: "edit" | "none" = "none") {
  const f = await accountServerFixture(scope);
  const server = await f.open({
    fixtureScenario: signedInScenario(alice, { everybody }),
  });
  return { ...f, server, admin: await fixtureSignIn(server.baseUrl, alice) };
}

async function access(server: TestServer, actor: string) {
  const result = await request(server, "access", actor);
  assertEquals(result.status, 200);
  return result.body;
}

async function createRecipient(server: TestServer, actor: string) {
  const { revision, signature } = await access(server, actor);
  const input = {
    login: "bob",
    temporaryPassword: temporary,
    level: "edit",
    operationId: createUuid(),
    revision,
    signature,
  };
  const result = await request(server, "accounts", actor, "POST", input);
  assertEquals(
    [result.status, result.body.committed, result.body.operationId],
    [200, true, input.operationId],
  );
  return { input, accountId: result.body.accountId as string };
}

async function complete(server: TestServer, token?: string) {
  await completePassword(
    server,
    token ?? await fixtureSignIn(server.baseUrl, {
      login: "bob",
      password: temporary,
    }),
    temporary,
    privatePassword,
    createUuid(),
  );
  return await fixtureSignIn(server.baseUrl, {
    login: "bob",
    password: privatePassword,
  });
}

async function changeAccess(
  server: TestServer,
  admin: string,
  everybody: "none" | "edit",
  edit: (grants: Record<string, string>) => Record<string, string>,
) {
  const { grants, revision, signature } = await access(server, admin);
  const updateId = createUuid();
  const result = await request(server, "access", admin, "PUT", {
    everybody,
    grants: edit(grants),
    revision,
    signature,
    updateId,
  });
  assertEquals([result.status, result.body.committed, result.body.updateId], [
    200,
    true,
    updateId,
  ]);
}

async function operatorCommand(
  scope: FixtureScope,
  f: Awaited<ReturnType<typeof accountServerFixture>>,
  args: string[],
  password?: string,
) {
  const child = (await spawnOwnedChild(scope, DENO, {
    args: [
      "run",
      "--allow-read",
      "--allow-write",
      "--allow-env",
      "--allow-net",
      fromFileUrl(new URL("../server/auth/cli.ts", import.meta.url)),
      ...args,
    ],
    env: { ...f.layout.environment },
    cwd: f.layout.cwd,
    stdin: password === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  })).value;
  const stdout = new Response(child.stdout).text(),
    stderr = new Response(child.stderr).text();
  scope.defer(() => Promise.all([stdout, stderr]));
  if (password !== undefined) {
    await new Blob([`${password}\n`]).stream().pipeTo(child.stdin);
  }
  const { code } = await child.exited;
  return { code, stdout: await stdout, stderr: await stderr };
}

Deno.test("account acceptance: fixture preparation retains its original failure and cleanup failures without leaving a root", async () => {
  const original = Error("fixture preparation refused");
  const cleanup = Error("fixture resource release failed");
  let allocated = "";
  const error = await assertRejects(
    () =>
      fixtureScope(async (scope) => {
        await accountServerFixture(scope, (root) => {
          allocated = root;
          scope.defer(() => {
            throw cleanup;
          });
          throw original;
        });
      }),
    AggregateError,
    "Owned resource release failed",
  );
  assertStrictEquals(error.cause, original);
  assertEquals(error.errors, [original, cleanup]);
  await assertRejects(
    () => Deno.stat(allocated),
    Deno.errors.NotFound,
    "No such file or directory",
  );
});

Deno.test("account acceptance: temporary restrictions and old-token revocation survive restart at the actual note", () =>
  fixtureScope(async (scope) => {
    const f = await setup(scope, "edit");
    const created = await createRecipient(f.server, f.admin);
    const token = await fixtureSignIn(f.server.baseUrl, {
      login: "bob",
      password: temporary,
    });
    const routes = [
      "notes/Victim",
      "access",
      "plugin-host/permission-requests",
      "conflicts",
    ];
    assertEquals(
      await Promise.all(routes.map((route) => request(f.server, route, token))),
      routes.map(() => restrictedAccount),
    );
    assertEquals(
      await saveNote(f.server, token, initialNote, "forbidden"),
      restrictedAccount,
    );
    assertEquals(await Deno.readTextFile(f.note), initialNote);
    const own = await request(f.server, "account", token);
    assertEquals([own.status, own.body.id, own.body.passwordChangeRequired], [
      200,
      created.accountId,
      true,
    ]);
    const bob = await complete(f.server, token);
    const saved = "# Victim\n\nRecipient saved\n";
    assertEquals(
      (await saveNote(f.server, bob, initialNote, saved)).status,
      200,
    );
    assertEquals(await Deno.readTextFile(f.note), saved);
    await f.server.close();
    const next = await f.open();
    assertEquals(await request(next, "auth-check", token), refusedSignIn);
    const read = await request(next, "notes/Victim", bob);
    assertEquals([read.status, read.body.content], [200, saved]);
    assertEquals((await request(next, "access", f.admin)).status, 200);
  }));

Deno.test("account acceptance: explicit None overrides guest Edit for reading and writing", () =>
  fixtureScope(async (scope) => {
    const f = await setup(scope, "edit");
    const { accountId } = await createRecipient(f.server, f.admin);
    const bob = await complete(f.server);
    await changeAccess(
      f.server,
      f.admin,
      "edit",
      (grants) => ({ ...grants, [accountId]: "none" }),
    );
    assertEquals(await request(f.server, "notes/Victim", bob), hiddenVault);
    assertEquals(
      await saveNote(f.server, bob, initialNote, "forbidden"),
      hiddenVault,
    );
    assertEquals((await request(f.server, "account", bob)).status, 200);
    const config = await request(f.server, "config", bob);
    assertEquals([config.status, config.body.capabilities.canRead], [
      200,
      false,
    ]);
    assertEquals(
      await request(f.server, "config?vault=globnotes", bob),
      hiddenVault,
    );
    assertEquals(await Deno.readTextFile(f.note), initialNote);
    const saved = "# Victim\n\nGuest saved\n";
    assertEquals(
      (await saveNote(f.server, undefined, initialNote, saved)).status,
      200,
    );
    assertEquals(await Deno.readTextFile(f.note), saved);
  }));

Deno.test("account acceptance: historical receipt is actor-bound after a later grant edit and cannot restore credentials or access", () =>
  fixtureScope(async (scope) => {
    const f = await setup(scope);
    const { input, accountId } = await createRecipient(f.server, f.admin);
    const bob = await complete(f.server);
    const route = `accounts?operationId=${input.operationId}`;
    assertEquals(await request(f.server, route, bob), {
      status: 200,
      body: { operationId: input.operationId, committed: false },
    });
    await changeAccess(f.server, f.admin, "none", (grants) => {
      delete grants[accountId];
      return grants;
    });
    const files = [f.accountFile, f.accessFile];
    const bytes = await Promise.all(
      files.map((file) => Deno.readTextFile(file)),
    );
    const receipt = {
      operationId: input.operationId,
      accountId,
      committed: true,
    };
    assertEquals(await request(f.server, "accounts", f.admin, "POST", input), {
      status: 200,
      body: receipt,
    });
    assertEquals(
      await Promise.all(files.map((file) => Deno.readTextFile(file))),
      bytes,
    );
    assertEquals(await request(f.server, "notes/Victim", bob), hiddenVault);
    assertEquals(await login(f.server, "bob", temporary), refusedSignIn);
    assertEquals(await request(f.server, route, f.admin), {
      status: 200,
      body: receipt,
    });
    assertEquals(await request(f.server, route, bob), hiddenVault);
  }));

Deno.test("account acceptance: stopped-instance operator restores a vault with no Admin; reset revokes only that account", () =>
  fixtureScope(async (scope) => {
    const f = await setup(scope);
    await createRecipient(f.server, f.admin);
    const bob = await complete(f.server);
    await changeAccess(f.server, f.admin, "none", () => ({}));
    assertEquals(await request(f.server, "access", f.admin), hiddenVault);
    const bytes = await Deno.readTextFile(f.accessFile);
    const grant = [
      "vault",
      "grant-admin",
      "--vault",
      "globnotes",
      "--login",
      "alice",
    ];
    assertEquals(await operatorCommand(scope, f, grant), {
      code: 1,
      stdout: "",
      stderr:
        "Identity command refused; stop the instance and check command, configuration and identity state. No automatic repair was attempted.\n",
    });
    assertEquals(await Deno.readTextFile(f.accessFile), bytes);
    await f.server.close();
    assertEquals((await operatorCommand(scope, f, grant)).code, 0);
    assertEquals(
      (await operatorCommand(scope, f, [
        "account",
        "reset-password",
        "--login",
        "alice",
        "--password-stdin",
      ], "recovered-password")).code,
      0,
    );
    const next = await f.open();
    assertEquals(await request(next, "auth-check", f.admin), refusedSignIn);
    assertEquals((await request(next, "account", bob)).status, 200);
    const restricted = await fixtureSignIn(next.baseUrl, {
      login: "alice",
      password: "recovered-password",
    });
    assertEquals(await request(next, "access", restricted), restrictedAccount);
    await completePassword(
      next,
      restricted,
      "recovered-password",
      "owner-private",
      createUuid(),
    );
    const restored = await fixtureSignIn(next.baseUrl, {
      login: "alice",
      password: "owner-private",
    });
    assertEquals((await request(next, "access", restored)).status, 200);
    const saved = "# Victim\n\nRecovered owner\n";
    assertEquals(
      (await saveNote(next, restored, initialNote, saved)).status,
      200,
    );
    assertEquals(await Deno.readTextFile(f.note), saved);
  }));

Deno.test("account acceptance: authenticator replay floor survives restart and an ignored seed; offline disable only revokes its account", () =>
  fixtureScope(async (scope) => {
    const f = await accountServerFixture(scope);
    const clock = (await scope.acquire(
      () => createNativeTotpClock(f.layout.artifacts),
      (clock) => clock.close(),
    )).value;
    const first = await f.open(
      { fixtureScenario: signedInScenario(alice) },
      clock.denoArgs,
    );
    const admin = await fixtureSignIn(first.baseUrl, alice);
    await createRecipient(first, admin);
    const bob = await complete(first);
    const own = await request(first, "account", admin);
    const enrolment = await request(
      first,
      "account/totp-enrolment",
      admin,
      "POST",
      {},
    );
    assertEquals([own.status, enrolment.status], [200, 200]);
    const { secret, key } = enrolment.body;
    const code = await clock.code(secret);
    const enrolled = await request(first, "account", admin, "PATCH", {
      revision: own.body.credentialRevision,
      updateId: createUuid(),
      currentPassword: alice.password,
      totp: { enabled: true, key, code },
    });
    assertEquals([enrolled.status, enrolled.body.requiresLogin], [200, true]);
    assertEquals(await request(first, "auth-check", admin), refusedSignIn);
    const accepted = await clock.loginCode(
      secret,
      [code],
      async (nextCode: string) => ({
        nextCode,
        result: await login(first, alice.login, alice.password, nextCode),
      }),
    );
    assertEquals(accepted.result.status, 200);
    const token = accepted.result.body.access_token as string;
    const bytes = await Deno.readTextFile(f.accountFile);
    const accounts = JSON.parse(bytes).accounts;
    assertEquals(
      accounts.map((
        account: { login: string; lastTotpStep: number | null },
      ) => [account.login, account.lastTotpStep]),
      [["alice", Math.floor(clock.now() / 30000)], ["bob", null]],
    );
    const seed = {
      GLOBNOTES__ACCOUNTS_FIRST_LOGIN: alice.login,
      GLOBNOTES__ACCOUNTS_FIRST_PASSWORD: "ignored-seed-password",
    };
    await first.close();
    const second = await f.open(seed, clock.denoArgs);
    assertEquals(await Deno.readTextFile(f.accountFile), bytes);
    const stillEnabled = await request(second, "account", token);
    assertEquals([stillEnabled.status, stillEnabled.body.totpEnabled], [
      200,
      true,
    ]);
    assertEquals(
      await login(second, alice.login, alice.password, accepted.nextCode),
      refusedSignIn,
    );
    assertEquals(
      await login(second, alice.login, seed.GLOBNOTES__ACCOUNTS_FIRST_PASSWORD),
      refusedSignIn,
    );
    await second.close();
    assertEquals(
      (await operatorCommand(scope, f, [
        "account",
        "disable-totp",
        "--login",
        "alice",
      ])).code,
      0,
    );
    const third = await f.open(seed, clock.denoArgs);
    assertEquals(await request(third, "auth-check", token), refusedSignIn);
    assertEquals((await request(third, "account", bob)).status, 200);
    const restored = await fixtureSignIn(third.baseUrl, alice);
    const disabled = await request(third, "account", restored);
    assertEquals([disabled.status, disabled.body.totpEnabled], [200, false]);
    const saved = "# Victim\n\nOffline authenticator recovery\n";
    assertEquals(
      (await saveNote(third, restored, initialNote, saved)).status,
      200,
    );
    assertEquals(await Deno.readTextFile(f.note), saved);
  }));

for (const missing of ["accountFile", "signingFile"] as const) {
  Deno.test(`account acceptance: missing initialized ${missing} refuses real server startup without applying seed`, () =>
    fixtureScope(async (scope) => {
      const f = await setup(scope);
      await f.server.close();
      await Deno.remove(f[missing]);
      const files = [f.accountFile, f.signingFile, f.accessFile, f.note];
      const before = await Promise.all(files.map(optionalBytes));
      const error = await assertRejects(
        () =>
          f.open({
            GLOBNOTES__ACCOUNTS_FIRST_LOGIN: alice.login,
            GLOBNOTES__ACCOUNTS_FIRST_PASSWORD: "ignored-seed-password",
          }),
        Error,
        offlineRecovery,
      );
      assertMatch(
        error.message,
        /server exited before it was healthy \(pid \d+, exit code 1\)/,
      );
      assertEquals(await Promise.all(files.map(optionalBytes)), before);
    }));
}

Deno.test("account acceptance: declared Admin retains actual Admin access without a stored grant", () =>
  fixtureScope(async (scope) => {
    const f = await accountServerFixture(scope);
    const config = `${f.layout.artifacts}/declared-admin.toml`;
    await scope.admit(() =>
      Deno.writeTextFile(
        config,
        `[vaults.entries.globnotes]\npath=${
          JSON.stringify(f.layout.vault)
        }\nadmin="alice"\n`,
      )
    );
    const server = await f.open({
      GLOBNOTES_CONFIG: config,
      fixtureScenario: accountScenario({
        vaultId: signedInScenario(alice).identity!.vaultId,
        people: [alice, { login: "bob", password: privatePassword }],
        everybody: "none",
        grants: {},
      }),
    });
    const admin = await fixtureSignIn(server.baseUrl, alice);
    const bob = await fixtureSignIn(server.baseUrl, {
      login: "bob",
      password: privatePassword,
    });
    const view = await access(server, admin);
    const own = await request(server, "account", admin);
    assertEquals([view.grants, view.declaredAdmin], [{}, {
      login: "alice",
      accountId: own.body.id,
      pending: false,
      pinned: true,
    }]);
    assertEquals(await request(server, "access", bob), hiddenVault);
    assertEquals(
      await saveNote(server, bob, initialNote, "forbidden"),
      hiddenVault,
    );
    const saved = "# Victim\n\nDeclared Admin saved\n";
    assertEquals(
      (await saveNote(server, admin, initialNote, saved)).status,
      200,
    );
    assertEquals(await Deno.readTextFile(f.note), saved);
  }));
