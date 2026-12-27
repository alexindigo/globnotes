// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { fromFileUrl } from "@std/path";
import { readManifest } from "../server/plugins/manifest.ts";
import { OperationError } from "../server/plugins/errors.ts";
import type { PluginRuntime } from "../server/plugins/runtime.ts";
import type { VaultServices } from "../server/vaults/services.ts";
import { backupFixture } from "./helpers/backup_fixture.ts";
import { directoryNames } from "./helpers/directory_names.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import { fixtureScope } from "./helpers/fixture_scope.ts";
import { withPluginFixture } from "./helpers/plugin_fixture.ts";
import { pluginReady } from "./helpers/plugin_ready.ts";
import {
  installPlugin,
  isPlugin,
  PluginStarts,
  renderProbe,
  setEnabled,
  startEndings,
  type StartVaults,
  until,
  withStartVaults,
} from "./helpers/plugin_start.ts";
import { done, pending, waitUntil } from "./helpers/wait.ts";
import { bounded } from "./helpers/worker_liveness.ts";

const id = "start-service", backup = "globnotes-backup";
const isService = isPlugin(id, "service.js");
const isBackup = isPlugin(backup, "service.js");
const failed = (reason: string, next: number | null, plugin = id) =>
  `plugin '${plugin}' (service) in vault 'alpha' failed: ${reason}; ${
    next === null ? "not tried again by itself" : `next attempt in ${next} s`
  }`;
const back = (attempts: string, plugin = id) =>
  `plugin '${plugin}' (service) in vault 'alpha' is running again after ${attempts}`;
/** Startup work with an effect that can be counted: one new file per run. */
const effect =
  "await ctx.fs.writeFile('sent-'+ctx.createUuid()+'.bin',new Uint8Array([65]),{expect:{kind:'absent'}});";
const sent = (root: string) =>
  directoryNames(`${root}/alpha`).filter((name) => name.startsWith("sent-"))
    .length;

function service(
  code: string,
  options: { restartSafe?: boolean; hooks?: string[] } = {},
) {
  return (instancePath: string) => {
    installPlugin(instancePath, id, {
      runtime: {
        server: "service.js",
        ...(options.restartSafe === undefined
          ? {}
          : { restartSafe: options.restartSafe }),
      },
      hooks: options.hooks ?? [],
      capabilities: {
        network: ["example.test"],
        imports: false,
        filesystem: { read: ["vault"], write: ["vault"] },
      },
    }, { "service.js": code });
  };
}
const status = (bundle: VaultServices, plugin = id) =>
  bundle.plugins.runtime!.status(plugin)!;
/** A retry is queued behind the failure it follows, so "failed" is not final. */
const comesBack = (
  runtime: Pick<PluginRuntime, "status">,
  plugin = id,
) =>
  until(
    () => runtime.status(plugin)?.status === "ready",
    `${plugin} running again`,
  );
/** What Settings is told about this plugin. */
const shown = async (bundle: VaultServices, plugin = id) =>
  (await bundle.plugins.catalog()).plugins.find((row) => row.id === plugin)!
    .failure;
const jobDone = (bundle: VaultServices) =>
  until(
    () => status(bundle).jobs[0]?.state === "succeeded",
    "the startup job",
  );
const announce =
  `export function activate(ctx){ctx.jobs.afterActivation({id:'announce'},async()=>{${effect}});}`;

/** One vault whose first service start was told to run and stayed silent. */
async function missed(f: StartVaults) {
  const { starts, activate, bundles: [alpha] } = f;
  starts.watch = starts.hold = isService;
  await activate();
  await starts.heldStarts(1);
  await pluginReady(alpha.plugins.runtime!, backup);
  starts.advance(10_000);
  // The status, its reason and the log line appear in one step.
  assertEquals([status(alpha).status, starts.about(id).length], ["failed", 1]);
  return { ...f, alpha };
}

Deno.test("service retry: startup work with an effect runs exactly once when its Worker is lost afterwards", () =>
  withStartVaults(
    ["alpha"],
    async ({ root, starts, activate, bundles: [alpha] }) => {
      starts.watch = isService;
      await activate();
      await pluginReady(alpha.plugins.runtime!, id);
      await jobDone(alpha);
      assertEquals(sent(root), 1);
      await pluginReady(alpha.plugins.runtime!, backup);
      starts.crash(starts.attempts[0]);
      starts.advance(3_600_000);
      await alpha.plugins.runtime!.settleWork(backup);
      assertEquals([starts.attempts.length, sent(root)], [1, 1]);
      assertEquals(starts.about(id), [failed("it crashed", null)]);
      assertEquals([status(alpha).status, await shown(alpha)], ["failed", {
        detail: "it crashed",
        retry: "manual",
      }]);

      // A person can still restart it, exactly as before.
      await setEnabled(alpha, id, false);
      await setEnabled(alpha, id, true);
      await pluginReady(alpha.plugins.runtime!, id);
      await jobDone(alpha);
      assertEquals([starts.attempts.length, sent(root)], [2, 2]);
    },
    service(announce),
  ));

Deno.test("service retry: activation with an effect runs exactly once when it misses the start limit", () =>
  withStartVaults(
    ["alpha"],
    async ({ root, starts, activate, bundles: [alpha] }) => {
      starts.watch = isService;
      await activate();
      await until(() => sent(root) === 1, "the effect of activation");
      await pluginReady(alpha.plugins.runtime!, backup);
      starts.advance(10_000);
      await until(() => starts.about(id).length === 1, "the missed limit");
      starts.advance(3_600_000);
      await alpha.plugins.runtime!.settleWork(backup);
      assertEquals([starts.attempts.length, sent(root), starts.about(id)], [
        1,
        1,
        [failed("it did not start in time", null)],
      ]);
    },
    service(
      `export async function activate(ctx){${effect}await new Promise(()=>{});}`,
    ),
  ));

Deno.test("service retry: a service that was told to run and did not answer counts as run", () =>
  withStartVaults(["alpha"], async (vaults) => {
    const { starts } = await missed(vaults);
    starts.advance(3_600_000);
    assertEquals([starts.attempts.length, starts.live(), starts.about(id)], [
      1,
      [],
      [failed("it did not start in time", null)],
    ]);
  }, service(announce)));

Deno.test("service retry: a service that was never told to run is started again whatever it declares", () =>
  withStartVaults(
    ["alpha"],
    async ({ root, starts, activate, bundles: [alpha] }) => {
      starts.watch = isService;
      starts.holdPrepare = [id];
      await activate();
      await until(() => starts.prepared.length === 1, "the held Worker");
      await pluginReady(alpha.plugins.runtime!, backup);
      starts.advance(10_000);
      await until(() => starts.about(id).length === 1, "the missed limit");
      assertEquals([starts.attempts.length, sent(root), starts.about(id)], [
        0,
        0,
        [failed("it did not start in time", 5)],
      ]);
      starts.holdPrepare = [];
      starts.advance(5_000);
      await comesBack(alpha.plugins.runtime!);
      await jobDone(alpha);
      starts.prepared[0].deliver(); // A late message of the finished attempt.
      assertEquals([starts.attempts.length, sent(root)], [1, 1]);
      assertEquals(starts.about(id)[1], back("1 failed attempt"));
    },
    service(announce),
  ));

Deno.test("service retry: declared startup work runs again after a loss, with growing delays", () =>
  withStartVaults(
    ["alpha"],
    async ({ root, starts, activate, bundles: [alpha] }) => {
      starts.watch = isService;
      await activate();
      const runtime = alpha.plugins.runtime!;
      for (const [round, delay] of [5, 10, 20].entries()) {
        await comesBack(runtime);
        await jobDone(alpha);
        assertEquals([starts.attempts.length, sent(root)], [
          round + 1,
          round + 1,
        ]);
        starts.crash(starts.attempts[round]);
        assertEquals(starts.live(), []);
        assertEquals(starts.about(id).at(-1), failed("it crashed", delay));
        starts.advance(delay * 1000 - 250);
        assertEquals(starts.attempts.length, round + 1);
        starts.advance(250);
      }
      await comesBack(runtime);
      await jobDone(alpha);
      // Five minutes without a loss, not ready itself, reset the delay.
      starts.advance(300_000);
      starts.crash(starts.attempts[3]);
      assertEquals(starts.about(id).at(-1), failed("it crashed", 5));
    },
    service(announce, { restartSafe: true }),
  ));

Deno.test("service retry: a save never waits for a later attempt and a pre-save plugin keeps refusing", () =>
  withStartVaults(
    ["alpha"],
    async (vaults) => {
      const { starts, alpha } = await missed(vaults);
      const origin = { origin: "external" as const };
      const refused = () =>
        bounded(
          assertRejects(
            () =>
              alpha.operations.createNote({ path: "n", content: "x" }, origin),
            OperationError,
            "required plugin guard is unavailable",
          ),
          "a refused save",
        );
      await refused();
      starts.advance(5_000);
      await starts.heldStarts(2);
      assertEquals(status(alpha).status, "starting");
      await refused();
      starts.held[1].deliver();
      await pluginReady(alpha.plugins.runtime!, id);
      assertEquals(
        (await alpha.operations.createNote({ path: "n", content: "x" }, origin))
          .content,
        "x",
      );
    },
    service(
      "export function activate(ctx){ctx.hooks.on('pre-create',()=>({}));}",
      { restartSafe: true, hooks: ["pre-create"] },
    ),
  ));

for (const [name, { replaced, end }] of Object.entries(startEndings)) {
  for (const during of ["waiting", "running"] as const) {
    Deno.test(`service retry: ${name} ends a ${during} attempt`, () =>
      withStartVaults(["alpha"], async (vaults) => {
        const f = await missed(vaults), { starts, alpha } = f;
        assertEquals(starts.about(id), [
          failed("it did not start in time", 5),
        ]);
        if (during === "running") {
          starts.advance(5_000);
          await starts.heldStarts(2);
        }
        const before = starts.attempts.length;
        await end(vaults, id, ["service.js", `${announce}// second`]);
        if (replaced) await starts.heldStarts(before + replaced);
        const old = starts.held.slice(0, before);
        assertEquals(old.filter(({ worker }) => !worker.terminated), []);
        for (const { deliver } of old) deliver(); // Late, to ended Workers.
        if (!replaced) {
          if (name === "closing the vault") {
            assertEquals([
              starts.clock.timeouts.size,
              starts.clock.intervals.size,
            ], [0, 0]);
          } else starts.advance(3_600_000);
          assertEquals([starts.attempts.length, starts.live()], [before, []]);
          return;
        }
        starts.advance(10_000); // The replacement is a new first attempt.
        await until(() => starts.about(id).length === 2, "its own failure");
        assertEquals(
          starts.about(id)[1],
          failed("it did not start in time", 5),
        );
        starts.hold = () => false;
        starts.advance(5_000);
        await comesBack(alpha.plugins.runtime!);
        assertEquals([starts.attempts.length, starts.live()], [
          before + replaced + 1,
          [starts.attempts.at(-1)],
        ]);
      }, service(announce, { restartSafe: true })));
  }
}

Deno.test("service retry: services and render plugins share the turns, and a first start does not wait", () =>
  withStartVaults(
    ["alpha"],
    async (vaults) => {
      const { starts, alpha } = await missed(vaults);
      starts.advance(5_000);
      await starts.heldStarts(2); // The service's second attempt has the turn.
      const isRender = isPlugin(renderProbe.id, "main.js");
      starts.watch = starts.hold = (message) =>
        isService(message) || isRender(message);
      const viewed = alpha.plugins.ensureStarted();
      await starts.heldStarts(3);
      assertEquals(starts.live().length, 2);
      await until(() => alpha.plugins.hosts.size === 7, "the other plugins");
      starts.advance(10_000);
      await viewed;
      await until(() => starts.about(id).length === 2, "the second failure");
      starts.advance(5_000);
      await starts.heldStarts(4); // The render plugin's second attempt.
      starts.advance(5_000); // The service is due again and waits behind it.
      await Promise.resolve();
      assertEquals([starts.attempts.length, starts.live()], [4, [
        starts.attempts[3],
      ]]);
      assertEquals(isRender(starts.attempts[3].message), true);
      starts.hold = () => false;
      starts.held[3].deliver();
      await until(() => alpha.plugins.hosts.size === 8, "the render plugin");
      await comesBack(alpha.plugins.runtime!);
    },
    service(announce, { restartSafe: true }),
  ));

Deno.test("service retry: waiting for a stuck reconcile gives the turn back", () =>
  withStartVaults(
    ["alpha"],
    async (vaults) => {
      const { starts, alpha } = await missed(vaults);
      const runtime = alpha.plugins.runtime!;
      const isRender = isPlugin(renderProbe.id, "main.js");
      starts.watch = starts.hold = (message) =>
        isService(message) || isRender(message);
      const viewed = alpha.plugins.ensureStarted();
      await starts.heldStarts(2);
      await until(() => alpha.plugins.hosts.size === 7, "the other plugins");
      const stuck = fixtureGate<void>(vaults.scope);
      runtime["reconciliation"] = stuck.promise;
      starts.advance(5_000); // The service is due: it has the turn and waits.
      await Promise.resolve();
      starts.advance(5_000); // The render plugin misses its first start...
      await viewed;
      starts.advance(4_750);
      assertEquals(starts.attempts.length, 2);
      starts.advance(250); // ...and gets the turn after the start limit.
      await starts.heldStarts(3);
      assertEquals(isRender(starts.attempts[2].message), true);
      stuck.resolve();
      starts.hold = () => false;
      starts.held[2].deliver();
      await until(() => alpha.plugins.hosts.size === 8, "the render plugin");
      await comesBack(runtime);
    },
    service(announce, { restartSafe: true }),
  ));

Deno.test("service retry: a failed start whose cleanup never ends is the plugin's own error, not a slow start", () =>
  withStartVaults(
    ["alpha"],
    async ({ starts, activate, bundles: [alpha] }) => {
      starts.watch = isService;
      await activate();
      await pluginReady(alpha.plugins.runtime!, backup);
      await until(
        () =>
          starts.gate.workers.some(({ received }) =>
            received.some(({ type }) => type === "failing")
          ),
        "the failure reported before cleanup",
      );
      starts.advance(10_000);
      starts.advance(3_600_000);
      assertEquals([starts.attempts.length, starts.about(id)], [1, [
        failed("its own code failed", null),
      ]]);
    },
    service(
      "export function activate(ctx){ctx.register(()=>new Promise(()=>{}));throw new Error('own');}",
      { restartSafe: true },
    ),
  ));

Deno.test("service retry: a render comeback does not end a permission reload whose service is still down", () =>
  withStartVaults(
    ["alpha"],
    async ({ starts, activate, approve, bundles: [alpha] }) => {
      const runtime = alpha.plugins.runtime!;
      const isRender = isPlugin(id, "main.js");
      await activate();
      await pluginReady(runtime, id);
      await pluginReady(runtime, backup);
      await alpha.plugins.ensureStarted();
      const reload = async () =>
        (await alpha.pluginNetwork.view(id)).reload.state;
      starts.hold = isService;
      await approve(alpha, id, "example.test");
      await starts.heldStarts(1);
      starts.advance(10_000);
      await until(() => status(alpha).status === "failed", "the service down");
      await waitUntil(
        async () =>
          await reload() === "failed" ? done() : pending(await reload()),
        { label: "the failed permission reload" },
      );
      starts.hold = isRender;
      const viewed = alpha.plugins.ensureStarted();
      await starts.heldStarts(2);
      starts.advance(10_000);
      await viewed;
      starts.hold = () => false;
      starts.advance(5_000);
      await until(() => alpha.plugins.hosts.has(id), "the render half back");
      assertEquals([status(alpha).status, await reload()], [
        "failed",
        "failed",
      ]);
      await setEnabled(alpha, id, false);
      await setEnabled(alpha, id, true);
      await pluginReady(runtime, id);
    },
    (instancePath) => {
      service("export function activate(){}")(instancePath);
      Deno.writeTextFileSync(
        `${instancePath}/plugins/${id}/main.js`,
        renderProbe.code(),
      );
    },
  ));

Deno.test("service retry: the service's own error is one attempt and one line even when declared safe", () =>
  withStartVaults(["alpha"], async ({ starts, activate, bundles: [alpha] }) => {
    starts.watch = isService;
    await activate();
    await until(() => starts.about(id).length === 1, "the failure");
    await pluginReady(alpha.plugins.runtime!, backup);
    starts.advance(3_600_000);
    assertEquals([starts.attempts.length, starts.about(id)], [1, [
      failed("its own code failed", null),
    ]]);
    assertEquals(starts.lines.filter((line) => line.includes("private")), []);
  }, service("throw new Error('private setting');", { restartSafe: true })));

const origin = { origin: "external" as const };
const save = (bundle: VaultServices, from: string, to: string) =>
  bundle.operations.updateNote(
    "n",
    { base: { kind: "text", content: from }, newContent: to },
    "none",
    origin,
  );
const backups = (root: string) =>
  directoryNames(`${root}/alpha`).filter((name) => name.endsWith(".bak"))
    .map((name) => [name, Deno.readTextFileSync(`${root}/alpha/${name}`)]);

Deno.test("service retry: backup that starts too slowly comes back and the next save keeps the replaced text", () =>
  withStartVaults(
    ["alpha"],
    async ({ root, starts, activate, bundles: [alpha] }) => {
      const runtime = alpha.plugins.runtime!;
      starts.watch = starts.hold = isBackup;
      await activate();
      await starts.heldStarts(1);
      starts.advance(10_000);
      await until(() => starts.about(backup).length === 1, "the missed limit");
      assertEquals(starts.about(backup), [
        failed("it did not start in time", 5, backup),
      ]);
      await alpha.operations.createNote({ path: "n", content: "one" }, origin);
      await save(alpha, "one", "two");
      assertEquals(backups(root), []);
      assertEquals(await shown(alpha, backup), {
        detail: "it did not start in time",
        retry: "scheduled",
      });
      starts.hold = () => false;
      starts.advance(5_000);
      await comesBack(runtime, backup);
      assertEquals(await shown(alpha, backup), undefined);
      assertEquals(starts.about(backup)[1], back("1 failed attempt", backup));
      await save(alpha, "two", "three");
      await runtime.settleWork(backup);
      assertEquals(backups(root), [["n.md.0.bak", "two"]]);
    },
  ));

for (const at of ["before", "after"] as const) {
  Deno.test(`service retry: backup lost ${at} publishing a version neither loses nor doubles it`, () =>
    fixtureScope(async (scope) => {
      const starts = new PluginStarts(scope);
      starts.watch = isBackup;
      const entered = fixtureGate(scope), release = fixtureGate(scope);
      let armed = false;
      const b = await backupFixture({
        scheduler: starts.clock,
        fault: async (method, args, boundary) => {
          if (
            armed && boundary === at && method === "fs.writeFile" &&
            String(args[0]).endsWith(".0.bak")
          ) {
            armed = false;
            entered.resolve();
            await release.promise;
          }
        },
      });
      try {
        await b.create("n", "A");
        await b.save("n", "B");
        await b.status();
        armed = true;
        await b.save("n", "C");
        await bounded(entered.promise, "the held publication");
        starts.crash(starts.attempts[0]);
        release.resolve();
        starts.advance(5_000);
        await comesBack(b.runtime, backup);
        const { pendingRecovery, failed } = await b.status();
        assertEquals([pendingRecovery, failed, starts.attempts.length], [
          false,
          0,
          2,
        ]);
        const ring = () =>
          directoryNames(b.fixture.vault).filter((name) =>
            name.endsWith(".bak")
          ).map((name) => Deno.readTextFileSync(`${b.fixture.vault}/${name}`));
        assertEquals(ring(), ["B", "A"]);
        await b.save("n", "D");
        await b.status();
        assertEquals(ring(), ["C", "B"]);
      } finally {
        release.resolve();
        await b.close();
      }
    }));
}

Deno.test("manifest: runtime.restartSafe is an optional boolean of a service", () =>
  withPluginFixture(async ({ install }) => {
    const manifest = async (runtime: Record<string, unknown>) =>
      readManifest(
        await install("declared", { runtime }, {
          "service.js": "export function activate(){}",
          "browser.js": "export function activate(){}",
        }),
      ).runtime;
    assertEquals(await manifest({ server: "service.js" }), {
      server: "service.js",
    });
    for (const restartSafe of [true, false]) {
      assertEquals(await manifest({ server: "service.js", restartSafe }), {
        server: "service.js",
        restartSafe,
      });
    }
    for (const restartSafe of ["true", 1, null]) {
      await assertRejects(
        () => manifest({ server: "service.js", restartSafe }),
        Error,
        "runtime.restartSafe must be true or false",
      );
    }
    await assertRejects(
      () => manifest({ client: "browser.js", restartSafe: true }),
      Error,
      "runtime.restartSafe requires runtime.server",
    );
  }));

Deno.test("update from v3.1.2: backup keeps its switch, settings and permissions and asks for nothing", () =>
  withStartVaults(
    ["alpha"],
    async ({ root, instancePath, activate, bundles: [alpha], starts }) => {
      const override = `${instancePath}/plugins/${backup}`;
      const old = alpha.plugins.installed.current(backup)!;
      assertEquals([old.dir, old.manifest!.runtime.restartSafe], [
        override,
        undefined,
      ]);
      await activate();
      const runtime = alpha.plugins.runtime!, [page] = old.manifest!.settings;
      await pluginReady(runtime, backup);
      await runtime.settleWork(backup);
      const store = alpha.pluginData.forPlugin(backup);
      const before = await store.page(page);
      await store.savePage(
        page,
        { retention: 5, basePath: "" },
        before.revision,
        before.sourceKey,
      );
      const master = await alpha.pluginNetwork.view(backup);
      await alpha.pluginNetwork.controls(backup, {
        revision: master.revision,
        signature: master.signature,
        requestSourceKey: master.requestSourceKey,
        requestSourceRevision: master.requestSourceRevision,
        allowNetwork: true,
        approvedNetwork: [],
        approvedImports: [],
      });
      const consent = async () => {
        const view = await alpha.pluginNetwork.view(backup);
        return [
          view.allowNetwork,
          view.approvedNetwork,
          view.approvedImports,
          view.pendingRequests,
        ];
      };
      const settled = await consent();
      assertEquals(settled, [true, [], [], []]);

      // The update: the same plugin id now selects the shipped code.
      Deno.removeSync(override, { recursive: true });
      const next = alpha.plugins.installed.current(backup)!;
      assert(next.fingerprint !== old.fingerprint);
      assertEquals(next.manifest!.runtime.restartSafe, true);
      await until(
        () =>
          runtime.status(backup)?.generation != null &&
          runtime.status(backup)?.status === "ready",
        "the updated backup service",
      );
      const row = (await alpha.plugins.catalog()).plugins.find((plugin) =>
        plugin.id === backup
      )!;
      assertEquals([row.enabled, row.status], [true, "ready"]);
      assertEquals(await consent(), settled);
      assertEquals(
        (await store.page(page)).values,
        { retention: 5, basePath: "" },
      );
      await alpha.operations.createNote({ path: "n", content: "one" }, origin);
      await save(alpha, "one", "two");
      await runtime.settleWork(backup);
      assertEquals(backups(root), [["n.md.0.bak", "one"]]);
      assertEquals(starts.about(backup), []);
    },
    (instancePath) => {
      // v3.1.2's code: the shipped files without the new declaration.
      const source = fromFileUrl(
        new URL("../plugins/globnotes-backup", import.meta.url),
      );
      const copy = (from: string, to: string) => {
        Deno.mkdirSync(to, { recursive: true });
        for (const name of directoryNames(from)) {
          if (Deno.statSync(`${from}/${name}`).isDirectory) {
            copy(`${from}/${name}`, `${to}/${name}`);
          } else Deno.copyFileSync(`${from}/${name}`, `${to}/${name}`);
        }
      };
      const dir = `${instancePath}/plugins/${backup}`;
      copy(source, dir);
      const text = Deno.readTextFileSync(`${dir}/manifest.json`);
      const previous = text.replace(', "restartSafe": true', "");
      assert(previous !== text);
      Deno.writeTextFileSync(`${dir}/manifest.json`, previous);
    },
  ));
