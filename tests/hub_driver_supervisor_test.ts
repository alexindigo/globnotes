import { serviceSettings } from "../server/config/consumers.ts";
import { testMetadata } from "./helpers/environment.ts";
// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import { driverControl } from "../server/hub/drivers/api.ts";
import { VaultHub } from "../server/hub/hub.ts";
import { pathfinder, type PathfinderRequest } from "@pathfinder/pathfinder";
import { DriverSupervisor } from "../server/hub/drivers/supervisor.ts";
import { DriverSecrets } from "../server/hub/drivers/secrets.ts";
import { DriverSession } from "../server/hub/drivers/session.ts";
import { ObservedClock } from "../server/observed_time.ts";
import { PluginDataStore } from "../server/plugins/data.ts";
import { validateSettingsPages } from "../server/plugins/settings.ts";
import { createPluginManager } from "./helpers/plugin_manager.ts";
import { state } from "../server/state.ts";
import { driverDeclaration, minimalDriver } from "./helpers/driver_fixture.ts";
import { hubOperationsFixture } from "./helpers/hub_fixture.ts";
import { bounded, LivenessClock } from "./helpers/worker_liveness.ts";
import { heldOperation } from "./helpers/owned_operation.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import { fixtureScope } from "./helpers/fixture_scope.ts";
import { done, pending, waitUntil } from "./helpers/wait.ts";
import { fixturePage } from "./helpers/plugin_fixture.ts";
import { memoryRemote } from "./helpers/memory_remote.ts";
import { pluginSettled } from "./helpers/plugin_ready.ts";
import { identityHttpFixture } from "./helpers/identity_fixture.ts";
import { signIn } from "./helpers/session_delivery.ts";
import { createUuid } from "../shared/uuid.ts";

const guard = () => {};
async function fixture(
  source = minimalDriver,
  network: string[] | false = false,
  declaration: Record<string, unknown> = driverDeclaration,
  http = false,
) {
  let writable = true;
  const f = await hubOperationsFixture(
    {},
    http ? { httpEverybody: "edit" } : {
      serviceWritable: () => writable,
    },
  );
  const dir = `${f.config.statePath}/plugins/test-driver`;
  Deno.mkdirSync(dir, { recursive: true });
  Deno.writeTextFileSync(
    `${dir}/manifest.json`,
    JSON.stringify({
      id: "test-driver",
      driver: declaration,
      capabilities: { network, imports: false },
    }),
  );
  Deno.writeTextFileSync(`${dir}/driver.js`, source);
  const manager = createPluginManager(
    f.vault,
    undefined,
    1,
    f.config.statePath,
    {
      internalRoot: `${f.root}/no-internal`,
      autoEnable: true,
      environment: true,
      persistence: { commit: (effect) => f.lifecycle.gate.run(effect) },
    },
  );
  const scheduler = new LivenessClock();
  const supervisor = new DriverSupervisor({
    hub: f.hub,
    operations: f.operations,
    plugins: manager,
    lifecycle: f.lifecycle,
    clock: new ObservedClock(scheduler),
  });
  manager.configureDrivers(supervisor);
  state.plugins = manager;
  state.drivers = supervisor;
  const one = async (id: string) =>
    (await supervisor.view()).instances.find((row) => row.id === id)!;
  const create = async (label = "Remote") => {
    const result = await supervisor.create(
      { plugin: "test-driver", label },
      guard,
    );
    return supervisor.peers.instance(result.id)!;
  };
  const key = async (id: string, value = "test-key") => {
    const instance = supervisor.peers.instance(id)!;
    await supervisor.secret(
      id,
      "token",
      { revision: instance.revision, value },
      false,
      guard,
    );
    return supervisor.peers.instance(id)!;
  };
  const enable = async (id: string) => {
    const instance = supervisor.peers.instance(id)!;
    return await supervisor.update(id, {
      revision: instance.revision,
      label: instance.label,
      settings: instance.settings,
      enabled: true,
    }, guard);
  };
  const approve = async (allow = true) => {
    const view = await manager.network.view("test-driver");
    await manager.network.controls("test-driver", {
      revision: view.revision,
      signature: view.signature,
      requestSourceKey: view.requestSourceKey,
      requestSourceRevision: view.requestSourceRevision,
      allowNetwork: allow,
      approvedNetwork: view.requestedNetwork,
      approvedImports: [],
    });
    await waitUntil(async () => {
      const value = await manager.network.view("test-driver");
      return ["ready", "failed"].includes(value.reload.state)
        ? done()
        : pending(value.reload);
    }, { label: "driver permission replacement settles" });
  };
  return {
    ...f,
    revokeServiceWrites() {
      writable = false;
      f.lifecycle.bumpEpoch();
    },
    dir,
    manager,
    supervisor,
    scheduler,
    one,
    create,
    key,
    enable,
    approve,
    async close() {
      await supervisor.close();
      manager.stop();
      await f.close();
    },
  };
}

Deno.test("driver control: a committed removal keeps its receipt after Admin access ends", () =>
  identityHttpFixture(async (identity) => {
    const f = (await identity.scope.acquire(() =>
      fixture(undefined, undefined, undefined, true), (fixture) =>
      fixture.close())).value;
    const instance = await f.create();
    const dir = `${identity.root}/routes`;
    Deno.mkdirSync(`${dir}/#id`, { recursive: true });
    const auth =
      new URL("../server/api/endpoints/_/00-auth.ts", import.meta.url).href;
    Deno.writeTextFileSync(
      `${dir}/00-auth.ts`,
      `import {createIdentityAuthMiddleware} from ${
        JSON.stringify(auth)
      }; export default (request, context)=>createIdentityAuthMiddleware(context.app.auth)(request, context);`,
    );
    const route = new URL(
      "../server/api/endpoints/_/api/drivers/%23id/delete.ts",
      import.meta.url,
    ).href;
    Deno.writeTextFileSync(
      `${dir}/#id/delete.ts`,
      `import remove from ${JSON.stringify(route)}; export { operation } from ${
        JSON.stringify(route)
      }; export default async (request, context) => { const result = await remove(request); context.app.afterRemoval(); return result; };`,
    );
    const app = await pathfinder({
      roots: [dir],
      app: {
        auth: f.identity!.composition.auth,
        afterRemoval() {
          assertEquals(f.supervisor.peers.instance(instance.id), null);
          const acl = f.identity!.acl;
          acl.save({ everybody: "none", grants: {} }, acl.capture(), {
            updateId: createUuid(),
            actorId: null,
          });
        },
      },
    });
    const alice = await signIn(f.identity!.sessions, {
      username: "alice",
      password: "password",
    });
    const response = await app(
      new Request(`http://globnotes.test/${instance.id}`, {
        method: "DELETE",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${alice.access_token}`,
        },
        body: JSON.stringify({ revision: instance.revision }),
      }),
    );
    assertEquals([response.status, await response.json()], [200, {
      id: instance.id,
      removed: true,
    }]);
  }));

Deno.test("driver supervisor round3: pass result remains active after its real Worker crashes", async () => {
  await fixtureScope(async (scope) => {
    const remote = (await scope.acquire(() =>
      memoryRemote(), (remote) => remote.close())).value;
    const source = minimalDriver.replace(
      "discover: () =>",
      `discover: () => { fetch(${
        JSON.stringify(`${remote.baseUrl}/crash`)
      }, {headers: {authorization: ${
        JSON.stringify(`Bearer ${remote.token}`)
      }}}).then(() => { throw new Error("late Worker crash"); }); return`,
    ).replace("completion:'complete' }),", "completion:'complete' }); },");
    const f = (await scope.acquire(() =>
      fixture(source, [remote.authority]), (f) =>
      f.close())).value;
    await f.approve();
    const instance = await f.create();
    await f.key(instance.id);
    let enabling!: ReturnType<typeof f.enable>;
    await heldOperation({
      label: "late Worker crash after settled discovery",
      progress: { kind: "controlled", clock: "external" },
      signal: scope.signal,
      owner: () =>
        f.supervisor,
    }, async (hold) => {
      remote.faults.push({ path: "/crash", status: 200, before: hold });
      enabling = f.enable(instance.id);
      await enabling;
      return await waitUntil(() => {
        const snapshot = f.supervisor.statusSnapshot().find((status) =>
          status.peer === instance.id
        )!;
        return snapshot.status === "failed"
          ? done(snapshot)
          : pending(snapshot);
      }, { label: "actual Worker failure callback" });
    }, async (work) => {
      await work.reached();
      await bounded(enabling, "actual discovery pass completion");
      const before = f.supervisor.statusSnapshot().find((status) =>
        status.peer === instance.id
      )!;
      assertEquals({ ...before, generation: null }, {
        peer: instance.id,
        generation: null,
        cycle: 1,
        status: "active",
        result: "active",
      });
      const after = await work.result();
      assertStrictEquals(after.generation, before.generation);
      assertEquals(after, { ...before, status: "failed" });
      assertEquals((await f.one(instance.id)).status, "failed");
    });
  });
});

Deno.test("driver supervisor: missing and retired slots report no scheduled retry", async () => {
  const f = await fixture();
  try {
    await f.manager.catalog();
    const instance = f.supervisor.peers.create(
      "test-driver",
      "Unreconciled",
      {},
    );
    assertEquals((await f.one(instance.id)).nextRetry, null);
    await f.supervisor.reconcile();
    assertEquals((await f.one(instance.id)).nextRetry, null);
    await f.key(instance.id);
    await f.enable(instance.id);
    assertEquals((await f.one(instance.id)).status, "active");
    assertEquals((await f.one(instance.id)).nextRetry, null);
    f.supervisor.retireOwner("test-driver");
    assertEquals((await f.one(instance.id)).nextRetry, null);
  } finally {
    await f.close();
  }
});

Deno.test("driver supervisor: durable trouble survives retries and supervisor restart, clears on recovery", async () => {
  const f = await fixture();
  let replacement: DriverSupervisor | undefined;
  try {
    const instance = await f.create();
    await f.enable(instance.id);
    const locked = await f.one(instance.id);
    assertEquals(locked.status, "locked");
    assert(typeof locked.failingSince === "number");
    await f.supervisor.sync(instance.id, {
      revision: f.supervisor.peers.instance(instance.id)!.revision,
    }, guard);
    assertEquals((await f.one(instance.id)).failingSince, locked.failingSince);
    await f.supervisor.close();
    replacement = new DriverSupervisor({
      hub: f.hub,
      operations: f.operations,
      plugins: f.manager,
      lifecycle: f.lifecycle,
      clock: new ObservedClock(f.scheduler),
    });
    await replacement.reconcile();
    const restarted = (await replacement.view()).instances.find((row) =>
      row.id === instance.id
    )!;
    assertEquals(restarted.failingSince, locked.failingSince);
    await replacement.secret(
      instance.id,
      "token",
      { revision: restarted.revision, value: "key" },
      false,
      guard,
    );
    const recovered = (await replacement.view()).instances.find((row) =>
      row.id === instance.id
    )!;
    assertEquals(recovered.status, "active");
    assertEquals(recovered.failingSince, null);
  } finally {
    await replacement?.close();
    await f.close();
  }
});

Deno.test("driver supervisor: off by default, missing keys construct no Worker, secrets restart only their instance", async () => {
  const f = await fixture(
    `const generation=crypto.randomUUID(); export function activate(ctx) {
    ctx.driver.serve({ open:async()=>{const key=await ctx.secrets.get('token');return key===ctx.instance.label ? {state:'ready',endpoint:{id:ctx.instance.id,epoch:generation},scope:'all'}:{state:'locked',reason:'wrong '+key}},
    discover:()=>({endpoint:{id:ctx.instance.id,epoch:generation},scope:'all',mode:'snapshot',entries:[],completion:'complete'}),read:()=>({state:'absent'}),apply:items=>items.map(x=>({id:x.id,state:'settled',...(x.op==='put'?{revision:generation}:{})})),close(){} }); }`,
  );
  const Native = globalThis.Worker;
  let constructions = 0;
  globalThis.Worker = new Proxy(Native, {
    construct(target, args, newTarget) {
      constructions++;
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    const a = await f.create("alpha"), b = await f.create("beta");
    assertEquals((await f.one(a.id)).status, "off");
    await f.enable(a.id);
    assertEquals(constructions, 0);
    assertEquals((await f.one(a.id)).status, "locked");
    await f.key(a.id, "alpha");
    await f.key(b.id, "beta");
    await f.enable(b.id);
    assertEquals((await f.one(a.id)).status, "active");
    assertEquals((await f.one(b.id)).status, "active");
    assertEquals(constructions, 2);
    const bBinding = f.supervisor.peers.sync(b.id);
    await f.key(a.id, "wrong-key-canary");
    const view = await f.one(a.id);
    assertEquals(view.status, "locked");
    assertEquals(view.reason, "wrong [secret]");
    assertEquals(f.supervisor.peers.sync(b.id), bBinding);
    assertEquals(constructions, 3);
    const current = f.supervisor.peers.instance(a.id)!;
    await f.supervisor.secret(
      a.id,
      "token",
      { revision: current.revision },
      true,
      guard,
    );
    assertEquals(constructions, 3);
    assertEquals((await f.one(a.id)).secrets[0].set, false);
    assertEquals((await f.one(b.id)).secrets[0].set, true);
  } finally {
    globalThis.Worker = Native;
    await f.close();
  }
});

Deno.test("driver supervisor: optional keys reach SDK open, lock before IO and clear without losing files or mappings", async () => {
  const remote = memoryRemote();
  remote.put("optional.md", "imported through optional-key Worker");
  const source = Deno.readTextFileSync(
    new URL(
      "fixtures/plugins/globnotes-test-driver/driver.js",
      import.meta.url,
    ),
  ).replace(
    "ctx.instance.settings;",
    `{baseUrl:${
      JSON.stringify(remote.baseUrl)
    },prefix:'',exclude:'',forbiddenCharacters:''};`,
  ).replace(
    'identity: async () => await (await request("/identity")).json(),',
    `identity: async () => {
      if (!await ctx.secrets.get('token')) throw new StorageError('unauthorized', {effect:'none',message:'needs Access token'});
      return await (await request('/identity')).json();
    },`,
  );
  const f = await fixture(source, [new URL(remote.baseUrl).host], {
    ...driverDeclaration,
    secrets: [
      { key: "token", label: "Access token", required: false },
      { key: "spare", label: "Other backend key", required: false },
    ],
  });
  const Native = globalThis.Worker;
  let constructions = 0;
  globalThis.Worker = new Proxy(Native, {
    construct(target, args, newTarget) {
      constructions++;
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    const a = await f.create("Optional"), b = await f.create("Isolated");
    await f.approve();
    await f.enable(a.id);
    assertEquals(constructions, 1);
    assertEquals((await f.one(a.id)).status, "locked");
    assertEquals((await f.one(a.id)).reason, "needs Access token");
    assertEquals(remote.requests.length, 0);
    await f.key(a.id, "memory-token");
    assertEquals((await f.one(a.id)).status, "active");
    assertEquals(
      Deno.readTextFileSync(`${f.vault}/optional.md`),
      "imported through optional-key Worker",
    );
    assertEquals((await f.one(b.id)).secrets[0].set, false);
    assertEquals(
      (await f.one(a.id)).secrets.map(({ set }: { set: boolean }) => set),
      [
        true,
        false,
      ],
    );
    assertEquals((await f.one(a.id)).declaration.secrets[0].required, false);
    const mappings = f.supervisor.peers.files(a.id);
    const requests = remote.requests.length;
    const beforeClear = constructions;
    await f.supervisor.secret(
      a.id,
      "token",
      {
        revision: f.supervisor.peers.instance(a.id)!.revision,
      },
      true,
      guard,
    );
    assertEquals(constructions, beforeClear + 1);
    assertEquals((await f.one(a.id)).status, "locked");
    assertEquals(remote.requests.length, requests);
    assertEquals(f.supervisor.peers.files(a.id), mappings);
    assertEquals(
      Deno.readTextFileSync(`${f.vault}/optional.md`),
      "imported through optional-key Worker",
    );
    await f.key(a.id, "memory-token");
    assertEquals((await f.one(a.id)).status, "active");
    assertEquals(remote.requests.filter(({ method }) => method !== "GET"), []);
    assertEquals(f.supervisor.peers.files(a.id), mappings);
  } finally {
    globalThis.Worker = Native;
    await f.close();
    await remote.close();
  }
});

Deno.test("driver supervisor: CRUD CAS, strict fields, declaration validation, stable reads and removal secure deletion", async () => {
  const f = await fixture();
  try {
    const instance = await f.create();
    const revisions: number[] = [];
    const off = f.supervisor.subscribe((revision) => revisions.push(revision));
    await f.key(instance.id, "removal-secret-canary");
    await assertRejects(() =>
      f.supervisor.update(instance.id, {
        revision: instance.revision,
        label: "x",
        settings: {},
        enabled: false,
      }, guard)
    );
    await assertRejects(() =>
      f.supervisor.update(instance.id, {
        revision: 2,
        label: "x",
        settings: { unknown: "x" },
        enabled: false,
      }, guard)
    );
    await assertRejects(() =>
      f.supervisor.secret(
        instance.id,
        "undeclared",
        { revision: 2, value: "x" },
        false,
        guard,
      )
    );
    await assertRejects(() =>
      f.supervisor.create(
        { plugin: "test-driver", label: "x", enabled: true },
        guard,
      )
    );
    const revision = f.supervisor.revision();
    const read = await f.supervisor.view();
    await f.supervisor.view();
    assertEquals(f.supervisor.revision(), revision);
    assert(!JSON.stringify(read).includes("removal-secret-canary"));
    assertEquals(read.notice, null);
    const bytes = new TextDecoder().decode(
      Deno.readFileSync(`${f.config.statePath}/driver-secrets.sqlite`),
    );
    assert(bytes.includes("removal-secret-canary"));
    await f.supervisor.remove(instance.id, { revision: 2 }, guard);
    assertEquals((await f.supervisor.view()).instances, []);
    assert(
      !new TextDecoder().decode(
        Deno.readFileSync(`${f.config.statePath}/driver-secrets.sqlite`),
      ).includes("removal-secret-canary"),
    );
    const next = await f.create();
    assert(next.id !== instance.id);
    assert(
      revisions.every((value, index) =>
        index === 0 || value > revisions[index - 1]
      ),
    );
    off();
    await assertRejects(() =>
      f.supervisor.remove("other-vault", { revision: 1 }, guard)
    );
  } finally {
    await f.close();
  }
});

Deno.test("driver supervisor: sync waits for coalesced discovery and attention after an in-flight export", async () => {
  const remote = memoryRemote();
  remote.put("A.md", "base");
  const source = Deno.readTextFileSync(
    new URL(
      "fixtures/plugins/globnotes-test-driver/driver.js",
      import.meta.url,
    ),
  ).replace(
    "ctx.instance.settings;",
    `{baseUrl:${
      JSON.stringify(remote.baseUrl)
    },prefix:'',exclude:'',forbiddenCharacters:''};`,
  );
  const f = await fixture(source, [remote.authority]);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    discoveryEntered = Promise.withResolvers<void>(),
    releaseDiscovery = Promise.withResolvers<void>();
  const settled: number[] = [];
  let discoveryBlocked = false;
  let syncing: Promise<unknown>[] = [];
  try {
    await f.approve();
    const instance = await f.create();
    await f.key(instance.id, remote.token);
    await f.enable(instance.id);
    Deno.removeSync(`${f.vault}/A.md`);
    f.hub.scanNow();
    remote.put("A.md", "edited while offline");
    remote.faults.push({
      method: "DELETE",
      path: "/object",
      key: "A.md",
      before: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    const listings = remote.requests.filter(({ path }) =>
      path === "/list"
    ).length;
    f.scheduler.tick(1001);
    await entered.promise;
    syncing = Array.from({ length: 3 }, (_, index) =>
      f.supervisor.sync(instance.id, {
        revision: f.supervisor.peers.instance(instance.id)!.revision,
      }, guard).finally(() =>
        settled.push(index)
      ));
    remote.faults.push({
      method: "GET",
      path: "/list",
      before: async () => {
        discoveryBlocked = true;
        discoveryEntered.resolve();
        await releaseDiscovery.promise;
      },
    });
    release.resolve();
    // Pre-fix sync can return without starting discovery at all. Reject that
    // boundary too, rather than waiting forever for its missing request.
    await Promise.race([
      discoveryEntered.promise,
      ...syncing.map(async (sync) => {
        await sync;
        assert(
          discoveryBlocked,
          "sync settled before follow-up discovery entered",
        );
      }),
    ]);
    assertEquals(
      settled,
      [],
      "sync promises must stay pending while follow-up discovery is blocked",
    );
    releaseDiscovery.resolve();
    await Promise.all(syncing);
    const row = await f.one(instance.id);
    assertEquals(row.attention.held, [{ path: "A.md" }]);
    assertEquals(
      remote.requests.filter(({ path }) => path === "/list").length,
      listings + 1,
      "concurrent full requests share one follow-up discovery",
    );
    await f.supervisor.decide(instance.id, {
      instanceRevision: row.revision,
      attentionRevision: row.attention.revision,
      action: "held_delete",
    }, guard);
    assertEquals(remote.objects.size, 0);
    assertEquals(f.hub.fileState("A.md"), null);
  } finally {
    release.resolve();
    releaseDiscovery.resolve();
    await Promise.allSettled(syncing);
    await f.close();
    await remote.close();
  }
});

Deno.test("driver supervisor: observed-time discovery and debounced exports are independent of wall-clock waits", async () => {
  const f = await fixture();
  try {
    const instance = await f.create();
    await f.key(instance.id);
    await f.enable(instance.id);
    assertEquals((await f.one(instance.id)).activity, null);
    const first = f.supervisor.peers.sync(instance.id);
    Deno.writeTextFileSync(`${f.vault}/new.md`, "local");
    f.hub.scanNow();
    f.scheduler.tick(999);
    await f.supervisor.settle();
    assertEquals(f.supervisor.peers.file(instance.id, "new.md"), null);
    f.scheduler.tick(1001);
    await f.supervisor.settle();
    assertEquals(
      f.supervisor.peers.file(instance.id, "new.md")?.state,
      "synced",
    );
    assert(f.supervisor.peers.sync(instance.id).exportSeq > first.exportSeq);
    assertEquals((await f.one(instance.id)).activity, "sending");
    const activityRevision = f.supervisor.revision();
    f.scheduler.tick(2002);
    await f.supervisor.settle();
    assertEquals((await f.one(instance.id)).activity, null);
    assertEquals(f.supervisor.revision(), activityRevision + 1);
    const before = f.supervisor.revision();
    f.scheduler.tick(60_002);
    await f.supervisor.settle();
    // Empty native snapshot with an existing mapping is attention, never deletion.
    assertEquals((await f.one(instance.id)).reason, "remote_empty");
    assertEquals(Deno.readTextFileSync(`${f.vault}/new.md`), "local");
    assert(f.supervisor.revision() > before);
  } finally {
    await f.close();
  }
});

for (
  const mode of ["disable", "access", "secret", "remove", "network"] as const
) {
  Deno.test(`driver supervisor: ${mode} synchronously fences a held real Worker read`, async () => {
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async () => {
        entered.resolve();
        await release.promise;
        return new Response("remote file");
      },
    );
    const authority = `127.0.0.1:${(server.addr as Deno.NetAddr).port}`;
    const f = await fixture(
      `export function activate(ctx){ctx.driver.serve({
      open:()=>({state:'ready',endpoint:{id:'remote',epoch:'1'},scope:'all'}),
      discover:()=>({endpoint:{id:'remote',epoch:'1'},scope:'all',mode:'snapshot',entries:[{state:'known',path:'held.md',revision:'r1'}],completion:'complete'}),
      read:async()=>({state:'known',revision:'r1',bytes:new Uint8Array(await (await fetch('http://${authority}/')).arrayBuffer())}),
      apply:()=>[],close(){} });}`,
      [authority],
    );
    let enabling: Promise<unknown> | undefined;
    try {
      await f.approve();
      const instance = await f.create();
      await f.key(instance.id);
      enabling = f.enable(instance.id);
      await entered.promise;
      if (mode === "disable") {
        const policy = await f.manager.policy.read();
        await f.manager.policy.setEnabled(
          "test-driver",
          false,
          policy.metadata,
        );
      } else if (mode === "access") {
        f.revokeServiceWrites();
      } else if (mode === "secret") {
        const current = f.supervisor.peers.instance(instance.id)!;
        await f.supervisor.secret(
          instance.id,
          "token",
          { revision: current.revision },
          true,
          guard,
        );
      } else if (mode === "remove") {
        const current = f.supervisor.peers.instance(instance.id)!;
        await f.supervisor.remove(
          instance.id,
          { revision: current.revision },
          guard,
        );
      } else {
        const view = await f.manager.network.view("test-driver");
        await f.manager.network.controls("test-driver", {
          revision: view.revision,
          signature: view.signature,
          requestSourceKey: view.requestSourceKey,
          requestSourceRevision: view.requestSourceRevision,
          allowNetwork: false,
          approvedNetwork: view.approvedNetwork,
          approvedImports: [],
        });
      }
      release.resolve();
      await enabling;
      await f.supervisor.settle();
      assertEquals(f.hub.fileState("held.md"), null);
      assertEquals(f.hub.sequence(), 0);
      if (mode === "access") {
        assertEquals((await f.one(instance.id)).status, "paused");
      }
      if (mode === "secret") {
        assertEquals((await f.one(instance.id)).status, "locked");
      }
      if (mode === "disable") {
        await f.manager.reconcileOwners();
        assertEquals((await f.one(instance.id)).status, "off");
      }
    } finally {
      release.resolve();
      await enabling;
      await f.close();
      await server.shutdown();
    }
  });
}

Deno.test("driver supervisor: explicit source replacement fences and loads new code, automatic retry cannot", async () => {
  const f = await fixture();
  try {
    const instance = await f.create();
    await f.key(instance.id);
    await f.enable(instance.id);
    const original = f.supervisor.ownerSources("test-driver")[0];
    Deno.writeTextFileSync(
      `${f.dir}/driver.js`,
      minimalDriver.replace("id:'memory'", "id:'replacement'").replace(
        "id:'memory'",
        "id:'replacement'",
      ),
    );
    const view = await f.manager.network.view("test-driver");
    assertEquals(view.reload.state, "failed");
    assertEquals(f.supervisor.ownerSources("test-driver")[0], original);
    await f.manager.reconcileOwners({ replaceId: "test-driver" });
    assertEquals((await f.one(instance.id)).status, "active");
    assertEquals(
      f.supervisor.peers.sync(instance.id).endpointId,
      "replacement",
    );
  } finally {
    await f.close();
  }
});

Deno.test("driver supervisor: request authority is rechecked at the queued metadata effect", async () => {
  const f = await fixture();
  const release = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  try {
    const held = f.lifecycle.gate.run(async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    let current = true;
    const creating = f.supervisor.create({
      plugin: "test-driver",
      label: "blocked",
    }, () => {
      if (!current) throw new Error("request retired");
    });
    current = false;
    release.resolve();
    await held;
    await assertRejects(() => creating, Error, "request retired");
    assertEquals(f.supervisor.peers.instances(), []);
  } finally {
    release.resolve();
    await f.close();
  }
});

Deno.test("driver supervisor: closing fences Workers before key storage closes", async () => {
  const f = await fixture();
  try {
    const instance = await f.create();
    await f.key(instance.id);
    await f.enable(instance.id);
    await f.supervisor.close();
    const keys = new DriverSecrets(f.config.statePath);
    assertEquals(keys.get(instance.id, "token"), "test-key");
    keys.close();
    await assertRejects(() =>
      f.supervisor.sync(instance.id, { revision: 3 }, guard)
    );
  } finally {
    await f.close();
  }
});

Deno.test("driver supervisor: a failed slot cannot close secrets before another slot settles", () =>
  fixtureScope(async (scope) => {
    const f = (await scope.acquire(() => fixture(), (f) => f.close())).value;
    const failed = await f.create("Failing");
    const held = await f.create("Held");
    for (const instance of [failed, held]) {
      await f.key(instance.id);
      await f.enable(instance.id);
    }
    const release = fixtureGate(scope);
    const events: string[] = [];
    const fault = new Error("fixture slot settlement failure");
    const settle = DriverSession.prototype.settle;
    const close = DriverSecrets.prototype.close;
    const filename = `${f.config.statePath}/driver-secrets.sqlite`;
    const heldSettlement = release.promise.then(() => {
      events.push("held slot settled");
    });
    DriverSession.prototype.settle = function () {
      if (this.adapters.hub === f.hub) {
        if (this.instance.id === failed.id) return Promise.reject(fault);
        if (this.instance.id === held.id) return heldSettlement;
      }
      return settle.call(this);
    };
    DriverSecrets.prototype.close = function () {
      close.call(this);
      if (this.filename === filename) events.push("secrets closed");
    };
    const closing = f.supervisor.close();
    closing.catch(() => {});
    try {
      // The I/O completion follows the ready rejection jobs, while the second
      // slot's settlement still depends on the explicit release below.
      assert((await Deno.stat(filename)).isFile);
      assertEquals(events, [], "Secrets closed while a slot was still held");
      release.resolve();
      const error = await assertRejects(
        () => bounded(closing, "both driver slots settled"),
        Error,
        fault.message,
      );
      assertStrictEquals(error, fault);
      assertEquals(events, ["held slot settled", "secrets closed"]);
    } finally {
      release.resolve();
      await closing.catch(() => {});
      DriverSession.prototype.settle = settle;
      DriverSecrets.prototype.close = close;
    }
  }));

Deno.test("driver API: original settings authority crosses a held request body", async () => {
  const f = await fixture(undefined, undefined, undefined, true);
  const admin = await signIn(f.identity!.sessions, {
    username: "alice",
    password: "password",
  });
  const entered = Promise.withResolvers<void>();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  const request = new Request("http://globnotes.test/_/api/drivers", {
    method: "POST",
    body: stream,
    headers: { authorization: `Bearer ${admin.access_token}` },
  });
  const body = request.body!;
  const reader = body.getReader.bind(body);
  body.getReader = (() => {
    entered.resolve();
    return reader();
  }) as typeof body.getReader;
  let creating: Promise<Response> | undefined;
  try {
    creating = driverControl(
      { _raw: request } as PathfinderRequest,
      (owner, body, check) => owner.create(body, check),
      undefined,
    );
    void creating.catch(() => undefined);
    // The body owner is acquired only after settingsWriteGuard captured authority.
    await entered.promise;
    f.lifecycle.bumpEpoch();
    controller.enqueue(
      new TextEncoder().encode(
        JSON.stringify({ plugin: "test-driver", label: "retired request" }),
      ),
    );
    controller.close();
    const denied = await creating;
    assertEquals(denied.status, 409);
    assertEquals((await denied.json()).code, "operation_conflict");
    assertEquals(f.supervisor.peers.instances(), []);
  } finally {
    await creating?.catch(() => undefined);
    await f.close();
  }
});

Deno.test("driver supervisor: state-in-vault notice names the actual canonical key directory", async () => {
  const f = await fixture();
  const statePath = `${f.vault}/State`;
  Deno.mkdirSync(statePath);
  const hub = new VaultHub(
    f.vault,
    testMetadata(statePath),
    serviceSettings(f.config.resolved.instance).hub,
  );
  const supervisor = new DriverSupervisor({
    hub,
    operations: f.operations,
    plugins: f.manager,
    lifecycle: f.lifecycle,
  });
  try {
    assertEquals(
      (await supervisor.view()).notice,
      `Keys are stored in ${
        Deno.realPathSync(statePath)
      }; tools that copy the whole vault folder copy them too.`,
    );
  } finally {
    await supervisor.close();
    hub.stop();
    await f.close();
  }
});

Deno.test("driver supervisor: a held instance cannot block another instance's native import", async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async () => {
      entered.resolve();
      await release.promise;
      return new Response("slow");
    },
  );
  const authority = `127.0.0.1:${(server.addr as Deno.NetAddr).port}`;
  const f = await fixture(
    `export function activate(ctx){const name=ctx.instance.label+'.md'; ctx.driver.serve({
    open:()=>({state:'ready',endpoint:{id:ctx.instance.id,epoch:'1'},scope:'all'}),
    discover:()=>({endpoint:{id:ctx.instance.id,epoch:'1'},scope:'all',mode:'snapshot',entries:[{state:'known',path:name,revision:'r1'}],completion:'complete'}),
    read:async()=>({state:'known',revision:'r1',bytes:ctx.instance.label==='slow'?new Uint8Array(await (await fetch('http://${authority}/')).arrayBuffer()):new TextEncoder().encode('fast bytes')}),
    apply:items=>items.map(item=>({id:item.id,state:'settled',...(item.op==='put'?{revision:'r2'}:{})})),close(){} });}`,
    [authority],
  );
  let slow: Promise<unknown> | undefined;
  try {
    await f.approve();
    const a = await f.create("slow"), b = await f.create("fast");
    await f.key(a.id);
    await f.key(b.id);
    slow = f.enable(a.id);
    await entered.promise;
    await f.enable(b.id);
    assertEquals(Deno.readTextFileSync(`${f.vault}/fast.md`), "fast bytes");
    assertEquals((await f.one(b.id)).status, "active");
    assertEquals(f.hub.fileState("slow.md"), null);
    release.resolve();
    await slow;
    assertEquals(Deno.readTextFileSync(`${f.vault}/slow.md`), "slow");
  } finally {
    release.resolve();
    await slow;
    await f.close();
    await server.shutdown();
  }
});

Deno.test("driver supervisor: failed native open retries in observed time with fresh Workers and honors advice", async () => {
  const f = await fixture(
    `export function activate(ctx){ctx.driver.serve({open:()=>({state:'failed',error:{code:'rate_limited',retryAfterMs:20000,message:'retry'}}),discover(){},read(){},apply(){},close(){}})}`,
  );
  const Native = globalThis.Worker;
  let constructions = 0;
  globalThis.Worker = new Proxy(Native, {
    construct(target, args, newTarget) {
      constructions++;
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    const a = await f.create();
    await f.key(a.id);
    await f.enable(a.id);
    assertEquals((await f.one(a.id)).status, "failed");
    assertEquals((await f.one(a.id)).nextRetry, 20000);
    f.scheduler.tick(19999);
    await f.supervisor.settle();
    assertEquals(constructions, 1);
    f.scheduler.tick(20001);
    await f.supervisor.settle();
    assertEquals(constructions, 2);
    assertEquals((await f.one(a.id)).error.code, "rate_limited");
  } finally {
    globalThis.Worker = Native;
    await f.close();
  }
});

/** Real driver Workers, their constructions and the server's own log lines. */
async function observedStarts(
  source: string | undefined,
  run: (
    f: Awaited<ReturnType<typeof fixture>>,
    workers: Worker[],
    lines: string[],
  ) => Promise<void>,
) {
  const f = await fixture(source);
  const Native = globalThis.Worker, workers: Worker[] = [];
  const lines: string[] = [], saved = console.error;
  globalThis.Worker = new Proxy(Native, {
    construct(target, args, newTarget) {
      workers.push(Reflect.construct(target, args, newTarget));
      return workers.at(-1)!;
    },
  });
  console.error = (...args: unknown[]) => {
    const line = args.join(" ");
    if (line.startsWith("plugin 'test-driver' (")) lines.push(line);
  };
  try {
    await run(f, workers, lines);
  } finally {
    console.error = saved;
    globalThis.Worker = Native;
    await f.close();
  }
}

Deno.test("driver supervisor: a lost Worker is one log line, retried after 5 s, and one line when it syncs again", () =>
  observedStarts(undefined, async (f, workers, lines) => {
    const { vaultName } = f.manager;
    const instance = await f.create("Private label");
    await f.key(instance.id);
    await f.enable(instance.id);
    assertEquals((await f.one(instance.id)).status, "active");
    workers[0].dispatchEvent(new ErrorEvent("error", { cancelable: true }));
    const lost = await f.one(instance.id);
    assertEquals([lost.status, lost.nextRetry], ["failed", 5000]);
    const line =
      `plugin 'test-driver' (sync) in vault '${vaultName}' failed: it crashed; next attempt in 5 s`;
    assertEquals(lines, [line]);
    f.scheduler.tick(4999);
    await f.supervisor.settle();
    assertEquals(workers.length, 1);
    f.scheduler.tick(5000);
    await f.supervisor.settle();
    assertEquals([workers.length, (await f.one(instance.id)).status], [
      2,
      "active",
    ]);
    assertEquals(lines, [
      line,
      `plugin 'test-driver' (sync) in vault '${vaultName}' is running again after 1 failed attempt`,
    ]);
  }));

Deno.test("driver supervisor: a driver that cannot start logs each attempt once, without its own error text", () =>
  observedStarts(
    "export function activate(){throw new Error('private setting');}",
    async (f, workers, lines) => {
      const instance = await f.create("Private label");
      await f.key(instance.id);
      await f.enable(instance.id);
      const delays: (number | null)[] = [];
      for (let attempt = 1; attempt <= 3; attempt++) {
        assertEquals(workers.length, attempt);
        const { nextRetry } = await f.one(instance.id);
        delays.push(nextRetry);
        f.scheduler.tick(f.scheduler.time + nextRetry!);
        await f.supervisor.settle();
      }
      assertEquals(delays, [10_000, 40_000, 160_000]);
      assertEquals(
        lines,
        [10, 40, 160, 300].map((seconds) =>
          `plugin 'test-driver' (sync) in vault '${f.manager.vaultName}' failed: its own code failed; next attempt in ${seconds} s`
        ),
      );
    },
  ));

Deno.test("driver supervisor: settings source reduction retires the driver at commit and admits same-code narrowed recovery", async () => {
  const f = await fixture();
  try {
    const manifest = JSON.parse(
      Deno.readTextFileSync(`${f.dir}/manifest.json`),
    );
    manifest.runtime = { server: "service.js" };
    manifest.settings = [fixturePage];
    Deno.writeTextFileSync(`${f.dir}/manifest.json`, JSON.stringify(manifest));
    Deno.writeTextFileSync(
      `${f.dir}/service.js`,
      `export async function activate(ctx){const s=await ctx.settings.read();await ctx.permissions.declare({network:s.values.preferences.protect?['127.0.0.1:8123']:false,imports:false});}`,
    );
    const runtime = f.manager.configureRuntime({
      operational: () => true,
      writable: () => true,
      commit: (effect) => f.lifecycle.gate.run(effect),
    });
    await runtime.reconcile();
    await pluginSettled(runtime, "test-driver", "ready");
    await f.approve();
    const instance = await f.create();
    await f.key(instance.id);
    await f.enable(instance.id);
    const oldSource = f.supervisor.ownerSources("test-driver")[0];
    assert(oldSource);
    const data = new PluginDataStore(f.config.statePath, {
      commit: (effect) => f.lifecycle.gate.run(effect),
      settingsSchema: (id) => f.manager.network.settingsSchema(id),
      settingsContext: (id) => f.manager.network.settingsContext(id),
      prepareSettingsCommit: (change) =>
        f.manager.network.prepareSettingsCommit(change),
    });
    const owner = data.forPlugin("test-driver");
    const page = validateSettingsPages([fixturePage])[0];
    const before = await owner.settings([page]);
    await owner.savePage(
      page,
      { message: "fixture", protect: false, limit: 5 },
      before.revision,
      before.sourceKey,
    );
    await waitUntil(async () => {
      const view = await f.one(instance.id);
      const source = f.supervisor.ownerSources("test-driver")[0];
      return view.status === "active" && source?.key !== oldSource.key
        ? done()
        : pending({ view, source });
    }, { label: "same-code driver recovery under new settings source" });
    const latest = await f.manager.network.policy("test-driver");
    assertEquals(latest.effective.network, []);
    assertEquals(f.supervisor.ownerSources("test-driver")[0], latest.source);
    await runtime.close();
  } finally {
    await f.manager.runtime?.close();
    await f.close();
  }
});

Deno.test("driver supervisor: narrowed recovery cannot borrow an unsettled service SDK expansion", async () => {
  let traffic = 0;
  const receiver = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => {
      traffic++;
      return new Response("native endpoint");
    },
  );
  const authority = `127.0.0.1:${(receiver.addr as Deno.NetAddr).port}`;
  const f = await fixture(`export function activate(ctx){ctx.driver.serve({
    open:async()=>{try{await(await fetch('http://${authority}/')).text();return{state:'ready',endpoint:{id:'remote',epoch:'1'},scope:'all'}}catch(e){return{state:'locked',reason:e.name}}},
    discover:()=>({endpoint:{id:'remote',epoch:'1'},scope:'all',mode:'snapshot',entries:[],completion:'complete'}),read:()=>({state:'absent'}),apply:()=>[],close(){} });}`);
  const release = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  const actual = f.manager.network.rpc.bind(f.manager.network);
  try {
    const manifest = JSON.parse(
      Deno.readTextFileSync(`${f.dir}/manifest.json`),
    );
    manifest.runtime = { server: "service.js" };
    manifest.settings = [fixturePage];
    Deno.writeTextFileSync(`${f.dir}/manifest.json`, JSON.stringify(manifest));
    Deno.writeTextFileSync(
      `${f.dir}/service.js`,
      `export async function activate(ctx){const s=await ctx.settings.read();await ctx.permissions.declare({network:s.values.preferences.protect?['${authority}']:false,imports:false});}`,
    );
    const runtime = f.manager.configureRuntime({
      operational: () => true,
      writable: () => true,
      commit: (effect) => f.lifecycle.gate.run(effect),
    });
    await runtime.reconcile();
    await pluginSettled(runtime, "test-driver", "ready");
    await f.approve();
    const instance = await f.create();
    await f.key(instance.id);
    await f.enable(instance.id);
    assertEquals(traffic, 1);
    let held = false;
    f.manager.network.rpc = async (id, method, args, actor) => {
      const result = await actual(id, method, args, actor);
      if (
        !held && method === "permissions.declare" &&
        actor.source?.settingsRevision === 1
      ) {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return result;
    };
    const capture = f.supervisor.captureSettingsRecovery.bind(f.supervisor);
    f.supervisor.captureSettingsRecovery = (id, desired) => {
      const recovery = capture(id, desired);
      return recovery
        ? {
          ...recovery,
          admit: async () => {
            // Force the service publication before driver admission, while its
            // transport receipt is still held. Both legal orderings need the ceiling.
            await entered.promise;
            await recovery.admit();
          },
        }
        : undefined;
    };
    const data = new PluginDataStore(f.config.statePath, {
      commit: (effect) => f.lifecycle.gate.run(effect),
      settingsSchema: (id) => f.manager.network.settingsSchema(id),
      settingsContext: (id) => f.manager.network.settingsContext(id),
      prepareSettingsCommit: (change) =>
        f.manager.network.prepareSettingsCommit(change),
    });
    const page = validateSettingsPages([fixturePage])[0];
    const owner = data.forPlugin("test-driver"),
      before = await owner.settings([page]);
    await owner.savePage(
      page,
      {
        message: "new source still requests remembered host",
        protect: true,
        limit: 5,
      },
      before.revision,
      before.sourceKey,
    );
    await entered.promise;
    await waitUntil(async () => {
      const row = await f.one(instance.id);
      return ["active", "locked"].includes(row.status) ? done() : pending(row);
    }, { label: "driver recovery settles while service SDK receipt is held" });
    assertEquals((await f.one(instance.id)).status, "locked");
    assertEquals((await f.one(instance.id)).reason, "NotCapable");
    assertEquals(traffic, 1);
    release.resolve();
    await waitUntil(async () => {
      const row = await f.one(instance.id);
      return row.status === "active" && traffic === 2
        ? done()
        : pending({ row, traffic });
    }, {
      label: "settled service expansion explicitly replaces narrowed driver",
    });
  } finally {
    release.resolve();
    f.manager.network.rpc = actual;
    await f.manager.runtime?.close();
    await f.close();
    await receiver.shutdown();
  }
});
