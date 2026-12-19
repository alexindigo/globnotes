// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { createUuid } from "../shared/uuid.ts";
import { GUEST } from "../server/auth/sessions.ts";
import { driverTarget } from "../server/hub/drivers/paths.ts";
import {
  ProtectedVaultRootError,
  type StorageEffect,
} from "../server/hub/effects.ts";
import { createMcpVault } from "../server/mcp/vault.ts";
import type { RpcAuthority } from "../server/plugins/host.ts";
import { readManifest } from "../server/plugins/manifest.ts";
import { servicePluginRpc } from "../server/plugins/rpc.ts";
import { VaultRootError } from "../server/vaults/layout.ts";
import {
  directoryNames,
  directoryTreeFiles,
} from "./helpers/directory_names.ts";
import { driverDeclaration, minimalDriver } from "./helpers/driver_fixture.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import { identityFixture, VAULT_A, VAULT_B } from "./helpers/identity.ts";
import { vaultServicesFixture } from "./helpers/vault_services.ts";
import { bounded } from "./helpers/worker_liveness.ts";

const a = { id: VAULT_A, name: "alpha", origin: "adopted" } as const;
const b = { id: VAULT_B, name: "beta", origin: "adopted" } as const;

function worktreeBytes(root: string) {
  return directoryTreeFiles(root).map((
    { path },
  ) => [path, Deno.readFileSync(path)]);
}

Deno.test("vault order: preflight checks only, publication precedes open, activation starts once", () =>
  identityFixture(async (root, scope) => {
    Deno.mkdirSync(`${root}/alpha`);
    Deno.writeTextFileSync(`${root}/alpha/kept.md`, "retained");
    const trace: string[] = [];
    const { registry, services, instancePath } = vaultServicesFixture(
      root,
      scope,
      {
        openDatabase(path) {
          assertEquals(
            JSON.parse(Deno.readTextFileSync(`${instancePath}/vaults.json`))
              .vaults[0].id,
            a.id,
          );
          trace.push("writable-open");
          return new DatabaseSync(path);
        },
      },
    );
    const before = worktreeBytes(root);
    services.preflight(a, 0);
    assertEquals(directoryNames(`${root}/alpha`), ["kept.md"]);
    assertEquals(worktreeBytes(root), before);
    assertEquals(services.status(a.id), null);
    assertThrows(() => services.open(a.id), Error, "Vault is not registered");
    trace.push("preflight");
    const registered = registry.register(a, createUuid(), 0);
    trace.push("published");
    assertEquals(registered.metadataObserved, false);
    assertEquals(services.status(a.id), { state: "registered" });
    assertEquals(directoryNames(`${root}/alpha`), ["kept.md"]);
    const opening = services.open(a.id);
    assertStrictEquals(services.open(a.id), opening);
    const bundle = await opening;
    assert(bundle);
    assertStrictEquals(bundle.notes.fs, bundle.hub.fs);
    assertStrictEquals(bundle.files.fs, bundle.hub.fs);
    const [observed] = registry.snapshot().active;
    assertEquals(observed.record.metadataObserved, true);
    assertStrictEquals(bundle.identity.vault.acl, observed.acl);
    const { dev, ino } = Deno.statSync(bundle.config.statePath);
    assertEquals(bundle.hub.reserved.matchesIdentity({ dev, ino }), true);
    assertEquals(services.status(a.id), { state: "open" });
    assertEquals(bundle.hub.sequence(), 0);
    assertEquals(bundle.drivers.revision(), 0);
    assertEquals(bundle.metadata.cursor, null);
    assertEquals(bundle.indexer.indexStatus, {
      syncing: false,
      initial: true,
      done: 0,
      total: 0,
      failed: 0,
    });
    assertEquals(bundle.lifecycle.operational(), false);
    assertEquals(await services.activate(a.id), bundle);
    trace.push("activated");
    assertEquals(await services.activate(a.id), bundle);
    await bundle.indexer.settle();
    assertEquals(bundle.drivers.revision(), 2); // start plus exactly one initial reconciliation
    assertEquals(bundle.hub.store.files().map((file) => file.diskPath), [
      "kept.md",
    ]);
    assertEquals(
      bundle.indexer.search("retained").map((record) => record.path),
      ["kept"],
    );
    assertEquals(bundle.plugins.hosts.size, 0);
    await services.closeVault(a.id);
    trace.push("retired");
    assertEquals(trace, [
      "preflight",
      "published",
      "writable-open",
      "activated",
      "retired",
    ]);
    assertEquals(services.status(a.id), { state: "registered" });
    assertEquals(bundle.lifecycle.operational(), false);
  }));

Deno.test("vault preflight checks the deepest existing metadata parent without creating it", () =>
  identityFixture((root, scope) => {
    const alpha = `${root}/alpha`;
    Deno.mkdirSync(alpha, { mode: 0o500 });
    scope.defer(() => Deno.chmodSync(alpha, 0o700));
    const { registry, services } = vaultServicesFixture(root, scope);
    const before = worktreeBytes(root);
    assertThrows(
      () => services.preflight(a, 0),
      Deno.errors.PermissionDenied,
      "Vault metadata is not writable",
    );
    assertEquals(services.status(a.id), null);
    assertEquals(registry.snapshot().revision, 0);
    assertEquals(directoryNames(alpha), []);
    assertEquals(worktreeBytes(root), before);
  }));

Deno.test("vault open failure retains registration, releases partial handles and can retry without stopping its sibling", () =>
  identityFixture(async (root, scope) => {
    for (const name of ["alpha", "beta"]) {
      Deno.mkdirSync(`${root}/${name}`);
      Deno.writeTextFileSync(`${root}/${name}/same.md`, name);
    }
    const handles: DatabaseSync[] = [];
    const { registry, services } = vaultServicesFixture(root, scope, {
      openDatabase(path) {
        const db = new DatabaseSync(path);
        handles.push(db);
        return db;
      },
    });
    registry.register(a, createUuid(), 0);
    const first = await services.open(a.id);
    assert(first);
    await services.activate(a.id);
    const fault = `${root}/beta/.globnotes/driver-secrets.sqlite`;
    Deno.mkdirSync(fault, { recursive: true });
    Deno.writeTextFileSync(`${fault}/keep`, "operator bytes");
    registry.register(b, createUuid(), registry.snapshot().revision);
    assertEquals(await services.open(b.id), null);
    assertEquals(services.status(b.id), {
      state: "unavailable",
      reason: "open_failed",
    });
    assertEquals(registry.snapshot().active.map(({ record }) => record.id), [
      a.id,
      b.id,
    ]);
    assertEquals(handles.map((db) => db.isOpen), [true, false]);
    assertEquals(first.notes.get("same").content, "alpha");
    assertEquals(Deno.readTextFileSync(`${fault}/keep`), "operator bytes");
    Deno.renameSync(fault, `${fault}.retained`);
    const recovered = await services.open(b.id);
    assert(recovered);
    assertEquals(recovered.notes.get("same").content, "beta");
    await services.activate(b.id);
    await services.closeVault(b.id);
    assertEquals(handles.map((db) => db.isOpen), [true, false, false]);
    assertEquals(first.notes.get("same").content, "alpha");
    assertEquals(
      Deno.readTextFileSync(`${fault}.retained/keep`),
      "operator bytes",
    );
  }));

Deno.test("closing a returned vault bundle releases it from the service registry", () =>
  identityFixture(async (root, scope) => {
    Deno.mkdirSync(`${root}/alpha`);
    const { registry, services } = vaultServicesFixture(root, scope);
    registry.register(a, createUuid(), 0);
    const bundle = await services.open(a.id);
    assert(bundle);
    assertEquals(services.status(a.id), { state: "open" });

    await bounded(bundle.close(), "returned bundle closed");
    assertEquals(services.status(a.id), { state: "registered" });
    const reopened = await services.open(a.id);
    assert(reopened);
    assert(reopened !== bundle);

    await bundle.close();
    assertStrictEquals(await services.open(a.id), reopened);
  }));

Deno.test("registry shutdown drains driver startup before retiring its installed sources", () =>
  identityFixture(async (root, scope) => {
    const { registry, services, instancePath } = vaultServicesFixture(
      root,
      scope,
    );
    Deno.mkdirSync(`${root}/alpha`);
    const plugin = "shutdown-driver";
    const dir = `${instancePath}/plugins/${plugin}`;
    Deno.mkdirSync(dir, { recursive: true });
    Deno.writeTextFileSync(
      `${dir}/manifest.json`,
      JSON.stringify({
        id: plugin,
        driver: { ...driverDeclaration, secrets: [] },
        capabilities: { network: false, imports: false },
      }),
    );
    Deno.writeTextFileSync(`${dir}/driver.js`, minimalDriver);
    registry.register(a, createUuid(), 0);
    const bundle = await services.open(a.id);
    assert(bundle);
    const peer = bundle.drivers.peers.create(plugin, "Shutdown fixture");
    bundle.drivers.peers.update(peer.id, peer.revision, {
      ...peer,
      enabled: true,
    });

    const entered = fixtureGate(scope),
      release = fixtureGate(scope),
      retired = fixtureGate(scope);
    const network = bundle.plugins.network;
    const policy = network.policy.bind(network);
    const trace: string[] = [];
    let initialPolicy = true;
    network.policy = async function holdDriverPolicy(id) {
      if (id !== plugin) return await policy(id);
      if (initialPolicy) {
        initialPolicy = false;
        // The first read records the permission source while admission is open.
        return await policy(id);
      }
      trace.push("starting");
      entered.resolve();
      await release.promise;
      const observed = await policy(id);
      trace.push("source read");
      return observed;
    };
    bundle.lifecycle.onPolicyChange(() => retired.resolve());
    try {
      await services.activate(a.id);
      await bounded(entered.promise, "driver startup reached its policy read");
      assertEquals(
        bundle.drivers.statusSnapshot().map((
          { peer, status },
        ) => [peer, status]),
        [[peer.id, "starting"]],
      );
      const closing = services.close();
      await bounded(retired.promise, "vault admission retired");
      assertStrictEquals(services.close(), closing);
      assertEquals(services.activeBundle(a.id), undefined);
      assertEquals(bundle.hub.store.db.isOpen, true);
      assertThrows(services.pluginCatalog.snapshot, Error, "Owner is retired");
      release.resolve();
      await bounded(
        closing,
        "registry joined driver startup and closed cleanly",
      );
      assertEquals(trace, ["starting", "source read"]);
      assertEquals(bundle.hub.store.db.isOpen, false);
      assertThrows(
        () => services.pluginCatalog.reader.installed.current(plugin),
        Error,
        "Owner is retired",
      );
    } finally {
      release.resolve();
      network.policy = policy;
    }
  }));

Deno.test("a close racing with open keeps a failed release in registry custody", async () => {
  const fault = new Error("fixture close failure");
  const shutdown = await assertRejects(
    () =>
      identityFixture(async (root, scope) => {
        Deno.mkdirSync(`${root}/alpha`);
        const { registry, services } = vaultServicesFixture(root, scope, {
          openDatabase(path) {
            const db = new DatabaseSync(path);
            const close = db.close.bind(db);
            db.close = () => {
              close();
              throw fault;
            };
            return db;
          },
        });
        registry.register(a, createUuid(), 0);
        const opening = services.open(a.id);
        const closing = services.closeVault(a.id);
        const [opened, closed] = await Promise.allSettled([opening, closing]);
        assert(opened.status === "rejected");
        assert(closed.status === "rejected");
        assertStrictEquals(opened.reason, closed.reason);
        assert(closed.reason instanceof AggregateError);
        assertEquals(closed.reason.errors, [fault]);
        assertThrows(
          () => services.open(a.id),
          Error,
          "Vault services are retiring",
        );
        assertEquals(services.status(a.id)?.state, "unavailable");
      }),
    AggregateError,
    "Registry service shutdown failed",
  );
  assertEquals(shutdown.errors[0].errors, [fault]);
});

Deno.test("a synchronous retirement listener cannot open a second vault bundle", () =>
  identityFixture(async (root, scope) => {
    Deno.mkdirSync(`${root}/alpha`);
    const handles: DatabaseSync[] = [];
    const { registry, services } = vaultServicesFixture(root, scope, {
      openDatabase(path) {
        const db = new DatabaseSync(path);
        handles.push(db);
        return db;
      },
    });
    registry.register(a, createUuid(), 0);
    const bundle = await services.open(a.id);
    assert(bundle);
    const attempts: { handleOpen: boolean; error: unknown }[] = [];
    let unexpectedOpen: ReturnType<typeof services.open> | undefined;
    bundle.lifecycle.onPolicyChange(() => {
      const handleOpen = handles[0].isOpen;
      try {
        unexpectedOpen = services.open(a.id);
        attempts.push({ handleOpen, error: undefined });
      } catch (error) {
        attempts.push({ handleOpen, error });
      }
    });

    await bounded(services.closeVault(a.id), "vault retirement completed");
    await unexpectedOpen;
    assertEquals(attempts.map(({ handleOpen }) => handleOpen), [true]);
    const [{ error }] = attempts;
    assert(
      error instanceof Error,
      "Expected synchronous rejection during retirement",
    );
    assertEquals(error.message, "Vault services are retiring");
    assertEquals(handles.map((db) => db.isOpen), [false]);

    const reopened = await services.open(a.id);
    assert(reopened);
    assert(reopened !== bundle);
    assertEquals(handles.map((db) => db.isOpen), [false, true]);
  }));

Deno.test("vault close retires viewers and waits for a held action and FTS pass before releasing handles", () =>
  identityFixture(async (root, scope) => {
    const entered = fixtureGate(scope),
      pace = fixtureGate(scope),
      action = fixtureGate(scope),
      retired = fixtureGate(scope);
    Deno.mkdirSync(`${root}/.globnotes/plugins/queue-test`, {
      recursive: true,
    });
    Deno.writeTextFileSync(
      `${root}/.globnotes/plugins/queue-test/manifest.json`,
      JSON.stringify({
        id: "queue-test",
        capabilities: { read: ["vault"], write: ["vault"] },
      }),
    );
    Deno.writeTextFileSync(
      `${root}/.globnotes/plugins/queue-test/main.js`,
      "export const getSelectors = () => [];",
    );
    Deno.mkdirSync(`${root}/alpha/.globnotes`, { recursive: true });
    Deno.writeTextFileSync(
      `${root}/alpha/.globnotes/access.json`,
      JSON.stringify({
        version: 1,
        vaultId: a.id,
        revision: 1,
        updateId: null,
        updateActorId: null,
        everybody: "view",
        grants: {},
      }),
    );
    Deno.writeTextFileSync(`${root}/alpha/same.md`, "already listed");
    const handles: DatabaseSync[] = [];
    const { registry, services } = vaultServicesFixture(root, scope, {
      openDatabase(path) {
        const db = new DatabaseSync(path);
        handles.push(db);
        return db;
      },
      pace() {
        entered.resolve();
        return pace.promise;
      },
    });
    registry.register(a, createUuid(), 0);
    const bundle = await services.open(a.id);
    assert(bundle);
    const manifest = bundle.plugins.installed.current("queue-test")?.manifest;
    assert(manifest);
    const release = action.promise.then(() => ({ status: "settled" } as const));
    let returned = false;
    try {
      await services.activate(a.id);
      await bounded(entered.promise, "FTS pass reached its pacing boundary");
      const viewer = bundle.identity.authority.lease(GUEST, "readVault");
      viewer.assertCurrent();
      bundle.actions.request(manifest, "create", {
        path: "must-not-write",
        content: "late",
        base: { kind: "absent" },
      }, {
        pluginId: manifest.id,
        generation: "fixture-owner",
        causalDepth: 0,
        current: () => true,
        release,
        generationRetired: retired.promise,
      });
      assertEquals(bundle.actions.retentionCounts().unfinished, 1);
      const closing = services.closeVault(a.id);
      const observed = closing.then(() => {
        returned = true;
      });
      assertStrictEquals(services.closeVault(a.id), closing);
      assertEquals(bundle.lifecycle.operational(), false);
      assertThrows(() => viewer.assertCurrent(), Error);
      assertEquals(handles[0].isOpen, true);
      pace.resolve();
      await bundle.indexer.settle();
      assertEquals([
        returned,
        handles[0].isOpen,
        bundle.actions.retentionCounts().unfinished,
      ], [false, true, 1]);
      action.resolve();
      retired.resolve();
      await bounded(observed, "vault joined action and index before close");
      assertEquals([returned, handles[0].isOpen], [true, false]);
      assertEquals(bundle.actions.retentionCounts(), {
        rings: 0,
        receipts: 0,
        unfinished: 0,
      });
      await assertRejects(
        () => Deno.stat(`${root}/alpha/must-not-write.md`),
        Deno.errors.NotFound,
      );
    } finally {
      pace.resolve();
      action.resolve();
      retired.resolve();
    }
  }));

Deno.test("a parent hub and its drivers see nested notes without seeing nested vault metadata", () =>
  identityFixture(async (root, scope) => {
    const parentPath = `${root}/alpha`, childPath = `${parentPath}/child`;
    Deno.mkdirSync(`${childPath}/.globnotes`, { recursive: true });
    Deno.writeTextFileSync(`${parentPath}/parent.md`, "parent note");
    Deno.writeTextFileSync(`${childPath}/shared.md`, "nested note");
    Deno.writeTextFileSync(
      `${childPath}/.globnotes/metadata.txt`,
      "private vault state",
    );
    const { registry, services } = vaultServicesFixture(
      root,
      scope,
      undefined,
      {
        GLOBNOTES_CHILD_PATH: childPath,
      },
    );
    const { revision, vaults: [child] } = registry.snapshot();
    registry.register(a, createUuid(), revision);
    const parent = await services.open(a.id);
    const nested = await services.open(child.id);
    assert(parent);
    assert(nested);
    await services.activate(a.id);
    await services.activate(child.id);
    assertEquals(
      [parent, nested].map((bundle) =>
        bundle.hub.store.files().map(({ diskPath }) => diskPath).sort()
      ),
      [["child/shared.md", "parent.md"], ["shared.md"]],
    );
    assertEquals([
      createMcpVault(parent).getNote("child/shared").content,
      createMcpVault(nested).getNote("shared").content,
      driverTarget(parent.hub, "child/shared.md"),
      driverTarget(nested.hub, "shared.md"),
    ], [
      "nested note",
      "nested note",
      `${childPath}/shared.md`,
      `${childPath}/shared.md`,
    ]);
    assertThrows(
      () => driverTarget(parent.hub, "child/.globnotes/metadata.txt"),
      TypeError,
      "invalid_path",
    );
    assertThrows(
      () => driverTarget(nested.hub, ".globnotes/metadata.txt"),
      TypeError,
      "invalid_path",
    );
  }));

Deno.test("parent effects cannot move an ancestor of a newly registered nested vault root", () =>
  identityFixture(async (root, scope) => {
    const parentPath = `${root}/alpha`, source = `${parentPath}/region`;
    const childPath = `${source}/child`, target = `${parentPath}/moved`;
    Deno.mkdirSync(childPath, { recursive: true });
    Deno.writeTextFileSync(`${childPath}/kept.md`, "nested note");
    const { registry, services } = vaultServicesFixture(
      root,
      scope,
      undefined,
      {
        GLOBNOTES__METADATA_PATH: `${root}/metadata`,
      },
    );
    registry.register(a, createUuid(), 0);
    const parent = await services.open(a.id);
    assert(parent);
    await services.activate(a.id);
    Deno.symlinkSync(childPath, `${root}/beta`);
    registry.register(b, createUuid(), registry.snapshot().revision);
    const journal: StorageEffect[] = [];
    assertThrows(
      () =>
        parent.gate.apply(
          [source, target],
          "globnotes",
          journal,
          () => parent.effects.move(source, target),
        ),
      ProtectedVaultRootError,
      "Cannot move or remove a directory containing a protected vault or metadata root",
    );
    assertEquals(journal, []);
    assertEquals(directoryNames(parentPath), ["region"]);
    assertEquals(directoryNames(source), ["child"]);
    assertEquals(directoryNames(childPath), ["kept.md"]);
    assertEquals(Deno.readTextFileSync(`${childPath}/kept.md`), "nested note");
  }));

Deno.test("plugin RPC reads foreign roots once per call and refreshes them when a vault is registered", () =>
  identityFixture(async (root, scope) => {
    const { registry, services } = vaultServicesFixture(root, scope);
    const alpha = `${root}/alpha`;
    const beta = `${root}/beta`;
    const gamma = `${root}/gamma`;
    for (const folder of [alpha, beta, gamma]) Deno.mkdirSync(folder);
    registry.register(a, createUuid(), 0);
    registry.register(b, createUuid(), 1);
    const bundle = await services.open(a.id);
    assert(bundle);
    await services.activate(a.id);
    const manifestPath = `${root}/fixture-policy`;
    Deno.mkdirSync(manifestPath);
    Deno.writeTextFileSync(
      `${manifestPath}/manifest.json`,
      JSON.stringify({
        id: "fixture-policy",
        capabilities: {
          read: ["vault", beta, gamma],
          write: ["vault", beta, gamma],
        },
      }),
    );
    Deno.writeTextFileSync(
      `${manifestPath}/main.js`,
      "export const fixture = true;",
    );
    const manifest = readManifest(manifestPath);
    const future = `${gamma}/not-created.txt`;
    const own = ["first", "second"];
    const external = `${gamma}/yet-unregistered`;
    const paths = [...own, external, `${beta}/.obsidian/missing`];
    const hits = paths.map((path) => ({ path, title: path, lastModified: 0 }));
    let lookups = 0;
    let registryUnavailable = false;
    const rpc = servicePluginRpc({
      vaultPath: alpha,
      statePath: bundle.config.statePath,
      reservedRoots: bundle.hub.reserved,
      foreignVaultRoots() {
        lookups++;
        if (registryUnavailable) throw new Error("registry unavailable");
        return registry.foreignVaultRoots(a.id);
      },
      actions: () => bundle.actions,
      metadata: bundle.metadata,
      reads: {
        notes: { get: (name) => bundle.notes.get(name), getPaths: () => paths },
        indexer: { search: () => hits, resolveAlias: (name) => name },
        files: bundle.files,
        pathPrefix: () => "/alpha",
      },
    });
    const retired = fixtureGate(scope);
    const authority: RpcAuthority = {
      role: "service",
      pre: false,
      generation: "fixture-policy",
      current: () => true,
      generationCurrent: () => true,
      release: Promise.resolve({ status: "settled" }),
      generationRetired: retired.promise,
    };
    const observe = async (method: string, args: unknown[] = []) => {
      const before = lookups;
      const value = await rpc(manifest, method, args, authority);
      return { value, lookups: lookups - before };
    };
    try {
      const prefix = await observe("pathPrefix");
      const listed = await observe("listPaths");
      const searched = await observe("search", ["fixture"]);
      const metadata = await observe("metadata.query", [{}]);
      registry.register(
        { id: createUuid(), name: "gamma", origin: "adopted" },
        createUuid(),
        registry.snapshot().revision,
      );
      const afterRegistration = await observe("listPaths");
      registryUnavailable = true;
      const unavailable = await observe("listPaths");
      registryUnavailable = false;
      const recovered = await observe("listPaths");
      assertEquals(
        {
          prefix,
          listed,
          searched,
          metadataLookups: metadata.lookups,
          afterRegistration,
          unavailable,
          recovered,
        },
        {
          prefix: { value: "/alpha", lookups: 0 },
          listed: { value: [...own, external], lookups: 1 },
          searched: { value: hits.slice(0, 3), lookups: 1 },
          metadataLookups: 1,
          afterRegistration: { value: own, lookups: 1 },
          unavailable: { value: [], lookups: 1 },
          recovered: { value: own, lookups: 1 },
        },
      );
      assertThrows(
        () =>
          bundle.actions.request(manifest, "file-write", {
            path: future,
            bytes: new Uint8Array([7]),
            base: { kind: "absent" },
          }, {
            pluginId: manifest.id,
            generation: "fixture-policy",
            causalDepth: 0,
            current: () => true,
            release: Promise.resolve({ status: "settled" }),
            generationRetired: retired.promise,
          }),
        Error,
        "path is outside the plugin's declared grants",
      );
      assertEquals(bundle.actions.retentionCounts(), {
        rings: 0,
        receipts: 0,
        unfinished: 0,
      });
      assertEquals(directoryNames(gamma), []);
    } finally {
      retired.resolve();
      await retired.promise;
    }
  }));

Deno.test("services revalidate missing registered storage before opening it", () =>
  identityFixture(async (root, scope) => {
    const alpha = `${root}/alpha`, beta = `${root}/beta`;
    Deno.mkdirSync(alpha);
    const { registry, services } = vaultServicesFixture(
      root,
      scope,
      undefined,
      {
        GLOBNOTES_ALPHA_PATH: alpha,
        GLOBNOTES_BETA_PATH: beta,
      },
    );
    const { vaults: [, missing] } = registry.snapshot();
    assertEquals(await services.open(missing.id), null);
    assertEquals(services.status(missing.id), {
      state: "unavailable",
      reason: "storage_unavailable",
    });
    Deno.symlinkSync(alpha, beta);
    assertThrows(
      () => services.open(missing.id),
      VaultRootError,
      "Conflicting or changed vault filesystem roots.",
    );
    assertEquals(directoryNames(alpha), []);
    Deno.removeSync(beta);
    Deno.mkdirSync(beta);
    Deno.writeTextFileSync(`${beta}/same.md`, "returned storage");
    const returned = await services.open(missing.id);
    assert(returned);
    assertEquals(services.status(missing.id), { state: "open" });
    assertEquals(returned.notes.get("same").content, "returned storage");
  }));
