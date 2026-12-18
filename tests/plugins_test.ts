import { testMetadata, testServices } from "./helpers/environment.ts";
// SPDX-License-Identifier: LGPL-3.0-only
import { publicScenario } from "./helpers/fixture_scenarios.ts";

/**
 * Plugin sandbox tests — manifest parsing, capability → permission
 * mapping, PluginHost worker lifecycle (spawn/dispatch/respawn), the
 * ctx RPC back-channel, and permission-narrowing enforcement. Spawns
 * real Workers (no server boot needed).
 */

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import * as path from "@std/path";
import { GlobalConfig } from "./helpers/config.ts";
import { FileServing } from "../server/files/file_serving.ts";
import { FileSystemNotes } from "../server/notes/file_system.ts";
import {
  discoverPluginDirs,
  readManifest,
  workerPermissions,
} from "../server/plugins/manifest.ts";
import { PluginHost } from "../server/plugins/host.ts";
import { createPluginManager } from "./helpers/plugin_manager.ts";
import { pluginRpc } from "../server/plugins/rpc.ts";
import { initState } from "../server/state.ts";
import { Fts5Indexer } from "../server/search/fts5.ts";
import { bootServer } from "./helpers/boot.ts";
import { testEnvironment } from "./helpers/environment.ts";
import { installedSource } from "../server/plugins/installed_source.ts";

function writePlugin(
  vault: string,
  id: string,
  mainJs: string,
  manifest: Record<string, unknown> = {},
): void {
  const dir = path.join(vault, ".globnotes", "plugins", id);
  Deno.mkdirSync(dir, { recursive: true });
  Deno.writeTextFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({ id, ...manifest }),
  );
  Deno.writeTextFileSync(path.join(dir, "main.js"), mainJs);
}

const nullRpc = () => Promise.resolve(null);

Deno.test("plugins: manifest parsing", async (t) => {
  const vault = await Deno.makeTempDir();
  try {
    writePlugin(vault, "alpha", "export function getSelectors() {}", {
      name: "Alpha",
    });

    await t.step("valid manifest", () => {
      const m = readManifest(
        path.join(vault, ".globnotes", "plugins", "alpha"),
      );
      assertEquals(m.id, "alpha");
      assertEquals(m.name, "Alpha");
      assertEquals(m.entry, "main.js");
      assertEquals(m.capabilities.read, ["vault"]);
      assertEquals(m.capabilities.network, false);
    });

    await t.step("id must match directory name", () => {
      const dir = path.join(vault, ".globnotes", "plugins", "beta");
      Deno.mkdirSync(dir, { recursive: true });
      Deno.writeTextFileSync(
        path.join(dir, "manifest.json"),
        JSON.stringify({ id: "wrong" }),
      );
      Deno.writeTextFileSync(path.join(dir, "main.js"), "");
      let err: Error | null = null;
      try {
        readManifest(dir);
      } catch (e) {
        err = e as Error;
      }
      assert(err !== null && err.message.includes("does not match"));
    });

    await t.step("missing entry → error", () => {
      const dir = path.join(vault, ".globnotes", "plugins", "gamma");
      Deno.mkdirSync(dir, { recursive: true });
      Deno.writeTextFileSync(
        path.join(dir, "manifest.json"),
        JSON.stringify({ id: "gamma" }),
      );
      let err: Error | null = null;
      try {
        readManifest(dir);
      } catch (e) {
        err = e as Error;
      }
      assert(err !== null && err.message.includes("entry"));
    });

    await t.step("discoverPluginDirs finds plugin dirs", () => {
      const dirs = discoverPluginDirs(
        path.join(vault, ".globnotes", "plugins"),
      );
      assert(dirs.some((d) => d.endsWith("alpha")));
    });
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("plugins: declared file grants and consent-gated network permissions", async () => {
  const vault = await Deno.makeTempDir();
  try {
    writePlugin(vault, "caps", "", {
      capabilities: {
        network: ["esm.sh"],
        write: ["out"],
        read: ["vault", "data"],
      },
    });
    const m = readManifest(path.join(vault, ".globnotes", "plugins", "caps"));
    const perms = workerPermissions(m, vault) as unknown as {
      net: unknown;
      import: unknown;
      read: string[];
      write: string[] | false;
      env: unknown;
    };
    assertEquals(
      m.capabilities.network,
      ["esm.sh"],
      "manifest retains requested intent",
    );
    assertEquals(perms.net, false, "declarations are not operator approvals");
    assertEquals(perms.import, false, "legacy import intent is not consent");
    assertEquals(perms.read, [
      path.join(vault, ".globnotes", "plugins", "caps"),
      vault,
      path.join(vault, "data"),
    ]);
    assertEquals(
      perms.write,
      false,
      "contract 2: write grants are action grants, never raw Worker writes",
    );
    assertEquals(perms.env, false);
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("plugins: host dispatch + ctx RPC", async (t) => {
  const vault = await Deno.makeTempDir();
  try {
    writePlugin(
      vault,
      "echo",
      `export function getSelectors() {
         return [{ node: "fence", language: "echo" }];
       }
       export async function parseNode(node, ctx) {
         if (node.kind === "rpc") {
           const note = await ctx.readNote("hello");
           return { kind: "parts", parts: ["<p>" + note.content + "</p>"] };
         }
         if (node.kind === "fail") {
           await ctx.readNote("missing");
         }
         return null;
       }`,
    );
    const manifest = readManifest(
      path.join(vault, ".globnotes", "plugins", "echo"),
    );
    const rpcCalls: string[] = [];
    const rpc = (method: string, args: unknown[]) => {
      rpcCalls.push(`${method}:${args[0] ?? ""}`);
      if (method === "readNote" && args[0] === "hello") {
        return Promise.resolve({ path: "hello", content: "world" });
      }
      return Promise.reject(new Error("note not found"));
    };
    const host = new PluginHost(manifest, vault, rpc, 2);
    try {
      await host.start();

      await t.step("getSelectors", async () => {
        const selectors = await host.call("getSelectors", []) as {
          node: string;
        }[];
        assertEquals(selectors[0].node, "fence");
      });

      await t.step("parseNode abstain (null)", async () => {
        const result = await host.call("parseNode", [{ kind: "plain" }]);
        assertEquals(result, null);
      });

      await t.step("ctx RPC roundtrip", async () => {
        const result = await host.call("parseNode", [{ kind: "rpc" }]) as {
          kind: string;
          parts: string[];
        };
        assertEquals(result.parts, ["<p>world</p>"]);
        assertEquals(rpcCalls, ["readNote:hello"]);
      });

      await t.step("ctx RPC rejection propagates", async () => {
        await assertRejects(
          () => host.call("parseNode", [{ kind: "fail" }]),
          Error,
          "note not found",
        );
      });

      await t.step("both workers answer (dispatch rotates)", async () => {
        const results = await Promise.all([
          host.call("getSelectors", []),
          host.call("getSelectors", []),
        ]);
        assert(results.every((r) => Array.isArray(r)));
      });
    } finally {
      await host.stop();
    }
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("plugins: permissions are enforced inside the worker", async () => {
  const vault = await Deno.makeTempDir();
  try {
    writePlugin(
      vault,
      "leak",
      `export function parseNode(node) {
         const results = {};
         try { Deno.env.get("HOME"); results.env = "LEAKED"; }
         catch { results.env = "blocked"; }
         try { Deno.readTextFileSync("/etc/hostname"); results.read = "LEAKED"; }
         catch { results.read = "blocked"; }
         return results;
       }`,
    );
    const manifest = readManifest(
      path.join(vault, ".globnotes", "plugins", "leak"),
    );
    const host = new PluginHost(manifest, vault, nullRpc, 1);
    try {
      await host.start();
      const result = await host.call("parseNode", [{}]) as Record<
        string,
        string
      >;
      assertEquals(result.env, "blocked");
      assertEquals(result.read, "blocked");
    } finally {
      await host.stop();
    }
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("plugins: hung worker is killed and respawned", async () => {
  const vault = await Deno.makeTempDir();
  try {
    writePlugin(
      vault,
      "hanger",
      `export function getSelectors() { return []; }
       export function parseNode(node) {
         if (node.hang) { for (;;) {} }
         return "alive";
       }`,
    );
    const manifest = readManifest(
      path.join(vault, ".globnotes", "plugins", "hanger"),
    );
    const host = new PluginHost(manifest, vault, nullRpc, 1);
    try {
      await host.start();
      assertEquals(await host.call("parseNode", [{}]), "alive");

      // Hang the single worker — heartbeats stop, watchdog fires.
      await assertRejects(
        () => host.call("parseNode", [{ hang: true }]),
        Error,
        "heartbeat timeout",
      );

      // The respawned worker answers again.
      assertEquals(await host.call("parseNode", [{}]), "alive");
    } finally {
      await host.stop();
    }
  } finally {
    console.log(JSON.stringify({ retainedHungWorkerFixture: vault }));
  }
});

Deno.test("plugins: manager discovery skips broken plugins", async () => {
  const vault = await Deno.makeTempDir();
  try {
    writePlugin(
      vault,
      "good",
      `export function getSelectors() { return ["good"]; }`,
    );
    // Broken: manifest id mismatch.
    const bad = path.join(vault, ".globnotes", "plugins", "bad");
    Deno.mkdirSync(bad, { recursive: true });
    Deno.writeTextFileSync(
      path.join(bad, "manifest.json"),
      JSON.stringify({ id: "wrong" }),
    );
    Deno.writeTextFileSync(path.join(bad, "main.js"), "");

    const manager = createPluginManager(vault, nullRpc, 1);
    try {
      await manager.start();
      assert(manager.hosts.has("good"));
      assert(!manager.hosts.has("bad"));
      const selectors = await manager.hosts.get("good")!.call(
        "getSelectors",
        [],
      );
      assertEquals(selectors, ["good"]);
    } finally {
      await manager.stop();
    }
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("plugins: server boots with a plugin in the vault", async () => {
  const vault = await Deno.makeTempDir();
  try {
    writePlugin(
      vault,
      "bootplug",
      `export function getSelectors() { return []; }`,
    );
    const server = await bootServer({
      fixtureScenario: publicScenario(),
      GLOBNOTES_GLOBNOTES_PATH: vault,
    });
    try {
      const res = await fetch(`${server.baseUrl}/_/api/health`);
      assertEquals(res.status, 200);
      await res.body?.cancel();
    } finally {
      await server.close();
    }
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("plugins: dual-mode manifest client entry", async () => {
  const vault = await Deno.makeTempDir();
  try {
    // Default client entry is the Obsidian-style client.js.
    writePlugin(vault, "default-client", "");
    const m1 = readManifest(
      path.join(vault, ".globnotes", "plugins", "default-client"),
    );
    assertEquals(m1.clientEntry, "client.js");
    // Override via manifest "client": { "entry": ... }.
    writePlugin(vault, "override-client", "", {
      client: { entry: "panel.js" },
    });
    Deno.writeTextFileSync(
      path.join(vault, ".globnotes", "plugins", "override-client", "panel.js"),
      "export default [];",
    );
    const m2 = readManifest(
      path.join(vault, ".globnotes", "plugins", "override-client"),
    );
    assertEquals(m2.clientEntry, "panel.js");
    // A vault-writable manifest cannot point the client endpoint outside
    // the plugin directory.
    writePlugin(vault, "escape-client", "", {
      client: { entry: "../escape.js" },
    });
    assertThrows(() =>
      readManifest(
        path.join(vault, ".globnotes", "plugins", "escape-client"),
      )
    );
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("plugins: listPlugins flags dual-mode plugins", async () => {
  const vault = await Deno.makeTempDir();
  try {
    writePlugin(vault, "dual", "");
    Deno.writeTextFileSync(
      path.join(vault, ".globnotes", "plugins", "dual", "client.js"),
      "export default [];",
    );
    writePlugin(vault, "single", "");
    Deno.writeTextFileSync(
      path.join(vault, ".globnotes", "plugins.json"),
      JSON.stringify({ disabled: ["single"] }),
    );

    const manager = createPluginManager(vault, nullRpc, 0);
    const listed = manager.listPlugins();
    assertEquals(
      listed.find((p) => p.id === "dual"),
      { id: "dual", name: "dual", version: "0.0.0", client: true },
    );
    // Disabled plugins are excluded entirely (same as before).
    assert(!listed.some((p) => p.id === "single"));
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("plugins: client module endpoint serves fresh from disk", async () => {
  const root = await Deno.makeTempDir();
  const vault = path.join(root, "notes");
  try {
    await Deno.mkdir(vault);
    const clientFile = path.join(
      root,
      ".globnotes",
      "plugins",
      "dualplug",
      "client.js",
    );
    writePlugin(root, "dualplug", "");
    Deno.writeTextFileSync(clientFile, "export default [];");
    writePlugin(root, "plainplug", "");

    const server = await bootServer({
      fixtureScenario: publicScenario(),
      GLOBNOTES__VAULTS_BASEPATH: root,
      GLOBNOTES_GLOBNOTES_PATH: vault,
    });
    try {
      const asset = (id: string) =>
        `${server.baseUrl}/_/plugins/${id}/client.js?v=${
          installedSource(path.join(root, ".globnotes", "plugins", id))
            .fingerprint
        }`;
      const url = asset("dualplug");
      const res = await fetch(url);
      assertEquals(res.status, 200);
      assertEquals(
        res.headers.get("content-type"),
        "text/javascript; charset=utf-8",
      );
      assertEquals(await res.text(), "export default [];");
      // Fresh from disk: an edit shows without a restart.
      Deno.writeTextFileSync(clientFile, "export default [1];");
      const res2 = await fetch(asset("dualplug"));
      assertEquals(await res2.text(), "export default [1];");
      const retired = await fetch(url);
      assertEquals(retired.status, 404);
      await retired.body?.cancel();
      // Unknown id and single-mode plugin are 404s.
      assertEquals(
        (await fetch(`${server.baseUrl}/_/plugins/unknown/client.js`)).status,
        404,
      );
      assertEquals(
        (
          await fetch(asset("plainplug"))
        ).status,
        404,
      );
    } finally {
      await server.close();
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("plugins: app.js endpoint serves the browser runtime entry for enabled plugins", async () => {
  const root = await Deno.makeTempDir();
  const vault = path.join(root, "notes");
  try {
    await Deno.mkdir(vault);
    writePlugin(root, "appmod", "", {
      runtime: { client: "application.js" },
    });
    Deno.writeTextFileSync(
      path.join(root, ".globnotes", "plugins", "appmod", "application.js"),
      "export function activate() {}",
    );
    writePlugin(root, "noapp", "");

    const server = await bootServer({
      fixtureScenario: publicScenario(),
      GLOBNOTES__VAULTS_BASEPATH: root,
      GLOBNOTES_GLOBNOTES_PATH: vault,
    });
    try {
      const asset = (id: string) =>
        `${server.baseUrl}/_/plugins/${id}/app.js?v=${
          installedSource(path.join(root, ".globnotes", "plugins", id))
            .fingerprint
        }`;
      const res = await fetch(asset("appmod"));
      assertEquals(res.status, 200);
      assertEquals(await res.text(), "export function activate() {}");
      assertEquals(
        (await fetch(asset("noapp"))).status,
        404,
      );
      // Vault-disabled plugins do not serve modules.
      Deno.writeTextFileSync(
        path.join(vault, ".globnotes", "plugins.json"),
        JSON.stringify({ disabled: ["appmod"] }),
      );
      assertEquals(
        (await fetch(asset("appmod"))).status,
        404,
      );
    } finally {
      await server.close();
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("plugins: pluginRpc resolves against injected vault stores", async () => {
  const vault = await Deno.makeTempDir();
  try {
    const env = testEnvironment({
      GLOBNOTES_GLOBNOTES_PATH: vault,
      fixtureScenario: publicScenario(),
    });
    Deno.writeTextFileSync(path.join(vault, "hello.md"), "hi there");
    Deno.writeTextFileSync(path.join(vault, "data.bin"), "bytes");

    const config = new GlobalConfig(env);
    const notes = new FileSystemNotes(vault, {}, testServices(env).notes);
    const indexer = new Fts5Indexer(
      testMetadata(vault),
      testServices(env).index,
    );
    const files = new FileServing(vault);
    initState(config, null, notes, indexer, files);

    const reads = {
      notes,
      files,
      indexer,
      pathPrefix: () => config.pathPrefix,
    };
    const note = await pluginRpc(reads, "readNote", ["hello"]) as {
      content: string;
    };
    assertEquals(note.content, "hi there");

    const titles = await pluginRpc(reads, "listPaths", []);
    assertEquals(titles, ["hello"]);

    const file = await pluginRpc(reads, "readFile", ["data.bin"]) as {
      mediaType: string;
      body: Uint8Array;
    };
    assertEquals(new TextDecoder().decode(file.body), "bytes");

    // Search needs the initial index build; subsequent changes follow the hub.
    indexer.startBackgroundSync();
    await indexer.settle();
    const hits = await pluginRpc(reads, "search", ["hi"]) as { path: string }[];
    assertEquals(hits.length, 1);
    assertEquals(hits[0].path, "hello");

    assertEquals(config.fixtureIdentity?.everybody, "edit");
  } finally {
    await Deno.remove(vault, { recursive: true });
  }
});
