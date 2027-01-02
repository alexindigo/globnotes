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
import { PluginSourceError } from "../server/plugins/sources/errors.ts";
import { VaultPlugins } from "../server/plugins/vault_plugins.ts";
import { acceptedVersions } from "../server/vaults/accepted_versions.ts";
import type { VaultServices } from "../server/vaults/services.ts";
import { driverDeclaration, minimalDriver } from "./helpers/driver_fixture.ts";
import { directoryNames } from "./helpers/directory_names.ts";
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
    // Other plugins may still be starting, which sends "catalog" notices of its
    // own. A change of this vault's list is heard from the list.
    const notices: unknown[] = [];
    alpha.plugins.installed.subscribe((ids) => void notices.push(ids));
    alpha.lifecycle.subscribeInvalidation((domain) => {
      if (domain === "settings") notices.push(domain);
    });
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
    // Switching automatic off keeps the folder on and says nothing about the
    // accepted version it hides.
    await alpha.plugins.policy.setAutoEnable(
      false,
      alpha.plugins.policy.selection().metadata,
      () => {},
    );
    const { enabled = [], disabled = [] } = alpha.plugins.policy.selection()
      .policy;
    assertEquals([enabled.includes(ID), disabled.includes(ID)], [true, false]);
    assertEquals((await row(alpha))?.enabled, true);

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
  const stored: string[] = [];
  return withServerStarts(["alpha"], [async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const first = await f.publish(alpha, probe("1.0.0"));
    await f.accept(alpha, ID, first.fingerprint);
    const second = await f.publish(alpha, probe("2.0.0"), "1.0.0");
    stored.push(first.fingerprint, second.fingerprint);
    const [{ versions: [, { folder }] }] = f.services.sourceVersions.snapshot();
    Deno.writeTextFileSync(
      `${f.instancePath}/.plugin-versions/${folder}/${ID}/app.js`,
      "// damaged",
    );
  }, async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const [intact, damaged] = stored;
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
          alpha.plugins.accept(ID, intact, metadata, () => {})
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

/** Three versions, of which alpha runs the oldest. */
async function storeThree(f: StartVaults): Promise<void> {
  const [alpha] = f.bundles;
  await f.activate();
  const { fingerprint } = await f.publish(alpha, probe("1.0.0"));
  await f.accept(alpha, ID, fingerprint);
  await f.publish(alpha, probe("2.0.0"), "1.0.0");
  await f.publish(alpha, probe("3.0.0"), "2.0.0");
}
const storedNumbers = ({ services, instancePath }: StartVaults) => {
  const plugins = services.sourceVersions.snapshot();
  const folders = plugins.flatMap(({ versions }) =>
    versions.map(({ folder }) => folder)
  );
  assertEquals(
    directoryNames(`${instancePath}/.plugin-versions`),
    folders.sort(),
  );
  return plugins.flatMap(({ versions }) =>
    versions.map(({ version }) => version)
  );
};
const keptFor = ({ starts }: StartVaults) =>
  starts.lines.filter((line) =>
    line.startsWith("Old plugin versions are kept")
  );
const kept = (vault: string) => [
  `Old plugin versions are kept: the plugin choices of vault '${vault}' cannot be read.`,
];

Deno.test("vault plugins: a start deletes the versions no vault accepted, except the newest", () =>
  withServerStarts(["alpha", "beta"], [storeThree, async (f) => {
    assertEquals([storedNumbers(f), keptFor(f)], [["1.0.0", "3.0.0"], []]);
    await f.activate();
    const [alpha] = f.bundles;
    await running(alpha);
    assertEquals(
      (await command(alpha) as { version: string }).version,
      "1.0.0",
    );
  }]));

Deno.test("vault plugins: a start deletes nothing while one vault's choices cannot be read", () => {
  const policy = (root: string) => `${root}/beta/.globnotes/plugins.json`;
  return withServerStarts(["alpha", "beta"], [storeThree, {
    before: (root) => Deno.writeTextFileSync(policy(root), "{corrupt"),
    closed: ["beta"],
    run(f) {
      assertEquals(
        [storedNumbers(f), keptFor(f)],
        [["1.0.0", "2.0.0", "3.0.0"], kept("beta")],
      );
      assertEquals(Deno.readTextFileSync(policy(f.root)), "{corrupt");
      return Promise.resolve();
    },
  }, {
    // Its disk is not mounted: no folder, so no policy file either.
    before(root) {
      Deno.removeSync(policy(root));
      Deno.renameSync(`${root}/beta`, `${root}/unmounted`);
    },
    closed: ["beta"],
    run(f) {
      assertEquals(
        [storedNumbers(f), keptFor(f)],
        [["1.0.0", "2.0.0", "3.0.0"], kept("beta")],
      );
      return Promise.resolve();
    },
  }, {
    // The disk is back, its metadata folder is not.
    before(root) {
      Deno.renameSync(`${root}/unmounted`, `${root}/beta`);
      Deno.renameSync(`${root}/beta/.globnotes`, `${root}/metadata-of-beta`);
    },
    closed: ["beta"],
    run(f) {
      assertEquals(
        [storedNumbers(f), keptFor(f)],
        [["1.0.0", "2.0.0", "3.0.0"], kept("beta")],
      );
      return Promise.resolve();
    },
  }, {
    // Its metadata has a disk of its own, which is not mounted: the empty
    // mount point is there, and looks like a vault without any choices.
    before: (root) => Deno.mkdirSync(`${root}/beta/.globnotes`),
    run(f) {
      assertEquals(
        [storedNumbers(f), keptFor(f)],
        [["1.0.0", "2.0.0", "3.0.0"], kept("beta")],
      );
      return Promise.resolve();
    },
  }, {
    // A declared vault whose disk was never mounted on this server: what it
    // accepted elsewhere is not known.
    before(root) {
      Deno.removeSync(`${root}/beta/.globnotes`, { recursive: true });
      Deno.renameSync(`${root}/metadata-of-beta`, `${root}/beta/.globnotes`);
    },
    env: (root) => ({ GLOBNOTES_GAMMA_PATH: `${root}/never-mounted` }),
    run(f) {
      assertEquals(
        [storedNumbers(f), keptFor(f)],
        [["1.0.0", "2.0.0", "3.0.0"], kept("gamma")],
      );
      return Promise.resolve();
    },
  }, {
    before(root) {
      const metadata = `${root}/never-mounted/.globnotes`;
      Deno.mkdirSync(metadata, { recursive: true });
      Deno.writeTextFileSync(`${metadata}/plugins.json`, "{}");
    },
    env: (root) => ({ GLOBNOTES_GAMMA_PATH: `${root}/never-mounted` }),
    run(f) {
      assertEquals([storedNumbers(f), keptFor(f)], [["1.0.0", "3.0.0"], []]);
      return Promise.resolve();
    },
  }]);
});

Deno.test("vault plugins: an accepted version counts also when the vault's record never saw its folder", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const { fingerprint } = await f.publish(alpha, probe("1.0.0"));
    await f.accept(alpha, ID, fingerprint);
    const { vaults, active } = f.registry.snapshot();
    const unseen = vaults.map((vault) => ({
      ...vault,
      metadataObserved: false,
    }));
    const accepted = () => acceptedVersions({ vaults: unseen, active });
    assertEquals(accepted(), { fingerprints: new Set([fingerprint]) });
    // Only without a policy file is it a new vault that accepts nothing.
    Deno.removeSync(`${alpha.config.statePath}/plugins.json`);
    assertEquals(accepted(), { fingerprints: new Set<string>() });
  }));

Deno.test("vault plugins: an inactive vault keeps its accepted version, and its missing folder stops the cleanup", () => {
  const gamma = (root: string) => `${root}/gamma/.globnotes`;
  return withServerStarts(["alpha"], [{
    before: (root) => Deno.mkdirSync(gamma(root), { recursive: true }),
    env: (root) => ({ GLOBNOTES_GAMMA_PATH: `${root}/gamma` }),
    async run(f) {
      await storeThree(f);
      const [{ versions: [, second] }] = f.services.sourceVersions.snapshot();
      Deno.writeTextFileSync(
        `${gamma(f.root)}/plugins.json`,
        JSON.stringify({
          accepted: { [ID]: { fingerprint: second.fingerprint, guards: [] } },
        }),
      );
      await f.publish(f.bundles[0], probe("4.0.0"), "3.0.0");
    },
  }, {
    before: (root) => Deno.renameSync(`${root}/gamma`, `${root}/away`),
    run(f) {
      assertEquals(
        f.registry.snapshot().vaults.map(({ name, state }) => [name, state]),
        [["alpha", "active"], ["gamma", "inactive"]],
      );
      assertEquals(
        [storedNumbers(f), keptFor(f)],
        [["1.0.0", "2.0.0", "3.0.0", "4.0.0"], kept("gamma")],
      );
      return Promise.resolve();
    },
  }, {
    // Only the empty mount point of its metadata disk is there.
    before: (root) => Deno.mkdirSync(gamma(root), { recursive: true }),
    run(f) {
      assertEquals(
        [storedNumbers(f), keptFor(f)],
        [["1.0.0", "2.0.0", "3.0.0", "4.0.0"], kept("gamma")],
      );
      return Promise.resolve();
    },
  }, {
    before(root) {
      Deno.removeSync(`${root}/gamma`, { recursive: true });
      Deno.renameSync(`${root}/away`, `${root}/gamma`);
    },
    run(f) {
      assertEquals(
        [storedNumbers(f), keptFor(f)],
        [["1.0.0", "2.0.0", "4.0.0"], []],
      );
      return Promise.resolve();
    },
  }]);
});

/** `plugins-after-v3.1.3.json` is what the released v3.1.3 server left of
 * `plugins-written.json`. It started on the whole state folder of this test,
 * turned globnotes-mark off and then the automatic switch. */
const downgrade = (name: string) =>
  Deno.readTextFileSync(new URL(`fixtures/downgrade/${name}`, import.meta.url));

Deno.test("vault plugins: an accepted version survives a downgrade to v3.1.3 and back", () =>
  withServerStarts(["alpha"], [async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const old = pluginPackage(ID, "1.0.0", {
      manifest: { runtime: { server: "service.js" }, hooks: ["pre-create"] },
      files: {
        "service.js":
          "export function activate(ctx) { ctx.hooks.on('pre-create', () => undefined); }",
      },
    });
    const { fingerprint } = await f.publish(alpha, old);
    await f.accept(alpha, ID, fingerprint);
    await f.publish(alpha, pluginPackage(ID, "2.0.0"), "1.0.0");
    // v3.1.3 was given exactly this policy.
    assertEquals(policyFile(alpha), downgrade("plugins-written.json"));
  }, {
    before: (root) =>
      Deno.writeTextFileSync(
        `${root}/alpha/.globnotes/plugins.json`,
        downgrade("plugins-after-v3.1.3.json"),
      ),
    async run(f) {
      const [alpha] = f.bundles;
      await f.activate();
      await pluginReady(alpha.plugins.runtime!, ID);
      const { plugins } = await alpha.plugins.catalog();
      const on = (id: string) => plugins.find((row) => row.id === id)?.enabled;
      assertEquals(
        [(await row(alpha))?.version, on(ID), on("globnotes-mark")],
        ["1.0.0", true, false],
      );
    },
  }]));

const pins = (values: unknown) => (root: string) => ({
  GLOBNOTES_ALPHA_PATH: `${root}/alpha`,
  GLOBNOTES_ALPHA_PLUGINS_SETTINGS: JSON.stringify(values),
});
const SECRET = "pinned-secret";
const aboutPins = ({ starts }: StartVaults) =>
  starts.lines.filter((line) => line.includes("plugins.settings"));

Deno.test("vault plugins: pins for code the vault does not run are reported once without values, and the vault opens", () =>
  withServerStarts(["alpha"], [async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const { fingerprint } = await f.publish(alpha, probe("1.0.0"));
    await f.accept(alpha, ID, fingerprint);
    await running(alpha);
    const { dir } = alpha.plugins.installed.current(ID)!;
    Deno.removeSync(dirname(dir), { recursive: true });
  }, {
    env: pins({
      "mistyped-id": { options: { message: SECRET, other: SECRET } },
      [ID]: { options: { message: SECRET } },
    }),
    async run(f) {
      const [alpha] = f.bundles;
      await f.activate();
      await until(
        () => alpha.plugins.runtime!.status(ID)?.status === "failed",
        "failed plugin listed",
      );
      assertEquals(await guardRefusal(alpha, "any"), [
        "plugin_guard_failed",
        "required plugin guard is unavailable",
      ]);
      await alpha.plugins.catalog();
      assertEquals(aboutPins(f), [
        "Vault 'alpha' has no plugin 'mistyped-id' and ignores its pinned settings: plugins.settings.mistyped-id.options.message, plugins.settings.mistyped-id.options.other",
        `Vault 'alpha' cannot run the accepted version of plugin '${ID}' and ignores its pinned settings: plugins.settings.${ID}.options.message`,
      ]);
      assertEquals(
        f.starts.lines.filter((line) => line.includes(SECRET)),
        [],
      );
    },
  }]));

Deno.test("vault plugins: a pin that does not fit an accepted version refuses the accept, or keeps only that vault closed", () =>
  withServerStarts(["alpha", "beta"], [async (f) => {
    const [alpha, beta] = f.bundles;
    await f.activate();
    const { fingerprint } = await f.publish(alpha, probe("1.0.0"));
    await f.accept(beta, ID, fingerprint);
  }, {
    env: pins({ [ID]: { options: { gone: SECRET } } }),
    async run(f) {
      const [alpha, beta] = f.bundles;
      await f.activate();
      const [{ versions: [{ fingerprint }] }] = f.services.sourceVersions
        .snapshot();
      const { metadata } = alpha.plugins.policy.selection();
      await alpha.plugins.policy.setAutoEnable(true, metadata, () => {});
      const policy = policyFile(alpha);
      const error = await assertRejects(
        () => f.accept(alpha, ID, fingerprint),
        PluginContractError,
        `plugins.settings.${ID}.options.gone does not fit this plugin`,
      );
      assertEquals(error.message.includes(SECRET), false);
      assertEquals(policyFile(alpha), policy);
      // As if the pin was added after the version was accepted.
      Deno.copyFileSync(
        `${beta.config.statePath}/plugins.json`,
        `${alpha.config.statePath}/plugins.json`,
      );
    },
  }, {
    env: pins({ [ID]: { options: { gone: SECRET } } }),
    closed: ["alpha"],
    async run(f) {
      const [beta] = f.bundles;
      assertEquals(f.services.status(f.ids[0]), {
        state: "unavailable",
        reason: "open_failed",
      });
      assertEquals(
        aboutPins(f).map((line) => [
          line.includes(`plugins.settings.${ID}.options.gone`),
          line.includes(SECRET),
        ]),
        [[true, false]],
      );
      await f.activate();
      await running(beta);
    },
  }, {
    env: pins({ [ID]: { options: { message: "pinned" } } }),
    async run(f) {
      const [alpha] = f.bundles;
      await f.activate();
      await running(alpha);
      assertEquals(
        (await command(alpha) as { message: string }).message,
        "pinned",
      );
    },
  }]));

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
      plugins: () => [],
      newest: () => undefined,
      settled: () => true,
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
          effectiveAutoUpdate: false,
          autoUpdateSource: "default",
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

/** What the Admin catalog says of source plugins, without the other rows. */
async function sourceCatalog(bundle: VaultServices) {
  const { plugins, notAccepted, sources, storage } = await bundle.plugins
    .catalog();
  return {
    plugins: plugins.filter(({ id }) => id === ID).map((
      { origin, source },
    ) => ({ origin, source })),
    notAccepted,
    sources,
    storage,
  };
}
const OFFICIAL = { id: "official", commit: "c".repeat(40), allowed: true };

Deno.test("vault plugins: the Admin catalog says where each plugin came from and what waits for a review", () => {
  const stored: string[] = [];
  const source = { ...OFFICIAL, version: "1.0.0" };
  return withServerStarts(["alpha", "beta"], [async (f) => {
    const [alpha, beta] = f.bundles;
    await f.activate();
    const first = await f.publish(alpha, probe("1.0.0"));
    await f.accept(alpha, ID, first.fingerprint);
    const other = await f.publish(
      alpha,
      pluginPackage("other", "3.1.0", { manifest: { name: "Other one" } }),
    );
    const waiting = {
      id: "other",
      name: "Other one",
      source: "official",
      version: "3.1.0",
      fingerprint: other.fingerprint,
    };
    const probeWaiting = (version: string, { fingerprint } = first) => ({
      id: ID,
      name: ID,
      source: "official",
      version,
      fingerprint,
    });
    const common = {
      sources: [{ id: "official", usable: true }],
      storage: "ready" as const,
    };
    const row = { ...source, code: "ready" as const, review: null };
    assertEquals(await sourceCatalog(alpha), {
      ...common,
      plugins: [{ origin: "source", source: row }],
      notAccepted: [waiting],
    });
    assertEquals(await sourceCatalog(beta), {
      ...common,
      plugins: [],
      notAccepted: [waiting, probeWaiting("1.0.0")],
    });
    const { plugins } = await alpha.plugins.catalog();
    assertEquals(
      ["start-probe", "globnotes-mark"].map((id) => {
        const { origin, source } = plugins.find((row) => row.id === id)!;
        return [origin, source];
      }),
      [["folder", undefined], ["built-in", undefined]],
    );

    const second = await f.publish(alpha, probe("2.0.0"), "1.0.0");
    const { fingerprint } = second;
    assertEquals((await sourceCatalog(alpha)).plugins[0].source, {
      ...row,
      review: { version: "2.0.0", fingerprint },
    });
    assertEquals((await sourceCatalog(beta)).notAccepted, [
      waiting,
      probeWaiting("2.0.0", second),
    ]);
    const dir = installPlugin(f.instancePath, ID, {}, {
      "client.js": "export {};",
    });
    assertEquals((await sourceCatalog(alpha)).plugins, [{
      origin: "folder",
      source: { ...row, code: "hidden" },
    }]);
    assertEquals(await sourceCatalog(beta), {
      ...common,
      plugins: [{ origin: "folder", source: undefined }],
      notAccepted: [waiting],
    });
    Deno.removeSync(dir, { recursive: true });
    stored.push(first.fingerprint, fingerprint);

    const file = `${Deno.realPathSync(f.instancePath)}/plugin-versions.json`;
    await observeDurability(async (_events, failSync) => {
      failSync(file, "file");
      await f.publish(alpha, pluginPackage("third", "1.0.0"));
    });
    assertEquals((await sourceCatalog(alpha)).storage, "needs-restart");
  }, {
    before(root) {
      const [{ folder }] = storedVersions(root);
      Deno.writeTextFileSync(
        `${root}/.globnotes/.plugin-versions/${folder}/${ID}/app.js`,
        "// damaged",
      );
    },
    async run({ bundles: [alpha], activate }) {
      await activate();
      assertEquals((await sourceCatalog(alpha)).plugins, [{
        origin: "source",
        source: {
          ...source,
          code: "damaged",
          review: { version: "2.0.0", fingerprint: stored[1] },
        },
      }]);
    },
  }, {
    // The record does not know the accepted version, as after a restored backup.
    before: (root) => void storedVersions(root, (rows) => rows.slice(1)),
    async run({ bundles: [alpha], activate }) {
      await activate();
      assertEquals((await sourceCatalog(alpha)).plugins, [{
        origin: "source",
        source: {
          id: null,
          version: null,
          commit: null,
          allowed: false,
          code: "missing",
          review: { version: "2.0.0", fingerprint: stored[1] },
        },
      }]);
    },
  }]);
});

/** The record's versions of the probe, oldest first; `change` rewrites them. */
function storedVersions(
  root: string,
  change?: (rows: { folder: string }[]) => { folder: string }[],
): { folder: string }[] {
  const file = `${root}/.globnotes/plugin-versions.json`;
  const record = JSON.parse(Deno.readTextFileSync(file));
  const plugin = record.plugins.find(({ id }: { id: string }) => id === ID);
  if (change) {
    plugin.versions = change(plugin.versions);
    Deno.writeTextFileSync(file, JSON.stringify(record));
  }
  return plugin.versions;
}

for (
  const { name, kind, env, sources } of [
    {
      name: "not allowed any more",
      kind: "not-allowed",
      env: { GLOBNOTES__PLUGINS_ALLOWEDSOURCES: "lab" },
      sources: [{ id: "lab", usable: false }],
    },
    {
      name: "without an address",
      kind: "no-address",
      env: { GLOBNOTES__PLUGINS_SOURCES_OFFICIAL_URL: undefined },
      sources: [{ id: "official", usable: false }],
    },
  ] as {
    name: string;
    kind: string;
    env: Record<string, string | undefined>;
    sources: { id: string; usable: boolean }[];
  }[]
) {
  Deno.test(`vault plugins: a source ${name} brings nothing new to a vault, what it accepted keeps running`, () => {
    const stored: string[] = [];
    return withServerStarts(["alpha", "beta"], [async (f) => {
      const [alpha] = f.bundles;
      await f.activate();
      const first = await f.publish(alpha, probe("1.0.0"));
      await f.accept(alpha, ID, first.fingerprint);
      const second = await f.publish(alpha, probe("2.0.0"), "1.0.0");
      stored.push(first.fingerprint, second.fingerprint);
    }, {
      env: () => env,
      async run(f) {
        const [alpha, beta] = f.bundles;
        await f.activate();
        await running(alpha);
        assertEquals(await sourceCatalog(alpha), {
          plugins: [{
            origin: "source",
            source: {
              ...OFFICIAL,
              version: "1.0.0",
              allowed: kind === "no-address",
              code: "ready",
              review: null,
            },
          }],
          notAccepted: [],
          sources,
          storage: "ready",
        });
        assertEquals((await sourceCatalog(beta)).notAccepted, []);
        for (
          const [bundle, fingerprint] of [[alpha, stored[1]], [
            beta,
            stored[0],
          ]] as const
        ) {
          const before = bundle.plugins.policy.selection();
          const error = await assertRejects(
            () => f.accept(bundle, ID, fingerprint),
            PluginSourceError,
          );
          assertEquals([error.kind, error.source], [kind, "official"]);
          assertEquals(bundle.plugins.policy.selection(), before);
        }
        await setEnabled(alpha, ID, false);
        await f.accept(alpha, ID, stored[0]);
        await running(alpha);
        assertEquals(
          (await command(alpha) as { version: string }).version,
          "1.0.0",
        );
      },
    }]);
  });
}

Deno.test("vault plugins: the reader catalog says nothing of sources or stored versions", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const { fingerprint } = await f.publish(alpha, probe("1.0.0"));
    await f.publish(alpha, pluginPackage("other", "1.0.0"));
    await f.accept(alpha, ID, fingerprint);
    await running(alpha);
    const { plugins, ...rest } = alpha.plugins.readerCatalog();
    assertEquals(Object.keys(rest), [
      "contractVersion",
      "changesApiVersion",
      "policy",
    ]);
    assertEquals(
      plugins.find(({ id }) => id === ID),
      {
        id: ID,
        name: ID,
        version: "1.0.0",
        enabled: true,
        client: true,
        runtime: { client: true },
        rendering: true,
        sourceGeneration: fingerprint,
        commands: [{
          id: "version",
          label: "Version",
          target: "server",
          context: undefined,
          description: undefined,
          pluginId: ID,
          fullId: `plugin:${ID}:version`,
        }],
      } as unknown as typeof plugins[number],
    );
    assertEquals(plugins.some(({ id }) => id === "other"), false);
  }));

Deno.test("vault plugins: an ID that became built in stays so for a vault that accepted no version of it", () => {
  const builtIn = (root: string) => `${root}/built-in`;
  return withServerStarts(["alpha", "beta"], [{
    builtIn,
    async run(f) {
      const [alpha, beta] = f.bundles;
      await f.activate();
      const first = await f.publish(alpha, probe("1.0.0"));
      await f.accept(alpha, ID, first.fingerprint);
      await running(alpha);
      // As an app upgrade does.
      const dir = `${builtIn(f.root)}/${ID}`;
      Deno.mkdirSync(dir, { recursive: true });
      Deno.writeTextFileSync(
        `${dir}/manifest.json`,
        JSON.stringify({ id: ID, version: "0.5.0" }),
      );
      Deno.writeTextFileSync(`${dir}/client.js`, "export {};");
      const second = await f.publish(alpha, probe("2.0.0"), "1.0.0");

      // Nothing is offered to beta, and it can't take what is stored.
      const listed = await sourceCatalog(beta);
      assertEquals([listed.plugins, listed.notAccepted], [
        [{ origin: "built-in", source: undefined }],
        [],
      ]);
      const before = beta.plugins.policy.selection();
      for (const { fingerprint } of [first, second]) {
        for (
          const refused of [
            () => f.accept(beta, ID, fingerprint),
            () => beta.pluginSources.reviewStored({ id: ID, fingerprint }),
          ]
        ) {
          const error = await assertRejects(refused, PluginContractError);
          assertEquals([error.status, error.code], [409, "plugin_built_in"]);
        }
      }
      assertEquals(beta.plugins.policy.selection(), before);
      assertEquals((await row(beta))?.version, "0.5.0");

      // Alpha keeps its version, off and on, and its updates.
      await setEnabled(alpha, ID, false);
      await f.accept(alpha, ID, first.fingerprint);
      await running(alpha);
      const { fingerprint } = second;
      assertEquals(
        (await sourceCatalog(alpha)).plugins[0].source?.review,
        { version: "2.0.0", fingerprint },
      );
      const reviewed = await alpha.pluginSources.reviewStored({
        id: ID,
        fingerprint,
      });
      assertEquals([reviewed.runs, reviewed.version], ["1.0.0", "2.0.0"]);
      await f.accept(alpha, ID, fingerprint);
      await running(alpha);
      assertEquals((await row(alpha))?.version, "2.0.0");
    },
  }]);
});
