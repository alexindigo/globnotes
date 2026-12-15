// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { HttpError } from "@pathfinder/pathfinder";
import { createUuid } from "../shared/uuid.ts";
import { runIdentityCli } from "../server/auth/cli.ts";
import { readRegularStateText } from "../server/config/file_store.ts";
import { parseVaultCreation } from "../server/vaults/creation.ts";
import { ACCOUNT_A, identityFixture, VAULT_A } from "./helpers/identity.ts";
import { directoryNames } from "./helpers/directory_names.ts";
import { prepareCreation } from "./helpers/vault_creation.ts";
import { fixtureScope } from "./helpers/fixture_scope.ts";

function create(name: string) {
  return {
    action: "create",
    operationId: createUuid(),
    name,
    everybodyElse: "none",
  } as const;
}

Deno.test("vault creation wire: strict shapes reject extra target, path, ACL and Admin fields", () => {
  const input = create("plant_room");
  assertEquals(parseVaultCreation(input), input);
  for (
    const change of [
      { path: "/" },
      { creatorId: ACCOUNT_A },
      { vaultId: VAULT_A },
      { everybodyElse: "admin" },
      { name: "_" },
      { operationId: 123 },
      { acl: {} },
      { confirmation: createUuid() },
    ]
  ) assertThrows(() => parseVaultCreation({ ...input, ...change }), HttpError);
  assertThrows(
    () => parseVaultCreation({ ...input, action: "status" }),
    HttpError,
  );
});

Deno.test("vault creation treats constructor as an ordinary undeclared name", () =>
  identityFixture(async (root, scope) => {
    const f = await prepareCreation(root, scope);
    const response = await f.post(create("constructor"));
    const result = await response.json();
    assertEquals(result.status, "available");
    const [entry] = f.registry.snapshot().active;
    assertEquals([entry.record.id, entry.record.name, entry.record.origin], [
      result.vaultId,
      "constructor",
      "created",
    ]);
    assert(f.services.activeBundle(result.vaultId));
  }));

Deno.test("a plugin control file removed after lstat reads as absent", () =>
  identityFixture((root) => {
    const target = `${root}/plugins.json`;
    Deno.writeTextFileSync(target, "{}");
    const lstat = Deno.lstatSync;
    let observed = false;
    Deno.lstatSync = (path) => {
      const info = lstat(path);
      if (path === target) {
        observed = info.isFile;
        Deno.removeSync(target);
      }
      return info;
    };
    try {
      assertEquals(
        readRegularStateText(
          target,
          100,
          () => new Error("invalid control file"),
          () => new Error("oversize control file"),
        ),
        null,
      );
      assertEquals(observed, true);
    } finally {
      Deno.lstatSync = lstat;
    }
  }));

Deno.test("adoption confirmations expire without extending their lifetime on reuse", () =>
  identityFixture(async (root, scope) => {
    let now = 0;
    const f = await prepareCreation(root, scope, { now: () => now });
    const input = create("workshop");
    Deno.mkdirSync(`${root}/workshop`);
    const first = await (await f.post(input)).json();
    now = 10 * 60 * 1000 - 1;
    assertEquals(await (await f.post(input)).json(), first);
    now++;
    const expired = await assertRejects(
      () =>
        f.post({ ...input, action: "adopt", confirmation: first.confirmation }),
      HttpError,
    );
    assertEquals(expired.status, 409);
    assertEquals(f.registry.snapshot().vaults, []);
    const renewed = await (await f.post(input)).json();
    assertNotEquals(renewed.confirmation, first.confirmation);
    const accepted = await f.post({
      ...input,
      action: "adopt",
      confirmation: renewed.confirmation,
    });
    assertEquals((await accepted.json()).status, "available");
  }));

Deno.test("adoption rejects a confirmation that expires during inspection", () =>
  identityFixture(async (root, scope) => {
    let now = 0;
    const f = await prepareCreation(root, scope, { now: () => now });
    const input = create("workshop");
    const notes = `${root}/workshop`;
    const policy = `${notes}/.globnotes/plugins.json`;
    Deno.mkdirSync(notes);
    const first = await (await f.post(input)).json();
    const expiry = 10 * 60 * 1000;
    now = expiry - 1;
    const lstat = Deno.lstatSync;
    Deno.lstatSync = (path) => {
      // The policy read starts inside inspection, after the first clock sample.
      if (path === policy) now = expiry;
      return lstat(path);
    };
    try {
      const expired = await assertRejects(
        () =>
          f.post({
            ...input,
            action: "adopt",
            confirmation: first.confirmation,
          }),
        HttpError,
      );
      assertEquals([expired.status, expired.detail, now], [
        409,
        "Vault creation conflicts with the current operation or folder.",
        expiry,
      ]);
    } finally {
      Deno.lstatSync = lstat;
    }
    assertEquals(f.registry.snapshot().vaults, []);
    assertEquals(directoryNames(notes), []);
    assertThrows(
      () => Deno.statSync(`${f.instancePath}/vault-creation.json`),
      Deno.errors.NotFound,
    );
    const renewed = await (await f.post(input)).json();
    assertNotEquals(renewed.confirmation, first.confirmation);
    const adopted = await f.post({
      ...input,
      action: "adopt",
      confirmation: renewed.confirmation,
    });
    assertEquals((await adopted.json()).status, "available");
  }));

Deno.test("adoption confirmation capacity evicts the oldest unused token", () =>
  identityFixture(async (root, scope) => {
    const f = await prepareCreation(root, scope, { now: () => 0 });
    const oldest = create("workshop"), next = create("workshop");
    Deno.mkdirSync(`${root}/workshop`);
    const first = await (await f.post(oldest)).json();
    const second = await (await f.post(next)).json();
    for (let count = 2; count < 64; count++) {
      const probe = await f.post(create("workshop"));
      assertEquals((await probe.json()).status, "adoption_required");
    }
    assertEquals(await (await f.post(oldest)).json(), first);
    const overflow = await f.post(create("workshop"));
    assertEquals((await overflow.json()).status, "adoption_required");
    const evicted = await assertRejects(
      () =>
        f.post({
          ...oldest,
          action: "adopt",
          confirmation: first.confirmation,
        }),
      HttpError,
    );
    assertEquals(evicted.status, 409);
    assertEquals(f.registry.snapshot().vaults, []);
    const accepted = await f.post({
      ...next,
      action: "adopt",
      confirmation: second.confirmation,
    });
    assertEquals((await accepted.json()).status, "available");
  }));

Deno.test("prepared POST distinguishes malformed JSON from schema refusal without reserving anything", () =>
  identityFixture(async (root, scope) => {
    const f = await prepareCreation(root, scope);
    const malformed = await assertRejects(
      () =>
        f.routes.create(f.request("/_/api/vaults", {
          method: "POST",
          headers: f.headers,
          body: "{",
        })),
      HttpError,
    );
    const invalid = await assertRejects(
      () => f.post({ action: "status", operationId: 42 }),
      HttpError,
    );
    assertEquals([malformed.status, invalid.status], [400, 422]);
    assert(!directoryNames(f.instancePath).includes("vault-creation.json"));
  }));

Deno.test("vault creation: directory appearing after reservation still requires explicit adoption", () =>
  identityFixture(async (root, scope) => {
    const input = create("side_room");
    let intervened = false;
    const f = await prepareCreation(root, scope, {
      checkpoint(phase) {
        if (phase !== "reserved" || intervened) return;
        intervened = true;
        Deno.mkdirSync(`${root}/side_room`);
        Deno.writeTextFileSync(
          `${root}/side_room/kept.md`,
          "independent writer",
        );
      },
    });
    const prompt = await f.post(input);
    assertEquals(prompt.status, 409);
    const { status, confirmation } = await prompt.json();
    assertEquals(status, "adoption_required");
    assertEquals(f.registry.snapshot().active.length, 0);
    assertEquals(directoryNames(`${root}/side_room`), ["kept.md"]);
    const accepted =
      await (await f.post({ ...input, action: "adopt", confirmation })).json();
    assertEquals(accepted.status, "available");
    assertEquals(
      f.services.activeBundle(accepted.vaultId)?.notes.get("kept").content,
      "independent writer",
    );
  }));

Deno.test("vault creation: a nonmember may create; the actor owns the durable receipt and not a second grant", () =>
  identityFixture(async (root, scope) => {
    const f = await prepareCreation(root, scope);
    const bob = await f.credentials("bob", "other-password");
    const temporary = await f.credentials("recipient", "temporary-password");
    const input = create("globnotes");
    await assertRejects(() => f.post(input, null), HttpError);
    await assertRejects(() => f.post(input, temporary), HttpError);
    assertEquals(f.registry.snapshot().active.length, 0);
    const [first, retry] = await Promise.all([
      f.post(input, bob),
      f.post(input, bob),
    ]);
    const result = await first.json();
    assertEquals(await retry.json(), result);
    assertEquals([
      result.operationId,
      result.status,
      result.canonicalUrl,
      result.effects,
    ], [
      input.operationId,
      "available",
      "/house/",
      { directory: true, acl: true, registered: true, available: true },
    ]);
    const status = { action: "status", operationId: input.operationId };
    const acl = `${root}/globnotes/.globnotes/access.json`;
    const bytes = Deno.readTextFileSync(acl);
    assertEquals(JSON.parse(bytes).grants, {
      [f.sessions.accounts.byLogin("bob")!.id]: "admin",
    });
    assertEquals(JSON.parse(bytes).revision, 1);
    assertEquals(
      (await assertRejects(() => f.post(status), HttpError)).status,
      404,
    );
    assertEquals(
      (await assertRejects(
        () => f.post({ ...input, name: "elsewhere" }, bob),
        HttpError,
      )).status,
      409,
    );
    await assertRejects(() => f.post(create("globnotes")), HttpError);
    const second = await (await f.post(create("workbench"))).json();
    assertEquals(second.canonicalUrl, "/house/workbench/");
    assertEquals(
      (await (await f.post(status, bob)).json()).canonicalUrl,
      "/house/globnotes/",
    );
    assertEquals(Deno.readTextFileSync(acl), bytes);
  }));

Deno.test("vault adoption: zero-write prompt, exact consent and retained v3 state in relocated layout", () =>
  identityFixture(async (root, scope) => {
    const f = await prepareCreation(root, scope, { relocated: true });
    const notes = `${root}/workshop`;
    const meta = `${root}/state/workshop`;
    const access = `${meta}/access.json`;
    const bob = f.sessions.accounts.byLogin("bob")!.id;
    Deno.mkdirSync(notes);
    Deno.mkdirSync(`${meta}/plugin-data/sample`, { recursive: true });
    Deno.writeTextFileSync(`${notes}/kept.md`, "# Note to keep\n");
    Deno.writeTextFileSync(
      `${meta}/plugin-data/sample/data.json`,
      '{"schemaVersion":1,"revision":4,"values":{"a":"kept"}}',
    );
    Deno.writeTextFileSync(
      access,
      JSON.stringify({
        version: 1,
        vaultId: VAULT_A,
        revision: 3,
        updateId: null,
        updateActorId: null,
        everybody: "view",
        grants: { [bob]: "edit" },
      }),
    );
    const paths = [notes, meta, f.instancePath];
    const listed = paths.map(directoryNames);
    const read = () =>
      [
        `${notes}/kept.md`,
        `${meta}/plugin-data/sample/data.json`,
        `${f.instancePath}/accounts.json`,
      ].map((p) => Deno.readTextFileSync(p));
    const before = read();
    function readAcl() {
      const { dev, ino, mtime } = Deno.statSync(access);
      return {
        dev,
        ino,
        mtimeMs: mtime?.getTime(),
        bytes: Deno.readFileSync(access),
      };
    }
    const beforeAcl = readAcl();
    const input = create("workshop"), competing = create("workshop");
    const receipt = await f.post(input);
    assertEquals(receipt.status, 409);
    const { confirmation } = await receipt.json();
    assertEquals(readAcl(), beforeAcl);
    const rival = await (await f.post(competing)).json();
    assertEquals(readAcl(), beforeAcl);
    assertEquals(paths.map(directoryNames), listed);
    const ask = { ...input, action: "adopt", confirmation };
    await assertRejects(
      () => f.post({ ...ask, everybodyElse: "view" }),
      HttpError,
    );
    const other = await f.credentials("bob", "other-password");
    await assertRejects(() => f.post(ask, other), HttpError);
    const adopted = await (await f.post(ask)).json();
    assertEquals([adopted.vaultId, adopted.status], [VAULT_A, "available"]);
    await assertRejects(
      () =>
        f.post({
          ...competing,
          action: "adopt",
          confirmation: rival.confirmation,
        }),
      HttpError,
    );
    assertEquals(read(), before);
    const acl = JSON.parse(Deno.readTextFileSync(access));
    assertEquals([acl.everybody, acl.revision, acl.grants], ["view", 4, {
      [bob]: "edit",
      [ACCOUNT_A]: "admin",
    }]);
    assert(f.services.activeBundle(VAULT_A));
  }));

Deno.test("identical adoption probes retain the confirmation already issued to the actor", () =>
  identityFixture(async (root, scope) => {
    const f = await prepareCreation(root, scope);
    const input = create("workshop");
    Deno.mkdirSync(`${root}/workshop`);
    const first = await f.post(input);
    const repeated = await f.post(input);
    assertEquals([first.status, repeated.status], [409, 409]);
    const prompt = await first.json();
    assertEquals(await repeated.json(), prompt);
    const accepted = await f.post({
      ...input,
      action: "adopt",
      confirmation: prompt.confirmation,
    });
    assertEquals((await accepted.json()).status, "available");
  }));

for (
  const leaf of [
    "plugins.json",
    "plugin-data/sample/settings.json",
    "plugin-data/sample/data.json",
    "plugin-network/sample.json",
  ]
) {
  Deno.test(`adoption rejects a non-regular ${leaf} before reading JSON`, () =>
    identityFixture(async (root, scope) => {
      const f = await prepareCreation(root, scope);
      const target = `${root}/workshop/.globnotes/${leaf}`;
      Deno.mkdirSync(target, { recursive: true });
      const read = Deno.readTextFileSync;
      Deno.readTextFileSync = (path) => {
        if (path === target) throw new Error("non-regular file read attempted");
        return read(path);
      };
      try {
        const error = await assertRejects(
          () => f.post(create("workshop")),
          HttpError,
        );
        assertEquals([error.status, error.detail], [
          409,
          "Vault state requires reconciliation before adoption.",
        ]);
        assertEquals(Deno.lstatSync(target).isDirectory, true);
        assertEquals(f.registry.snapshot().vaults, []);
      } finally {
        Deno.readTextFileSync = read;
      }
    }));
}

Deno.test("adoption verifies the opened control file when the path observation is stale", () =>
  identityFixture(async (root, scope) => {
    const f = await prepareCreation(root, scope);
    const target = `${root}/workshop/.globnotes/plugins.json`;
    Deno.mkdirSync(target, { recursive: true });
    const sample = `${root}/regular.json`;
    Deno.writeTextFileSync(sample, "{}");
    const lstat = Deno.lstatSync;
    const observed = lstat(sample);
    Deno.lstatSync = (path) => path === target ? observed : lstat(path);
    try {
      const error = await assertRejects(
        () => f.post(create("workshop")),
        HttpError,
      );
      assertEquals([error.status, error.detail], [
        409,
        "Vault state requires reconciliation before adoption.",
      ]);
      assertEquals(f.registry.snapshot().vaults, []);
    } finally {
      Deno.lstatSync = lstat;
    }
  }));

Deno.test("vault adoption: replaced path, non-directory and recognized legacy state never get a grant", () =>
  identityFixture(async (root, scope) => {
    const f = await prepareCreation(root, scope);
    const input = create("folder");
    Deno.mkdirSync(`${root}/folder`);
    const { confirmation } = await (await f.post(input)).json();
    Deno.renameSync(`${root}/folder`, `${root}/original`);
    Deno.mkdirSync(`${root}/folder`);
    await assertRejects(
      () => f.post({ ...input, action: "adopt", confirmation }),
      HttpError,
    );
    assertEquals(directoryNames(`${root}/folder`), []);
    Deno.writeTextFileSync(`${root}/file`, "untouched");
    assertEquals(
      (await assertRejects(
        () => f.post(create("file")),
        HttpError,
      )).detail,
      "Vault destination is not an ordinary directory.",
    );
    const legacy = `${root}/older/.globnotes`;
    Deno.mkdirSync(legacy, { recursive: true });
    const bytes = '{"auth_type":"password","password_hash":"keep"}';
    Deno.writeTextFileSync(`${legacy}/config.json`, bytes);
    assertEquals(
      (await assertRejects(
        () => f.post(create("older")),
        HttpError,
      )).detail,
      "Vault requires explicit v2 import.",
    );
    assertEquals(directoryNames(legacy), ["config.json"]);
    assertEquals(Deno.readTextFileSync(`${legacy}/config.json`), bytes);

    const policy = `${root}/bad_policy/.globnotes/plugin-network`;
    Deno.mkdirSync(policy, { recursive: true });
    Deno.writeTextFileSync(`${policy}/sample.json`, "{");
    assertEquals(
      (await assertRejects(() => f.post(create("bad_policy")), HttpError))
        .detail,
      "Vault state requires reconciliation before adoption.",
    );
    assertEquals(directoryNames(`${root}/bad_policy/.globnotes`), [
      "plugin-network",
    ]);
    assertEquals(Deno.readTextFileSync(`${policy}/sample.json`), "{");
  }));

Deno.test("prepared offline grant-admin resolves declarations and never creates an unknown target", () =>
  identityFixture(async (root) => {
    const env = {
      GLOBNOTES__VAULTS_BASEPATH: root,
      GLOBNOTES_DECLARED_PATH: `${root}/declared`,
    };
    const run = (name: string) =>
      runIdentityCli(
        ["vault", "grant-admin", "--vault", name, "--login", "bob"],
        env,
        () => Promise.reject(new Error("unexpected password prompt")),
        undefined,
        "registry",
      );
    Deno.mkdirSync(`${root}/declared`);
    const instance = `${root}/.globnotes`;
    await fixtureScope(async (scope) => {
      const f = await prepareCreation(root, scope, { env });
      await (await f.post(create("recorded"))).json();
      await assertRejects(() => run("recorded"));
    });
    const original = Deno.readTextFileSync(
      `${root}/recorded/.globnotes/access.json`,
    );
    const readVaults = () => Deno.readTextFileSync(`${instance}/vaults.json`);
    const vaults = readVaults();
    await assertRejects(() => run("unknown"), Error, "Unknown or unavailable");
    assertEquals(readVaults(), vaults);
    assert(!directoryNames(root).includes("unknown"));
    const grant = await run("declared");
    assertEquals(
      JSON.parse(
        Deno.readTextFileSync(`${root}/declared/.globnotes/access.json`),
      ).grants,
      { [grant.accountId]: "admin" },
    );
    assertEquals(
      Deno.readTextFileSync(`${root}/recorded/.globnotes/access.json`),
      original,
    );
    const observed = readVaults();
    const before = JSON.parse(vaults);
    const after = JSON.parse(observed);
    const [declared, recorded] = before.vaults;
    assertEquals([declared.name, declared.metadataObserved], [
      "declared",
      false,
    ]);
    assert(after.updateId !== before.updateId);
    assertEquals(after, {
      ...before,
      revision: before.revision + 1,
      updateId: after.updateId,
      vaults: [{ ...declared, metadataObserved: true }, recorded],
    });
    await run("declared");
    assertEquals(readVaults(), observed);
  }));
