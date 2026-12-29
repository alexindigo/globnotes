// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { basename, dirname } from "@std/path";
import { AdmissionRefusal } from "../server/auth/admission_refusal.ts";
import { AclRepository } from "../server/auth/acl.ts";
import {
  InstanceAuthority,
  type VaultAuthorityLease,
} from "../server/auth/authority.ts";
import {
  type AccountPrincipal,
  GUEST,
  InstanceSessions,
} from "../server/auth/sessions.ts";
import {
  StoredConfigConflict,
  StoredConfigDurabilityError,
} from "../server/config/file_store.ts";
import { allowedSourcesWithoutAddress } from "../server/config/consumers.ts";
import { loadInstanceConfig } from "../server/config/loader.ts";
import { createOperationLease } from "../server/operation_lease.ts";
import {
  openPluginCatalog,
  type PluginSourceProducer,
} from "../server/plugins/catalog.ts";
import { OperationError } from "../server/plugins/errors.ts";
import { installedSource } from "../server/plugins/installed_source.ts";
import { createUuid } from "../shared/uuid.ts";
import {
  importFixtureAccount,
  preparationContext,
} from "./helpers/account_preparation.ts";
import { bootServer } from "./helpers/boot.ts";
import {
  directoryNames,
  directoryTreeFiles,
} from "./helpers/directory_names.ts";
import { observeDurability } from "./helpers/durability.ts";
import {
  fixtureGate,
  waitForCancellation,
} from "./helpers/fixture_coordination.ts";
import type { FixtureScope } from "./helpers/fixture_scope.ts";
import {
  ACCOUNT_B,
  identityAccount,
  identityFixture,
  VAULT_A,
} from "./helpers/identity.ts";
import { bounded } from "./helpers/worker_liveness.ts";

async function publicationFixture(
  root: string,
  scope: FixtureScope,
  id: string,
  now?: () => number,
) {
  Deno.mkdirSync(`${root}/instance`);
  const context = preparationContext(`${root}/instance`, {});
  scope.defer(context.retire);
  scope.defer(() => context.accounts.retireCredentials());
  await context.createInitial();
  context.signing.initialize();
  const account = context.accounts.byLogin("alice")!;
  const sessions = new InstanceSessions(context.accounts, context.signing, {
    expirySeconds: 1000,
  }, { now });
  const acl = new AclRepository(`${root}/vault-meta`, VAULT_A, {
    accounts: context.accounts,
  });
  acl.save(
    { everybody: "none", grants: { [account.id]: "admin" } },
    acl.capture(),
    {
      updateId: createUuid(),
      actorId: account.id,
    },
  );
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
  const instancePath = Deno.realPathSync(context.accounts.root);
  const dir = `${root}/stage`;
  Deno.mkdirSync(dir);
  Deno.writeTextFileSync(`${dir}/manifest.json`, JSON.stringify({ id }));
  Deno.writeTextFileSync(
    `${dir}/main.js`,
    "export const getSelectors = () => [];",
  );
  const stage = { dir, fingerprint: installedSource(dir).fingerprint };
  return {
    instancePath,
    stage,
    admin(expiresAt = Number.MAX_SAFE_INTEGER) {
      return authority.lease({
        kind: "account",
        accountId: account.id,
        credentialRevision: account.credentialRevision,
        signingRevision: context.signing.capture().value.signingRevision,
        expiresAt,
        passwordChangeRequired: false,
      }, "manageVault");
    },
    open(prepare: PluginSourceProducer = () => Promise.resolve(stage)) {
      const catalog = openPluginCatalog({
        instancePath: context.accounts.root,
        sessions,
        lifetime: lifetime.lease,
        allowedSources: () => ["official"],
        producers: new Map([["official", prepare]]),
      });
      scope.defer(catalog.close);
      return catalog;
    },
  };
}

Deno.test("catalog reopen confirms durability even with only the selected generation", () =>
  identityFixture(async (root, scope) => {
    const id = "globnotes-mark";
    const fixture = await publicationFixture(root, scope, id);
    const catalog = fixture.open();
    await catalog.installOrUpdate(fixture.admin(), id, "official");
    const selected = catalog.reader.installed.current(id);
    assert(selected?.manifest);
    const instance = fixture.instancePath;
    const depot = `${instance}/.catalog-generations`;
    const record = `${instance}/plugin-catalog.json`;
    assertEquals(directoryNames(depot), [basename(dirname(selected.dir))]);
    await catalog.close();

    observeDurability((events, failSync) => {
      failSync(record, "file");
      assertThrows(
        fixture.open,
        StoredConfigDurabilityError,
        "Stored configuration directory durability could not be confirmed.",
      );
      assertEquals(events, [{ kind: "file", file: record }]);
    });
    const reopened = fixture.open();
    assertEquals(reopened.snapshot().revision, 1);
    assertEquals(
      reopened.reader.installed.current(id)?.fingerprint,
      fixture.stage.fingerprint,
    );
  }));

Deno.test("catalog reopen keeps selected code when the reclamation depot sync fails", () =>
  identityFixture(async (root, scope) => {
    const id = "globnotes-mark";
    const fixture = await publicationFixture(root, scope, id);
    const catalog = fixture.open();
    await catalog.installOrUpdate(fixture.admin(), id, "official");
    const first = catalog.reader.installed.current(id);
    assert(first?.manifest);
    await catalog.installOrUpdate(fixture.admin(), id, "official");
    const selected = catalog.reader.installed.current(id);
    assert(selected?.manifest);
    const obsolete = dirname(first.dir), retained = dirname(selected.dir);
    const instance = fixture.instancePath;
    const depot = `${instance}/.catalog-generations`;
    assertEquals(
      directoryNames(depot),
      [basename(obsolete), basename(retained)].sort(),
    );
    await catalog.close();

    const reopened = observeDurability((events, failSync) => {
      failSync(depot);
      const opened = fixture.open();
      assertEquals(events, [
        { kind: "file", file: `${instance}/plugin-catalog.json` },
        { kind: "directory", file: instance },
        { kind: "unlink", file: obsolete },
        { kind: "directory", file: depot },
      ]);
      return opened;
    }, obsolete);
    assertEquals(directoryNames(depot), [basename(retained)]);
    assertEquals(reopened.snapshot().revision, 2);
    const active = reopened.reader.installed.current(id);
    assert(active?.manifest);
    assertEquals(active.dir, selected.dir);
  }));

Deno.test("catalog close cancels pending source preparation and releases the instance", () =>
  identityFixture(async (root, scope) => {
    const id = "globnotes-mark";
    const fixture = await publicationFixture(root, scope, id);
    const entered = fixtureGate(scope), fallback = new AbortController();
    let signal: AbortSignal | undefined;
    const prepare = (requested: string, stop?: AbortSignal) => {
      assertEquals(requested, id);
      signal = stop;
      entered.resolve();
      return waitForCancellation(
        stop ? AbortSignal.any([stop, fallback.signal]) : fallback.signal,
      );
    };
    const catalog = fixture.open(prepare);
    const installing = catalog.installOrUpdate(fixture.admin(), id, "official");
    try {
      await bounded(entered.promise, "source preparation entered");
      const closing = catalog.close();
      assertEquals(signal?.aborted, true);
      await bounded(closing, "catalog closed after aborting preparation");
      const error = await assertRejects(() => installing, DOMException);
      assertEquals(error.name, "AbortError");
      assertStrictEquals(error, signal?.reason);
      const reopened = fixture.open();
      assertEquals(reopened.snapshot().revision, 0);
    } finally {
      fallback.abort();
    }
  }));

Deno.test("an interrupted catalog depot preparation does not hide bundled code after reopening", () =>
  identityFixture(async (root, scope) => {
    const id = "globnotes-mark";
    const fixture = await publicationFixture(root, scope, id);
    const catalog = fixture.open();
    const bundled = catalog.reader.installed.current(id);
    assert(bundled?.manifest);
    const mkdir = Deno.mkdirSync;
    try {
      Deno.mkdirSync = (file, options) => {
        if (String(file).endsWith("/.catalog-generations")) {
          throw new Deno.errors.PermissionDenied(
            "interrupted depot preparation",
          );
        }
        mkdir(file, options);
      };
      await assertRejects(
        () => catalog.installOrUpdate(fixture.admin(), id, "official"),
        Deno.errors.PermissionDenied,
        "interrupted depot preparation",
      );
    } finally {
      Deno.mkdirSync = mkdir;
    }
    await catalog.close();
    const reopened = fixture.open();
    assertEquals(reopened.snapshot().revision, 0);
    assertEquals(
      reopened.reader.installed.refresh().find((plugin) => plugin.id === id)
        ?.dir,
      bundled.dir,
    );
    assertEquals(
      reopened.reader.installed.current(id)?.fingerprint,
      bundled.fingerprint,
    );

    // Interrupt publication after the generation has been written, leaving
    // the private generation behind as a process crash could.
    const depot = `${fixture.instancePath}/.catalog-generations`;
    const open = Deno.openSync, remove = Deno.removeSync;
    try {
      Deno.openSync = (file, options) => {
        if (String(file).startsWith(`${fixture.instancePath}/.config-`)) {
          throw new Deno.errors.PermissionDenied(
            "interrupted catalog publication",
          );
        }
        return open(file, options);
      };
      Deno.removeSync = (file, options) => {
        if (String(file).startsWith(`${depot}/`)) {
          throw new Deno.errors.PermissionDenied(
            "interrupted generation cleanup",
          );
        }
        remove(file, options);
      };
      const error = await assertRejects(
        () => reopened.installOrUpdate(fixture.admin(), id, "official"),
        AggregateError,
        "Catalog publication failed and staging cleanup was incomplete",
      );
      assertEquals(error.errors.map(({ message }) => message), [
        "interrupted catalog publication",
        "interrupted generation cleanup",
      ]);
    } finally {
      Deno.openSync = open;
      Deno.removeSync = remove;
    }
    assertEquals(
      directoryTreeFiles(depot).map(({ path }) =>
        path.split("/").slice(-2).join("/")
      ),
      [`${id}/main.js`, `${id}/manifest.json`],
    );
    await reopened.close();
    const afterCrash = fixture.open();
    assertEquals(afterCrash.snapshot().revision, 0);
    assertEquals(afterCrash.reader.installed.current(id)?.dir, bundled.dir);
    const outcome = await afterCrash.installOrUpdate(
      fixture.admin(),
      id,
      "official",
    );
    assertEquals([outcome.state, outcome.committed], ["committed", true]);
    await afterCrash.close();
    const installed = fixture.open();
    assertEquals(installed.snapshot().revision, 1);
    assertEquals(
      installed.reader.installed.current(id)?.fingerprint,
      fixture.stage.fingerprint,
    );

    // A version-1 record issued before the depot moved retains its exact path.
    const [record] = installed.snapshot().installed;
    await installed.close();
    const legacyDepot =
      `${fixture.instancePath}/plugins/${id}/.catalog-generations`;
    Deno.mkdirSync(legacyDepot, { recursive: true });
    Deno.renameSync(
      `${depot}/${record.generation}`,
      `${legacyDepot}/${record.generation}`,
    );
    Deno.writeTextFileSync(
      `${fixture.instancePath}/plugin-catalog.json`,
      JSON.stringify({
        version: 1,
        revision: 1,
        installed: [{
          id: record.id,
          sourceId: record.sourceId,
          fingerprint: record.fingerprint,
          generation: record.generation,
        }],
      }),
    );
    const legacy = fixture.open().reader.installed.current(id);
    assertEquals(legacy?.dir, `${legacyDepot}/${record.generation}/${id}`);
    assertEquals(legacy?.fingerprint, fixture.stage.fingerprint);
  }));

Deno.test("Admin session expiry during the final generation scan refuses catalog publication", () =>
  identityFixture(async (root, scope) => {
    let now = 1;
    const expiresAt = 2;
    const id = "globnotes-mark";
    const fixture = await publicationFixture(root, scope, id, () => now);
    const catalog = fixture.open();
    const bundled = catalog.reader.installed.current(id);
    const catalogFile = `${fixture.instancePath}/plugin-catalog.json`;
    const read = Deno.readFileSync;
    const admin = fixture.admin(expiresAt);
    await observeDurability(async (events) => {
      try {
        Deno.readFileSync = (file) => {
          const bytes = read(file);
          const name = String(file);
          // Earlier scans run before fsync of the catalog record candidate.
          if (
            name.startsWith(`${fixture.instancePath}/`) &&
            name.endsWith(`/${id}/main.js`) &&
            name.includes("/.catalog-generations/") &&
            events.some(({ kind, file }) =>
              kind === "file" &&
              file.startsWith(`${fixture.instancePath}/.config-`)
            )
          ) now = expiresAt;
          return bytes;
        };
        const error = await assertRejects(
          () => catalog.installOrUpdate(admin, id, "official"),
          AdmissionRefusal,
          "HTTP 401",
        );
        assertEquals(error.code, "credentials_refused");
      } finally {
        Deno.readFileSync = read;
      }
      assertEquals(now, expiresAt);
      assertEquals(events.filter(({ file }) => file === catalogFile), []);
    });
    assertEquals(catalog.snapshot().revision, 0);
    assertEquals(
      catalog.reader.installed.current(id)?.fingerprint,
      bundled?.fingerprint,
    );
    assertThrows(() => Deno.lstatSync(catalogFile), Deno.errors.NotFound);
  }));

Deno.test("source allowlist uses strict instance layers and preserves explicit empty values", () => {
  const base = loadInstanceConfig({ env: {}, overlayPath: null });
  assertEquals(base.config.plugins.allowedsources, ["official"]);
  assertEquals(base.provenance["plugins.allowedsources"].layer, "defaults");
  const env = "GLOBNOTES__PLUGINS_ALLOWEDSOURCES";
  const pinned = loadInstanceConfig({
    env: { [env]: "lab, official" },
    overlayPath: null,
  });
  assertEquals(pinned.config.plugins.allowedsources, ["lab", "official"]);
  assertEquals(pinned.provenance["plugins.allowedsources"], {
    layer: "env",
    source: env,
    pinned: true,
  });
  const empty = loadInstanceConfig({ env: { [env]: "" }, overlayPath: null });
  assertEquals(empty.config.plugins.allowedsources, []);
  for (
    const invalid of [
      "official,official",
      "https://invalid.test/sources",
      "official,,lab",
    ]
  ) {
    assertThrows(
      () => loadInstanceConfig({ env: { [env]: invalid }, overlayPath: null }),
      Error,
      "plugins.allowedsources",
    );
  }
});

Deno.test("startup report names each allowed source without an address, except official", () => {
  const lab = { url: "http://git.home/plugins" };
  for (
    const [allowedsources, sources, expected] of [
      [["official"], {}, []],
      [[], {}, []],
      [["official", "lab"], { lab }, []],
      [["constructor", "official", "lab", "home-lab"], { lab }, [
        "constructor",
        "home-lab",
      ]],
      // An address does not allow a source, so it is not reported either.
      [["official"], { lab }, []],
    ] as [string[], Record<string, { url: string }>, string[]][]
  ) {
    assertEquals(
      allowedSourcesWithoutAddress({ allowedsources, sources }),
      expected,
    );
  }
});

Deno.test("server startup reports an allowed source without an address once and keeps running", async () => {
  const server = await bootServer({
    GLOBNOTES__PLUGINS_ALLOWEDSOURCES: "official,lab,my_lab",
    GLOBNOTES__PLUGINS_SOURCES_LAB_URL: "http://git.home/plugins",
  });
  let output = "";
  try {
    const response = await fetch(`${server.baseUrl}/_/api/health`);
    await response.body?.cancel();
    assertEquals(response.status, 200);
  } finally {
    await server.close();
    const { stdout, stderr } = server.logs();
    output = stdout + stderr;
  }
  assertEquals(
    output.split("\n").filter((line) => line.includes("has no address"))
      .map((line) => line.replace(/^.*?\[/, "[")),
    [
      "[WARNING]: Plugin source 'my_lab' is allowed but has no address. Set plugins.sources.my_lab.url.",
    ],
  );
});

Deno.test("install admits only this instance's live Admin and rechecks policy and ACL after preparation", () =>
  identityFixture(async (root, scope) => {
    Deno.mkdirSync(`${root}/instance`);
    const identity = preparationContext(`${root}/instance`, {});
    scope.defer(identity.retire);
    scope.defer(() => identity.accounts.retireCredentials());
    await identity.createInitial();
    identity.signing.initialize();
    const alice = identity.accounts.byLogin("alice")!;
    importFixtureAccount(
      identity.accounts,
      identityAccount({
        id: ACCOUNT_B,
        login: "recipient",
        passwordChangeRequired: true,
      }),
    );
    const principal = (
      accountId: string,
      passwordChangeRequired = false,
    ): AccountPrincipal => ({
      kind: "account",
      accountId,
      credentialRevision: 0,
      signingRevision: identity.signing.capture().value.signingRevision,
      expiresAt: Number.MAX_SAFE_INTEGER,
      passwordChangeRequired,
    });
    const adminPrincipal = principal(alice.id);
    const acl = new AclRepository(`${root}/vault-meta`, VAULT_A, {
      accounts: identity.accounts,
    });
    function level(value: "admin" | "edit") {
      acl.save(
        {
          everybody: "edit",
          grants: { [alice.id]: value, [ACCOUNT_B]: "admin" },
        },
        acl.capture(),
        {
          updateId: createUuid(),
          actorId: alice.id,
        },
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
      identity.sessions,
      () => target,
      lifetime.lease,
    );
    const instancePath = identity.accounts.root;
    let allowed = ["official", "not-registered"];
    let preparations = 0;
    let gate: {
      entered: ReturnType<typeof fixtureGate>;
      resume: ReturnType<typeof fixtureGate>;
    } | undefined;
    const dir = `${root}/stage`;
    Deno.mkdirSync(dir);
    Deno.writeTextFileSync(
      `${dir}/manifest.json`,
      JSON.stringify({ id: "probe" }),
    );
    Deno.writeTextFileSync(
      `${dir}/main.js`,
      "export const getSelectors = () => [];",
    );
    const stage = { dir, fingerprint: installedSource(dir).fingerprint };
    const catalog = openPluginCatalog({
      instancePath,
      sessions: identity.sessions,
      lifetime: lifetime.lease,
      allowedSources: () => allowed,
      producers: new Map([
        ["official", async () => {
          preparations++;
          const held = gate;
          if (held) {
            held.entered.resolve();
            await held.resume.promise;
          }
          return stage;
        }],
        ["disallowed", () => Promise.resolve(stage)],
      ]),
    });
    scope.defer(catalog.close);
    assertEquals(catalog.snapshot().revision, 0);
    assertEquals(catalog.reader.installed.refresh().length, 10);
    function admin() {
      return authority.lease(adminPrincipal, "manageVault");
    }
    for (
      const source of ["disallowed", "not-registered", "https://invalid.test"]
    ) {
      assertThrows(
        () => catalog.installOrUpdate(admin(), "probe", source),
        AdmissionRefusal,
        "HTTP 403",
      );
    }
    assertThrows(
      () =>
        catalog.installOrUpdate(
          authority.lease(GUEST, "editNotes"),
          "probe",
          "official",
        ),
      AdmissionRefusal,
      "HTTP 403",
    );
    assertThrows(
      () =>
        catalog.installOrUpdate(
          authority.lease(adminPrincipal, "editNotes"),
          "probe",
          "official",
        ),
      AdmissionRefusal,
      "HTTP 403",
    );
    assertThrows(
      () =>
        catalog.installOrUpdate(
          authority.lease(principal(ACCOUNT_B, true), "manageVault"),
          "probe",
          "official",
        ),
      AdmissionRefusal,
      "HTTP 403",
    );
    const copied: VaultAuthorityLease = { ...admin() };
    assertThrows(
      () => catalog.installOrUpdate(copied, "probe", "official"),
      AdmissionRefusal,
      "HTTP 403",
    );
    assertEquals(preparations, 0);

    for (const reason of ["policy", "demotion"] as const) {
      const before = directoryTreeFiles(instancePath).map((
        { path },
      ) => [path, Deno.readTextFileSync(path)]);
      gate = { entered: fixtureGate(scope), resume: fixtureGate(scope) };
      const result = catalog.installOrUpdate(admin(), "probe", "official");
      await bounded(gate.entered.promise, "producer preparation entered");
      try {
        assertEquals(catalog.snapshot().revision, 0);
        assertEquals(catalog.reader.installed.current("probe"), undefined);
        if (reason === "policy") allowed = [];
        else level("edit");
      } finally {
        gate.resume.resolve();
      }
      if (reason === "policy") {
        await assertRejects(() => result, AdmissionRefusal, "HTTP 403");
      } else {
        await assertRejects(
          () => result,
          OperationError,
          "Access policy changed",
        );
      }
      assertEquals(
        directoryTreeFiles(instancePath).map((
          { path },
        ) => [path, Deno.readTextFileSync(path)]),
        before,
      );
      allowed = ["official"];
      level("admin");
    }
    gate = undefined;
    assertEquals(preparations, 2);
    const first = catalog.installOrUpdate(admin(), "probe", "official");
    const second = catalog.installOrUpdate(admin(), "probe", "official");
    const outcome = await first;
    assertEquals([outcome.state, outcome.committed], ["committed", true]);
    await assertRejects(() => second, StoredConfigConflict);
    assertEquals(catalog.snapshot().revision, 1);
    const published = catalog.reader.installed.current("probe");
    assert(published?.manifest);
    assertEquals(
      Deno.readTextFileSync(`${published.dir}/main.js`),
      Deno.readTextFileSync(`${dir}/main.js`),
    );
    const beforeReopen = catalog.snapshot();
    await catalog.close();
    const reopened = openPluginCatalog({
      instancePath,
      sessions: identity.sessions,
      lifetime: lifetime.lease,
      allowedSources: () => [],
    });
    scope.defer(reopened.close);
    assertEquals(reopened.snapshot(), beforeReopen);
    assertEquals(
      reopened.reader.installed.current("probe")?.fingerprint,
      stage.fingerprint,
    );
    Deno.writeTextFileSync(`${published.dir}/main.js`, "// unrecorded bytes");
    assertEquals(
      reopened.reader.installed.current("probe")?.diagnostic?.code,
      "plugin_manifest_invalid",
    );
  }));
