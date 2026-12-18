// SPDX-License-Identifier: LGPL-3.0-only

/**
 * External metadata selects <base>/globnotes; unset retains in-tree metadata.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import * as path from "@std/path";
import { bootServer } from "./helpers/boot.ts";
import { createUuid } from "../shared/uuid.ts";
import { fixtureAdmin } from "./helpers/fixture_http.ts";
import { withFixtureDirectory } from "./helpers/fixture_layout.ts";

const initialAccount = () => ({
  username: "alice",
  password: "password",
  everybody: "edit",
  updateId: createUuid(),
});

Deno.test("state dir: GLOBNOTES__METADATA_PATH selects per-vault metadata", async (t) => {
  const vault = await Deno.makeTempDir({ prefix: "gn-vault-" });
  const metadataBase = await Deno.makeTempDir({ prefix: "gn-state-" });
  const stateDir = path.join(metadataBase, "globnotes");
  const server = await bootServer({
    GLOBNOTES_GLOBNOTES_PATH: vault,
    GLOBNOTES__METADATA_PATH: metadataBase,
  });
  try {
    await t.step("setup config lands in the state dir", async () => {
      const setup = await fetch(`${server.baseUrl}/_/api/setup`);
      assertEquals([setup.status, await setup.json()], [200, {
        setupRequired: true,
        vaultTarget: true,
      }]);
      const res = await fetch(`${server.baseUrl}/_/api/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(initialAccount()),
      });
      assertEquals(res.status, 200);
      assert(Deno.statSync(path.join(stateDir, "access.json")).isFile);
      assert(
        Deno.statSync(path.join(metadataBase, "_", "accounts.json")).isFile,
      );
      await res.body?.cancel();
      // The vault must NOT grow a .globnotes dir.
      let legacy = false;
      try {
        Deno.statSync(path.join(vault, ".globnotes"));
        legacy = true;
      } catch { /* expected: absent */ }
      assertEquals(legacy, false);
    });

    await t.step("index.sqlite lands in the state dir", () => {
      assert(Deno.statSync(path.join(stateDir, "index.sqlite")).isFile);
    });

    await t.step("notes land in the vault", async () => {
      const res = await fetch(`${server.baseUrl}/_/api/notes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "hello", content: "# Hi\n" }),
      });
      assert(res.ok);
      assert(Deno.statSync(path.join(vault, "hello.md")).isFile);
    });

    await t.step("brand upload round-trips through the state dir", async () => {
      const form = new FormData();
      form.append(
        "icon",
        new File(
          ['<svg xmlns="http://www.w3.org/2000/svg"/>'],
          "icon.svg",
          { type: "image/svg+xml" },
        ),
      );
      const up = await (await fixtureAdmin(server)).fetch(
        `${server.baseUrl}/_/api/brand`,
        {
          method: "POST",
          body: form,
        },
      );
      assert(up.ok);
      assert(
        Deno.statSync(path.join(stateDir, "brand", "icon.svg")).isFile,
      );
      const got = await fetch(`${server.baseUrl}/_/brand/icon.svg`);
      assertEquals(got.status, 200);
      await got.body?.cancel();
    });

    await t.step(
      "plugins are discovered from the instance state dir",
      async () => {
        const dir = path.join(metadataBase, "_", "plugins", "testplug");
        Deno.mkdirSync(dir, { recursive: true });
        Deno.writeTextFileSync(
          path.join(dir, "manifest.json"),
          JSON.stringify({ id: "testplug", name: "Test Plug" }),
        );
        Deno.writeTextFileSync(path.join(dir, "main.js"), "export {};\n");
        const res = await (await fixtureAdmin(server)).fetch(
          `${server.baseUrl}/_/api/plugins`,
        );
        assertEquals(res.status, 200);
        const plugins = await res.json();
        assert(
          plugins.some((p: { id: string }) => p.id === "testplug"),
          "testplug discovered from the instance state dir",
        );
      },
    );
  } finally {
    await server.close();
    Deno.removeSync(vault, { recursive: true });
    Deno.removeSync(metadataBase, { recursive: true });
  }
});

for (
  const dir of [
    "metadata",
    "metadata/_",
    "metadata/globnotes",
    "notes/.globnotes",
  ]
) {
  Deno.test(`state dir: startup requires migration for legacy config in ${dir}`, () =>
    withFixtureDirectory(async (root, scope) => {
      const legacyDir = path.join(root, dir);
      const filename = path.join(legacyDir, "config.json");
      const bytes = '{"auth_type":"none","secret_key":"fixture-secret"}\n';
      await Deno.mkdir(path.join(root, "notes"));
      await Deno.mkdir(legacyDir, { recursive: true });
      await Deno.writeTextFile(filename, bytes);

      const migration =
        "Account migration required; public setup is unavailable.";
      const error = await assertRejects(
        () =>
          scope.acquire(() =>
            bootServer({
              GLOBNOTES__VAULTS_BASEPATH: path.join(root, "vaults"),
              GLOBNOTES_GLOBNOTES_PATH: path.join(root, "notes"),
              GLOBNOTES__METADATA_PATH: path.join(root, "metadata"),
            }), (server) => server.close()),
        Error,
        `exit code 1). stderr:\n${migration}`,
      );
      assertEquals([
        error.message.split("stderr:\n")[1],
        await Deno.readTextFile(filename),
      ], [
        `${migration}\n`,
        bytes,
      ]);
    }));
}

Deno.test("state dir: unset var keeps the legacy vault layout", async () => {
  const vault = await Deno.makeTempDir({ prefix: "gn-legacy-default-" });
  const server = await bootServer({ GLOBNOTES_GLOBNOTES_PATH: vault });
  try {
    const res = await fetch(`${server.baseUrl}/_/api/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(initialAccount()),
    });
    assertEquals(res.status, 200);
    assert(
      Deno.statSync(
        path.join(server.layout.instance, ".globnotes", "accounts.json"),
      ).isFile,
    );
    assert(
      Deno.statSync(path.join(vault, ".globnotes", "index.sqlite")).isFile,
    );
  } finally {
    await server.close();
    Deno.removeSync(vault, { recursive: true });
  }
});
