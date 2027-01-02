// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStrictEquals,
} from "@std/assert";
import type { VaultServices } from "../server/vaults/services.ts";
import { installedSource } from "../server/plugins/installed_source.ts";
import { createUuid } from "../shared/uuid.ts";
import {
  ACCOUNT_A,
  identityFixture,
  VAULT_A,
  VAULT_B,
} from "./helpers/identity.ts";
import { pluginReady, renderPluginsReady } from "./helpers/plugin_ready.ts";
import { installPlugin } from "./helpers/plugin_start.ts";
import { vaultServicesFixture } from "./helpers/vault_services.ts";
import { done, failed, pending, waitUntil } from "./helpers/wait.ts";

const probe = "shared-probe";
const bundled = [
  "globnotes-autolinks",
  "globnotes-autosave-timer",
  "globnotes-backup",
  "globnotes-callout",
  "globnotes-comments",
  "globnotes-embeds",
  "globnotes-mark",
  "globnotes-mermaid",
  "globnotes-properties",
  "globnotes-remotely-save",
];
const renderers = bundled.filter((name) =>
  !["globnotes-autosave-timer", "globnotes-backup", "globnotes-remotely-save"]
    .includes(name)
);

function seedCode(
  dir: string,
  label: string,
  authority: string,
  paths: string[],
) {
  Deno.mkdirSync(dir, { recursive: true });
  Deno.writeTextFileSync(
    `${dir}/manifest.json`,
    JSON.stringify({
      id: probe,
      version: "unchanged-version",
      runtime: { server: "service.js", client: "app.js" },
      capabilities: {
        read: ["vault", ...paths],
        network: [authority],
        imports: false,
      },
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
    }),
  );
  Deno.writeTextFileSync(
    `${dir}/main.js`,
    `
    export const getSelectors = () => [];
    export async function parseNode(paths, ctx) {
      const native = paths.map((path) => {
        try { Deno.readTextFileSync(path); return "unexpected native read"; }
        catch (error) { return error.name; }
      });
      const read = async (path) => {
        try { return new TextDecoder().decode((await ctx.readFile(path)).body); }
        catch { return "denied"; }
      };
      return { label: ${
      JSON.stringify(label)
    }, native, note: (await ctx.readNote("own")).content,
        child: await read(paths[1]), external: await read(paths[2]) };
    }
  `,
  );
  Deno.writeTextFileSync(
    `${dir}/service.js`,
    `
    export function activate(ctx) {
      ctx.commands.register({id:"read",label:"Read",target:"server"}, async () => {
        let network;
        try { network = await (await fetch("http://${authority}/")).text(); }
        catch (error) { network = error.name; }
        return {label:${JSON.stringify(label)}, network,
          data:(await ctx.data.load()).values, message:(await ctx.settings.read()).values.options.message};
      });
    }
  `,
  );
  Deno.writeTextFileSync(
    `${dir}/app.js`,
    `export function activate() { return ${JSON.stringify(label)}; }`,
  );
}

async function approve(bundle: VaultServices, host: string) {
  const view = await bundle.pluginNetwork.view(probe);
  const { authority } = bundle.identity;
  const lease = authority.lease(
    principalFor(authority.sessions.signing.capture().value.signingRevision),
    "manageVault",
  );
  await bundle.pluginNetwork.controls(
    probe,
    {
      revision: view.revision,
      signature: view.signature,
      requestSourceKey: view.requestSourceKey,
      requestSourceRevision: view.requestSourceRevision,
      allowNetwork: true,
      approvedNetwork: [{ type: "host", authority: host }],
      approvedImports: [],
    },
    undefined,
    lease.assertCurrent,
  );
  await waitUntil(async () => {
    const view = await bundle.pluginNetwork.view(probe);
    if (view.reload.state === "failed") {
      return failed("permission reload failed", view.reload);
    }
    return view.reload.state === "ready" ? done(view) : pending(view.reload);
  }, { label: "fingerprint approval generation ready" });
}

function principalFor(signingRevision: number) {
  return {
    kind: "account" as const,
    accountId: ACCOUNT_A,
    credentialRevision: 0,
    signingRevision,
    expiresAt: Number.MAX_SAFE_INTEGER,
    passwordChangeRequired: false,
  };
}

Deno.test("reader and Admin catalogs keep the code token across manager reopen only for unchanged bytes", () =>
  identityFixture(async (root, scope) => {
    Deno.mkdirSync(`${root}/alpha`);
    const { registry, services, instancePath } = vaultServicesFixture(
      root,
      scope,
    );
    const dir = `${instancePath}/plugins/${probe}`;
    Deno.mkdirSync(dir, { recursive: true });
    Deno.writeTextFileSync(
      `${dir}/manifest.json`,
      JSON.stringify({
        id: probe,
        version: "1",
        runtime: { client: "app.js" },
      }),
    );
    Deno.writeTextFileSync(`${dir}/app.js`, 'export const code = "first";');
    registry.register(
      { id: VAULT_A, name: "alpha", origin: "adopted" },
      createUuid(),
      0,
    );
    async function observeReopenedManager() {
      const bundle = await services.open(VAULT_A);
      assert(bundle);
      const reader = await bundle.plugins.readerCatalog();
      const admin = await bundle.plugins.catalog();
      const plugin = reader.plugins.find(({ id }) => id === probe);
      const entry = admin.plugins.find(({ id }) => id === probe);
      assert(plugin && entry);
      assertEquals(
        "sourceGeneration" in entry ? entry.sourceGeneration : undefined,
        plugin.sourceGeneration,
      );
      await services.closeVault(VAULT_A);
      return {
        manager: bundle.plugins,
        token: plugin.sourceGeneration,
        version: plugin.version,
        revision: reader.policy.revision,
      };
    }
    const first = await observeReopenedManager();
    const unchanged = await observeReopenedManager();
    Deno.writeTextFileSync(`${dir}/app.js`, 'export const code = "second";');
    const changed = await observeReopenedManager();
    assert(unchanged.manager !== first.manager);
    assert(changed.manager !== unchanged.manager);
    assertEquals([unchanged.version, unchanged.revision], [
      first.version,
      first.revision,
    ]);
    assertEquals([changed.version, changed.revision], [
      first.version,
      first.revision,
    ]);
    assertEquals(unchanged.token, first.token);
    assertNotEquals(changed.token, first.token);
    assertEquals<unknown>(changed.token, installedSource(dir).fingerprint);
  }));

Deno.test("an unreadable manual override reports a plugin diagnostic without blocking either vault", () =>
  identityFixture(async (root, scope) => {
    const { registry, services, instancePath } = vaultServicesFixture(
      root,
      scope,
    );
    for (
      const [revision, [id, name]] of [
        [VAULT_A, "alpha"],
        [VAULT_B, "beta"],
      ].entries()
    ) {
      Deno.mkdirSync(`${root}/${name}`);
      registry.register(
        { id, name, origin: "adopted" },
        createUuid(),
        revision,
      );
    }
    const overridden = "globnotes-mark";
    const override = `${Deno.realPathSync(instancePath)}/plugins/${overridden}`;
    const installed = services.sharedPlugins.installed;
    const bundled = installed.current(overridden);
    assert(bundled?.manifest);
    assertEquals(bundled.origin, { kind: "built-in" });
    installPlugin(instancePath, overridden, {}, {
      "main.js": "export const getSelectors = () => [];",
    });

    const realPath = Deno.realPathSync;
    const denied = "cannot read the override";
    try {
      Deno.realPathSync = (file) => {
        if (file === override) throw new Deno.errors.PermissionDenied(denied);
        return realPath(file);
      };
      const [alpha, beta] = await Promise.all(
        [VAULT_A, VAULT_B].map((id) => services.open(id)),
      );
      assert(alpha && beta);
      const inventory = installed.refresh();
      const entry = inventory.find(({ id }) => id === overridden);
      assert(entry);
      assertEquals([
        entry.dir,
        entry.origin,
        entry.manifest,
        entry.diagnostic,
      ], [
        override,
        { kind: "folder" },
        undefined,
        { code: "plugin_manifest_invalid", detail: denied },
      ]);
      assertStrictEquals(installed.current(overridden), entry);
      await Promise.all([VAULT_A, VAULT_B].map((id) => services.activate(id)));
      const managers = [alpha.plugins, beta.plugins];
      await Promise.all(
        managers.map((manager) =>
          renderPluginsReady(manager, ["globnotes-callout"])
        ),
      );
      assertEquals(
        managers.map((manager) => [
          manager.hosts.has(overridden),
          manager.hosts.get("globnotes-callout")?.available,
        ]),
        [[false, true], [false, true]],
      );
    } finally {
      Deno.realPathSync = realPath;
    }
    const recovered = installed.current(overridden);
    assert(recovered?.manifest);
    assertEquals(recovered.dir, override);
  }));

Deno.test("a changed folder replaces its generations in every vault without transferring code consent, private settings or data", () =>
  identityFixture(async (root, scope) => {
    let requests = 0;
    const receiver = await scope.acquire(
      () =>
        Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, () => {
          requests++;
          return new Response("receiver observed");
        }),
      (server) => server.shutdown(),
    );
    const address = `127.0.0.1:${receiver.value.addr.port}`;
    const child = `${root}/alpha/child`, external = `${root}/external.txt`;
    Deno.mkdirSync(child, { recursive: true });
    Deno.writeTextFileSync(`${root}/alpha/own.md`, "alpha note");
    Deno.writeTextFileSync(`${child}/own.md`, "child note");
    Deno.writeTextFileSync(external, "explicitly granted external bytes");
    const paths = [`${root}/alpha/own.md`, `${child}/own.md`, external];
    const initial = `${root}/.globnotes/plugins/${probe}`;
    seedCode(initial, "first", address, paths.slice(1));
    for (const [folder, id] of [[`${root}/alpha`, VAULT_A], [child, VAULT_B]]) {
      Deno.mkdirSync(`${folder}/.globnotes`, { recursive: true });
      Deno.writeTextFileSync(
        `${folder}/.globnotes/access.json`,
        JSON.stringify({
          version: 1,
          vaultId: id,
          revision: 1,
          updateId: null,
          updateActorId: null,
          everybody: "none",
          grants: { [ACCOUNT_A]: "admin" },
        }),
      );
    }
    const { registry, services, signing } = vaultServicesFixture(
      root,
      scope,
      undefined,
      { GLOBNOTES_ALPHA_PATH: `${root}/alpha`, GLOBNOTES_CHILD_PATH: child },
    );
    const local = `${child}/.globnotes/plugins/${probe}`;
    seedCode(local, "must not load", address, paths.slice(1));
    Deno.mkdirSync(`${root}/.globnotes/plugins/invalid-source`);
    assertEquals(registry.snapshot().active.map(({ record }) => record.id), [
      VAULT_A,
      VAULT_B,
    ]);
    const [a, b] = await Promise.all([
      services.open(VAULT_A),
      services.open(VAULT_B),
    ]);
    assert(a && b);
    const bundles = [a, b];
    await Promise.all(
      bundles.map((_, i) => services.activate([VAULT_A, VAULT_B][i])),
    );
    const runtime = bundles.map((bundle) => bundle.plugins.runtime!);
    const initialEntry = a.plugins.installed.current(probe);
    assert(initialEntry?.manifest);
    assertStrictEquals(b.plugins.installed.current(probe), initialEntry);
    assertEquals(initialEntry.dir, Deno.realPathSync(initial));
    assertEquals(
      a.plugins.installed.current("invalid-source")?.diagnostic?.code,
      "plugin_manifest_invalid",
    );
    assertEquals(
      Deno.readTextFileSync(`${local}/app.js`),
      'export function activate() { return "must not load"; }',
    );
    const page = initialEntry.manifest.settings[0];
    for (const [i, bundle] of bundles.entries()) {
      await pluginReady(runtime[i], probe);
      const store = bundle.pluginData.forPlugin(probe);
      await store.save({ private: `data-${i}` }, 0);
      const settings = await store.page(page);
      await store.savePage(
        page,
        { message: `settings-${i}` },
        settings.revision,
        settings.sourceKey,
      );
      await pluginReady(runtime[i], probe);
      await renderPluginsReady(bundle.plugins, [probe, "globnotes-mark"]);
    }
    const render = a.plugins.hosts.get(probe)!;
    assertEquals(await render.call("parseNode", [paths]), {
      label: "first",
      native: ["NotCapable", "NotCapable", "NotCapable"],
      note: "alpha note",
      // A nested note belongs to the parent's mediated view, not to native
      // Deno file access. The two vaults still keep independent plugin state.
      child: "child note",
      external: "explicitly granted external bytes",
    });
    const admin = a.identity.authority.lease(
      principalFor(signing.capture().value.signingRevision),
      "manageVault",
    );
    const toggle = "globnotes-autosave-timer";
    const policy = await a.plugins.policy.read();
    await a.plugins.policy.setEnabled(
      toggle,
      false,
      policy.metadata,
      admin.assertCurrent,
    );
    assertEquals(
      (await a.plugins.catalog()).plugins.find(({ id }) => id === toggle)
        ?.enabled,
      false,
    );
    assertEquals(
      (await b.plugins.catalog()).plugins.find(({ id }) => id === toggle)
        ?.enabled,
      true,
    );
    const localPolicy = Deno.readTextFileSync(
      `${a.config.statePath}/plugins.json`,
    );
    await Promise.all(bundles.map((bundle) => approve(bundle, address)));
    function expected(label: string, net: string[]) {
      return net.map((network, i) => ({
        label,
        network,
        data: { private: `data-${i}` },
        message: `settings-${i}`,
      }));
    }
    const consume = () =>
      Promise.all(
        runtime.map((service) => service.invokeCommand(probe, "read", {})),
      );
    assertEquals(
      await consume(),
      expected("first", ["receiver observed", "receiver observed"]),
    );
    const oldHosts = bundles.map((bundle) => bundle.plugins.hosts.get(probe));
    const oldService = runtime.map((instance) =>
      instance.status(probe)?.generation
    );
    const oldBrowser = bundles.map((bundle) =>
      bundle.plugins.browserOwner(probe)?.epoch
    );
    const unaffected = bundles.map((bundle) =>
      bundle.plugins.hosts.get("globnotes-mark")
    );
    assertEquals(unaffected.map((host) => host?.available), [true, true]);
    const beforeConsent = await Promise.all(
      bundles.map((bundle) => bundle.pluginNetwork.view(probe)),
    );
    seedCode(initial, "second", address, paths.slice(1));
    // One vault's read notices the change; the other vault retires it too.
    a.plugins.installed.current(probe);
    oldHosts.forEach((host) => assertEquals(host?.available, false));
    const replacement = a.plugins.installed.current(probe);
    assert(replacement?.manifest);
    assertStrictEquals(b.plugins.installed.current(probe), replacement);
    assertNotEquals(replacement.fingerprint, initialEntry.fingerprint);
    assertEquals(
      bundles.map((bundle) => bundle.plugins.browserOwner(probe)?.epoch),
      oldBrowser.map((epoch) => epoch! + 1),
    );
    await Promise.all(bundles.map(async (bundle, i) => {
      await pluginReady(runtime[i], probe);
      await renderPluginsReady(bundle.plugins, [probe, "globnotes-mark"]);
      assertNotEquals(runtime[i].status(probe)?.generation, oldService[i]);
      const retained = bundle.plugins.hosts.get("globnotes-mark");
      assertStrictEquals(retained, unaffected[i]);
      assertEquals(retained?.available, true);
    }));
    assertEquals(
      await consume(),
      expected("second", ["NotCapable", "NotCapable"]),
    );
    assertEquals(requests, 2);
    await Promise.all(bundles.map(async (bundle, i) => {
      const view = await bundle.pluginNetwork.view(probe);
      assertEquals([
        view.approvedNetwork,
        view.effectiveNetwork,
        view.effectiveImports,
      ], [[], [], []]);
      const history =
        (await bundle.pluginNetwork.store.read(probe)).record.priorConsent;
      assertEquals(history, [{
        codeFingerprint: beforeConsent[i].source.codeFingerprint,
        network: [{ type: "host", authority: address }],
        imports: [],
      }]);
    }));
    await approve(a, address);
    assertEquals(
      await consume(),
      expected("second", ["receiver observed", "NotCapable"]),
    );
    assertEquals(requests, 3);
    await approve(b, address);
    assertEquals(
      await consume(),
      expected("second", ["receiver observed", "receiver observed"]),
    );
    assertEquals(requests, 5);
    assertEquals(
      Deno.readTextFileSync(`${a.config.statePath}/plugins.json`),
      localPolicy,
    );
    assertEquals(
      (await b.plugins.catalog()).plugins.find(({ id }) => id === toggle)
        ?.enabled,
      true,
    );
  }));

Deno.test("all ten bundled plugins are available on the prepared shared-catalog path", () =>
  identityFixture(async (root, scope) => {
    Deno.mkdirSync(`${root}/alpha`);
    const { registry, services } = vaultServicesFixture(root, scope);
    registry.register(
      { id: VAULT_A, name: "alpha", origin: "adopted" },
      createUuid(),
      0,
    );
    const bundle = await services.open(VAULT_A);
    assert(bundle);
    await services.activate(VAULT_A);
    const manager = bundle.plugins;
    assertEquals(manager.enabledManifests().map(({ id }) => id), bundled);
    await renderPluginsReady(manager, renderers);
    assertEquals([...manager.hosts.keys()].sort(), renderers);
    for (const id of renderers) {
      const returned = await manager.hosts.get(id)!.call("getSelectors", []);
      assert(Array.isArray(returned) && returned.length > 0, id);
    }
    await pluginReady(manager.runtime!, "globnotes-backup");
    const backupStatus = await manager.runtime!.invokeCommand(
      "globnotes-backup",
      "status",
      {},
    ) as { completed: number; failed: number };
    assertEquals([backupStatus.completed, backupStatus.failed], [0, 0]);
    assert(
      manager.getModule("globnotes-autosave-timer", "application")?.includes(
        "function activate",
      ),
    );
    const peer = await bundle.drivers.create({
      plugin: "globnotes-remotely-save",
      label: "Fixture",
      settings: {},
    }, () => {});
    assertEquals(
      bundle.drivers.peers.instance(peer.id)?.plugin,
      "globnotes-remotely-save",
    );
    await bundle.drivers.update(peer.id, {
      revision: peer.revision,
      label: "Fixture",
      enabled: true,
      settings: {
        backend: "webdav",
        webdavUrl: "http://storage.invalid/",
        webdavAuth: "basic",
        webdavUsername: "fixture",
      },
    }, () => {});
    const driver = (await bundle.drivers.view()).instances.find(({ id }) =>
      id === peer.id
    );
    assertEquals(driver?.status, "locked");
    assertEquals(driver?.reason, "needs WebDAV password");
  }));
