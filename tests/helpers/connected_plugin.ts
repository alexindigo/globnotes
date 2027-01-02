// SPDX-License-Identifier: LGPL-3.0-only
/** A source plugin whose running Worker tells which hosts it may reach. */
import type { Approvals } from "../../server/plugins/access.ts";
import type { PermissionDeclaration } from "../../server/plugins/network_contracts.ts";
import type { VaultServices } from "../../server/vaults/services.ts";
import { pluginPackage } from "./plugin_package.ts";
import { pluginReady } from "./plugin_ready.ts";
import { done, pending, waitUntil } from "./wait.ts";

export const ID = "connected";
export const [ONE, TWO, THREE] = ["one.test", "two.test", "three.test"];
const HOSTS = [ONE, TWO, THREE];

/** A service that tells which hosts it may reach. */
export const connected = (
  version: string,
  network: string[],
  starting = "",
) =>
  pluginPackage(ID, version, {
    manifest: {
      runtime: { server: "service.js" },
      capabilities: { network, imports: false },
    },
    files: {
      "service.js": `export async function activate(ctx) {
        ctx.commands.register({ id: "reach", label: "Reach", target: "server" },
          async () => {
            const states = await Promise.all(${JSON.stringify(HOSTS)}.map(
              (host) => Deno.permissions.query({ name: "net", host })));
            return ${JSON.stringify(HOSTS)}
              .filter((_, at) => states[at].state === "granted");
          });
        ctx.commands.register({ id: "ask", label: "Ask", target: "server" },
          () => ctx.permissions.declare({ network: ["${THREE}"], imports: false }));
        ${starting}
      }`,
    },
  });

export const hosts = (...names: string[]): PermissionDeclaration => ({
  network: names.map((authority) => ({ type: "host", authority })),
  imports: [],
});
export const none = hosts();
export const approvals = (
  allowNetwork: boolean,
  ...names: string[]
): Approvals => ({
  allowNetwork,
  ...hosts(...names),
});

export const command = (bundle: VaultServices, id: string) =>
  bundle.plugins.runtime!.invokeCommand(ID, id, {});
/** What the running Worker can reach once it has its approvals. */
export async function reach(bundle: VaultServices) {
  await waitUntil(async () => {
    const { reload } = await bundle.pluginNetwork.view(ID);
    return ["none", "ready"].includes(reload.state) ? done() : pending(reload);
  }, { label: "approvals in the running Worker" });
  await pluginReady(bundle.plugins.runtime!, ID);
  return await command(bundle, "reach");
}
