// SPDX-License-Identifier: LGPL-3.0-only
/** "Update plugins automatically" in one vault: the setting, and what the vault
 * takes by itself. */
import { assertEquals } from "@std/assert";
import { PluginPolicyStore } from "../server/plugins/data.ts";
import { withPluginFixture } from "./helpers/plugin_fixture.ts";
import { vaultRoutingFixture } from "./helpers/vault_routing.ts";

Deno.test("automatic updates: the policy route changes exactly one switch, and refuses a pinned one", () =>
  vaultRoutingFixture(async (f) => {
    const put = async (vault: "alpha" | "beta", change: unknown) => {
      const { policy } = f.services.activeBundle(f.vaultIds[vault])!.plugins;
      const before = policy.selection();
      const { revision, signature } = before.metadata;
      const response = await f.fetch(
        `/_/api/plugin-host/policy?vault=${vault}`,
        {
          method: "PUT",
          headers: { ...f.auth, "content-type": "application/json" },
          body: JSON.stringify({ ...change as object, revision, signature }),
        },
      );
      const body = await response.json();
      const after = policy.selection();
      if (response.ok) assertEquals(body, { policy: { ...after.metadata } });
      else assertEquals(after, before);
      return [response.status, body.code, after.policy.autoUpdate];
    };
    assertEquals(await put("alpha", { autoUpdate: true }), [
      200,
      undefined,
      true,
    ]);
    for (
      const change of [
        {},
        { autoEnable: true, autoUpdate: false },
        { autoEnable: null, autoUpdate: false },
        { autoUpdate: "false" },
        { autoUpdate: null },
        { autoEnable: 1 },
      ]
    ) assertEquals((await put("alpha", change))[0], 422);
    assertEquals(await put("alpha", { autoEnable: false }), [
      200,
      undefined,
      true,
    ]);
    const { services, vaultIds: { beta } } = f;
    const { statePath } = services.activeBundle(beta)!.config;
    await services.closeVault(beta);
    Deno.writeTextFileSync(
      `${statePath}/config.toml`,
      "[plugins]\nautoupdate = false\n",
    );
    await services.open(beta);
    await services.activate(beta);
    assertEquals(await put("beta", { autoUpdate: true }), [
      409,
      "policy_pinned",
      undefined,
    ]);
  }));

const downgrade = (name: string) =>
  Deno.readTextFileSync(new URL(`fixtures/downgrade/${name}`, import.meta.url));

/** `auto-update-after-v3.1.3.json` is what the policy store of the released
 * v3.1.3 left of `auto-update-written.json`, after it turned globnotes-mark off
 * and then the automatic switch. */
Deno.test("automatic updates: the choice survives a downgrade to v3.1.3 and back", () =>
  withPluginFixture(async ({ statePath }) => {
    const store = new PluginPolicyStore(statePath, {
      commit: (effect) => effect(),
      plugins: {
        current: () => undefined,
        all: () => [],
        stored: () => false,
      },
      committed() {},
    });
    const file = `${statePath}/plugins.json`;
    await store.setAutoUpdate(true, store.selection().metadata);
    assertEquals(
      await Deno.readTextFile(file),
      downgrade("auto-update-written.json"),
    );
    await Deno.writeTextFile(file, downgrade("auto-update-after-v3.1.3.json"));
    const { policy, metadata } = store.selection();
    assertEquals(
      [
        policy.disabled,
        policy.revision,
        metadata.effectiveAutoUpdate,
        metadata.autoUpdateSource,
      ],
      [["globnotes-mark"], 3, true, "vault"],
    );
  }));
