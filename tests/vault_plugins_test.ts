// SPDX-License-Identifier: LGPL-3.0-only
/** Whose code each vault runs: two vaults on one server, with real Workers. */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { dirname } from "@std/path";
import { PublicationRecoveryRequired } from "../server/config/file_store.ts";
import { openSharedPlugins } from "../server/plugins/catalog.ts";
import { PluginContractError } from "../server/plugins/contracts.ts";
import type { PluginPolicy } from "../server/plugins/data.ts";
import type { SourceVersionReader } from "../server/plugins/source_versions.ts";
import { VaultPlugins } from "../server/plugins/vault_plugins.ts";
import type { VaultServices } from "../server/vaults/services.ts";
import { driverDeclaration, minimalDriver } from "./helpers/driver_fixture.ts";
import { observeDurability } from "./helpers/durability.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import {
  fixtureApiOrigin,
  withPluginFixture,
} from "./helpers/plugin_fixture.ts";
import { pluginPackage } from "./helpers/plugin_package.ts";
import { pluginReady, renderPluginsReady } from "./helpers/plugin_ready.ts";
import {
  installPlugin,
  setEnabled,
  type StartVaults,
  until,
  withServerStarts,
  withStartVaults,
} from "./helpers/plugin_start.ts";
import { done, pending, waitUntil } from "./helpers/wait.ts";

const ID = "shared-probe";
const HOST = "example.test";
const code = (version: string) => ({
  "main.js": `export const getSelectors = () => [];
    export const parseNode = () => ${JSON.stringify(version)};`,
  "app.js": `export const version = ${JSON.stringify(version)};`,
  "driver.js": minimalDriver,
  "endpoints/get.js": "export default () => ({ status: 200 });",
  "service.js": `export function activate(ctx) {
    ctx.commands.register({ id: "version", label: "Version", target: "server" },
      async () => ({
        version: ${JSON.stringify(version)},
        message: (await ctx.settings.read()).values.options.message,
        net: (await Deno.permissions.query({ name: "net", host: "${HOST}" })).state,
      }));
    ctx.hooks.on("pre-create", ({ path }) =>
      path === "blocked" ? { cancel: true, reason: ${
    JSON.stringify(version)
  } } : undefined);
  }`,
});
const manifest = {
  runtime: { server: "service.js", client: "app.js" },
  hooks: ["pre-create"],
  driver: { ...driverDeclaration, secrets: [] },
  capabilities: { network: [HOST], imports: false },
  settings: [{
    id: "options",
    label: "Options",
    renderer: { kind: "declarative-v1", version: 1 },
    fields: [{
      key: "message",
      label: "Message",
      type: "text",
      default: "default",
    }],
  }],
};
const probe = (version: string) =>
  pluginPackage(ID, version, { manifest, files: code(version) });

const create = (bundle: VaultServices, path: string) =>
  bundle.operations.createNote(
    { path, content: "" },
    fixtureApiOrigin(bundle.lifecycle),
  );
const guardRefusal = async (bundle: VaultServices, path = "blocked") => {
  const error = await assertRejects(() => create(bundle, path));
  return [
    Reflect.get(error as object, "code"),
    (error as Error).message,
  ];
};
const command = (bundle: VaultServices) =>
  bundle.plugins.runtime!.invokeCommand(ID, "version", {});
const row = async (bundle: VaultServices) =>
  (await bundle.plugins.catalog()).plugins.find(({ id }) => id === ID);
const policyFile = (bundle: VaultServices) =>
  Deno.readTextFileSync(`${bundle.config.statePath}/plugins.json`);

async function running(bundle: VaultServices): Promise<void> {
  await pluginReady(bundle.plugins.runtime!, ID);
  await renderPluginsReady(bundle.plugins, [ID]);
}
/** The approval reached the running Workers. */
const approved = (bundle: VaultServices) =>
  waitUntil(async () => {
    const { reload } = await bundle.pluginNetwork.view(ID);
    return reload.state === "ready" ? done() : pending(reload);
  }, { label: "network approval" });
/** One configured sync target of the probe, on. */
function addPeer(bundle: VaultServices): string {
  const peer = bundle.drivers.peers.create(ID, "Probe");
  bundle.drivers.peers.update(peer.id, peer.revision, {
    ...peer,
    enabled: true,
  });
  return peer.id;
}
/** The exact Workers and sync source a vault runs for the probe. */
const owners = (bundle: VaultServices) => ({
  service: bundle.plugins.runtime!.status(ID)?.generation,
  render: bundle.plugins.hosts.get(ID)?.generations,
  sync: bundle.drivers.ownerSources(ID).map(({ codeFingerprint }) =>
    codeFingerprint
  ),
  epoch: bundle.plugins.driverOwner(ID).epoch,
});

Deno.test("vault plugins: publishing turns nothing on, in open, closed and later vaults", () =>
  withServerStarts(["alpha", "beta"], [async (f) => {
    const { bundles: [alpha, beta], services, ids } = f;
    await f.activate();
    await services.closeVault(ids[1]);
    const notices: string[] = [];
    alpha.lifecycle.subscribeInvalidation((domain) =>
      void notices.push(domain)
    );
    const { fingerprint } = await f.publish(alpha, probe("1.0.0"));
    assertEquals(notices, ["settings"]);
    assertEquals(alpha.plugins.policy.selection().automatic, true);
    assertEquals(
      services.sourceVersions.snapshot().map(({ id, versions }) => [
        id,
        versions.map((version) => version.fingerprint),
      ]),
      [[ID, [fingerprint]]],
    );
    const reopened = await services.open(ids[1]);
    assert(reopened && reopened !== beta);
    await services.activate(ids[1]);
    for (const bundle of [alpha, reopened]) {
      const { metadata } = bundle.plugins.policy.selection();
      await bundle.plugins.policy.setAutoEnable(true, metadata, () => {});
      assertEquals(bundle.plugins.installed.current(ID), undefined);
      assertEquals(await row(bundle), undefined);
    }
  }, async ({ bundles, activate }) => {
    await activate();
    for (const bundle of bundles) assertEquals(await row(bundle), undefined);
  }]));

Deno.test("vault plugins: code a vault did not accept has no presence in it and cannot be turned on", () =>
  withStartVaults(["alpha", "beta"], async (f) => {
    const [alpha, beta] = f.bundles;
    await f.activate();
    const { fingerprint } = await f.publish(alpha, probe("1.0.0"));
    await f.accept(alpha, ID, fingerprint);
    await running(alpha);
    const peers = f.bundles.map(addPeer);
    await Promise.all(f.bundles.map(({ drivers }) => drivers.reconcile()));
    const presence = async (bundle: VaultServices) => {
      const { plugins, drivers, pluginNetwork } = bundle;
      const runtime = plugins.runtime!;
      const listed = async (catalog: Promise<{ plugins: { id: string }[] }>) =>
        (await catalog).plugins.some(({ id }) => id === ID);
      const settings = () => {
        try {
          return pluginNetwork.settingsSchema(ID).map(({ id }) => id);
        } catch (error) {
          return (error as PluginContractError).code;
        }
      };
      return {
        admin: await listed(plugins.catalog()),
        reader: await listed(Promise.resolve(plugins.readerCatalog())),
        settings: settings(),
        commands: runtime.commands().filter(({ pluginId }) => pluginId === ID)
          .map(({ id }) => id),
        endpoints: runtime.endpointDescriptors(ID).length,
        browser: plugins.getModule(ID, "application") !== null,
        render: plugins.hosts.has(ID),
        driver: (await drivers.view()).plugins.some(({ id }) => id === ID),
        blocks: runtime.status(ID) !== null,
      };
    };
    assertEquals(await presence(alpha), {
      admin: true,
      reader: true,
      settings: ["options"],
      commands: ["version"],
      endpoints: 1,
      browser: true,
      render: true,
      driver: true,
      blocks: true,
    });
    assertEquals(await presence(beta), {
      admin: false,
      reader: false,
      settings: "plugin_settings_schema_conflict",
      commands: [],
      endpoints: 0,
      browser: false,
      render: false,
      driver: false,
      blocks: false,
    });
    assertEquals(
      (await beta.drivers.view()).instances.map(({ id, reason }) => [
        id,
        reason,
      ]),
      [[peers[1], "plugin_disabled"]],
    );
    await create(beta, "blocked");
    assertEquals(await guardRefusal(alpha), ["plugin_cancelled", "1.0.0"]);

    const before = beta.plugins.policy.selection();
    const error = await assertRejects(
      () => beta.plugins.policy.setEnabled(ID, true, before.metadata, () => {}),
      PluginContractError,
    );
    assertEquals(error.code, "plugin_not_accepted");
    assertEquals(beta.plugins.policy.selection(), before);
  }));

Deno.test("vault plugins: accepting 2.0 in one vault stops its 1.0 owners first and leaves the other vault alone", () =>
  withStartVaults(["alpha", "beta"], async (f) => {
    const [alpha, beta] = f.bundles;
    f.bundles.forEach(addPeer);
    await f.activate();
    const first = await f.publish(alpha, probe("1.0.0"));
    for (const [index, bundle] of f.bundles.entries()) {
      await f.accept(bundle, ID, first.fingerprint);
      await running(bundle);
      const [page] = bundle.pluginNetwork.settingsSchema(ID);
      const store = bundle.pluginData.forPlugin(ID);
      const { revision, sourceKey } = await store.page(page);
      await store.savePage(
        page,
        { message: `message-${index}` },
        revision,
        sourceKey,
      );
      await f.approve(bundle, ID, HOST);
      await approved(bundle);
      await running(bundle);
      await until(
        () => bundle.drivers.ownerSources(ID).length === 1,
        "sync owner",
      );
    }
    const before = f.bundles.map(owners);
    const hosts = f.bundles.map(({ plugins }) => plugins.hosts.get(ID)!);
    const second = await f.publish(alpha, probe("2.0.0"), "1.0.0");
    assertEquals(f.bundles.map(owners), before);

    // Everything the vault ran is gone when the policy names 2.0, before any
    // 2.0 Worker gets a start message.
    f.starts.watch = ({ pluginUrl, serviceUrl }: {
      pluginUrl?: string;
      serviceUrl?: string;
    }) => `${pluginUrl}${serviceUrl}`.includes(`/${ID}/`);
    const { policy } = alpha.plugins;
    const read = policy.read.bind(policy);
    const seen: unknown[] = [];
    policy.read = async () => {
      seen.push([
        policy.selection().policy.accepted?.[ID].fingerprint,
        hosts[0].available,
        owners(alpha),
        f.starts.attempts.length,
      ]);
      return await read();
    };
    await f.accept(alpha, ID, second.fingerprint);
    policy.read = read;
    assertEquals(seen, [[second.fingerprint, false, {
      service: null,
      render: undefined,
      sync: [],
      epoch: before[0].epoch + 1,
    }, 0]]);

    await running(alpha);
    assertEquals(await command(alpha), {
      version: "2.0.0",
      message: "message-0",
      net: "prompt",
    });
    assertEquals(await guardRefusal(alpha), ["plugin_cancelled", "2.0.0"]);
    // New code of an accepted plugin has no network until it is approved.
    const view = await alpha.pluginNetwork.view(ID);
    assertEquals([view.approvedNetwork, view.effectiveNetwork], [[], []]);
    await f.approve(alpha, ID, HOST);
    await approved(alpha);
    await running(alpha);
    assertEquals(
      (await command(alpha) as { net: string }).net,
      "granted",
    );

    assertEquals(owners(beta), before[1]);
    assertEquals(hosts[1].available, true);
    assertEquals(await command(beta), {
      version: "1.0.0",
      message: "message-1",
      net: "granted",
    });
    assertEquals(await guardRefusal(beta), ["plugin_cancelled", "1.0.0"]);
    assertEquals(
      f.bundles.map(({ plugins }) => [
        plugins.getModule(ID, "application"),
        plugins.readerCatalog().plugins.find(({ id }) => id === ID)
          ?.sourceGeneration,
      ]),
      [
        [code("2.0.0")["app.js"], second.fingerprint],
        [code("1.0.0")["app.js"], first.fingerprint],
      ],
    );
  }));

Deno.test("vault plugins: an operator folder wins in every vault and its removal brings the accepted version back", () =>
  withStartVaults(["alpha", "beta"], async (f) => {
    const [alpha, beta] = f.bundles;
    await f.activate();
    const { fingerprint } = await f.publish(alpha, probe("1.0.0"));
    await f.accept(alpha, ID, fingerprint);
    await running(alpha);
    const dir = installPlugin(f.instancePath, ID, {
      version: "9.0.0",
      runtime: { server: "service.js" },
    }, {
      "service.js": code("9.0.0")["service.js"].replace(/ctx\.hooks[^]*$/, "}"),
    });
    // Beta's read notices the folder; alpha retires its accepted version too.
    beta.plugins.installed.current(ID);
    assertEquals(alpha.plugins.runtime!.status(ID)?.generation, null);
    const kinds = () =>
      f.bundles.map(({ plugins }) =>
        plugins.installed.current(ID)?.origin.kind
      );
    assertEquals(kinds(), ["folder", "folder"]);
    await pluginReady(alpha.plugins.runtime!, ID);
    await create(alpha, "blocked");
    // The automatic switch leaves the accepted ID out while the folder wins.
    await alpha.plugins.policy.setAutoEnable(
      false,
      alpha.plugins.policy.selection().metadata,
      () => {},
    );
    const { enabled = [], disabled = [] } = alpha.plugins.policy.selection()
      .policy;
    assertEquals([enabled.includes(ID), disabled.includes(ID)], [false, false]);

    Deno.removeSync(dir, { recursive: true });
    beta.plugins.installed.current(ID);
    assertEquals(kinds(), ["source", undefined]);
    await running(alpha);
    assertEquals((await row(alpha))?.enabled, true);
    assertEquals(
      (await command(alpha) as { version: string }).version,
      "1.0.0",
    );
    Deno.removeSync(`${alpha.config.notesPath}/blocked.md`);
    assertEquals(await guardRefusal(alpha), ["plugin_cancelled", "1.0.0"]);
  }));

for (const loss of ["missing", "damaged"] as const) {
  Deno.test(`vault plugins: a ${loss} accepted version fails closed, still guards saves, and works again after a repair`, () => {
    let fingerprint = "";
    return withServerStarts(["alpha", "beta"], [async (f) => {
      const [alpha] = f.bundles;
      await f.activate();
      ({ fingerprint } = await f.publish(alpha, probe("1.0.0")));
      await f.accept(alpha, ID, fingerprint);
      await running(alpha);
      const { dir } = alpha.plugins.installed.current(ID)!;
      if (loss === "missing") {
        Deno.removeSync(dirname(dir), { recursive: true });
      } else Deno.writeTextFileSync(`${dir}/app.js`, "// damaged");
    }, async (f) => {
      const [alpha, beta] = f.bundles;
      await f.activate();
      await until(
        () => alpha.plugins.runtime!.status(ID)?.status === "failed",
        "failed plugin listed",
      );
      const entry = await row(alpha);
      assertEquals(
        [
          entry?.enabled,
          entry?.status,
          entry?.blocking,
          entry?.client,
          "sourceGeneration" in (entry ?? {}),
        ],
        [true, "failed", { active: true, actions: ["create"] }, false, false],
      );
      assertEquals(await guardRefusal(alpha, "any"), [
        "plugin_guard_failed",
        "required plugin guard is unavailable",
      ]);
      await create(beta, "any");
      const beforeBeta = beta.plugins.installed.revision;
      const policy = policyFile(alpha);

      await f.publish(beta, probe("1.0.0"), "1.0.0");
      await running(alpha);
      assertEquals(
        (await command(alpha) as { version: string }).version,
        "1.0.0",
      );
      await create(alpha, "any");
      assertEquals(policyFile(alpha), policy);
      assertEquals(beta.plugins.installed.revision, beforeBeta);
    }]);
  });
}

Deno.test("vault plugins: an accepted version this server never had is used once it is stored", () =>
  withServerStarts(["alpha"], [async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const { fingerprint } = await f.publish(alpha, probe("1.0.0"));
    await f.accept(alpha, ID, fingerprint);
    await running(alpha);
    // The vault's own files moved here; the other server's stored code did not.
    await f.services.close();
    Deno.removeSync(`${f.instancePath}/plugin-versions.json`);
    Deno.removeSync(`${f.instancePath}/.plugin-versions`, { recursive: true });
  }, async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    await until(
      () => alpha.plugins.runtime!.status(ID)?.status === "failed",
      "missing plugin listed",
    );
    const entry = alpha.plugins.installed.current(ID);
    assertEquals(
      [entry?.origin, entry?.hooks, entry?.diagnostic?.code],
      [{ kind: "source" }, ["pre-create"], "plugin_version_missing"],
    );
    assertStrictEquals(alpha.plugins.installed.current(ID), entry);
    assertEquals(await guardRefusal(alpha, "any"), [
      "plugin_guard_failed",
      "required plugin guard is unavailable",
    ]);
    const policy = policyFile(alpha);
    await f.publish(alpha, probe("1.0.0"));
    await running(alpha);
    await create(alpha, "any");
    assertEquals(policyFile(alpha), policy);
  }]));

Deno.test("vault plugins: after recovery-required running plugins and lists go on, accepting is refused", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const first = await f.publish(alpha, probe("1.0.0"));
    await f.accept(alpha, ID, first.fingerprint);
    await running(alpha);
    const before = owners(alpha);
    const record = `${Deno.realPathSync(f.instancePath)}/plugin-versions.json`;
    const second = await observeDurability(async (_events, failSync) => {
      failSync(record, "file");
      return await f.publish(alpha, probe("2.0.0"), "1.0.0");
    });
    assertEquals([second.state, second.committed], ["recovery-required", true]);
    const policy = policyFile(alpha);
    for (const { fingerprint } of [first, second]) {
      await assertRejects(
        () => f.accept(alpha, ID, fingerprint),
        PublicationRecoveryRequired,
      );
    }
    assertEquals(policyFile(alpha), policy);
    assertEquals(owners(alpha), before);
    assertEquals((await row(alpha))?.version, "1.0.0");
    assertEquals(
      (await command(alpha) as { version: string }).version,
      "1.0.0",
    );
  }));

/** One fact that changes while an accept of 2.0 waits for the commit gate. */
const acceptRefusals: Record<string, {
  change(f: StartVaults, fingerprint: string): unknown;
  error: unknown[];
}> = {
  "the policy changed": {
    change: ({ bundles: [{ config }] }) => {
      const file = `${config.statePath}/plugins.json`;
      Deno.writeTextFileSync(file, `${Deno.readTextFileSync(file)} `);
    },
    error: [PluginContractError, "plugin_policy_conflict"],
  },
  "Admin rights were revoked": {
    change: ({ bundles: [{ identity: { vault: { acl } } }] }) =>
      acl.save(
        { everybody: "edit", grants: {} },
        acl.capture(),
        { updateId: crypto.randomUUID(), actorId: null },
      ),
    error: [Error, "operation_conflict"],
  },
  "an operator placed a folder": {
    change: ({ instancePath }) =>
      installPlugin(instancePath, ID, {}, { "client.js": "export {};" }),
    error: [PluginContractError, "plugin_folder_exists"],
  },
};
for (const [name, { change, error }] of Object.entries(acceptRefusals)) {
  Deno.test(`vault plugins: a waiting accept is refused when ${name}`, () =>
    withStartVaults(["alpha"], async (f) => {
      const [alpha] = f.bundles;
      await f.activate();
      const first = await f.publish(alpha, probe("1.0.0"));
      await f.accept(alpha, ID, first.fingerprint);
      const second = await f.publish(alpha, probe("2.0.0"), "1.0.0");
      const entered = fixtureGate(f.scope), release = fixtureGate(f.scope);
      const held = alpha.lifecycle.gate.run(async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      const run = alpha.lifecycle.gate.run.bind(alpha.lifecycle.gate);
      const waiting = fixtureGate(f.scope);
      alpha.lifecycle.gate.run = (task) => {
        waiting.resolve();
        return run(task);
      };
      const accepting = assertRejects(
        () => f.accept(alpha, ID, second.fingerprint),
      );
      await waiting.promise;
      change(f, second.fingerprint);
      const policy = policyFile(alpha);
      release.resolve();
      await held;
      const refused = await accepting;
      assertEquals(
        [
          refused instanceof (error[0] as typeof Error),
          Reflect.get(
            refused as object,
            "code",
          ),
        ],
        [true, error[1]],
      );
      assertEquals(policyFile(alpha), policy);
    }));
}

Deno.test("vault plugins: accepting with a stale policy, an unstored or a damaged version changes nothing", () => {
  let damaged = "";
  return withServerStarts(["alpha"], [async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    ({ fingerprint: damaged } = await f.publish(alpha, probe("1.0.0")));
    await f.publish(alpha, probe("2.0.0"), "1.0.0");
    const [{ versions: [{ folder }] }] = f.services.sourceVersions.snapshot();
    Deno.writeTextFileSync(
      `${f.instancePath}/.plugin-versions/${folder}/${ID}/app.js`,
      "// damaged",
    );
  }, async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const [{ versions }] = f.services.sourceVersions.snapshot();
    const second = versions.at(-1)!.fingerprint;
    const { metadata } = alpha.plugins.policy.selection();
    await alpha.plugins.policy.setAutoEnable(true, metadata, () => {});
    const policy = policyFile(alpha);
    const refusal = async (work: () => Promise<unknown>) =>
      (await assertRejects(work, PluginContractError)).code;
    assertEquals(
      [
        await refusal(() => f.accept(alpha, ID, "0".repeat(64))),
        await refusal(() => f.accept(alpha, ID, damaged)),
        await refusal(() =>
          alpha.plugins.accept(ID, second, metadata, () => {})
        ),
      ],
      [
        "plugin_version_missing",
        "plugin_version_damaged",
        "plugin_policy_conflict",
      ],
    );
    assertEquals(policyFile(alpha), policy);
  }]);
});

Deno.test("vault plugins: a listing that waits never retires the version accepted meanwhile", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const first = await f.publish(alpha, probe("1.0.0"));
    await f.accept(alpha, ID, first.fingerprint);
    await running(alpha);
    const second = await f.publish(alpha, probe("2.0.0"), "1.0.0");
    const { network } = alpha.plugins;
    const view = network.view.bind(network);
    const entered = fixtureGate(f.scope), release = fixtureGate(f.scope);
    network.view = async (...args) => {
      entered.resolve();
      await release.promise;
      return await view(...args);
    };
    const listing = alpha.plugins.catalog();
    await entered.promise;
    network.view = view;
    await f.accept(alpha, ID, second.fingerprint);
    await running(alpha);
    const before = owners(alpha);
    release.resolve();
    const listed = (await listing).plugins.find(({ id }) => id === ID);
    assertEquals(listed?.version, "1.0.0");
    assertEquals(owners(alpha), before);
    assertEquals(
      (await command(alpha) as { version: string }).version,
      "2.0.0",
    );
  }));

Deno.test("vault plugins: turning an accepted version off and on keeps the version and ignores the automatic switch", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const { fingerprint } = await f.publish(alpha, probe("1.0.0"));
    await f.accept(alpha, ID, fingerprint);
    await running(alpha);
    await setEnabled(alpha, ID, false);
    assertEquals((await row(alpha))?.enabled, false);
    await create(alpha, "blocked");
    await setEnabled(alpha, ID, true);
    await running(alpha);
    const { policy } = alpha.plugins.policy.selection();
    assertEquals(
      [policy.accepted, policy.enabled, policy.disabled],
      [{ [ID]: { fingerprint, guards: ["pre-create"] } }, undefined, []],
    );
    // Accepting a version the vault turned off turns it on.
    await setEnabled(alpha, ID, false);
    await f.accept(alpha, ID, fingerprint);
    await running(alpha);
    assertEquals((await row(alpha))?.enabled, true);
  }));

Deno.test("vault plugins: ordinary reads do not read an accepted version's files again", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const { fingerprint } = await f.publish(alpha, probe("1.0.0"));
    await f.accept(alpha, ID, fingerprint);
    await running(alpha);
    const read = Deno.readFileSync;
    const reads: string[] = [];
    try {
      Deno.readFileSync = (file) => {
        if (String(file).includes("/.plugin-versions/")) {
          reads.push(String(file));
        }
        return read(file);
      };
      await alpha.plugins.catalog();
      alpha.plugins.readerCatalog();
      alpha.plugins.driverOwner(ID);
      alpha.plugins.installed.lease(ID).assertCurrent();
      await alpha.pluginNetwork.view(ID);
      assertEquals(reads, []);
    } finally {
      Deno.readFileSync = read;
    }
  }));

/** The list alone, over real shared code and chosen stored versions. */
function withList(
  body: (f: {
    list: VaultPlugins;
    policy: PluginPolicy;
    changes: (readonly string[])[];
    builtIn(id: string, text?: string): Promise<string>;
    folder(id: string, text?: string): Promise<string>;
    readShared(id: string): void;
    sibling(select: () => PluginPolicy): VaultPlugins;
  }) => Promise<void>,
): Promise<void> {
  return withPluginFixture(async ({ root, statePath }) => {
    const shared = openSharedPlugins({
      bundledRoot: `${root}/built-in`,
      operatorRoot: `${statePath}/plugins`,
      admission: { assertCurrent() {} },
      reads: { assertCurrent() {} },
    });
    const entry = (id: string, fingerprint: string) =>
      Object.freeze({
        id,
        origin: { kind: "source" as const },
        dir: `/stored/${id}`,
        identity: fingerprint,
        fingerprint,
        hooks: [],
        manifest: { id } as never,
      });
    const stored = new Map<string, ReturnType<typeof entry>>();
    const versions: SourceVersionReader = {
      has: () => true,
      get(id, fingerprint) {
        const key = `${id} ${fingerprint}`;
        const known = stored.get(key) ?? entry(id, fingerprint);
        stored.set(key, known);
        return known;
      },
      assertSettled() {},
      subscribe: () => () => {},
    };
    const policy: PluginPolicy = {};
    const listOf = (select: () => PluginPolicy) => {
      const list = new VaultPlugins(shared.reader, versions, () => ({
        policy: select(),
        automatic: true,
        metadata: {
          revision: 0,
          signature: "",
          effectiveAutoEnable: true,
          autoEnableSource: "default",
        },
      }));
      list.follow(() => {});
      return list;
    };
    const list = listOf(() => policy);
    const changes: (readonly string[])[] = [];
    list.subscribe((ids) => void changes.push(ids));
    const write = async (parent: string, id: string, text = "") => {
      const dir = `${parent}/${id}`;
      await Deno.mkdir(dir, { recursive: true });
      await Deno.writeTextFile(`${dir}/manifest.json`, JSON.stringify({ id }));
      await Deno.writeTextFile(`${dir}/client.js`, `// ${text}`);
      return dir;
    };
    await body({
      list,
      policy,
      changes,
      builtIn: (id, text) => write(`${root}/built-in`, id, text),
      folder: (id, text) => write(`${statePath}/plugins`, id, text),
      readShared: (id) => void shared.reader.installed.current(id),
      sibling: listOf,
    });
  });
}
const accepted = (version: string) => ({
  fingerprint: version.repeat(64),
  guards: [],
});

Deno.test("vault plugin list: folder, then accepted version, then built-in plugin, then nothing", () =>
  withList(async ({ list, policy, builtIn, folder }) => {
    const kind = () => list.current("probe")?.origin.kind;
    assertEquals(kind(), undefined);
    await builtIn("probe");
    assertEquals(kind(), "built-in");
    policy.accepted = { probe: accepted("1") };
    assertEquals(kind(), "source");
    const dir = await folder("probe");
    assertEquals(kind(), "folder");
    await Deno.remove(dir, { recursive: true });
    assertEquals(kind(), "source");
    policy.accepted = {};
    assertEquals(kind(), "built-in");
  }));

Deno.test("vault plugin list: an old lease stays invalid when the same code returns", () =>
  withList(async ({ list, policy, folder }) => {
    policy.accepted = { probe: accepted("1") };
    const first = list.lease("probe");
    first.assertCurrent();
    assertStrictEquals(list.current("probe"), first.entry);
    policy.accepted = { probe: accepted("2") };
    list.current("probe");
    policy.accepted = { probe: accepted("1") };
    assertStrictEquals(list.current("probe"), first.entry);
    const stale = (lease: typeof first) =>
      assertEquals(
        assertThrows(lease.assertCurrent, PluginContractError).code,
        "plugin_settings_source_conflict",
      );
    stale(first);

    const second = list.lease("probe");
    const dir = await folder("probe");
    list.current("probe");
    await Deno.remove(dir, { recursive: true });
    assertStrictEquals(list.current("probe"), second.entry);
    stale(second);
    list.lease("probe").assertCurrent();
  }));

Deno.test("vault plugin list: a built-in change hidden by an accepted version changes nothing", () =>
  withList(async ({ list, policy, changes, builtIn, readShared }) => {
    await builtIn("probe", "first");
    policy.accepted = { probe: accepted("1") };
    const lease = list.lease("probe");
    const { revision } = list;
    changes.length = 0;
    await builtIn("probe", "second");
    readShared("probe");
    list.refresh();
    assertEquals([changes, list.revision], [[], revision]);
    lease.assertCurrent();
  }));

Deno.test("vault plugin list: source plugins follow the others by ID, a saved order comes first", () =>
  withList(async ({ list, policy, builtIn, folder }) => {
    await builtIn("mark");
    await builtIn("zoom");
    await folder("added");
    policy.accepted = {
      zeta: accepted("1"),
      mark: accepted("2"),
      beta: accepted("3"),
    };
    const ids = () => list.view().plugins.map(({ id }) => id);
    assertEquals(ids(), ["zoom", "added", "beta", "mark", "zeta"]);
    policy.order = ["zeta", "gone", "zoom"];
    assertEquals(ids(), ["zeta", "zoom", "added", "beta", "mark"]);
  }));

Deno.test("vault plugin list: one vault whose policy cannot be read does not stop the others", () =>
  withList(async ({ list, changes, folder, sibling, readShared }) => {
    let broken = false;
    const other = sibling(() => {
      if (broken) throw new Error("unreadable policy");
      return {};
    });
    await folder("probe", "first");
    readShared("probe");
    const lease = other.lease("probe");
    const notified: (readonly string[])[] = [];
    other.subscribe((ids) => void notified.push(ids));
    changes.length = 0;
    broken = true;
    await folder("probe", "second");
    readShared("probe");
    // The unreadable vault retires the plugin as well: it cannot know.
    assertEquals([changes, notified], [[["probe"]], [["probe"]]]);
    assertThrows(() => other.current("probe"), Error, "unreadable policy");
    broken = false;
    assertThrows(lease.assertCurrent, PluginContractError);
    assertEquals(
      list.current("probe")?.fingerprint,
      other.current("probe")?.fingerprint,
    );
  }));
