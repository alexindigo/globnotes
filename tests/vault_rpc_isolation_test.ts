// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { FileNotFoundError } from "../server/files/file_serving.ts";
import { isReadableNotePath } from "../server/helpers.ts";
import { captureDirectoryIdentity } from "../server/hub/reserved_roots.ts";
import {
  classifyWriteTarget,
  readGrantCovers,
} from "../server/plugins/lifecycle.ts";
import { readManifest } from "../server/plugins/manifest.ts";
import { renderPluginRpc, servicePluginRpc } from "../server/plugins/rpc.ts";
import type { VaultServices } from "../server/vaults/services.ts";
import { createUuid } from "../shared/uuid.ts";
import { identityFixture, VAULT_A, VAULT_B } from "./helpers/identity.ts";
import { driverDeclaration, minimalDriver } from "./helpers/driver_fixture.ts";
import { pluginReady, renderPluginsReady } from "./helpers/plugin_ready.ts";
import { withPluginFixture } from "./helpers/plugin_fixture.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import { vaultServicesFixture } from "./helpers/vault_services.ts";
import { done, pending, waitUntil } from "./helpers/wait.ts";

const plugin = "same-plugin";
const hiddenPlugin = "hidden-plugin";

Deno.test("cross-vault denial: mediated grants, service RPC and render RPC reject foreign targets before a read", () =>
  withPluginFixture(async ({ root, vault, statePath, install }, scope) => {
    const foreign = `${root}/foreign`;
    Deno.mkdirSync(foreign);
    const target = `${foreign}/missing.txt`;
    const manifest = readManifest(
      await install("foreign-policy", {}, {
        "main.js": "export const fixture = true;",
      }),
    );
    manifest.capabilities.read = ["vault", foreign];
    manifest.capabilities.write = ["vault", foreign];
    const identity = captureDirectoryIdentity(foreign);
    const foreignVaultRoots = () => [identity];
    const deps = { vaultPath: vault, statePath, foreignVaultRoots };
    const message = "path is outside the plugin's declared read grants";
    const render = renderPluginRpc({ ...deps, mediatedRender: true });
    const service = servicePluginRpc({ ...deps, actions: () => null });
    const retire = fixtureGate(scope);
    const authority = {
      role: "service" as const,
      pre: false,
      generation: "foreign-policy",
      generationRetired: retire.promise,
      current: () => true,
      generationCurrent: () => true,
      release: Promise.resolve({ status: "settled" as const }),
    };
    try {
      const failures = await Promise.allSettled([
        assertRejects(
          () => render(manifest, "readFile", [target]),
          Error,
          message,
        ),
        assertRejects(
          () => service(manifest, "files.read", [target], authority),
          Error,
          message,
        ),
      ]);
      assertEquals(
        [
          failures[0].status,
          failures[1].status,
          readGrantCovers(
            manifest,
            vault,
            statePath,
            target,
            foreignVaultRoots,
          ),
        ],
        ["fulfilled", "fulfilled", false],
      );
      assertThrows(
        () =>
          classifyWriteTarget(
            manifest,
            vault,
            statePath,
            target,
            foreignVaultRoots,
          ),
        Error,
        "path is outside the plugin's declared grants",
      );
    } finally {
      retire.resolve();
      await retire.promise;
    }
  }));

Deno.test("render RPC allows a nested note to its parent vault and keeps parent siblings and nested metadata private", () =>
  withPluginFixture(async ({ vault, statePath, install }) => {
    const child = `${vault}/child`;
    Deno.mkdirSync(`${child}/.globnotes`, { recursive: true });
    Deno.writeTextFileSync(`${child}/note.md`, "nested note");
    const manifest = readManifest(
      await install("nested-policy", {}, {
        "main.js": "export const fixture = true;",
      }),
    );
    manifest.capabilities.read = ["vault", vault];
    const parentRoot = captureDirectoryIdentity(vault);
    const childRoot = captureDirectoryIdentity(child);
    const parent = renderPluginRpc({
      vaultPath: vault,
      statePath,
      mediatedRender: true,
      foreignVaultRoots: () => [childRoot],
    });
    const nested = renderPluginRpc({
      vaultPath: child,
      statePath: `${child}/.globnotes`,
      mediatedRender: true,
      foreignVaultRoots: () => [parentRoot],
    });
    const result = await parent(manifest, "readFile", [`${child}/note.md`]) as {
      body: Uint8Array;
    };
    assertEquals(new TextDecoder().decode(result.body), "nested note");
    const message = "path is outside the plugin's declared read grants";
    await assertRejects(
      () => parent(manifest, "readFile", [`${child}/.globnotes/missing`]),
      Error,
      message,
    );
    await assertRejects(
      () => nested(manifest, "readFile", [`${vault}/sibling.md`]),
      Error,
      message,
    );
  }));

function seedVault(root: string, name: string) {
  const folder = `${root}/${name}`;
  const metadata = `${root}/metadata`;
  const hidden = `${folder}/.obsidian/plugins/${hiddenPlugin}`;
  Deno.mkdirSync(hidden, { recursive: true });
  Deno.writeTextFileSync(`${folder}/same.md`, `# ${name}\n\nneedle ${name}`);
  Deno.writeTextFileSync(`${folder}/only-${name}.md`, `${name} note`);
  Deno.writeTextFileSync(`${folder}/asset.txt`, `${name} asset`);
  Deno.writeTextFileSync(`${folder}/.obsidian/private.md`, `${name} private`);
  Deno.mkdirSync(`${folder}/.globnotes`);
  Deno.writeTextFileSync(`${folder}/.globnotes/canary.txt`, `${name} state`);
  Deno.writeTextFileSync(
    `${hidden}/manifest.json`,
    JSON.stringify({ id: hiddenPlugin, entry: "main.js" }),
  );
  Deno.writeTextFileSync(
    `${hidden}/main.js`,
    "throw new Error('Obsidian files must not be loaded');",
  );
  Deno.mkdirSync(`${metadata}/${name}`, { recursive: true });
  Deno.writeTextFileSync(`${metadata}/${name}/canary.txt`, `${name} metadata`);
}

function install(root: string, instancePath: string) {
  const metadata = `${root}/metadata`;
  const installed = `${instancePath}/plugins/${plugin}`;
  Deno.mkdirSync(installed, { recursive: true });
  Deno.writeTextFileSync(
    `${installed}/manifest.json`,
    JSON.stringify({
      id: plugin,
      entry: "main.js",
      runtime: { server: "service.js" },
      driver: driverDeclaration,
      capabilities: {
        read: ["vault"],
        write: ["vault"],
        network: false,
        imports: false,
        filesystem: {
          read: [
            "vault",
            "../alpha/.globnotes",
            "../beta/.globnotes",
            `${metadata}/alpha`,
            `${metadata}/beta`,
            instancePath,
          ],
          write: [],
        },
      },
    }),
  );
  Deno.writeTextFileSync(`${installed}/driver.js`, minimalDriver);
  Deno.writeTextFileSync(
    `${installed}/main.js`,
    `
    export function getSelectors() { return [{node:'probe'}]; }
    export async function parseNode(_, ctx) {
      return {content: (await ctx.readNote('same')).content, prefix: await ctx.pathPrefix(),
        file: new TextDecoder().decode((await ctx.readFile('asset.txt')).body)};
    }
  `,
  );
  Deno.writeTextFileSync(
    `${installed}/service.js`,
    `
    export function activate(ctx) {
      const command = (id, run) => ctx.commands.register({id,label:id,target:'server'},run);
      command('inspect', async (other) => {
        const read = async path => {
          try { return new TextDecoder().decode(await ctx.fs.readFile(path)); }
          catch (error) { return error.code; }
        };
        const denied = await Promise.all([
          '../' + other + '/.obsidian/private.md',
          '../' + other + '/.globnotes/canary.txt',
          ${JSON.stringify(metadata)} + '/' + other + '/canary.txt',
          ${JSON.stringify(`${instancePath}/canary.txt`)},
        ].map(read));
        return { content: (await ctx.readNote('same')).content,
          hidden: new TextDecoder().decode(await ctx.fs.readFile('.obsidian/private.md')),
          denied, paths: (await ctx.listPaths()).filter(path => !path.startsWith('.')).sort(),
          prefix: await ctx.pathPrefix(),
          file: new TextDecoder().decode((await ctx.files.read('asset.txt')).body),
          metadata: await ctx.metadata.get('same.md'),
          search: (await ctx.search('needle')).map(x => ({path:x.path, title:x.title})) };
      });
      command('queue', async (content) => {
        const data = await ctx.data.load();
        await ctx.data.save({ content }, data.revision);
        return ctx.actions.request('create',{path:'queued',content,base:{kind:'absent'}});
      });
      command('receipt', async id => {
        const r = await ctx.actions.result(id);
        return {status:r.status,path:r.result?.path ?? null};
      });
    }
  `,
  );
}

function ready(bundle: VaultServices) {
  return waitUntil(
    () =>
      bundle.metadata.catchingUp
        ? pending({ cursor: bundle.metadata.cursor })
        : done(),
    {
      label: "metadata follower reached its vault watermark",
    },
  );
}

function secretBytes(bundle: VaultServices, id: string) {
  const db = new DatabaseSync(
    `${bundle.config.statePath}/driver-secrets.sqlite`,
    { readOnly: true },
  );
  try {
    return db.prepare("SELECT value FROM secrets WHERE peer=? AND key='token'")
      .get(id)?.value;
  } finally {
    db.close();
  }
}

Deno.test("two real bundle Workers keep same-name reads, queued writes, receipts, metadata and driver secrets vault-local", () =>
  identityFixture(async (root, scope) => {
    const { registry, services, instancePath } = vaultServicesFixture(
      root,
      scope,
      undefined,
      { GLOBNOTES__METADATA_PATH: `${root}/metadata` },
    );
    Deno.writeTextFileSync(`${instancePath}/canary.txt`, "instance metadata");
    seedVault(root, "alpha");
    seedVault(root, "beta");
    install(root, instancePath);
    registry.register(
      { id: VAULT_A, name: "alpha", origin: "adopted" },
      createUuid(),
      0,
    );
    registry.register(
      { id: VAULT_B, name: "beta", origin: "adopted" },
      createUuid(),
      1,
    );
    const [a, b] = await Promise.all([
      services.open(VAULT_A),
      services.open(VAULT_B),
    ]);
    assert(a);
    assert(b);
    await Promise.all([services.activate(VAULT_A), services.activate(VAULT_B)]);
    const bundles = [a, b];
    await Promise.all(bundles.map(async (bundle) => {
      await Promise.all([
        bundle.indexer.settle(),
        ready(bundle),
        pluginReady(bundle.plugins.runtime!, plugin),
      ]);
      assertEquals(bundle.plugins.hosts.size, 0);
      assertEquals(
        bundle.plugins.installed.current(hiddenPlugin),
        undefined,
      );
      assertThrows(
        () => bundle.files.get(".obsidian/private.md"),
        FileNotFoundError,
        "'.obsidian/private.md' not found.",
      );
      assertThrows(
        () => isReadableNotePath(".obsidian/private"),
        Error,
        "path path segments cannot start with '.'",
      );
    }));

    const expected = (name: string) => ({
      content: `# ${name}\n\nneedle ${name}`,
      prefix: `/${name}`,
      file: `${name} asset`,
    });
    const serviceReads = await Promise.all(
      bundles.map((bundle, index) =>
        bundle.plugins.runtime!.invokeCommand(
          plugin,
          "inspect",
          index === 0 ? "beta" : "alpha",
        ) as Promise<
          {
            content: string;
            prefix: string;
            file: string;
            hidden: string;
            denied: string[];
            paths: string[];
            metadata: {
              path: string;
              headings: { text: string }[];
              pathKey: string;
              status: string;
            };
            search: { path: string; title: string }[];
          }
        >
      ),
    );
    assertEquals(
      serviceReads.map((
        { content, prefix, file, hidden, denied, paths, metadata, search },
      ) => ({
        content,
        prefix,
        file,
        hidden,
        denied,
        paths,
        metadata: {
          status: metadata.status,
          path: metadata.path,
          headings: metadata.headings.map(({ text }) => text),
        },
        search,
      })),
      ["alpha", "beta"].map((name) => ({
        ...expected(name),
        hidden: `${name} private`,
        denied: ["fs_denied", "fs_denied", "fs_denied", "fs_denied"],
        paths: [`only-${name}`, "same"],
        metadata: { status: "ready", path: "same.md", headings: [name] },
        search: [{ path: "same", title: name }],
      })),
    );
    assertNotEquals(
      serviceReads[0].metadata.pathKey,
      serviceReads[1].metadata.pathKey,
    );
    const rendered = await Promise.all(bundles.map(async (bundle) => {
      await renderPluginsReady(bundle.plugins, [plugin]);
      const host = bundle.plugins.hosts.get(plugin);
      assert(host);
      return await host.call("parseNode", [null]);
    }));
    assertEquals(rendered, [expected("alpha"), expected("beta")]);

    const admissions = await Promise.all(
      bundles.map((bundle, i) =>
        bundle.plugins.runtime!.invokeCommand(
          plugin,
          "queue",
          `writer ${i}`,
        ) as Promise<{ requestId: string }>
      ),
    );
    const receipts = await Promise.all(bundles.map((bundle, i) => {
      const runtime = bundle.plugins.runtime!;
      return waitUntil(async () => {
        const receipt = await runtime.invokeCommand(
          plugin,
          "receipt",
          admissions[i].requestId,
        ) as { status: string; path: string | null };
        return ["accepted", "running"].includes(receipt.status)
          ? pending(receipt)
          : done(receipt);
      }, { label: `action receipt for vault ${i}` });
    }));
    assertEquals(receipts, [{ status: "completed", path: "queued" }, {
      status: "completed",
      path: "queued",
    }]);
    assertEquals(
      await Promise.all(
        bundles.map((bundle, i) =>
          bundle.plugins.runtime!.invokeCommand(
            plugin,
            "receipt",
            admissions[1 - i].requestId,
          )
        ),
      ),
      [
        { status: "unavailable", path: null },
        { status: "unavailable", path: null },
      ],
    );
    assertEquals(
      bundles.map((bundle) =>
        Deno.readTextFileSync(`${bundle.config.notesPath}/queued.md`)
      ),
      ["writer 0", "writer 1"],
    );
    assertEquals(
      await Promise.all(
        bundles.map(async (bundle) =>
          (await bundle.pluginData.forPlugin(plugin).load()).values
        ),
      ),
      [{ content: "writer 0" }, { content: "writer 1" }],
    );
    assertEquals(
      bundles.map((bundle, i) =>
        bundle.indexer.search(`"writer ${i}"`).map(({ path }) => path)
      ),
      [["queued"], ["queued"]],
    );
    assertEquals(
      bundles.map((bundle) =>
        bundle.hub.changesSince(0, { maxEntries: 100, maxBytes: 10000 }).entries
          .map(({ path, peer }) => [path, peer])
      ),
      ["alpha", "beta"].map((name) => [
        [`.obsidian/plugins/${hiddenPlugin}/main.js`, "local"],
        [`.obsidian/plugins/${hiddenPlugin}/manifest.json`, "local"],
        [".obsidian/private.md", "local"],
        ["asset.txt", "local"],
        [`only-${name}.md`, "local"],
        ["same.md", "local"],
        ["queued.md", "globnotes"],
      ]),
    );

    const peers = await Promise.all(bundles.map(async (bundle, i) => {
      const guard = () => {};
      const peer = await bundle.drivers.create({
        plugin,
        label: "Same peer",
        settings: { prefix: `vault ${i}` },
      }, guard);
      await bundle.drivers.secret(
        peer.id,
        "token",
        { revision: peer.revision, value: `fixture key ${i}` },
        false,
        guard,
      );
      return peer.id;
    }));
    assertEquals(peers, ["same-peer", "same-peer"]);
    assertEquals(
      bundles.map((
        bundle,
        i,
      ) => [
        bundle.drivers.peers.instance(peers[i])?.settings,
        secretBytes(bundle, peers[i]),
      ]),
      [
        [{ prefix: "vault 0" }, "fixture key 0"],
        [{ prefix: "vault 1" }, "fixture key 1"],
      ],
    );
    await services.closeVault(VAULT_B);
    assertEquals(a.notes.get("queued").content, "writer 0");
    assertEquals(
      await a.plugins.runtime!.invokeCommand(
        plugin,
        "receipt",
        admissions[0].requestId,
      ),
      receipts[0],
    );
  }));
